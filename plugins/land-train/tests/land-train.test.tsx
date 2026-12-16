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
