#!/usr/bin/env node
// land-train: land several sessions' branches on the base branch together, in one go.
//
// Sessions that each land on their own race each other: each rebases, runs the slow check, and finds the
// base moved under it while it checked, so it goes round again. The train stacks the picked branches'
// unlanded commits onto the base in a scratch worktree, runs the project's check once on the result, and
// pushes once (one deploy). A branch that conflicts is set aside and named; the rest still land. A lock on
// the remote (refs/land-train/lock) keeps two trains, from any machines, from running at once.
//
//   node land-train.mjs list [--json]                    branches with work the base doesn't have
//   node land-train.mjs go <branch>... [--dry] [--json]  land them, in the order given
//        --allow=<branch>                                a person has said that branch may do what the guard
//                                                        objects to (it runs guardAllow instead)
//   node land-train.mjs unlock                           clear a lock this or a crashed train left
//
// Run it from anywhere inside the project's git repository. Settings come from .claude/land.json in the
// project (all optional; see the README). No dependencies: Node 18+ and git.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const LOCK_REF = 'refs/land-train/lock';
/** Where the train marks each branch tip it landed, so the commits it took aren't offered again (they landed
 *  under new hashes, and a later commit on the same branch would otherwise bring them back). */
const LANDED = 'refs/land-train/landed/';
/** A lock older than this was left by a train that crashed: the next one takes it over. */
const STALE_LOCK_MIN = 30;
/** How long a train waits for another's lock before giving up. */
const WAIT_LOCK_MIN = 25;
/** How often the base may move under a train (a plain land beside it) before it gives up. */
const ATTEMPTS = 5;

const args = process.argv.slice(2);
const cmd = args[0];
const JSON_OUT = args.includes('--json');
const DRY = args.includes('--dry');
const names = args.slice(1).filter(a => !a.startsWith('--'));
/** The branches a person cleared past the guard's objection, by name. */
const allowed = new Set(args.filter(a => a.startsWith('--allow=')).map(a => a.slice(8)));
// (a reader that goes away, the pane closed, mustn't crash the train between its steps and leave the lock held)
process.stdout.on('error', () => {});

// ---------------------------------------------------------------- output

/** One event: a JSON line for the pane (--json), a plain line for a person. */
function emit(type, data = {}) {
  if (JSON_OUT) process.stdout.write(JSON.stringify({ type, ...data }) + '\n');
  else if (type === 'say') console.log(data.text);
  else if (type === 'branch') console.log(`  ${data.status.padEnd(8)} ${data.name}${data.note ? `: ${data.note}` : ''}`);
  else if (type === 'done') console.log(data.ok ? `\n${data.text}` : `\nSTOPPED: ${data.text}`);
}
const say = text => emit('say', { text });

/** The train's steps, in order, so the panel can draw where it is (`plan` sets them once the settings are read). */
let steps = [];
function plan(cfg) {
  steps = DRY
    ? [['find', 'Fetching and finding the branches'], ['stack', 'Stacking the branches onto ' + cfg.base]]
    : [
        ['find', 'Fetching and finding the branches'],
        ['lock', 'Taking the landing lock'],
        ['stack', 'Stacking the branches onto ' + cfg.base],
        ...(cfg.guard ? [['guard', 'Running the guard: ' + cfg.guard]] : []),
        ['check', cfg.check ? 'Running the check: ' + cfg.check : 'No check set'],
        ['push', 'Pushing to ' + cfg.base],
      ];
}
/** Says the train moved to a step (by its key). */
function step(key) {
  const i = steps.findIndex(s => s[0] === key);
  if (i < 0) return;
  emit('step', { n: i + 1, of: steps.length, key, label: steps[i][1], steps: steps.map(s => s[1]) });
  if (!JSON_OUT) console.log(`[${i + 1}/${steps.length}] ${steps[i][1]}`);
}

function fail(text, extra = {}) {
  emit('done', { ok: false, text, ...extra });
  process.exitCode = 1;
}

// ---------------------------------------------------------------- git

function sh(bin, argv, opts = {}) {
  const r = spawnSync(bin, argv, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
    ...opts,
    env: { ...process.env, GIT_EDITOR: 'true', GIT_TERMINAL_PROMPT: '0', ...(opts.env || {}) },
  });
  return { ok: r.status === 0, code: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}
const git = (argv, opts) => sh('git', argv, opts);
function must(r, what) {
  if (!r.ok) throw new Error(`${what} failed: ${r.err || r.out}`);
  return r.out;
}
const lines = s => s.split(/\r?\n/).filter(Boolean);

// ---------------------------------------------------------------- settings

function settings(top) {
  const file = join(top, '.claude', 'land.json');
  const own = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  return {
    remote: own.remote ?? 'origin',
    base: own.base ?? 'main',
    /** Shell command run once on the stacked result; a non-zero exit stops the train. */
    check: own.check ?? null,
    /** Shell command run before the check (the project's own safety guards); same rule. */
    guard: own.guard ?? null,
    /** The guard for a branch a person cleared (--allow=<branch>): the same command, let past what it objected to. */
    guardAllow: own.guardAllow ?? null,
    /** When every file landing matches one of these, the check is skipped (prose has nothing to check). */
    skipCheckFor: own.skipCheckFor ?? ['*.md'],
    /** Folders linked from the main checkout into the scratch worktree, so the check has its dependencies. */
    link: own.link ?? ['node_modules'],
    /** A conflict on a number both sides bumped is settled as the larger plus one. */
    bump: own.bump ?? [],
    /** Branches listed: those whose name matches one of these (* any run of characters). */
    include: own.include ?? ['*'],
    exclude: own.exclude ?? [],
    /** Branches whose newest commit is older than this are left off the list. */
    maxAgeDays: own.maxAgeDays ?? 30,
    /** Who settles a conflict the bump rule can't: 'claude' (Claude Code, headless, in the scratch worktree),
     *  another shell command (it gets the same brief on stdin), or false to set the branch aside as before. */
    // (LAND_TRAIN_RESOLVE overrides it for one run: a stand-in resolver in a test, or 'false')
    resolve: (process.env.LAND_TRAIN_RESOLVE === 'false' ? false : process.env.LAND_TRAIN_RESOLVE) ?? own.resolve ?? 'claude',
    /** The longest one conflict may take to settle before the branch is set aside. */
    resolveMinutes: own.resolveMinutes ?? 15,
    /** The model the resolver runs on ('' for Claude Code's own default). */
    resolveModel: own.resolveModel ?? '',
  };
}

/** A train's own scratch worktree (the folder `go` makes in the temp folder): never a branch to land. */
const SCRATCH = /^land-train-/;
const isScratch = path => SCRATCH.test(String(path).split(/[\\/]/).pop());

const globRe = g => new RegExp('^' + g.split('*').map(p => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
const matchesAny = (name, globs) => globs.some(g => globRe(g).test(name));

// ---------------------------------------------------------------- the list

/** git without waiting on it, for the checks that can run side by side (each worktree's status). */
function gitAsync(argv, opts = {}) {
  return new Promise(done => {
    let out = '';
    const c = spawn('git', argv, { ...opts, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    c.stdout.on('data', d => { out += d; });
    c.on('error', () => done({ ok: false, out: '' }));
    c.on('close', code => done({ ok: code === 0, out: out.trim() }));
  });
}

/** Work with commits the base doesn't have (by content: a commit already landed under another hash doesn't
 *  count): branches, local and on the remote (a name on both sides is one entry), and worktrees with no branch
 *  (a detached worktree, as some projects' session tools make them), listed as `worktree/<folder>`. Also the
 *  worktrees whose changes aren't committed yet, which can't land, so the person sees why they're missing.
 *
 *  Speed: git launches are slow on Windows (a list of 800 branches took 14,700 of them), so one for-each-ref
 *  drops every branch already in the base or older than maxAgeDays, and only what's left is looked at. */
async function candidates(top, cfg) {
  const { remote, base } = cfg;
  if (git(['rev-parse', '--is-shallow-repository']).out === 'true') must(git(['fetch', '--unshallow', remote]), 'git fetch --unshallow');
  must(git(['fetch', '--prune', remote]), 'git fetch');
  git(['fetch', '--prune', remote, `+${LANDED}*:${LANDED}*`]); // (none yet is fine)
  const baseRef = `${remote}/${base}`;
  const now = Date.now() / 1000;
  const fresh = t => now - t <= cfg.maxAgeDays * 86400;

  // The worktrees: which branch each holds, or its commit when it holds none.
  const trees = [];
  let cur = null;
  for (const l of lines(git(['worktree', 'list', '--porcelain']).out)) {
    if (l.startsWith('worktree ')) trees.push(cur = { path: l.slice(9), branch: null, head: null });
    else if (cur && l.startsWith('HEAD ')) cur.head = l.slice(5);
    else if (cur && l.startsWith('branch refs/heads/')) cur.branch = l.slice(18);
  }
  // (every worktree's status at once: the one slow call each, so side by side)
  const statuses = await Promise.all(trees.map(t => (existsSync(t.path) ? gitAsync(['status', '--porcelain'], { cwd: t.path }) : { ok: false, out: '' })));
  trees.forEach((t, i) => {
    const changed = statuses[i].ok ? lines(statuses[i].out) : [];
    t.dirty = changed.length > 0;
    // (files git has never had are often a session's scratch: named in the details, not worth a warning)
    t.untracked = changed.filter(l => l.startsWith('?? ')).map(l => l.slice(3));
    t.edited = changed.length > t.untracked.length;
  });
  const byBranch = new Map(trees.filter(t => t.branch).map(t => [t.branch, t]));

  // Branches not in the base, with their tip's time, in one call.
  const refs = new Map(); // name → { local, remote, time }
  const fmt = '%(refname)%00%(committerdate:unix)';
  for (const r of lines(git(['for-each-ref', `--no-merged=${baseRef}`, '--format', fmt, 'refs/heads', `refs/remotes/${remote}`]).out)) {
    const [full, t] = r.split('\0');
    let name, side;
    if (full.startsWith('refs/heads/')) { name = full.slice(11); side = 'local'; }
    else { name = full.slice(`refs/remotes/${remote}/`.length); side = 'remote'; }
    if (name === 'HEAD' || name === base || !fresh(Number(t))) continue;
    if (!matchesAny(name, cfg.include) || matchesAny(name, cfg.exclude)) continue;
    const e = refs.get(name) ?? {};
    e[side] = full;
    refs.set(name, e);
  }
  // Worktrees with no branch, whose commit isn't in the base.
  // (a crashed train's scratch stack is not anyone's work: its commits are copies of the branches it took)
  for (const t of trees) {
    if (t.branch || !t.head || isScratch(t.path) || git(['merge-base', '--is-ancestor', t.head, baseRef]).ok) continue;
    refs.set(`worktree/${t.path.split(/[\\/]/).pop()}`, { local: t.head, tree: t });
  }

  const out = [];
  const used = new Set();
  for (const [name, e] of refs) {
    let ref = e.local ?? e.remote;
    let note = '';
    if (e.local && e.remote) {
      const remoteOnly = Number(git(['rev-list', '--count', `${e.local}..${e.remote}`]).out);
      const localOnly = Number(git(['rev-list', '--count', `${e.remote}..${e.local}`]).out);
      if (remoteOnly && !localOnly) ref = e.remote; // (the remote is ahead: a cloud session pushed)
      else if (remoteOnly && localOnly) note = `local and ${remote} copies differ: using the local one`;
    }
    const shas = unlanded(baseRef, ref, name);
    if (!shas.length) continue;
    const [time, subject] = git(['log', '-1', '--no-merges', '--format=%ct%x00%s', ref]).out.split('\0');
    const tree = e.tree ?? byBranch.get(name);
    if (tree) used.add(tree.path);
    if (tree?.edited) note = [note, 'its worktree also has uncommitted changes, which will not land'].filter(Boolean).join('; ');
    out.push({ name, ref, count: shas.length, subject, time: Number(time), worktree: tree?.path ?? null, dirty: !!tree?.edited, untracked: tree?.untracked.slice(0, 20) ?? [], note, ...details(baseRef, ref, shas) });
  }
  out.sort((a, b) => b.time - a.time);

  // Branches that change the same files: the likeliest to conflict when stacked together, so the list says so
  // up front (the train will try to settle it, but a person may rather land one first).
  for (const b of out) {
    // (prose files skipped: notes and indexes every session appends to rarely conflict in a way that matters)
    const code = fs => fs.filter(f => !matchesAny(f.split('/').pop(), cfg.skipCheckFor));
    const mine = new Set(code(b.allFiles));
    b.overlaps = out.filter(o => o !== b && code(o.allFiles).some(f => mine.has(f))).map(o => o.name);
    if (b.overlaps.length) b.note = [b.note, `shares files with ${b.overlaps.join(', ')}`].filter(Boolean).join('; ');
  }
  for (const b of out) delete b.allFiles;

  // Worktrees with changes and nothing committed to land: named, so nothing goes missing without a reason.
  const main = trees[0]?.path;
  const notReady = trees
    .filter(t => t.dirty && !used.has(t.path) && t.path !== main && !isScratch(t.path))
    .map(t => ({ name: t.branch ?? `worktree/${t.path.split(/[\\/]/).pop()}`, path: t.path, note: 'changes not committed yet: commit them in that session, then refresh' }));
  return { base: baseRef, branches: out, notReady };
}

/** What a branch would bring, for a person deciding whether to land it: each waiting commit (newest first,
 *  up to 30) and the files the branch changes against where it left the base (up to 40, most-changed first). */
function details(baseRef, ref, shas) {
  const commits = lines(git(['log', '--no-walk=sorted', '--format=%h%x00%ct%x00%an%x00%s', ...shas.slice(-30)]).out).map(l => {
    const [sha, t, author, subject] = l.split('\0');
    return { sha, time: Number(t), author, subject };
  });
  const files = lines(git(['diff', '--numstat', `${baseRef}...${ref}`]).out).map(l => {
    const [a, d, ...p] = l.split('\t');
    return { path: p.join('\t'), add: Number(a) || 0, del: Number(d) || 0 };
  });
  files.sort((x, y) => y.add + y.del - (x.add + x.del));
  return {
    commits,
    // (only what the waiting commits touch: the fork-point diff also carries work that landed under other hashes)
    allFiles: [...new Set(lines(git(['log', '--no-walk=unsorted', '--name-only', '--format=', ...shas]).out))],
    files: files.slice(0, 40),
    fileCount: files.length,
    added: files.reduce((n, f) => n + f.add, 0),
    removed: files.reduce((n, f) => n + f.del, 0),
  };
}

/** The commits of `ref` to land on `onto`, oldest first: not merges, not on it already by content, and not
 *  ones a train landed before (behind the branch's marker). */
function unlanded(onto, ref, name, cwd) {
  const at = cwd ? { cwd } : {};
  const commits = lines(git(['rev-list', '--reverse', '--no-merges', '--cherry-pick', '--right-only', `${onto}...${ref}`], at).out);
  const marker = git(['rev-parse', '-q', '--verify', `${LANDED}${name}`], at).out;
  if (!marker) return commits;
  const done = new Set(lines(git(['rev-list', marker], at).out));
  return commits.filter(c => !done.has(c));
}

/** What state each worktree's work is in, for the dots on the sessions' titles. A path is anything inside one;
 *  the main checkout and other repositories are left out. Reads only what's here: no fetch, so it's quick. */
function treeStates(cfg, paths) {
  const common = cwd => git(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd }).out;
  const repo = common(process.cwd());
  const baseRef = `${cfg.remote}/${cfg.base}`;
  const trees = [];
  const roots = new Map();
  for (const asked of paths) {
    let dir = asked;
    while (dir !== dirname(dir) && !(existsSync(dir) && statSync(dir).isDirectory())) dir = dirname(dir);
    const [root, gitDir, commonDir] = lines(git(['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir'], { cwd: dir }).out);
    // (a claimed worktree that was removed resolves to whatever holds its folder)
    if (!existsSync(asked)) { trees.push({ asked, path: asked, gone: true, dirty: false, ahead: 0, head: '' }); if (gitDir === commonDir) continue; }
    if (!root || commonDir !== repo || gitDir === commonDir) continue;
    if (!roots.has(root)) {
      const branch = git(['symbolic-ref', '-q', '--short', 'HEAD'], { cwd: root }).out;
      const status = git(['status', '--porcelain'], { cwd: root });
      if (!status.ok) continue;
      roots.set(root, {
        path: root,
        gone: false,
        dirty: status.out !== '',
        ahead: unlanded(baseRef, 'HEAD', branch || `worktree/${root.split(/[\\/]/).pop()}`, root).length,
        head: git(['rev-parse', 'HEAD'], { cwd: root }).out,
      });
    }
    trees.push({ asked, ...roots.get(root) });
  }
  return { repo, base: git(['rev-parse', baseRef]).out, trees };
}

// ---------------------------------------------------------------- the lock

/** Takes the remote lock, waiting for another train's. Returns the lock commit to release, or null when
 *  the remote won't take the ref (then the train runs unlocked, and still never forces the base). */
async function takeLock(top, remote) {
  const empty = must(git(['mktree'], { input: '' }), 'git mktree');
  const who = `${process.env.USER || process.env.USERNAME || 'someone'}@${hostname()} ${new Date().toISOString()}`;
  const mine = must(git(['commit-tree', empty, '-m', `land-train lock: ${who}`]), 'git commit-tree');
  const started = Date.now();
  let told = false;
  for (;;) {
    const took = git(['push', `--force-with-lease=${LOCK_REF}:`, remote, `${mine}:${LOCK_REF}`]);
    if (took.ok) return mine;
    const held = git(['ls-remote', remote, LOCK_REF]).out.split(/\s/)[0];
    if (!held) {
      say(`the remote won't take the lock ref (${lines(took.err).pop() || 'refused'}): running without it`);
      return null;
    }
    git(['fetch', remote, `+${LOCK_REF}:${LOCK_REF}`]);
    const [at, msg] = git(['log', '-1', '--format=%ct%x00%s', held]).out.split('\0');
    const ageMin = (Date.now() / 1000 - Number(at)) / 60;
    if (ageMin > STALE_LOCK_MIN) {
      say(`taking over a lock left ${Math.round(ageMin)} minutes ago (${msg || held})`);
      if (git(['push', `--force-with-lease=${LOCK_REF}:${held}`, remote, `${mine}:${LOCK_REF}`]).ok) return mine;
      continue;
    }
    if (!told) { say(`another landing holds the lock (${msg || held}): waiting for it`); told = true; }
    if (Date.now() - started > WAIT_LOCK_MIN * 60000) throw new Error(`gave up waiting ${WAIT_LOCK_MIN} minutes for the lock (${msg}); if no landing is running, run unlock`);
    await new Promise(r => setTimeout(r, 15000));
  }
}

function releaseLock(remote, mine) {
  if (!mine) return;
  const r = git(['push', `--force-with-lease=${LOCK_REF}:${mine}`, remote, `:${LOCK_REF}`]);
  if (!r.ok) say(`couldn't release the lock (${lines(r.err).pop()}); it goes stale in ${STALE_LOCK_MIN} minutes`);
}

// ---------------------------------------------------------------- stacking

/** Settles a conflict on a number both sides bumped (a cache VERSION) as the larger plus one. */
function settleBump(wt, file, rules) {
  const rule = rules.find(r => r.file === file);
  if (!rule) return false;
  const path = join(wt, file);
  const text = readFileSync(path, 'utf8');
  let all = true;
  const fixed = text.replace(/<<<<<<<[^\n]*\n[\s\S]*?\n>>>>>>>[^\n]*\n/g, hunk => {
    // (every line on both sides must be that one numbered line: anything else in the hunk is a real conflict)
    const body = hunk.split('\n').filter(l => l && !/^(<<<<<<<|=======|>>>>>>>|\|\|\|\|\|\|\|)/.test(l));
    const found = body.map(l => l.match(new RegExp(rule.pattern)));
    if (found.length < 2 || found.some(m => !m || Number.isNaN(Number(m[1])))) { all = false; return hunk; }
    const next = Math.max(...found.map(m => Number(m[1]))) + 1;
    say(`  ${file}: both sides bumped it, took ${next}`);
    const m = found[0];
    return body[0].replace(m[0], m[0].replace(m[1], String(next))) + '\n';
  });
  if (!all || fixed.includes('<<<<<<<')) return false;
  writeFileSync(path, fixed);
  return true;
}

/** git settings for every pick: rerere remembers how a conflict was settled and replays it the next time the
 *  same conflict comes up (a branch set aside today and tried again tomorrow), and zdiff3 shows the common
 *  ancestor in the markers, which is what the resolver needs to tell the two sides' intents apart. */
const PICK = ['-c', 'rerere.enabled=true', '-c', 'rerere.autoUpdate=true', '-c', 'merge.conflictStyle=zdiff3'];
const unmerged = wt => lines(git(['diff', '--name-only', '--diff-filter=U'], { cwd: wt }).out);
const MARKER = /^(<<<<<<< |\|\|\|\|\|\|\| |=======$|>>>>>>> )/m;

/** What the resolver is told: the commit being replayed, its own change to the conflicted files, and the rules. */
function brief(wt, c, b, files) {
  const msg = git(['show', '-s', '--format=%B', c], { cwd: wt }).out;
  const own = git(['show', '--format=', c, '--', ...files], { cwd: wt }).out.split('\n');
  const diff = own.length > 600 ? [...own.slice(0, 600), `... (${own.length - 600} more lines: git show ${c.slice(0, 9)})`] : own;
  return [
    'You are settling a git cherry-pick conflict in this checkout for an automated landing. Nobody is watching: do not ask questions.',
    '',
    `The commit being replayed (${c.slice(0, 9)}, from ${b.name}) onto the current HEAD:`,
    msg,
    '',
    `Conflicted files: ${files.join(', ')}. They hold zdiff3 conflict markers: "<<<<<<< HEAD" is what is already landed (keep it),`,
    '"||||||| " the common ancestor, ">>>>>>> " the commit being replayed.',
    '',
    'Rules:',
    '- Keep BOTH intents: everything HEAD already has, plus what this commit meant to change, rewritten to fit HEAD as it is now.',
    '- If HEAD already holds this commit\'s change (the same work landed another way), keep HEAD\'s version.',
    '- Edit only the conflicted files. Remove every conflict marker. Keep the file\'s own line endings and style.',
    '- Read the surrounding code (git log -p, git show) when a side\'s meaning is unclear; never invent new behavior.',
    '- Do not commit, stage, or run any other git command that changes state. When done, reply with one line per file saying how you settled it.',
    '- If a conflict cannot be settled safely, leave that file\'s markers in place and say why: the branch will be set aside for a person.',
    '',
    'The commit\'s own change to those files:',
    ...diff,
  ].join('\n');
}

/** Runs the resolver on one conflicted pick. True when every conflicted file came back clean and nothing else
 *  was touched; the caller stages and continues. */
async function settleConflict(wt, cfg, b, c, files) {
  if (!cfg.resolve) return false;
  const label = `${files.join(', ')} (${b.name})`;
  say(`  conflict in ${label}: asking ${cfg.resolve === 'claude' ? 'Claude' : 'the resolver'} to settle it`);
  emit('out', { text: `settling ${label}`, lines: 0 });
  const command = cfg.resolve === 'claude'
    ? ['claude', '-p', '--permission-mode', 'acceptEdits', '--output-format', 'text',
        '--allowedTools', 'Read', 'Edit', 'Write', 'Grep', 'Glob', '"Bash(git log:*)"', '"Bash(git show:*)"', '"Bash(git diff:*)"',
        ...(cfg.resolveModel ? ['--model', cfg.resolveModel] : [])].join(' ')
    : cfg.resolve;
  const answer = await new Promise(done => {
    let out = '';
    child = spawn(command, { cwd: wt, shell: true, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const timer = setTimeout(() => { say(`  the resolver ran past ${cfg.resolveMinutes} minutes: stopped`); child?.kill(); }, cfg.resolveMinutes * 60000);
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { out += d; });
    child.on('error', e => { clearTimeout(timer); child = null; done({ ok: false, out: String(e.message) }); });
    child.on('close', code => { clearTimeout(timer); child = null; done({ ok: code === 0, out }); });
    child.stdin.end(brief(wt, c, b, files));
  });
  for (const l of lines(answer.out).slice(-8)) say(`    ${l.slice(0, 200)}`);
  if (!answer.ok) return false;
  const left = files.filter(f => !existsSync(join(wt, f)) || MARKER.test(readFileSync(join(wt, f), 'utf8')));
  if (left.length) { say(`  markers left in ${left.join(', ')}: set aside`); return false; }
  const strays = lines(git(['diff', '--name-only'], { cwd: wt }).out).filter(f => !files.includes(f));
  if (strays.length) { say(`  the resolver also changed ${strays.join(', ')}: set aside`); return false; }
  return true;
}

/** Cherry-picks each branch's unlanded commits onto the scratch worktree, in order. A conflict goes to rerere
 *  first, then the bump rule, then the resolver; only what none of them settles sets the branch aside.
 *  `noResolve` names branches the resolver may not touch (their settling failed the check once already). */
async function stack(wt, cfg, picked, noResolve = new Set()) {
  const results = [];
  for (const b of picked) {
    const before = must(git(['rev-parse', 'HEAD'], { cwd: wt }), 'git rev-parse');
    const commits = unlanded('HEAD', b.ref, b.name, wt);
    if (!commits.length) { results.push({ ...b, status: 'empty', note: 'nothing left to land' }); emit('branch', { name: b.name, status: 'empty', note: 'nothing left to land' }); continue; }
    let trouble = null;
    const settled = new Set();
    for (const c of commits) {
      let r = git([...PICK, 'cherry-pick', '--allow-empty', c], { cwd: wt });
      if (r.ok) continue;
      if (/empty/i.test(r.err + r.out) && !unmerged(wt).length) {
        git(['cherry-pick', '--skip'], { cwd: wt });
        continue;
      }
      let conflicted = unmerged(wt);
      // (rerere's autoUpdate stages the files it settled from memory: what's still unmerged is what's left)
      const fromMemory = /Resolved '|Staged '/.test(r.err + r.out);
      if (conflicted.length && conflicted.every(f => settleBump(wt, f, cfg.bump))) { git(['add', ...conflicted], { cwd: wt }); conflicted = []; }
      let here = [];
      if (conflicted.length && !noResolve.has(b.name) && await settleConflict(wt, cfg, b, c, conflicted)) {
        git(['add', ...conflicted], { cwd: wt });
        here = conflicted;
        conflicted = [];
      }
      if (!conflicted.length) {
        r = git([...PICK, '-c', 'core.editor=true', 'cherry-pick', '--continue'], { cwd: wt });
        if (!r.ok && /empty/i.test(r.err + r.out)) { git(['cherry-pick', '--skip'], { cwd: wt }); continue; } // (the change was already there)
        if (r.ok) {
          if (fromMemory) say(`  ${c.slice(0, 9)}: conflict settled the way it was settled before (rerere)`);
          if (here.length) {
            // (say in the landed commit which files the train settled, so git log shows it was a machine's merge)
            here.forEach(f => settled.add(f));
            const msg = git(['log', '-1', '--format=%B'], { cwd: wt }).out;
            const who = cfg.resolve === 'claude' ? 'Claude' : 'the resolver';
            git(['commit', '--amend', '--allow-empty', '-F', '-'], { cwd: wt, input: `${msg}\n\nLand-train: conflicts in ${here.join(', ')} settled by ${who} while stacking\n` });
          }
          continue;
        }
      }
      git(['cherry-pick', '--abort'], { cwd: wt });
      const still = unmerged(wt);
      trouble = conflicted.length || still.length ? `conflicts in ${(conflicted.length ? conflicted : still).join(', ')}` : (lines(r.err).pop() || 'cherry-pick failed');
      break;
    }
    if (trouble) {
      git(['reset', '--hard', before], { cwd: wt });
      const how = noResolve.has(b.name) ? 'its settled version failed the check' : cfg.resolve ? 'the resolver could not settle it' : 'no resolver set';
      results.push({ ...b, status: 'skipped', note: trouble });
      emit('branch', { name: b.name, status: 'skipped', note: `${trouble}: ${how} (rebase it onto ${cfg.base} in its worktree, then land again)` });
    } else {
      const note = `${commits.length} commit(s)${settled.size ? `, conflicts in ${[...settled].join(', ')} settled` : ''}`;
      const tip = must(git(['rev-parse', 'HEAD'], { cwd: wt }), 'git rev-parse');
      results.push({ ...b, status: 'stacked', note, settled: [...settled], tip });
      emit('branch', { name: b.name, status: 'stacked', note });
    }
  }
  return results;
}

/** Removes scratch worktrees a crashed train left behind (only call with the lock held: then none is live). */
function sweepScratch(keep) {
  for (const l of lines(git(['worktree', 'list', '--porcelain']).out)) {
    if (!l.startsWith('worktree ')) continue;
    const p = l.slice(9);
    if (!isScratch(p) || resolve(p) === resolve(keep)) continue;
    git(['worktree', 'remove', '--force', p]);
    rmSync(p, { recursive: true, force: true });
    say(`removed a scratch worktree a stopped train left: ${p}`);
  }
  git(['worktree', 'prune']);
}

/** The child the train is waiting on (the guard or the check), killed if the train is stopped. */
let child = null;

/** Runs a project command in the scratch worktree: null when it passed, else the tail of what it printed. */
function runStep(label, command, wt) {
  say(`${label}: ${command}`);
  return new Promise(done => {
    let tail = '';
    child = spawn(command, { cwd: wt, shell: true, stdio: JSON_OUT ? ['ignore', 'pipe', 'pipe'] : 'inherit', windowsHide: true });
    // (the command's own output, passed on as it comes so a long check shows it is alive: its newest line, a few
    // times a second at most, and a count of the lines so far)
    let partial = '';
    let count = 0;
    let latest = '';
    let sent = 0;
    const keep = d => {
      tail = (tail + d).slice(-8000);
      if (!JSON_OUT) return;
      const got = (partial + d).split(/\r?\n|\r/);
      partial = got.pop() ?? '';
      // (colour codes and blank lines are noise in a one-line readout)
      const real = got.map(l => l.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim()).filter(Boolean);
      if (!real.length) return;
      count += real.length;
      latest = real[real.length - 1];
      if (Date.now() - sent > 250) { sent = Date.now(); emit('out', { text: latest.slice(0, 200), lines: count }); }
    };
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    child.on('error', e => { child = null; done(String(e.message)); });
    child.on('close', code => { child = null; done(code === 0 ? null : lines(tail).slice(-15).join('\n') || `exit ${code}`); });
  });
}

/** Runs the guard over the stack: null when it passes. When it objects, the guard runs again at each branch's place
 *  in the stack to find whose work it objects to: { name, bad, canAllow }, or { bad } when it's no one branch's (the
 *  guard fails on the base alone). Cleared branches are stacked last, so the others still face the whole guard. */
async function guardStack(wt, cfg, baseSha, landing) {
  const commandFor = l => (allowed.has(l.name) ? cfg.guardAllow : cfg.guard);
  const at = (sha, command) => {
    must(git(['checkout', '--force', '--quiet', '--detach', sha], { cwd: wt }), 'git checkout');
    return runStep('guard', command, wt);
  };
  const top = landing[landing.length - 1];
  const lastPlain = landing.filter(l => !allowed.has(l.name)).pop();
  let bad = lastPlain ? await at(lastPlain.tip, cfg.guard) : null;
  if (!bad && top !== lastPlain) bad = await at(top.tip, cfg.guardAllow);
  if (!bad) {
    must(git(['checkout', '--force', '--quiet', '--detach', top.tip], { cwd: wt }), 'git checkout');
    return null;
  }
  say('the guard objected: finding which branch it means');
  if (await at(baseSha, cfg.guard)) return { bad };
  for (const l of landing) {
    const why = await at(l.tip, commandFor(l));
    if (!why) continue;
    const canAllow = !!cfg.guardAllow && !allowed.has(l.name) && !(await at(l.tip, cfg.guardAllow));
    return { name: l.name, bad: why, canAllow };
  }
  return { bad };
}

// ---------------------------------------------------------------- go

async function go(top, cfg) {
  if (!names.length) return fail('name at least one branch to land (list shows them)');
  const { remote, base } = cfg;
  if (allowed.size && cfg.guard && !cfg.guardAllow) return fail('--allow needs "guardAllow" in .claude/land.json: the guard command that lets a cleared branch past');
  plan(cfg);
  step('find');
  const { branches } = await candidates(top, cfg);
  const byName = new Map(branches.map(b => [b.name, b]));
  const picked = [];
  for (const n of names) {
    const b = byName.get(n);
    if (b) picked.push(b);
    else emit('branch', { name: n, status: 'empty', note: 'no unlanded work under that name' });
  }
  if (!picked.length) return fail('none of those branches has work to land');
  // (cleared branches go on top, so the guard can judge the others without them)
  picked.sort((a, b) => Number(allowed.has(a.name)) - Number(allowed.has(b.name)));

  const mainCheckout = lines(git(['worktree', 'list', '--porcelain']).out)[0].slice(9);
  const wt = mkdtempSync(join(tmpdir(), 'land-train-'));
  rmSync(wt, { recursive: true, force: true }); // (git worktree add makes it)
  let lock = null;
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (existsSync(wt)) git(['worktree', 'remove', '--force', wt]);
    rmSync(wt, { recursive: true, force: true });
    git(['worktree', 'prune']);
    releaseLock(remote, lock);
  };
  // (stopped mid-way, from the pane or Ctrl+C: put the lock back rather than leave it to go stale)
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(sig, () => { child?.kill(); say('stopped: nothing landed'); cleanup(); process.exit(130); });
  try {
    if (!DRY) { step('lock'); lock = await takeLock(top, remote); sweepScratch(wt); }
    /** Branches whose settled conflicts failed the check: tried again without the resolver (so set aside). */
    const noResolve = new Set();
    /** Branches the guard objected to, set aside while the rest land. */
    const blocked = [];
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      step('stack');
      must(git(['fetch', remote, base]), 'git fetch');
      const baseSha = must(git(['rev-parse', `${remote}/${base}`]), 'git rev-parse');
      if (existsSync(wt)) { git(['worktree', 'remove', '--force', wt]); rmSync(wt, { recursive: true, force: true }); }
      must(git(['worktree', 'add', '--detach', wt, baseSha]), 'git worktree add');
      for (const l of cfg.link) {
        const from = join(mainCheckout, l);
        if (existsSync(from) && !existsSync(join(wt, l))) symlinkSync(from, join(wt, l), process.platform === 'win32' ? 'junction' : 'dir');
      }
      say(`stacking onto ${remote}/${base} (${baseSha.slice(0, 8)})${attempt > 1 ? `, attempt ${attempt}` : ''}`);
      const results = await stack(wt, cfg, picked.filter(b => !blocked.some(x => x.name === b.name)), noResolve);
      const landing = results.filter(r => r.status === 'stacked');
      const skipped = [...results.filter(r => r.status === 'skipped'), ...blocked.map(b => ({ name: b.name, note: 'the guard objected to it' }))];
      if (!landing.length) return fail(blocked.length ? `nothing landed: the guard objected to ${blocked.map(b => b.name).join(', ')}` : 'nothing could be stacked', { landed: [], blocked, skipped: skipped.map(s => ({ name: s.name, note: s.note })) });
      const count = git(['rev-list', '--count', `${baseSha}..HEAD`], { cwd: wt }).out;

      if (DRY) {
        emit('done', { ok: true, dry: true, text: `dry run: ${landing.length} branch(es), ${count} commit(s) would land; nothing was pushed`, landed: landing.map(l => l.name), skipped: skipped.map(s => ({ name: s.name, note: s.note })) });
        return;
      }

      if (cfg.guard) {
        step('guard');
        const hit = await guardStack(wt, cfg, baseSha, landing);
        if (hit?.name) {
          // (one branch's trouble isn't the others': set it aside, say why, and stack the rest again)
          blocked.push({ name: hit.name, note: hit.bad, canAllow: hit.canAllow });
          emit('branch', { name: hit.name, status: 'skipped', note: `set aside, the guard objected:\n${hit.bad}` });
          attempt--; // (the base didn't move: this isn't one of the tries)
          continue;
        }
        if (hit) return fail(`the guard stopped the train, and not over any one branch:\n${hit.bad}`, { landed: [], skipped: skipped.map(s => ({ name: s.name, note: s.note })) });
      }
      step('check');
      const files = lines(git(['diff', '--name-only', `${baseSha}..HEAD`], { cwd: wt }).out);
      if (!cfg.check) say('no check set in .claude/land.json: pushing unchecked');
      else if (files.length && files.every(f => matchesAny(f, cfg.skipCheckFor) || matchesAny(f.split('/').pop(), cfg.skipCheckFor))) say('only files the check skips are landing: no check to run');
      else {
        const bad = await runStep('check', cfg.check, wt);
        // (a machine-settled conflict is the likeliest thing to break the check: stack again without those
        // branches' settling, so the rest still land, rather than failing the whole train)
        const settledHere = landing.filter(l => l.settled?.length && !noResolve.has(l.name));
        if (bad && settledHere.length && landing.length > settledHere.length) {
          say(`the check failed with conflicts the train settled in ${settledHere.map(l => l.name).join(', ')}: stacking again without them\n${bad}`);
          settledHere.forEach(l => noResolve.add(l.name));
          continue;
        }
        if (bad) return fail(`the check failed on the stacked result, so nothing landed. Land fewer branches to find which one breaks it:\n${bad}`, { landed: [], blocked, skipped: skipped.map(s => ({ name: s.name, note: s.note })) });
      }

      step('push');
      const push = git(['push', remote, `HEAD:refs/heads/${base}`], { cwd: wt });
      if (push.ok) {
        const marks = landing.map(l => `+${must(git(['rev-parse', l.ref]), 'git rev-parse')}:${LANDED}${l.name}`);
        const marked = git(['push', remote, ...marks]);
        // (here too, so a landed branch reads as landed before the next fetch)
        for (const l of landing) git(['update-ref', `${LANDED}${l.name}`, l.ref]);
        if (!marked.ok) say(`landed, but couldn't mark the branches as landed (${lines(marked.err).pop()}): they may be offered again`);
        emit('done', {
          ok: true,
          text: `landed ${landing.length} branch(es), ${count} commit(s), on ${base}: ${landing.map(l => l.name).join(', ')}${skipped.length ? `\nset aside: ${skipped.map(s => `${s.name} (${s.note})`).join('; ')}` : ''}`,
          landed: landing.map(l => l.name),
          blocked,
          skipped: skipped.map(s => ({ name: s.name, note: s.note })),
        });
        return;
      }
      if (!/fetch first|non-fast-forward|rejected|stale info/i.test(push.err)) return fail(`push to ${base} failed:\n${push.err}`);
      say(`${base} moved while checking (a landing outside the train): stacking again`);
    }
    fail(`${base} kept moving ${ATTEMPTS} times over: try again in a moment`);
  } finally {
    cleanup();
  }
}

// ---------------------------------------------------------------- main

async function main() {
  const topR = git(['rev-parse', '--show-toplevel']);
  if (!topR.ok) return fail('not inside a git repository');
  const top = resolve(topR.out);
  const cfg = settings(top);
  switch (cmd) {
    case 'list': {
      const { base, branches, notReady } = await candidates(top, cfg);
      if (JSON_OUT) emit('list', { base, branches, notReady });
      else if (!branches.length) console.log(`nothing waiting: every branch is on ${base}`);
      else for (const b of branches) console.log(`${b.name}  (${b.count} commit(s)${b.worktree ? ', worktree' : ''})  ${b.subject}${b.note ? `\n    note: ${b.note}` : ''}`);
      if (!JSON_OUT) for (const n of notReady) console.log(`not ready: ${n.name}  (${n.note})`);
      return;
    }
    case 'go': return go(top, cfg);
    case 'state': return emit('state', treeStates(cfg, names));
    case 'unlock': {
      const r = git(['push', cfg.remote, `:${LOCK_REF}`]);
      say(r.ok ? 'lock cleared' : `no lock cleared: ${lines(r.err).pop()}`);
      return;
    }
    default:
      console.error('usage: land-train list [--json] | go <branch>... [--allow=<branch>] [--dry] [--json] | state --json <path>... | unlock');
      process.exitCode = 2;
  }
}

main().catch(e => fail(String(e?.message ?? e)));
