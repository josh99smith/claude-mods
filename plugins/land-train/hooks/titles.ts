import type { EngineInterface } from 'claude-code'

// The colored dot on each session's title in the Claude app: 🟡 changes not committed, 🟠 committed and waiting
// to land, 🟢 landed. A session claims a worktree by editing or committing in it (many sessions run in the main
// checkout and work in a worktree by its path, so the session's own folder doesn't say). Each session marks its
// own worktrees as its turn ends, and the first one to see the base move marks everyone's, so a landing shows
// however it was made: the panel, the script, or a project's own land command.

const SERVER = 'ccd_session_mgmt'
const DOT = { editing: '🟡', committed: '🟠', landed: '🟢' } as const
type State = keyof typeof DOT

/** A worktree a session works in, kept in the plugin's store, which every session shares. */
type Claim = {
  path: string
  session: string
  /** Its commit when it was first seen with work, to tell landed work from edits thrown away. */
  head: string
  /** It has been seen with work of its own (a fresh worktree has none, and gets no dot). */
  worked: boolean
  committed: boolean
}
/** What `land-train.mjs state` says of a worktree. */
type Tree = { asked: string; path: string; gone: boolean; dirty: boolean; ahead: number; head: string }

const touched = new Set<string>()
let self: string | undefined
/** The app's session tools aren't here (a terminal, a cloud container): nothing to rename. */
let off = false
let queue: Promise<void> = Promise.resolve()

const keyOf = (path: string) => `tree:${path.toLowerCase()}`

/** The title with the dot for its state in place of any it had. */
export function dotted(title: string, state: State): string {
  return `${DOT[state]} ${title.replace(/^(?:(?:🟡|🟠|🟢)\s*)+/u, '')}`
}

/** One dot for all of a session's worktrees: the least finished one's. */
export function least(states: State[]): State | undefined {
  return (['editing', 'committed', 'landed'] as const).find(s => states.includes(s))
}

function stateOf(t: Tree, c: Claim): State | undefined {
  if (t.dirty) return 'editing'
  if (t.ahead > 0) return 'committed'
  return c.committed || (c.worked && t.head !== c.head) ? 'landed' : undefined
}

/** The absolute paths a shell command names, `/c/x` spelled `C:/x`. */
export function pathsIn(command: string): string[] {
  const found = command.match(/(?:[A-Za-z]:[\\/]|\/)[^\s"'`;|&<>()]+/g) ?? []
  return found.map(p => p.replace(/^\/([a-zA-Z])\//, (_, d) => `${d.toUpperCase()}:/`))
}

export const isCommit = (command: string) => /\bgit\b[^|;&\n]*\scommit\b/.test(command)

/** Notes where a tool call worked, for the next `mark`. */
export function touch(...paths: string[]): void {
  for (const p of paths) touched.add(p)
}

async function session($: EngineInterface, id: string): Promise<{ sessionId: string; title: string; isArchived?: boolean } | undefined> {
  const r = await $.mcp.call(SERVER, 'get_session', { session_id: id })
  if (r.isError) return undefined
  const text = r.content.map(b => ('text' in b ? String(b.text) : '')).join('')
  try { return JSON.parse(text) } catch { return undefined }
}

async function look($: EngineInterface, paths: string[]): Promise<{ repo: string; base: string; trees: Tree[] } | undefined> {
  const r = await $.process.run(['node', `${$.plugin.root}/bin/land-train.mjs`, 'state', '--json', ...paths], { cwd: await $.session.cwd(), timeoutMs: 120_000 })
  const line = r.stdout.split(/\r?\n/).find(l => l.startsWith('{"type":"state"'))
  return line ? JSON.parse(line) : undefined
}

/** Brings the dots up to date: this session's, or everyone's when the base moved. One at a time, and never in
 *  the way of the turn: a failure leaves the titles as they were. */
export function mark($: EngineInterface): Promise<void> {
  queue = queue.then(() => run($)).catch(() => {})
  return queue
}

async function run($: EngineInterface): Promise<void> {
  if (off) return
  if (!self) {
    try { self = (await session($, 'self'))?.sessionId } catch { off = true }
    if (!self) return
  }
  const fresh = [...touched]
  touched.clear()
  const claims = new Map<string, Claim>()
  for (const k of await $.store.keys()) {
    if (k.startsWith('tree:')) claims.set(k, (await $.store.get(k)) as Claim)
  }
  const seen = await look($, [...new Set([...fresh, ...[...claims.values()].map(c => c.path)])])
  if (!seen) return

  // The first session to a worktree keeps it (another may tidy up in it) until that session is archived.
  for (const t of seen.trees) {
    const k = keyOf(t.path)
    if (t.gone || !fresh.includes(t.asked)) continue
    const held = claims.get(k)
    if (held && held.session !== self && (await session($, held.session))?.isArchived === false) continue
    if (held?.session === self) continue
    const claim = { path: t.path, session: self, head: t.head, worked: false, committed: false }
    claims.set(k, claim)
    await $.store.set(k, claim)
  }

  const moved = (await $.store.get(`base:${seen.repo}`)) !== seen.base
  if (moved) await $.store.set(`base:${seen.repo}`, seen.base)

  const bySession = new Map<string, State[]>()
  const done = new Set<string>()
  for (const t of seen.trees) {
    const k = keyOf(t.path)
    const c = claims.get(k)
    if (!c || done.has(k) || (!moved && c.session !== self)) continue
    done.add(k)
    if (t.gone) { await $.store.delete(k); continue }
    const state = stateOf(t, c)
    if (!state) continue
    if (state !== 'landed' && (!c.worked || (state === 'committed' && !c.committed))) {
      await $.store.set(k, { ...c, head: c.worked ? c.head : t.head, worked: true, committed: c.committed || state === 'committed' })
    }
    bySession.set(c.session, [...(bySession.get(c.session) ?? []), state])
  }

  for (const [id, states] of bySession) {
    const state = least(states)
    const s = await session($, id)
    if (s?.isArchived) for (const [k, c] of claims) if (c.session === id) await $.store.delete(k)
    if (!state || !s || s.isArchived) continue
    const title = dotted(s.title, state)
    // (the app asks the person before it replaces a title they typed: once for each new title, not every turn)
    if (title === s.title || (await $.store.get(`asked:${id}`)) === title) continue
    await $.store.set(`asked:${id}`, title)
    // (not waited for: the call stands open while the person decides)
    void $.mcp.call(SERVER, 'set_session_title', { session_id: id, title }).catch(() => {})
  }
}
