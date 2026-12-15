// Ported from oc-quota src/lock.mjs (MIT, see THIRD_PARTY_NOTICES.md).
import fs from 'node:fs'
import path from 'node:path'

/**
 * Serialize read-modify-write access to the shared state file.
 *
 * `saveState` writes the whole JSON document, so two writers that load the same
 * state, each mark a different proxy and save, would silently drop one of the
 * updates. Callers never hold this across a long network probe, only across a
 * load/mutate/save.
 */
const DEFAULT_TIMEOUT_MS = 5000
const DEFAULT_STALE_MS = 30000

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export type StateLockOptions = {
  timeoutMs?: number
  staleMs?: number
}

export async function withStateLock<T>(
  stateFile: string,
  fn: () => T | Promise<T>,
  options: StateLockOptions = {}
): Promise<T> {
  const timeoutMs = Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS
  const staleMs = Number(options.staleMs) || DEFAULT_STALE_MS
  const lockFile = `${stateFile}.lock`
  const started = Date.now()

  fs.mkdirSync(path.dirname(lockFile), { recursive: true })

  let fd: number | null = null
  while (fd === null) {
    try {
      fd = fs.openSync(lockFile, 'wx', 0o600)
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error

      // A process killed between open() and unlink() leaves the lock behind.
      // The holder's critical section is milliseconds, so age is the only
      // cross-platform signal that it is stale.
      try {
        const stat = fs.statSync(lockFile)
        if (Date.now() - stat.mtimeMs > staleMs) {
          fs.rmSync(lockFile, { force: true })
          continue
        }
      } catch {
        // The holder removed it between EEXIST and stat; retry immediately.
        continue
      }

      if (Date.now() - started > timeoutMs) {
        throw new Error(`state lock timeout: ${lockFile}`)
      }
      await sleep(50)
    }
  }

  try {
    return await fn()
  } finally {
    try {
      fs.closeSync(fd)
    } catch {
      // Ignore close errors while releasing the lock.
    }
    try {
      fs.rmSync(lockFile, { force: true })
    } catch {
      // Ignore unlink errors while releasing the lock.
    }
  }
}
