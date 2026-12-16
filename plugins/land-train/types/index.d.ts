/** A branch with work the base doesn't have, as `land-train.mjs list --json` gives it. */
export type Branch = {
  name: string
  ref: string
  count: number
  subject: string
  /** Its newest commit's time, in seconds. */
  time: number
  worktree: string | null
  dirty: boolean
  note: string
}

/** One line of a train's progress. */
export type Line = { kind: 'say' | 'branch' | 'done' | 'error'; text: string; status?: string }

export type Phase = 'idle' | 'loading' | 'confirm' | 'running' | 'done'

/** Everything the panel draws. */
export type View = {
  phase: Phase
  base: string
  branches: Branch[]
  picked: string[]
  log: Line[]
  dry: boolean
  ok: boolean
  error: string
}

declare module 'claude-code' {
  interface PluginState {
    'land-train': { view: Shaped<View> }
  }
}
