// Exclusive gate for interactive Central runs: at most one Central command executes at a time across
// all tabs and windows, and any new command is refused until the running process finishes or the user
// stops it. Pure, with no Electron imports, so tests exercise it directly.

import { CENTRAL_BUSY_ERROR } from '../../../shared/agent/agent.ts'

export interface CentralLock {
  /** Whether an interactive Central run is currently executing. */
  active(): boolean
  /**
   * Executes `job` as Central's sole active run. Throws `CENTRAL_BUSY_ERROR` if another interactive
   * Central run is already in flight. `wasStopped()` reports whether Stop arrived before the run
   * created its own AbortController.
   */
  run<T>(ask: string | undefined, job: (wasStopped: () => boolean) => Promise<T>): Promise<T>
  /**
   * Marks the active Central run as stopped when `ask` matches it (or when `ask` is omitted).
   * Returns true if an active Central run was matched.
   */
  markStopped(ask?: string): boolean
}

export function createCentralLock(): CentralLock {
  let current: { ask?: string; stopped: boolean } | null = null
  return {
    active(): boolean {
      return current !== null
    },
    run<T>(ask: string | undefined, job: (wasStopped: () => boolean) => Promise<T>): Promise<T> {
      if (current !== null) return Promise.reject(new Error(CENTRAL_BUSY_ERROR))
      const slot = { ask, stopped: false }
      current = slot
      let running: Promise<T>
      try {
        running = job(() => slot.stopped)
      } catch (error) {
        running = Promise.reject(error)
      }
      return running.finally(() => {
        if (current === slot) current = null
      })
    },
    markStopped(ask?: string): boolean {
      if (current === null) return false
      if (ask !== undefined && current.ask !== ask) return false
      current.stopped = true
      return true
    },
  }
}
