import { expect, test } from 'claude-code/testing'

import { dotted, isCommit, least, pathsIn } from '../hooks/titles'

test('the dot replaces the one before it and leaves the words alone', () => {
  expect(dotted('Lighter iPhone edition', 'editing')).toBe('🟡 Lighter iPhone edition')
  expect(dotted('🟠 Lighter iPhone edition', 'landed')).toBe('🟢 Lighter iPhone edition')
  expect(least(['landed', 'editing', 'committed'])).toBe('editing')
  expect(least([])).toBeUndefined()
})

test('commits and the paths they name are read from a command', () => {
  expect(isCommit('git -C /c/dev/x commit -m "a"')).toBe(true)
  expect(isCommit('git log; echo commit')).toBe(false)
  expect(pathsIn('cd /c/dev/x && git commit')).toContain('C:/dev/x')
})

type Tree = { asked: string; path: string; gone: boolean; dirty: boolean; ahead: number; head: string }

test('a session goes yellow, orange, green, and another session marks it landed', async ($, on) => {
  const titles: Record<string, string> = { me: 'Transfers', other: '🟠 Logos' }
  const store = new Map<string, unknown>([
    ['tree:c:/w/logos', { path: 'C:/w/logos', session: 'other', head: 'o0', worked: true, committed: true }],
    ['base:C:/r/.git', 'm0'],
  ])
  let base = 'm0'
  let mine = { dirty: true, ahead: 0, head: 'a0' }
  let logosAhead = 1
  on('session.cwd', () => ({ value: 'C:/r' }))
  on('store.keys', () => ({ value: [...store.keys()] }) as never)
  on('store.get', (_, e) => ({ value: store.get((e as unknown as { key: string }).key) }) as never)
  on('store.set', (_, e) => { const x = e as unknown as { key: string; value: unknown }; store.set(x.key, x.value); return { value: undefined } as never })
  on('store.delete', (_, e) => { store.delete((e as unknown as { key: string }).key); return { value: undefined } as never })
  on('process.run', (_, e) => {
    const argv = (e as unknown as { argv: string[] }).argv
    const trees: Tree[] = argv.slice(4).map(p => p.startsWith('C:/w/logos')
      ? { asked: p, path: 'C:/w/logos', gone: false, dirty: false, ahead: logosAhead, head: 'o0' }
      : { asked: p, path: 'C:/w/mine', gone: false, ...mine })
    return { value: { exitCode: 0, stdout: JSON.stringify({ type: 'state', repo: 'C:/r/.git', base, trees }) + '\n', stderr: '' } } as never
  })
  on('mcp.call', (_, e) => {
    const id = e.args.session_id === 'self' ? 'me' : String(e.args.session_id)
    if (e.tool === 'set_session_title') titles[id] = String(e.args.title)
    return { value: { isError: false, content: [{ type: 'text', text: JSON.stringify({ sessionId: id, title: titles[id], isArchived: false }) }] } } as never
  })
  on('tool.call', () => ({ text: '', result: {} }) as never)
  on('turn.complete', () => ({ text: '' }))
  const turn = async () => {
    await $.turn.complete({ answer: '', text: '', reason: 'answer' } as never)
    for (let i = 0; i < 500; i++) await Promise.resolve()
  }

  await turn()
  expect(titles.me).toBe('Transfers')
  await $.tool.call({ tool: 'Edit', file_path: 'C:/w/mine/a.ts', old_string: 'a', new_string: 'b' } as never)
  await turn()
  expect(titles.me).toBe('🟡 Transfers')
  mine = { dirty: false, ahead: 1, head: 'a1' }
  await turn()
  expect(titles.me).toBe('🟠 Transfers')
  expect(titles.other).toBe('🟠 Logos')
  mine = { dirty: false, ahead: 0, head: 'a1' }
  logosAhead = 0
  base = 'm1'
  await turn()
  expect(titles.me).toBe('🟢 Transfers')
  expect(titles.other).toBe('🟢 Logos')
})
