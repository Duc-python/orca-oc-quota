// Ported from oc-quota src/process.mjs (MIT, see THIRD_PARTY_NOTICES.md).
// Adds AbortSignal support and an explicit killAllProcesses() for worker deactivate.
import { spawn, spawnSync, type ChildProcess, type SpawnOptions } from 'node:child_process'

function needsShell(exe: string): boolean {
  return process.platform === 'win32' && /\.(cmd|bat)$/i.test(String(exe))
}

/**
 * `spawn(exe, args, { shell: true })` joins args with spaces without quoting,
 * so a prompt containing spaces would reach cmd.exe split apart. Resolve npm
 * `.cmd` shims to the real `.exe` in findOpencode(); this helper is only the
 * last-resort fallback and quotes each argument.
 */
function quoteWinArg(value: string): string {
  const text = String(value)
  if (!text) return '""'
  if (!/[\s"&|<>^()]/.test(text)) return text
  return `"${text.replace(/"/g, '\\"')}"`
}

function spawnCommand(exe: string, args: readonly string[], options: SpawnOptions): ChildProcess {
  if (!needsShell(exe)) return spawn(exe, [...args], options)
  const command = [exe, ...args].map(quoteWinArg).join(' ')
  return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', command], options)
}

const activeChildren = new Set<ChildProcess>()
let cleanupInstalled = false

function installCleanup(): void {
  if (cleanupInstalled) return
  cleanupInstalled = true
  process.once('exit', () => killAllProcesses())
}

export function killAllProcesses(): void {
  for (const child of activeChildren) killTree(child)
  activeChildren.clear()
}

export type RunResult = {
  code: number
  timedOut: boolean
  aborted: boolean
  stdout: string
  stderr: string
  error: Error | null
  ms: number
}

export type RunOptions = {
  env?: NodeJS.ProcessEnv
  cwd?: string
  timeoutMs?: number
  onData?: (text: string) => void
  abortOn?: (text: string) => boolean
  signal?: AbortSignal
}

export function runProcess(
  exe: string,
  args: readonly string[],
  options: RunOptions = {}
): Promise<RunResult> {
  const { env, cwd, timeoutMs = 0, onData = null, abortOn = null, signal } = options
  const started = Date.now()

  if (signal?.aborted) {
    return Promise.resolve({
      code: -1,
      timedOut: false,
      aborted: true,
      stdout: '',
      stderr: '',
      error: null,
      ms: 0
    })
  }

  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let aborted = false
    let settled = false
    let hardStop: ReturnType<typeof setTimeout> | null = null
    let timer: ReturnType<typeof setTimeout> | null = null

    const child = spawnCommand(exe, args, {
      env,
      cwd,
      windowsHide: true,
      // A detached child leads its own process group on POSIX, so killTree can
      // take down the CLI's children as well (opencode spawns helpers).
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe']
    })

    installCleanup()
    activeChildren.add(child)

    const finish = (code: number, error: Error | null = null): void => {
      if (settled) return
      settled = true
      activeChildren.delete(child)
      if (timer) clearTimeout(timer)
      if (hardStop) clearTimeout(hardStop)
      signal?.removeEventListener('abort', onAbort)
      resolve({
        code: code ?? -1,
        timedOut,
        aborted,
        stdout,
        stderr,
        error,
        ms: Date.now() - started
      })
    }

    const stop = (): void => {
      killTree(child)
      if (!hardStop) hardStop = setTimeout(() => finish(-1), 1500)
    }

    const onAbort = (): void => {
      if (aborted || settled) return
      aborted = true
      stop()
    }

    signal?.addEventListener('abort', onAbort, { once: true })

    const maybeAbort = (): void => {
      if (aborted || !abortOn) return
      if (!abortOn(stdout + stderr)) return
      aborted = true
      stop()
      hardStop = hardStop ?? setTimeout(() => finish(-1), 1500)
    }

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true
        stop()
      }, timeoutMs)
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      const text = chunk.toString()
      stdout += text
      if (onData) onData(text)
      maybeAbort()
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString()
      stderr += text
      if (onData) onData(text)
      maybeAbort()
    })

    child.on('error', (error: Error) => finish(-1, error))
    child.on('close', (code: number | null) => finish(code ?? -1))
  })
}

export function killTree(child: ChildProcess): void {
  if (!child || child.killed || !child.pid) return
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    } catch {
      // Best effort.
    }
    return
  }
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {
      // Best effort.
    }
  }
}
