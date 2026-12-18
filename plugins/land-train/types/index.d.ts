/** A branch with work the base doesn't have, as `land-train.mjs list --json` gives it. */
export type Branch = {
  name: string
  ref: string
  count: number
  subject: string
  /** Its newest commit's time, in seconds. */
  time: number
  worktree: string | null
  /** Its worktree has edits to files git tracks, not committed. */
  dirty: boolean
  /** New files in its worktree git has never had (at most 20): usually scratch, so named rather than warned of. */
  untracked?: string[]
  note: string
  /** The commits waiting to land, newest first (at most 30). */
  commits: { sha: string; time: number; author: string; subject: string }[]
  /** The files the branch changes, most-changed first (at most 40), and the totals over all of them. */
  files: { path: string; add: number; del: number }[]
  fileCount: number
  added: number
  removed: number
}

/** One line of a train's progress. */
export type Line = { kind: 'say' | 'branch' | 'done' | 'error'; text: string; status?: string }

/** A branch the project's guard objected to, set aside while the rest landed. */
export type Blocked = {
  name: string
  /** What the guard said. */
  note: string
  /** The guard would pass it if a person says the objection is meant. */
  canAllow: boolean
}

export type Phase = 'idle' | 'loading' | 'confirm' | 'running' | 'done'

/** Everything the panel draws. */
export type View = {
  phase: Phase
  base: string
  branches: Branch[]
  picked: string[]
  /** Worktrees with changes not committed yet, so not landable: named so nothing goes missing silently. */
  notReady: { name: string; path: string; note: string }[]
  /** The last train's branches the guard objected to. */
  blocked: Blocked[]
  /** The branches the person is clearing past the guard, for the landing being confirmed or run. */
  allow: string[]
  /** The branches whose details are shown. */
  open: string[]
  log: Line[]
  /** The running train's steps, the one it's on (1-based, 0 before the first), and when it started each. */
  steps: string[]
  step: number
  stepAt: number
  startedAt: number
  /** Now, as the panel's one-second tick last set it, so the timers redraw. */
  now: number
  /** The newest line the guard or the check printed, and how many lines so far. */
  out: string
  outLines: number
  dry: boolean
  ok: boolean
  error: string
}

declare module 'claude-code' {
  interface PluginState {
    'land-train': { view: Shaped<View> }
  }
}
