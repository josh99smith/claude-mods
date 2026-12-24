import { atom, read, update } from 'claude-code'
import type { Child, EngineInterface, Register } from 'claude-code'

import type { Blocked, Branch, Line, View } from '../types'
import { isCommit, mark, pathsIn, touch } from './titles'

// The panel over bin/land-train.mjs, which does the git work. The panel lists the branches with work the
// base doesn't have, lets the person tick the ones to land, asks once more (landing deploys), then runs the
// train and shows its progress. The script speaks JSON lines with --json; everything it decides is its own.

const PANE = 'land-train'
const TITLE = 'Land train'
const IDLE: View = { phase: 'idle', base: '', branches: [], notReady: [], picked: [], blocked: [], allow: [], open: [], log: [], dry: false, ok: false, error: '', steps: [], step: 0, stepAt: 0, startedAt: 0, now: 0, out: '', outLines: 0 }
// (change the tag when View's fields change: it declines what an earlier version stored)
const view = atom({ plugin: 'land-train', key: 'view' } as const, IDLE, { shape: 'view-5' })

/** The train running now, so Stop can signal it (module state: a reload ends the child anyway). */
let running: Child | null = null

const script = ($: EngineInterface) => `${$.plugin.root}/bin/land-train.mjs`
const set = ($: EngineInterface, fn: (v: View) => View) => update($, view, fn)

/** m:ss */
function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

function ago(sec: number): string {
  const m = Math.max(0, Math.round((Date.now() / 1000 - sec) / 60))
  if (m < 60) return `${m}m ago`
  const h = Math.round(m / 60)
  return h < 48 ? `${h}h ago` : `${Math.round(h / 24)}d ago`
}

async function refresh($: EngineInterface) {
  await set($, v => ({ ...v, phase: 'loading', error: '' }))
  const cwd = await $.session.cwd()
  let r
  try {
    r = await $.process.run(['node', script($), 'list', '--json'], { cwd, timeoutMs: 600_000 })
  } catch (err) {
    await set($, v => ({ ...v, phase: 'idle', error: `couldn't run node: ${String(err)}` }))
    return
  }
  // (the list is the one JSON line that says so; anything else a git hook or the shell printed is passed over)
  const last = r.stdout.split(/\r?\n/).reverse().find(l => l.trim().startsWith('{"type":"list"')) ?? r.stdout.trim().split(/\r?\n/).pop() ?? ''
  try {
    const got = JSON.parse(last) as { type: string; base?: string; branches?: Branch[]; notReady?: View['notReady']; text?: string }
    if (got.type !== 'list') throw new Error(got.text ?? 'no list')
    const branches = got.branches ?? []
    await set($, v => ({
      ...v,
      phase: 'idle',
      base: got.base ?? '',
      branches,
      notReady: got.notReady ?? [],
      // (keep what was ticked, where it's still waiting)
      picked: v.picked.filter(p => branches.some(b => b.name === p)),
      open: v.open.filter(p => branches.some(b => b.name === p)),
      error: '',
    }))
  } catch (err) {
    const why = r.stderr.trim().split('\n').pop() || String(err)
    await set($, v => ({ ...v, phase: 'idle', error: `couldn't list the branches: ${why}` }))
  }
}

async function launch($: EngineInterface, dry: boolean) {
  const v = await read($, view)
  if (!v.picked.length || running) return
  // (in the list's order, newest first, as the person saw them)
  const names = v.branches.map(b => b.name).filter(n => v.picked.includes(n))
  const t0 = Date.now()
  await set($, x => ({
    ...x, phase: 'running', blocked: [], dry, ok: false, error: '', log: [],
    steps: [], step: 0, stepAt: t0, startedAt: t0, now: t0, out: '', outLines: 0,
  }))
  // (a tick a second, so the timers move and the status line says the train is alive even while the check is quiet)
  const tick = $.clock.every(1000, () => {
    void set($, x => ({ ...x, now: Date.now() })).then(async () => {
      const v = await read($, view)
      const label = v.steps[v.step - 1] ?? 'Starting'
      $.ui.status(`Land train ${v.step}/${v.steps.length || '?'}: ${label} · ${clock(v.now - v.startedAt)}`)
    })
  })
  const cwd = await $.session.cwd()
  const argv = ['node', script($), 'go', ...names, '--json', ...v.allow.map(n => `--allow=${n}`), ...(dry ? ['--dry'] : [])]
  let token: Child
  try {
    token = (await $.process.open({ argv, cwd })).token
  } catch (err) {
    await set($, x => ({ ...x, phase: 'done', ok: false, error: `couldn't start the train: ${String(err)}` }))
    return
  }
  running = token
  let buf = ''
  let ended = false
  const take = async (raw: string) => {
    let line: Line
    try {
      const e = JSON.parse(raw) as {
        type: string; text?: string; name?: string; status?: string; note?: string; ok?: boolean
        blocked?: Blocked[]
        n?: number; steps?: string[]; lines?: number
      }
      if (e.type === 'step') {
        await set($, x => ({ ...x, step: e.n ?? x.step, steps: e.steps ?? x.steps, stepAt: Date.now(), out: '', outLines: 0 }))
        return
      }
      if (e.type === 'out') {
        await set($, x => ({ ...x, out: e.text ?? '', outLines: e.lines ?? x.outLines }))
        return
      }
      if (e.type === 'branch') line = { kind: 'branch', status: e.status, text: `${e.name}${e.note ? `: ${e.note}` : ''}` }
      else if (e.type === 'done') {
        ended = true
        line = { kind: 'done', text: e.text ?? '' }
        await set($, x => ({ ...x, ok: !!e.ok, blocked: e.blocked ?? [] }))
      } else line = { kind: 'say', text: e.text ?? '' }
    } catch {
      line = { kind: 'say', text: raw }
    }
    await set($, x => ({ ...x, log: [...x.log, line].slice(-200) }))
  }
  try {
    for (;;) {
      const piece = await $.process.read({ token })
      if ('exit' in piece) break
      if (!('text' in piece) || piece.stream !== 'stdout') continue
      buf += piece.text
      let nl: number
      while ((nl = buf.indexOf('\n')) >= 0) {
        const raw = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (raw) await take(raw)
      }
    }
  } catch {
    // (the token ended: the child was stopped or the stream failed; the log says how far it got)
  }
  running = null
  tick.cancel()
  $.ui.status(undefined)
  if (buf.trim()) await take(buf.trim())
  await set($, x => ({ ...x, phase: 'done', allow: [], error: ended ? x.error : x.error || 'the train stopped before it finished: nothing landed after the last line above' }))
  if (!dry) void mark($)
  if (!dry) await refresh($).then(() => set($, x => ({ ...x, phase: 'done' })))
  const after = await read($, view)
  if (!dry) $.ui.toast(after.ok ? 'Land train: landed' : 'Land train: stopped, see the panel')
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'land-train',
      description: 'Pick sessions\' branches and land them on main together (one check, one push)',
    })
    return next(e)
  })

  // (the dots on the sessions' titles: where this session worked, then its state as the turn ends)
  on('tool.call', async ($, e, next) => {
    const r = await next(e)
    if (e.tool === 'Edit' || e.tool === 'Write') touch(e.file_path)
    else if ((e.tool === 'Bash' || e.tool === 'PowerShell') && isCommit(e.command)) {
      touch(await $.session.cwd(), ...pathsIn(e.command))
      void mark($)
    }
    return r
  })
  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    if (!e.agentId) void mark($)
    return r
  })

  on('command.run', { command: 'land-train' }, async $ => {
    await $.ui.open({ id: PANE, title: TITLE })
    const v = await read($, view)
    if (v.phase !== 'running') await refresh($)
    return { text: 'Land train panel opened.', isTextDisplayOnly: true }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Progress } = $.ui.resolve(e)
    const v = await read($, view)
    const busy = v.phase === 'running' || v.phase === 'loading'
    const toggle = (name: string) => () =>
      set($, x => ({ ...x, picked: x.picked.includes(name) ? x.picked.filter(p => p !== name) : [...x.picked, name] }))
    const n = v.picked.length
    // (clearing a branch past the guard asks first like any landing, and takes that branch alone)
    const clear = (name: string) => () => set($, x => ({ ...x, phase: 'confirm', picked: [name], allow: [name] }))
    const show = (name: string) => () =>
      set($, x => ({ ...x, open: x.open.includes(name) ? x.open.filter(p => p !== name) : [...x.open, name] }))

    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="row" gap={1}>
          <Text bold>Waiting to land on {v.base || 'main'}</Text>
          <Box flexGrow={1} />
          <Button key="refresh" dimColor onPress={() => refresh($)}>
            {v.phase === 'loading' ? 'Looking…' : 'Refresh'}
          </Button>
        </Box>

        {v.error !== '' && <Text color="error">{v.error}</Text>}

        {v.phase === 'loading' && <Text dimColor>Fetching and comparing every branch with {v.base || 'main'}: up to a minute on a big repo.</Text>}

        {v.phase !== 'running' && v.phase !== 'confirm' && (
          <Box flexDirection="column">
            {v.branches.length === 0 && v.phase !== 'loading' && <Text dimColor>Nothing waiting: every branch is on {v.base || 'main'}.</Text>}
            {v.branches.map(b => (
              <Box key={`row:${b.name}`} flexDirection="column">
                <Box flexDirection="row" gap={1}>
                  <Button key={`b:${b.name}`} plain onPress={toggle(b.name)}>
                    <Box flexDirection="column">
                      <Text>
                        {v.picked.includes(b.name) ? '☑' : '☐'} <Text bold>{b.name}</Text>
                        <Text dimColor>  {b.count} commit{b.count === 1 ? '' : 's'} · {b.fileCount} file{b.fileCount === 1 ? '' : 's'} (+{b.added} −{b.removed}) · {ago(b.time)}{b.worktree ? ' · worktree' : ''}</Text>
                      </Text>
                      <Text dimColor>   {b.subject}</Text>
                    </Box>
                  </Button>
                  <Box flexGrow={1} />
                  <Button key={`d:${b.name}`} dimColor onPress={show(b.name)}>
                    {v.open.includes(b.name) ? 'Hide' : 'Details'}
                  </Button>
                </Box>
                {b.note !== '' && <Text color="warning">   ⚠ {b.note}</Text>}
                {v.open.includes(b.name) && (
                  <Box flexDirection="column" paddingLeft={3}>
                    <Text bold>Commits</Text>
                    {b.commits.map(c => (
                      <Text>
                        • {c.subject} <Text dimColor>{c.sha} · {c.author} · {ago(c.time)}</Text>
                      </Text>
                    ))}
                    {b.count > b.commits.length && <Text dimColor>  … and {b.count - b.commits.length} older</Text>}
                    <Text bold>Files</Text>
                    <Box mono flexDirection="column">
                      {b.files.map(f => (
                        <Text>
                          <Text color="success">{`+${f.add}`.padStart(6)}</Text> <Text color="error">{`−${f.del}`.padEnd(6)}</Text> {f.path}
                        </Text>
                      ))}
                    </Box>
                    {b.fileCount > b.files.length && <Text dimColor>  … and {b.fileCount - b.files.length} more files</Text>}
                    {(b.untracked?.length ?? 0) > 0 && <Text dimColor>New files in its worktree, not in git: {b.untracked?.join(', ')}</Text>}
                  </Box>
                )}
              </Box>
            ))}
            {v.notReady.length > 0 && (
              <Box flexDirection="column" paddingTop={1}>
                <Text bold>Not ready ({v.notReady.length})</Text>
                {v.notReady.map(w => (
                  <Text dimColor>
                    · {w.name}: {w.note}
                  </Text>
                ))}
              </Box>
            )}
          </Box>
        )}

        {v.phase === 'confirm' && (
          <Box flexDirection="column" gap={1}>
            <Text bold>Land these {n} on {v.base || 'main'}? This goes live.</Text>
            <Box flexDirection="column">
              {v.branches.filter(b => v.picked.includes(b.name)).map(b => (
                <Text>• {b.name} <Text dimColor>({b.subject})</Text></Text>
              ))}
            </Box>
            {v.blocked.filter(b => v.allow.includes(b.name)).map(b => (
              <Box flexDirection="column">
                <Text color="warning">The guard objected to {b.name}. Land it only if you mean this:</Text>
                <Text dimColor>{b.note}</Text>
              </Box>
            ))}
            <Box flexDirection="row" gap={1}>
              <Box flexGrow={1} />
              <Button key="cancel" onPress={() => set($, x => ({ ...x, phase: 'idle', allow: [] }))}>Cancel</Button>
              <Button key="yes" variant="primary" onPress={() => launch($, false)}>Yes, land {n}</Button>
            </Box>
          </Box>
        )}

        {v.phase === 'running' && (
          <Box flexDirection="column" gap={1}>
            <Text bold>
              {v.dry ? 'Dry run' : 'Landing'} {v.picked.length} branch{v.picked.length === 1 ? '' : 'es'} · {clock(v.now - v.startedAt)}
            </Text>
            <Progress
              label={v.steps[v.step - 1] ?? 'Starting'}
              value={v.steps.length ? v.step - 1 : undefined}
              max={v.steps.length || undefined}
              valueText={v.steps.length ? `Step ${v.step} of ${v.steps.length}` : 'Starting'}
            />
            <Box flexDirection="column">
              {v.steps.length === 0 && <Text>▶ Starting…</Text>}
              {v.steps.map((label, i) =>
                i + 1 < v.step ? (
                  <Text color="success">✓ {label}</Text>
                ) : i + 1 === v.step ? (
                  <Text bold>▶ {label} <Text dimColor>{clock(v.now - v.stepAt)}</Text></Text>
                ) : (
                  <Text dimColor>· {label}</Text>
                ),
              )}
            </Box>
            {v.out !== '' && (
              <Box flexDirection="column">
                <Text dimColor>Output so far: {v.outLines} line{v.outLines === 1 ? '' : 's'}</Text>
                <Box mono><Text dimColor>{v.out.length > 110 ? v.out.slice(0, 110) + '…' : v.out}</Text></Box>
              </Box>
            )}
          </Box>
        )}

        {(v.phase === 'running' || v.phase === 'done') && v.log.length > 0 && (
          <Box flexDirection="column">
            <Text bold>{v.phase === 'running' ? 'Log' : v.dry ? 'Dry run' : v.ok ? `Landed in ${clock(v.now - v.startedAt)}` : 'Stopped'}</Text>
            {v.log.map(l =>
              l.kind === 'branch' ? (
                <Text color={l.status === 'skipped' ? 'warning' : l.status === 'stacked' ? 'success' : undefined}>
                  {l.status === 'skipped' ? '✗' : l.status === 'stacked' ? '✓' : '·'} {l.text}
                </Text>
              ) : l.kind === 'done' ? (
                <Text bold color={v.ok ? 'success' : 'error'}>{l.text}</Text>
              ) : (
                <Text dimColor>{l.text}</Text>
              ),
            )}
          </Box>
        )}

        {v.phase === 'done' && v.blocked.filter(b => b.canAllow && v.branches.some(x => x.name === b.name)).map(b => (
          <Box key={`blocked:${b.name}`} flexDirection="row" gap={1}>
            <Text color="warning">{b.name} was set aside by the guard</Text>
            <Box flexGrow={1} />
            <Button key={`allow:${b.name}`} onPress={clear(b.name)}>It's meant: land it</Button>
          </Box>
        ))}

        <Box flexDirection="row" gap={1}>
          <Box flexGrow={1} />
          {v.phase === 'running' && (
            <Button key="stop" onPress={async () => { if (running) await $.process.signal({ token: running, signal: 'SIGTERM' }) }}>
              Stop
            </Button>
          )}
          {v.phase === 'done' && (
            <Button key="back" onPress={() => set($, x => ({ ...x, phase: 'idle', log: [] }))}>Back to the list</Button>
          )}
          {!busy && v.phase !== 'confirm' && v.phase !== 'done' && n > 0 && (
            <Button key="dry" dimColor onPress={() => launch($, true)}>Dry run</Button>
          )}
          {!busy && v.phase !== 'confirm' && v.phase !== 'done' && (
            <Button key="land" variant="primary" onPress={() => n && set($, x => ({ ...x, phase: 'confirm', allow: [] }))}>
              {n ? `Land ${n} selected` : 'Tick branches to land'}
            </Button>
          )}
        </Box>
      </Box>
    )
  })
}
