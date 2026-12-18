import { expect, test } from 'claude-code/testing'

const PANE = {
  plugin: 'land-train',
  component: 'Pane',
  requestId: 'land-train',
  props: {
    title: 'Land train',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const

const LIST = {
  type: 'list',
  base: 'origin/main',
  branches: [
    { name: 'claude/a', ref: 'refs/heads/claude/a', count: 2, subject: 'The ball sits in the hands', time: 0, worktree: '/w/a', dirty: false, note: '', commits: [{ sha: 'abc1234', time: 0, author: 'Claude', subject: 'The ball sits in the hands' }], files: [{ path: 'src/model.ts', add: 12, del: 3 }], fileCount: 1, added: 12, removed: 3 },
    { name: 'claude/b', ref: 'refs/remotes/origin/claude/b', count: 1, subject: 'Docs', time: 0, worktree: null, dirty: false, note: '', commits: [{ sha: 'abc1234', time: 0, author: 'Claude', subject: 'Docs' }], files: [{ path: 'src/model.ts', add: 12, del: 3 }], fileCount: 1, added: 12, removed: 3 },
  ],
}

test('ticking branches asks before landing, on every surface', async ($, on) => {
  on('command.register', () => ({ value: { command: 'land-train' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/p' }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: JSON.stringify(LIST) + '\n', stderr: '' } as never }))

  await $.session.start({ cwd: '/p', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'land-train', args: '' } as never)

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Text', text: /claude\/a/ })).toBeDefined()
    expect((await ui.find({ key: 'land' }))?.text).toMatch(/Tick branches/)
    await ui.unmount()
  }

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /src\/model\.ts/ })).toBeUndefined()
  await ui.press({ key: 'd:claude/a' })
  expect(await ui.find({ type: 'Text', text: /src\/model\.ts/ })).toBeDefined()
  expect((await ui.find({ key: 'd:claude/a' }))?.text).toBe('Hide')
  await ui.press({ key: 'b:claude/a' })
  await ui.press({ key: 'b:claude/b' })
  expect((await ui.find({ key: 'land' }))?.text).toMatch(/Land 2 selected/)
  await ui.press({ key: 'land' })
  expect(await ui.find({ type: 'Text', text: /This goes live/ })).toBeDefined()
  expect((await ui.find({ key: 'yes' }))?.text).toMatch(/Yes, land 2/)
  await ui.press({ key: 'cancel' })
  expect((await ui.find({ key: 'land' }))?.text).toMatch(/Land 2 selected/)
  await ui.unmount()
})

test('a worktree with uncommitted changes shows as not ready', async ($, on) => {
  on('command.register', () => ({ value: { command: 'land-train' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.cwd', () => ({ value: '/p' }))
  const notReady = [{ name: 'worktree/kick', path: '/w/kick', note: 'changes not committed yet: commit them in that session, then refresh' }]
  on('process.run', () => ({ value: { exitCode: 0, stdout: JSON.stringify({ ...LIST, notReady }) + '\n', stderr: '' } as never }))
  await $.command.run({ command: 'land-train', args: '' } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /Not ready \(1\)/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /worktree\/kick/ })).toBeDefined()
  await ui.unmount()
})

test('stray lines around the list do not break it', async ($, on) => {
  on('command.register', () => ({ value: { command: 'land-train' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.cwd', () => ({ value: '/p' }))
  const stdout = 'hint: something git said\r\n' + JSON.stringify(LIST) + '\r\nnot ready: worktree/x (changes not committed yet)\r\n'
  on('process.run', () => ({ value: { exitCode: 0, stdout, stderr: '' } as never }))
  await $.command.run({ command: 'land-train', args: '' } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /couldn't list/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /claude\/a/ })).toBeDefined()
  await ui.unmount()
})

test('nothing waiting says so', async ($, on) => {
  on('command.register', () => ({ value: { command: 'land-train' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.cwd', () => ({ value: '/p' }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: JSON.stringify({ ...LIST, branches: [] }) + '\n', stderr: '' } as never }))
  await $.command.run({ command: 'land-train', args: '' } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /Nothing waiting/ })).toBeDefined()
  await ui.unmount()
})

test('a running train shows its steps, a timer and the check\'s newest line', async ($, on) => {
  on('command.register', () => ({ value: { command: 'land-train' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('session.cwd', () => ({ value: '/p' }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: JSON.stringify(LIST) + '\n', stderr: '' } as never }))
  on('process.open', () => ({ value: { token: 'train' } as never }))
  on('process.signal', () => ({ value: undefined }))
  const steps = ['Fetching and finding the branches', 'Taking the landing lock', 'Stacking the branches onto main', 'Running the check: npm run check', 'Pushing to main']
  let finish: () => void = () => {}
  const held = new Promise<void>(r => { finish = r })
  const pieces = [
    JSON.stringify({ type: 'step', n: 4, of: 5, label: steps[3], steps }) + '\n' + JSON.stringify({ type: 'out', text: '✓ src/career.test.ts (64 tests)', lines: 120 }) + '\n',
  ]
  let reads = 0
  on('process.read', async () => {
    reads++
    if (reads === 1) return { value: { stream: 'stdout', text: pieces[0] } as never }
    await held
    return { value: { exit: { code: 0 } } as never }
  })
  await $.command.run({ command: 'land-train', args: '' } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'b:claude/a' })
  await ui.press({ key: 'land' })
  void ui.press({ key: 'yes' })
  for (let i = 0; i < 50 && !(await ui.find({ type: 'Text', text: /career\.test/ })); i++) for (let k = 0; k < 20; k++) await Promise.resolve()
  expect(await ui.find({ type: 'Text', text: /▶ Running the check/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /✓ Stacking/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /· Pushing to main/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /120 lines/ })).toBeDefined()
  expect(await ui.find({ key: 'stop' })).toBeDefined()
  finish()
  await ui.unmount()
})

test('a branch the guard set aside can be landed on its own, after asking', async ($, on) => {
  on('command.register', () => ({ value: { command: 'land-train' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('session.cwd', () => ({ value: '/p' }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: JSON.stringify(LIST) + '\n', stderr: '' } as never }))
  const ran: string[][] = []
  on('process.open', (_, e) => { ran.push([...(e as unknown as { argv: string[] }).argv]); return { value: { token: `t${ran.length}` } as never } })
  const blocked = [{ name: 'claude/a', note: 'takes 10 files back', canAllow: true }]
  let reads = 0
  on('process.read', () => {
    reads++
    if (reads === 1) return { value: { stream: 'stdout', text: JSON.stringify({ type: 'done', ok: true, text: 'landed 1', blocked }) + '\n' } as never }
    return { value: { exit: { code: 0 } } as never }
  })
  await $.command.run({ command: 'land-train', args: '' } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'b:claude/a' })
  await ui.press({ key: 'b:claude/b' })
  await ui.press({ key: 'land' })
  await ui.press({ key: 'yes' })
  expect(ran[0].some(a => a.startsWith('--allow'))).toBe(false)
  await ui.press({ key: 'allow:claude/a' })
  expect(await ui.find({ type: 'Text', text: /takes 10 files back/ })).toBeDefined()
  expect((await ui.find({ key: 'yes' }))?.text).toMatch(/Yes, land 1/)
  expect(ran.length).toBe(1)
  await ui.press({ key: 'yes' })
  expect(ran[1]).toContain('--allow=claude/a')
  expect(ran[1]).toContain('claude/a')
  expect(ran[1].includes('claude/b')).toBe(false)
  await ui.unmount()
})
