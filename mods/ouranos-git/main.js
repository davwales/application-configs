// Git changes for the focused pane's repo: staged and unstaged files, and the
// picked file's diff one hunk at a time. Read-only: it never writes to the repo.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, v_virtual_list } from "gpui-base";
import { spaces, panes, focused, exec, readTextFile, watchFolder, theme, settings, window, props, layout, run, checking } from "herdr";

// Reads write nothing under .git (no index refresh, lock or fsmonitor cookie),
// so the folder watch never sees our own refresh.
const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];
const DIFF = ["--no-ext-diff", "--no-textconv", "--no-color", "--no-renames"];
const MAX_FILES = 1000, MAX_LINES = 4000, MAX_LINE = 2000;
const POLL_WATCHED = 15000, POLL_UNWATCHED = 4000, MIN_GAP = 1200;
const HUNK = /^@@+ -(\d+)(?:,(\d+))? .*?\+(\d+)(?:,(\d+))? @@+ ?(.*)$/;

const rowHeight = (size) => Math.ceil(size * 1.6), charWidth = (size) => size * 0.62;
// Text draws a tab as nothing: pad each to the next 4-column stop.
const untab = (text) => text.replace(/[^\t]*\t/g, (s) => s.slice(0, -1).padEnd((s.length - 1) - (s.length - 1) % 4 + 4));

function findNode(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const child of node.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

// The folder given in props, else the focused pane's, and the machine it is on.
function location() {
  const pinned = props()?.folder;
  if (pinned) return { cwd: pinned, on: props()?.on ?? null };
  const space = spaces().find((s) => s.active), f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder || null, on };
}

function parseBranch(text) {
  const info = { name: text, ahead: 0, behind: 0 };
  const track = /\[(.*)\]$/.exec(text);
  if (track) {
    info.ahead = +(/ahead (\d+)/.exec(track[1])?.[1] ?? 0);
    info.behind = +(/behind (\d+)/.exec(track[1])?.[1] ?? 0);
    text = text.slice(0, track.index).trim();
  }
  if (text.startsWith("No commits yet on ")) text = text.slice(18);
  else if (text.startsWith("HEAD (no branch)")) text = "detached HEAD";
  info.name = text.split("...")[0];
  return info;
}

function parseStatus(out) {
  const staged = [], changes = [];
  let branch = null, total = 0;
  for (const entry of out.split("\0")) {
    if (!entry) continue;
    if (entry.startsWith("## ")) { branch = parseBranch(entry.slice(3)); continue; }
    const x = entry[0], y = entry[1], path = entry.slice(3);
    if (x === "!") continue;
    if (++total > MAX_FILES) continue;
    if (x === "?") { changes.push({ path, status: "U", group: "untracked" }); continue; }
    const conflict = x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D");
    if (conflict) { changes.push({ path, status: "!", group: "changes" }); continue; }
    if (x !== " ") staged.push({ path, status: x, group: "staged" });
    if (y !== " ") changes.push({ path, status: y, group: "changes" });
  }
  return { branch, staged, changes, limited: total > MAX_FILES };
}

function parseNumstat(out) {
  const stats = {};
  for (const entry of out.split("\0")) {
    const [a, d, ...parts] = entry.split("\t");
    if (!parts.length) continue;
    stats[parts.join("\t")] = { add: Number(a) || 0, del: Number(d) || 0, binary: a === "-" };
  }
  return stats;
}

// One row per line on screen: a header per hunk, its lines, a gap between hunks.
function buildRows(lines) {
  const rows = [];
  let old = 0, next = 0, hunks = 0;
  for (const raw of lines) {
    const match = HUNK.exec(raw);
    if (match) {
      if (hunks++) rows.push({ kind: "gap" });
      old = +match[1]; next = +match[3];
      const count = match[4] === undefined ? 1 : +match[4];
      rows.push({ kind: "@", n: hunks, from: next, to: next + Math.max(count, 1) - 1, context: match[5] ?? "" });
      continue;
    }
    if (!hunks) { rows.push({ kind: "note", text: raw }); continue; }
    const kind = raw[0];
    if (kind === undefined) continue;
    const line = raw.length > MAX_LINE ? raw.slice(0, MAX_LINE) + "… (line truncated)" : raw;
    const text = untab(line.slice(1)) || " ";
    if (kind === "-") rows.push({ kind, a: old++, text });
    else if (kind === "+") rows.push({ kind, b: next++, text });
    else if (kind === " ") rows.push({ kind, a: old++, b: next++, text });
    else if (kind === "\\") rows.push({ kind: "note", text: line.slice(2) });
  }
  for (const row of rows) if (row.kind === "@") row.of = hunks;
  return { rows, hunks };
}

const fileKey = (file) => `${file.group}\0${file.path}`;

export default class OuranosGit extends View {
  init(_props, cx) {
    this.key = null; this.root = null; this.on = null; this.branch = null;
    this.staged = []; this.changes = []; this.limited = false; this.error = null;
    this.open = null; this.closed = false; this.rows = []; this.hunks = 0; this.longest = 0; this.digits = 3; this.note = null;
    this.loading = false; this.again = false; this.dirty = false; this.dueAt = 0; this.lastAt = 0;
    this.watchRoot = null; this.pendingWatch = null; this.unwatchable = null;
    this.fold = { staged: false, changes: false };
    if (checking()) return;
    this.refresh(cx);
    cx.timer.every(600, (cx) => this.tick(cx));
  }

  close() { this.stopWatch(); }

  // Hidden in the layout: keep quiet until shown again.
  hidden() {
    const id = props()?.node;
    return id ? findNode(layout(), id)?.hidden === true : false;
  }

  tick(cx) {
    if (this.loading || this.hidden() || window()?.active === false) return;
    const now = Date.now();
    if (now - this.lastAt < MIN_GAP) return;
    if (this.dirty || now >= this.dueAt) this.refresh(cx);
  }

  stopWatch() {
    this.pendingWatch?.cancel();
    this.pendingWatch = null; this.watchRoot = null;
  }

  watch(root, cx) {
    if (this.on || this.watchRoot === root || this.unwatchable === root) return;
    this.stopWatch();
    this.watchRoot = root;
    cx.spawn(async () => {
      try {
        while (this.watchRoot === root) {
          const pending = watchFolder(root);
          this.pendingWatch = pending;
          const paths = await pending;
          if (this.watchRoot !== root) return;
          if (paths.length) this.dirty = true;
        }
      } catch {
        // Too large a tree to watch: the timer polls instead.
        if (this.watchRoot === root) { this.watchRoot = null; this.unwatchable = root; }
      }
    });
  }

  setDiff(lines, note = null) {
    const { rows, hunks } = buildRows(lines.slice(0, MAX_LINES));
    this.rows = rows; this.hunks = hunks; this.note = note ?? (lines.length > MAX_LINES ? `Showing the first ${MAX_LINES} lines of this diff` : null);
    this.longest = Math.max(0, ...rows.map((row) => row.text?.length ?? 0));
    this.digits = Math.max(3, String(Math.max(0, ...rows.map((row) => Math.max(row.a ?? 0, row.b ?? 0)))).length);
  }

  files() { return [...this.staged, ...this.changes]; }

  refresh(cx) {
    const { cwd, on } = location(), key = JSON.stringify({ cwd, on });
    if (key !== this.key) {
      this.key = key; this.root = null; this.on = on; this.branch = null; this.staged = []; this.changes = [];
      this.limited = false; this.error = null; this.open = null; this.closed = false; this.setDiff([]);
    }
    if (this.loading) { this.again = true; return; }
    this.dirty = false; this.lastAt = Date.now();
    this.dueAt = this.lastAt + (this.watchRoot ? POLL_WATCHED : POLL_UNWATCHED);
    if (!cwd) { this.error = "No folder"; return; }
    this.loading = true;
    const current = () => this.key === key;
    cx.spawn(async (cx) => {
      try {
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on });
        if (!current()) return;
        if (top.code !== 0) {
          this.stopWatch();
          this.root = null; this.branch = null; this.staged = []; this.changes = []; this.open = null; this.setDiff([]);
          this.error = "Not a git repository";
          return;
        }
        const root = top.stdout.trim(), git = (args) => exec("git", [...READ, ...args], { cwd: root, on });
        this.watch(root, cx);
        const [status, cached, worktree] = await Promise.all([
          git(["status", "--porcelain=v1", "-z", "-b", "--no-renames", "--untracked-files=all"]),
          git(["diff", "--cached", "--numstat", "-z", "--no-renames"]),
          git(["diff", "--numstat", "-z", "--no-renames"]),
        ]);
        if (!current()) return;
        if (status.code !== 0) throw new Error(status.stderr.trim() || "git status failed");
        const parsed = parseStatus(status.stdout);
        const stats = { staged: parseNumstat(cached.stdout), changes: parseNumstat(worktree.stdout) };
        for (const file of [...parsed.staged, ...parsed.changes]) Object.assign(file, { add: 0, del: 0 }, stats[file.group]?.[file.path]);
        this.root = root; this.branch = parsed.branch; this.staged = parsed.staged; this.changes = parsed.changes;
        this.limited = parsed.limited; this.error = null;
        const files = this.files();
        if (this.open && !files.some((file) => fileKey(file) === this.open)) { this.open = null; this.setDiff([]); }
        // The first file's diff shows until another is picked.
        if (!this.open && !this.closed && files.length) this.open = fileKey(files[0]);
        if (this.open) await this.load(this.open, current);
      } catch (e) {
        if (current()) this.error = String(e?.message ?? e);
      } finally {
        this.loading = false;
        cx.notify();
        if (this.again || !current()) { this.again = false; this.refresh(cx); }
      }
    });
  }

  async load(open, current) {
    const file = this.files().find((f) => fileKey(f) === open), root = this.root, on = this.on;
    if (!file) return;
    const shown = () => current() && this.open === open;
    try {
      if (file.group === "untracked") {
        const text = await readTextFile(`${root}/${file.path}`, { on }).catch(() => null);
        if (!shown()) return;
        if (text === null) return this.setDiff([], "Cannot preview this file (too large or unreadable)");
        if (text.includes("\0")) return this.setDiff([], "Binary file · no text diff");
        const lines = text.replace(/\n$/, "").split("\n");
        file.add = text ? lines.length : 0;
        return this.setDiff([`@@ -0,0 +1,${file.add} @@`, ...(text ? lines.map((line) => `+${line}`) : [])], text ? null : "Empty file");
      }
      const result = await exec("git", [...READ, "diff", ...(file.group === "staged" ? ["--cached"] : []), ...DIFF, "--", file.path], { cwd: root, on });
      if (!shown()) return;
      if (result.code !== 0) throw new Error(result.stderr.trim());
      const all = result.stdout.replace(/\n$/, "").split("\n"), first = all.findIndex((line) => line.startsWith("@@"));
      if (first < 0) return this.setDiff([], file.binary ? "Binary file changed" : file.status === "D" ? "File deleted" : "No text diff (mode change or empty file)");
      this.setDiff(all.slice(first));
    } catch (e) {
      if (shown()) this.setDiff([], `Cannot show this diff: ${e?.message ?? e}`);
    }
  }

  pick(file, cx) {
    const open = fileKey(file);
    this.open = this.open === open ? null : open;
    this.closed = !this.open;
    this.setDiff([]);
    if (this.open) {
      const key = this.key;
      cx.spawn(async (cx) => { await this.load(open, () => this.key === key); cx.notify(); });
    }
    cx.notify();
  }

  statusColor(file, t) {
    if (file.status === "A" || file.status === "U") return t.ansi2;
    if (file.status === "D" || file.status === "!") return t.ansi1;
    return t.blocked;
  }

  fileRow(file, t) {
    const parts = file.path.split("/"), name = parts.pop(), id = fileKey(file);
    return h_flex().id(`file-${file.group}-${file.path}`).h(26).flex_none().pl(25).pr(8).gap(8).items_center().rounded(6).cursor_pointer()
      .when(this.open === id, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => this.pick(file, cx))
      .child(h_flex().flex_1().min_w(0).gap(6)
        .child(div().flex_none().max_w(240).truncate().when(file.status === "D", (el) => el.line_through().text_color(t.muted)).child(name))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(parts.join("/"))))
      .when(file.add > 0, (el) => el.child(div().flex_none().text_size(11).text_color(t.ansi2).child(`+${file.add}`)))
      .when(file.del > 0, (el) => el.child(div().flex_none().text_size(11).text_color(t.ansi1).child(`−${file.del}`)))
      .child(div().w(12).flex_none().text_center().text_size(11).font_semibold().text_color(this.statusColor(file, t)).child(file.status));
  }

  group(id, label, files, t) {
    const folded = this.fold[id];
    return [
      h_flex().id(`group-${id}`).h(24).flex_none().px(8).gap(6).items_center().rounded(6).cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { this.fold[id] = !folded; cx.notify(); })
        .child(svg(`mods/ouranos-git/chevron-${folded ? "right" : "down"}.svg`).size(11).flex_none().text_color(t.dim))
        .child(div().text_size(11).font_semibold().text_color(t.muted).child(label.toUpperCase()))
        .child(div().px(5).rounded(8).bg(t.raised).text_size(10).text_color(t.muted).child(String(files.length))),
      ...(folded ? [] : files.map((file) => this.fileRow(file, t))),
    ];
  }

  diffRow(row, t, size, gutter) {
    const height = rowHeight(size);
    if (row.kind === "gap") return div().w_full().h(height).flex_none();
    if (row.kind === "@") {
      return h_flex().w_full().h(height).flex_none().px(10).gap(10).items_center().bg(t.raised).border_t(1).border_color(t.border)
        .child(div().flex_none().text_color(t.accent).child(`Hunk ${row.n}/${row.of}`))
        .child(div().flex_none().text_color(t.muted).child(row.from === row.to ? `line ${row.from}` : `lines ${row.from}–${row.to}`))
        .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(row.context));
    }
    if (row.kind === "note") return div().w_full().h(height).flex_none().px(10).truncate().text_color(t.dim).child(row.text);
    const add = row.kind === "+", del = row.kind === "-";
    return h_flex().w_full().h(height).flex_none().items_center()
      .when(add, (el) => el.bg(t.ansi2 + "1c")).when(del, (el) => el.bg(t.ansi1 + "1c"))
      .child(div().w(gutter).flex_none().text_right().text_color(t.dim).child(row.a === undefined ? "" : String(row.a)))
      .child(div().w(gutter).flex_none().text_right().text_color(t.dim).child(row.b === undefined ? "" : String(row.b)))
      .child(div().w(Math.ceil(charWidth(size) * 3)).flex_none().text_center().text_color(add ? t.ansi2 : del ? t.ansi1 : t.dim).child(add ? "+" : del ? "−" : ""))
      .child(div().flex_1().min_w(0).truncate().child(row.text));
  }

  iconButton(id, tip, child, t, action) {
    return div().id(id).w(24).h(24).flex().flex_none().items_center().justify_center().rounded(6).cursor_pointer().text_color(t.muted)
      .hover((s) => s.bg(t.hover)).tooltip(tip).on_click(action).child(child);
  }

  render(cx) {
    if (!checking() && !this.hidden()) {
      if (JSON.stringify(location()) !== this.key) this.refresh(cx);
      else if (!this.loading && Date.now() >= this.dueAt) this.refresh(cx);
    }
    const t = theme(), size = Math.max(10, (settings().font_size ?? 14) - 2), node = props()?.node;
    const files = this.files(), open = files.find((file) => fileKey(file) === this.open);
    const add = files.reduce((n, f) => n + (f.add ?? 0), 0), del = files.reduce((n, f) => n + (f.del ?? 0), 0);
    const gutter = Math.ceil(this.digits * charWidth(size)) + 10;
    const list = [
      ...(this.staged.length ? this.group("staged", "Staged changes", this.staged, t) : []),
      ...(this.changes.length ? this.group("changes", "Changes", this.changes, t) : []),
    ];
    const listHeight = list.length * 26 + 12;
    const empty = this.error || (this.loading && !this.root ? "Loading changes…" : "No uncommitted changes");

    return v_flex().id("ouranos-git").size_full().min_h(0).overflow_hidden().bg(t.background).text_color(t.foreground).text_size(13)
      // Header: branch, totals, refresh, close.
      .child(h_flex().h(32).flex_none().pl(12).pr(6).gap(8).items_center().border_b(1).border_color(t.border)
        .child(svg("mods/ouranos-git/git-branch.svg").size(14).flex_none().text_color(t.muted))
        .child(div().min_w(0).truncate().text_size(12.5).font_medium().child(this.branch?.name ?? "Git changes"))
        .when(this.branch?.ahead > 0, (el) => el.child(div().flex_none().text_size(11).text_color(t.muted).child(`↑${this.branch.ahead}`)))
        .when(this.branch?.behind > 0, (el) => el.child(div().flex_none().text_size(11).text_color(t.muted).child(`↓${this.branch.behind}`)))
        .child(div().flex_1())
        .when(files.length > 0, (el) => el
          .child(div().flex_none().text_size(11).text_color(t.dim).child(`${files.length} ${files.length === 1 ? "file" : "files"}`))
          .child(div().flex_none().text_size(11).text_color(t.ansi2).child(`+${add}`))
          .child(div().flex_none().text_size(11).text_color(t.ansi1).child(`−${del}`)))
        .child(this.iconButton("git-refresh", "Refresh", svg("mods/ouranos-git/refresh.svg").size(13), t, (_e, cx) => { this.dirty = true; this.refresh(cx); cx.notify(); }))
        .when(Boolean(node), (el) => el.child(this.iconButton("git-close", "Close panel", svg("mods/ouranos-git/x.svg").size(14), t, () => run("layout.hide", { id: node })))))
      // File list.
      .child(div().flex_1().min_h(44).max_h(Math.max(44, listHeight)).relative().border_b(1).border_color(t.border)
        .child(v_flex().id("git-files").absolute().inset_0().overflow_y_scroll().p(6).children(list)
          .when(!files.length, (el) => el.child(div().p(8).text_size(12).text_color(t.dim).child(empty))))
        .child(Scrollbar.vertical("git-files").absolute().inset_0()))
      .when(this.limited, (el) => el.child(div().flex_none().px(12).py(4).text_size(11).text_color(t.dim).child(`Showing the first ${MAX_FILES} changed files`)))
      // The picked file.
      .when(Boolean(open), (el) => el.child(h_flex().h(28).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border).text_size(12)
        .child(div().flex_1().min_w(0).truncate().child(open?.path ?? ""))
        .child(div().flex_none().px(5).rounded(4).border_1().border_color(t.border).text_size(10).text_color(t.muted).child(open?.group ?? ""))
        .when(this.hunks > 0, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(`${this.hunks} ${this.hunks === 1 ? "hunk" : "hunks"}`)))))
      // Its hunks.
      .child(div().flex_1().min_h(0).relative().font_family(settings().font_family ?? "JetBrains Mono").text_size(size)
        .child(div().id("git-diff-x").size_full().overflow_x_scrollbar()
          .child(div().w_full().min_w(Math.max(280, Math.ceil(this.longest * charWidth(size)) + gutter * 2 + 48)).h_full()
            .child(v_virtual_list("git-diff", this.rows.length, rowHeight(size), (i) => String(i),
              (range) => this.rows.slice(range.start, range.end).map((row) => this.diffRow(row, t, size, gutter))).size_full())))
        .child(Scrollbar.vertical("git-diff").viewport_from_layout().absolute().inset_0())
        .when(!open && files.length > 0, (el) => el.child(div().absolute().top(8).px(12).font_family(settings().ui_font ?? "Geist").text_size(12).text_color(t.dim).child("Select a file to see its hunks")))
        .when(Boolean(open) && !this.rows.length && !this.note, (el) => el.child(div().absolute().top(8).px(12).text_color(t.dim).child("Loading diff…"))))
      .when(Boolean(this.note), (el) => el.child(div().flex_none().px(12).py(6).border_t(1).border_color(t.border).text_size(11).text_color(t.dim).child(this.note)));
  }
}
