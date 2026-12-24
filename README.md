# claude-mods

Claude Code mods for every project.

## next-steps

After every prompt, Claude ends its reply with suggested next steps, grouped by category, and adds them to a to-do list for the project.

- `/todo` opens a clickable panel (terminal, desktop app, VS Code): tick, remove and add steps, switch tracking, show or clear finished ones.
- `/todo on` / `/todo off` switch tracking; `#notodo` or `#todo` in a prompt skips or forces one prompt.
- `/todo list`, `all`, `add <Category>: <text>`, `done <id>`, `undo <id>`, `clear [all]`.
- **A board in the Claude app:** put `.claude/next-steps.json` in a project, `{ "board": "<claude.ai artifact url>" }`, naming a board page whose database collection `items` holds the list. Then that project's list lives on the board, shared by every session, and `/todo` links to it.

Without a board the list is kept per project on the machine running the session.

**It ticks itself.** Claude marks an item done the moment it finishes it, mid-turn, not only at the end. And when
Claude works through its own task list (TaskCreate/TaskUpdate, or TodoWrite), completing a task ticks the open item
it stands for: one whose `#id` the task names, or with the same words. On a board, Claude is told to tick it there.

A cloud session's list lives in its container, so it never reaches your computer's list: give the project a board
(above) to have cloud and local sessions share one list.

## land-train

Several sessions landing on `main` at once race each other: each rebases, runs the slow check, finds `main` moved
during it, and goes round again. The land train lands them **together**.

- **`/land-train`** opens a panel listing every branch with work `main` doesn't have: local worktrees and branches
  cloud sessions pushed, and worktrees with no branch (shown as `worktree/<folder>`). Tick the ones to land, press
  **Land**, confirm. Worktrees whose changes aren't committed yet are listed under **Not ready**, so nothing is missing
  without a reason. A cloud session's work shows only once it has pushed its branch.
- It stacks their commits onto `main` in a scratch worktree, runs your check **once**, and pushes **once** (one deploy).
- **Conflicts settle themselves.** A conflicted pick goes first to git's rerere (a conflict settled once is
  settled the same way next time), then the `bump` rule, then Claude Code run headless in the scratch worktree,
  which keeps both sides' intent and may edit only the conflicted files. The commit it settled says so in a
  `Land-train:` line. If the check then fails, the train stacks again without the branches it settled, so the rest
  still land. Only what none of them settles is set aside and named.
- **The list warns first**: a branch that changes the same files as another waiting branch says `shares files with …`.
- **The guard sets aside one branch, not the train.** When the project's guard objects, the train finds whose work it
  means, sets that branch aside with the reason and lands the rest. If the objection is to something you meant (a
  deliberate revert), **It's meant: land it** lands that branch on its own after asking; needs `guardAllow`.
- A crashed train's scratch worktree is never offered as a branch, and the next train removes it.
- A lock on the remote (`refs/land-train/lock`) stops two trains, from any machines, running at once. A crashed one's
  lock goes stale after 30 minutes. **Stop** in the panel, or Ctrl+C, releases it.
- Landed tips are marked under `refs/land-train/landed/<branch>`, so those commits are never offered again.
- **While it lands** the panel shows each step (find, lock, stack, guard, check, push) ticked off, a progress bar,
  timers for the train and the step, and the check's newest output line; the status line says the same.
- **Details** on a branch shows every commit waiting to land and the files it changes (+/− lines).
- **Dry run** stacks and reports without the check or the push.
- **Each session's title in the Claude app shows where its work stands**: 🟡 changes not committed, 🟠 committed and
  waiting to land, 🟢 landed. A session is matched to the worktree it first edits or commits in. Its dot is brought up
  to date as its turn ends, and every session's dot when one of them next ends a turn after the base moved, however
  the work landed. Only the dot changes, never your words; the app asks first where you typed the title yourself.
  Needs the desktop app: elsewhere nothing is renamed.
- It never touches a session's worktree or branch. Their next rebase drops what landed.

Run it from your computer. A cloud container's git proxy may refuse the push to `main`.

### Settings: `.claude/land.json` in each project (all optional)

```json
{
  "remote": "origin",
  "base": "main",
  "check": "npm run check",
  "guard": "node tools/my-guards.mjs",
  "guardAllow": "node tools/my-guards.mjs --allow-reverts",
  "skipCheckFor": ["*.md"],
  "link": ["node_modules"],
  "bump": [{ "file": "public/sw.js", "pattern": "const VERSION = 'v(\\d+)'" }],
  "include": ["*"],
  "exclude": ["dependabot/*"],
  "maxAgeDays": 30,
  "resolve": "claude",
  "resolveMinutes": 15,
  "resolveModel": ""
}
```

- `check`: a shell command run once on the stacked result; failing stops the train. With none, it pushes unchecked.
- `guard`: a command run before the check, for a project's own safety rules.
- `guardAllow`: the guard for a branch you cleared: the same command, let past the objection you can mean. With none,
  the button never shows.
- `skipCheckFor`: when every landing file matches, the check is skipped.
- `link`: folders linked from the main checkout into the scratch worktree, so the check has its dependencies.
- `bump`: a conflict where both sides bumped this numbered line settles as the larger number plus one.
- `include` / `exclude` / `maxAgeDays`: which branches the list offers.
- `resolve`: who settles a conflict: `"claude"` (default; needs `claude` on the PATH, signed in), any other shell
  command (it gets the brief on stdin and edits the files in place), or `false` to set conflicted branches aside.
  `resolveMinutes` caps one conflict; `resolveModel` picks the model (empty: Claude Code's default).

From a terminal: `node <plugin folder>/bin/land-train.mjs list | go <branch>... [--allow=<branch>] [--dry] | unlock` (`--json` for lines a
program reads). Needs Node 18+ and git.

## Install

On your computer, for every project (this repo is private, so the machine needs GitHub access to it: `gh auth login` or an SSH key):

```
claude plugin marketplace add josh99smith/claude-mods
claude plugin install next-steps@claude-mods --scope user
claude plugin install land-train@claude-mods --scope user
```

or inside Claude Code: `/plugin install next-steps --marketplace josh99smith/claude-mods`, then pick user scope.

### Getting updates on your computer

An installed plugin runs the copy made at install time; a new version reaches it only through an update. Each change
to the mod bumps `version` in `plugins/next-steps/.claude-plugin/plugin.json`. To take it:

```
claude plugin marketplace update claude-mods
claude plugin update next-steps@claude-mods
```

then `/reload-plugins` in an open session (or start a new one). To have it happen by itself, turn on auto-update for
the marketplace: `/plugin` → Marketplaces → claude-mods → Enable auto-update (third-party marketplaces start with it
off); Claude Code then pulls new versions when it starts.

### Every cloud session

Cloud containers skip plugin marketplaces (`SKIP_PLUGIN_MARKETPLACE`) and adopt a plugin folder only from
`~/.claude/skills/<name>`, so install it in the cloud environment's **setup script** (environment menu in the session's
title bar → Edit → Setup script), which runs before Claude Code starts:

```
git clone --depth 1 https://github.com/josh99smith/claude-mods /tmp/claude-mods \
  && mkdir -p ~/.claude/skills && cp -r /tmp/claude-mods/plugins/next-steps ~/.claude/skills/ || true
```

This repo is private: the clone works only where the session can reach it. If the setup log shows it refused, add
claude-mods to the session or make the repo public.

### One project, on a computer

Add to its `.claude/settings.json` (a local Claude Code installs it from the marketplace):

```json
"extraKnownMarketplaces": { "claude-mods": { "source": { "source": "github", "repo": "josh99smith/claude-mods" } } },
"enabledPlugins": { "next-steps@claude-mods": true }
```

## Develop

`claude plugin test plugins/<mod>` runs a mod's tests; `claude plugin validate .` checks the marketplace and manifests.
