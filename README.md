# Herdr Configs

My additions to the [Herdr](https://herdr.dev) desktop app, shared across machines.

Part of [application-configs](../../tree/main).

## What's here

```
~/.config/herdr-app/
├── layouts/
│   └── ouranos-herdr.json   # "Ouranos" layout: Herdr's main layout plus two right-side panels
└── mods/
    ├── ouranos-git/         # Git changes panel: staged/unstaged files, diff shown hunk by hunk
    ├── ouranos-plan/        # Plan panel: the focused repo's newest plan, rendered Markdown
    └── ouranos-tabs/        # Herdr's tab bar (sheet-tabs 0.1.20) with Git and Plan toggle buttons
```

Both panels are closed by default and follow the focused pane's repo. Everything else in
`~/.config/herdr-app` belongs to Herdr and is ignored by this branch's `.gitignore`.

- **Git changes** is read-only (no staging or committing).
- **Plan** lists Markdown files from the repo's `.local/plans`, `.claude/plans`, `plans`,
  `docs/plans` and `PLAN.md`, plus the Claude Code plans in `~/.claude/plans` that a Claude
  session started in that repo wrote.

## Setup on a new machine

Herdr must have been started once so `~/.config/herdr-app` exists.

```bash
cd ~/.config/herdr-app
git init -b herdr
git remote add origin git@github.com:davwales/application-configs.git
git fetch origin herdr
git reset --hard origin/herdr
git branch -u origin/herdr

herdr-app do layout.switch '{"name":"ouranos-herdr"}'
```

Then add the shortcuts to `~/.config/herdr-app/keys.json` (not tracked here: it holds every
key binding and differs per platform):

```json
"layout:ouranos-herdr": {
  "ctrl-shift-g": "layout.toggle:ouranos-git",
  "ctrl-shift-m": "layout.toggle:ouranos-plan"
}
```

Herdr hot-reloads mods and layouts, so `git pull` applies changes to a running window.

## Notes

- The layout and `ouranos-tabs` are copies of Herdr's shipped `main` layout and `sheet-tabs`
  mod. Herdr never updates copies, so re-clone them after a Herdr release that changes the
  originals (`layout.clone`, `mod.clone`) and re-apply the Ouranos edits.
- Check a mod after editing: `herdr-app check ~/.config/herdr-app/mods/<name>`.
