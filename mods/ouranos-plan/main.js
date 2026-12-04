// Shows a plan as rendered Markdown: the newest plan that belongs to the focused
// pane's repo, or one picked from the list. Read-only.
// A repo's plans are the Markdown files in its plan folders, plus the Claude Code
// plans (~/.claude/plans) that a Claude session started in that repo wrote.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, TextView } from "gpui-base";
import { spaces, panes, focused, exec, readTextFile, theme, window, props, layout, run, checking } from "herdr";

// Folders (under the repo root) and files that hold plans, plus Claude Code's own.
const REPO_DIRS = [".local/plans", ".claude/plans", "plans", "docs/plans", ".plans"];
const REPO_FILES = ["PLAN.md", "plan.md", "Plan.md", ".local/PLAN.md", "docs/PLAN.md"];
const LIST = 'printf "HOME\\t%s\\n" "$HOME"; [ $# -gt 0 ] && find "$@" -maxdepth 1 -type f -iname "*.md" -printf "%T@\\t%p\\n" 2>/dev/null';
// Claude Code keeps each folder's sessions under ~/.claude/projects/<folder, non-alphanumerics as dashes>;
// a session records the plan files it wrote. Prints the paths of those that still exist.
const CLAUDE = `for p in "$@"; do
  d="$HOME/.claude/projects/$(printf %s "$p" | sed 's/[^A-Za-z0-9]/-/g')"
  [ -d "$d" ] && grep -ohE '"(planFilePath|file_path)":"[^"]*/\\.claude/plans/[^"/]+\\.md"' "$d"/*.jsonl 2>/dev/null
done | sed -E 's/.*"([^"]+)"$/\\1/' | sort -u | while IFS= read -r f; do [ -f "$f" ] && printf '%s\\n' "$f"; done`;
const POLL = 2500, CLAUDE_POLL = 30000, MAX_FILES = 200;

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

function ago(ms) {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

function pins() {
  try {
    const value = JSON.parse(localStorage.getItem("pins") ?? "{}");
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {}
  return {};
}

export default class OuranosPlan extends View {
  init(_props, cx) {
    this.key = null; this.root = null; this.on = null; this.files = []; this.pinned = null;
    this.shown = null; this.text = null; this.error = null; this.picking = false;
    this.loading = false; this.again = false; this.dueAt = 0; this.claude = []; this.claudeAt = 0;
    if (checking()) return;
    this.refresh(cx);
    cx.timer.every(POLL, (cx) => this.tick(cx));
  }

  // Hidden in the layout: keep quiet until shown again.
  hidden() {
    const id = props()?.node;
    return id ? findNode(layout(), id)?.hidden === true : false;
  }

  tick(cx) {
    if (this.loading || this.hidden() || window()?.active === false) return;
    if (Date.now() >= this.dueAt) this.refresh(cx);
  }

  // A pin is kept per repo, so each project remembers its own plan.
  pin(path, cx) {
    this.pinned = path; this.picking = false;
    if (this.root) {
      const all = pins();
      if (path) all[this.root] = path; else delete all[this.root];
      localStorage.setItem("pins", JSON.stringify(all));
    }
    this.dueAt = 0;
    this.refresh(cx);
    cx.notify();
  }

  refresh(cx) {
    const { cwd, on } = location(), key = JSON.stringify({ cwd, on });
    if (key !== this.key) {
      this.key = key; this.on = on; this.root = null; this.files = []; this.pinned = null;
      this.shown = null; this.text = null; this.error = null; this.picking = false;
      this.claude = []; this.claudeAt = 0;
    }
    if (this.loading) { this.again = true; return; }
    this.dueAt = Date.now() + POLL;
    this.loading = true;
    const current = () => this.key === key;
    cx.spawn(async (cx) => {
      let changed = false;
      try {
        let root = cwd;
        if (cwd) {
          const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
          if (top?.code === 0) root = top.stdout.trim();
        }
        if (!current()) return;
        if (root && Date.now() >= this.claudeAt) {
          const found = await exec("sh", ["-c", CLAUDE, "sh", ...new Set([root, cwd])], { on }).catch(() => null);
          if (!current()) return;
          if (found) { this.claude = found.stdout.split("\n").filter(Boolean); this.claudeAt = Date.now() + CLAUDE_POLL; }
        }
        const under = root ? [...REPO_DIRS, ...REPO_FILES].map((p) => `${root}/${p}`) : [];
        const result = await exec("sh", ["-c", LIST, "sh", ...under, ...this.claude], { on });
        if (!current()) return;
        let home = "";
        const files = [];
        for (const line of result.stdout.split("\n")) {
          const tab = line.indexOf("\t");
          if (tab < 0) continue;
          const head = line.slice(0, tab), path = line.slice(tab + 1);
          if (head === "HOME") { home = path; continue; }
          files.push({ path, mtime: Math.round(parseFloat(head) * 1000) });
        }
        files.sort((a, b) => b.mtime - a.mtime);
        for (const file of files) {
          const cut = file.path.lastIndexOf("/"), dir = file.path.slice(0, cut);
          file.name = file.path.slice(cut + 1);
          file.where = root && (dir === root || dir.startsWith(root + "/")) ? (dir === root ? "repo" : dir.slice(root.length + 1))
            : home && dir.startsWith(home) ? "~" + dir.slice(home.length) : dir;
        }
        if (root !== this.root) { this.root = root; this.pinned = pins()[root] ?? null; changed = true; }
        if (this.pinned && !files.some((f) => f.path === this.pinned)) this.pinned = null;
        if (files.length !== this.files.length || files.some((f, i) => f.path !== this.files[i].path)) changed = true;
        this.files = files.slice(0, MAX_FILES);
        const want = this.files.find((f) => f.path === this.pinned) ?? this.files[0] ?? null;
        if (!want) {
          if (this.shown) changed = true;
          this.shown = null; this.text = null; this.error = null;
        } else if (want.path !== this.shown?.path || want.mtime !== this.shown?.mtime || this.text === null) {
          const text = await readTextFile(want.path, { on }).catch(() => null);
          if (!current()) return;
          this.shown = want; changed = true;
          if (text === null) { this.text = ""; this.error = "Cannot read this file (too large or unreadable)"; }
          else { this.text = text; this.error = null; }
        }
      } catch (e) {
        if (current()) { this.error = String(e?.message ?? e); changed = true; }
      } finally {
        this.loading = false;
        if (changed) cx.notify();
        if (this.again || !current()) { this.again = false; this.refresh(cx); }
      }
    });
  }

  iconButton(id, tip, child, t, action) {
    return div().id(id).w(24).h(24).flex().flex_none().items_center().justify_center().rounded(6).cursor_pointer().text_color(t.muted)
      .hover((s) => s.bg(t.hover)).tooltip(tip).on_click(action).child(child);
  }

  pickerRow(id, title, detail, when, selected, t, action) {
    return h_flex().id(id).h(40).flex_none().px(10).gap(8).items_center().rounded(6).cursor_pointer()
      .when(selected, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover)).on_click(action)
      .child(v_flex().flex_1().min_w(0)
        .child(div().truncate().child(title))
        .child(div().truncate().text_size(11).text_color(t.dim).child(detail)))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(when));
  }

  render(cx) {
    if (!checking() && !this.hidden()) {
      if (JSON.stringify(location()) !== this.key) this.refresh(cx);
      else if (!this.loading && Date.now() >= this.dueAt) this.refresh(cx);
    }
    const t = theme(), node = props()?.node, shown = this.shown, latest = this.files[0];
    const empty = this.error ?? (this.loading && !this.root ? "Looking for plans…" : `No plans for ${this.root?.split("/").pop() || "this folder"}`);

    return v_flex().id("ouranos-plan").size_full().min_h(0).overflow_hidden().bg(t.background).text_color(t.foreground).text_size(13)
      // Header: the shown file (click to pick another), close.
      .child(h_flex().h(32).flex_none().pl(12).pr(6).gap(8).items_center().border_b(1).border_color(t.border)
        .child(svg("mods/ouranos-plan/file-text.svg").size(14).flex_none().text_color(t.muted))
        .child(h_flex().id("plan-pick").flex_1().min_w(0).h(24).px(6).gap(6).items_center().rounded(6).cursor_pointer()
          .when(this.picking, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover)).tooltip(shown?.path ?? "Choose a plan")
          .on_click((_e, cx) => { this.picking = !this.picking; cx.notify(); })
          .child(div().min_w(0).truncate().text_size(12.5).font_medium().child(shown?.name ?? "Plan"))
          .when(Boolean(shown), (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(this.pinned ? "pinned" : "latest")))
          .child(svg("mods/ouranos-plan/chevron-down.svg").size(12).flex_none().text_color(t.dim)))
        .when(Boolean(shown), (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(ago(shown.mtime))))
        .when(Boolean(node), (el) => el.child(this.iconButton("plan-close", "Close panel", svg("mods/ouranos-plan/x.svg").size(14), t, () => run("layout.hide", { id: node })))))
      // Either the list of plans, or the shown one.
      .when(this.picking, (el) => el.child(v_flex().id("plan-list").flex_1().min_h(0).overflow_y_scrollbar().p(6).gap(2)
        .when(Boolean(latest), (el) => el.child(this.pickerRow("plan-latest", "Follow the latest plan", `now ${latest.name}`, "", !this.pinned, t, (_e, cx) => this.pin(null, cx))))
        .children(this.files.map((file) => this.pickerRow(`plan-${file.path}`, file.name, file.where, ago(file.mtime), this.pinned === file.path, t, (_e, cx) => this.pin(file.path, cx))))
        .when(!this.files.length, (el) => el.child(div().p(8).text_size(12).text_color(t.dim).child(empty)))))
      .when(!this.picking, (el) => el.child(shown && this.text && !this.error
        ? div().id("plan-body").flex_1().min_h(0).overflow_y_scrollbar().px(16).py(12)
          .child(TextView.markdown(`plan-md-${shown.path}`, this.text).selectable(true))
        : v_flex().flex_1().min_h(0).p(14).gap(6).text_size(12).text_color(t.dim)
          .child(div().child(shown && !this.error ? "This plan is empty" : empty))
          .when(!shown && !this.error, (el) => el.child(div().child(`Looked for Claude plans written in this repo, and in its ${[...REPO_DIRS, "PLAN.md"].join(", ")}`)))));
  }
}
