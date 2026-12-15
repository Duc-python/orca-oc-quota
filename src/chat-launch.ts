// Opens OpenCode as an Orca Chat UI (structured ACP) tab. The plugin host API
// has no method that launches a structured chat: `agent.launch` is documented
// and implemented as a terminal launch. Orca's own CLI does support
// `agent launch --surface chat`, so the worker invokes it in the same profile.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

export type OrcaCliLocation = {
  command: string
  prefixArgs: string[]
}

export type ChatLaunchResult = {
  sessionId: string
  handle: string
  worktreeId: string | null
  detail: string
}

type CliLaunchPayload = {
  ok?: boolean
  result?: {
    outcome?: { kind?: string; handle?: string; sessionId?: string }
    receipt?: { detail?: string }
    worktreeId?: string
  }
  error?: { code?: string; message?: string }
}

const MAX_OUTPUT_BYTES = 1024 * 1024
const DEFAULT_TIMEOUT_MS = 45000

function isFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile()
  } catch {
    return false
  }
}

/**
 * Finds the Orca CLI a plugin worker can run. Orca puts its CLI bin directory
 * on PATH for plugin workers; `OCP_ORCA_CLI` lets a developer point at a CLI
 * build or a test shim (a .js/.cjs/.mjs path runs under the current Node).
 */
export function resolveOrcaCli(env: NodeJS.ProcessEnv = process.env): OrcaCliLocation | null {
  const override = env.OCP_ORCA_CLI?.trim()
  if (override) {
    if (/\.(?:c|m)?js$/i.test(override)) {
      return { command: process.execPath, prefixArgs: [override] }
    }
    return { command: override, prefixArgs: [] }
  }
  if (process.platform !== 'win32') {
    const pathValue = env.PATH ?? ''
    for (const rawDir of pathValue.split(path.delimiter)) {
      const dir = rawDir.trim().replace(/^"(.*)"$/, '$1')
      if (!dir) continue
      const candidate = path.join(dir, 'orca')
      if (isFile(candidate)) return { command: candidate, prefixArgs: [] }
    }
    return null
  }
  // Windows: spawn orca.exe directly. A .cmd shim cannot be spawned without a shell.
  const pathValue = env.PATH ?? env.Path ?? ''
  for (const rawDir of pathValue.split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1')
    if (!dir) continue
    const candidate = path.join(dir, 'orca.exe')
    if (isFile(candidate)) return { command: candidate, prefixArgs: [] }
  }
  const exeDir = path.dirname(process.execPath)
  for (const candidate of [
    path.join(exeDir, 'resources', 'bin', 'orca.exe'),
    path.join(exeDir, '..', 'resources', 'bin', 'orca.exe')
  ]) {
    if (isFile(candidate)) return { command: candidate, prefixArgs: [] }
  }
  return null
}

/** Converts the workspace id `workspace.readContext` returns into a CLI selector. */
export function cliWorktreeSelector(workspaceId: string): string {
  const id = workspaceId.trim()
  if (
    /^(?:identity|id|folder|name|branch|issue|pr|path):/.test(id) ||
    id === 'active' ||
    id === 'current'
  ) {
    return id
  }
  return `id:${id}`
}

export function buildAgentLaunchArgs(agent: string, workspaceId: string): string[] {
  return [
    'agent',
    'launch',
    '--agent',
    agent,
    '--worktree',
    cliWorktreeSelector(workspaceId),
    '--surface',
    'chat',
    '--focus',
    '--json'
  ]
}

function readJsonPayload(text: string): CliLaunchPayload | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return parsed && typeof parsed === 'object' ? (parsed as CliLaunchPayload) : null
  } catch {
    const start = trimmed.indexOf('{')
    if (start < 0) return null
    const end = trimmed.lastIndexOf('}')
    if (end <= start) return null
    try {
      const parsed: unknown = JSON.parse(trimmed.slice(start, end + 1))
      return parsed && typeof parsed === 'object' ? (parsed as CliLaunchPayload) : null
    } catch {
      return null
    }
  }
}

export function parseAgentLaunchOutput(stdout: string): ChatLaunchResult {
  const payload = readJsonPayload(stdout)
  if (!payload) {
    throw new Error('Orca CLI returned no readable launch result.')
  }
  if (payload.ok === false || payload.error) {
    throw new Error(payload.error?.message?.trim() || 'Orca could not launch the chat.')
  }
  const result = payload.result
  const outcome = result?.outcome
  if (!outcome || typeof outcome.kind !== 'string') {
    throw new Error('Orca CLI returned an unexpected launch result.')
  }
  const detail = result?.receipt?.detail?.trim() ?? ''
  if (outcome.kind !== 'structured') {
    throw new Error(
      `Orca opened a ${outcome.kind === 'terminal' ? 'terminal' : outcome.kind} instead of Chat UI${
        detail ? `: ${detail}` : '.'
      }`
    )
  }
  const sessionId = outcome.sessionId?.trim() || outcome.handle?.trim()
  const handle = outcome.handle?.trim() || sessionId
  if (!sessionId || !handle) {
    throw new Error('Orca opened Chat UI but returned no session id.')
  }
  return { sessionId, handle, worktreeId: result?.worktreeId ?? null, detail }
}

/** Environment for the CLI child: no Electron/Bun worker overrides. */
function cliEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.BUN_BE_BUN
  delete env.BUN_OPTIONS
  return env
}

export function launchAgentChat(input: {
  agent: string
  workspaceId: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
}): Promise<ChatLaunchResult> {
  const env = input.env ?? process.env
  const cli = resolveOrcaCli(env)
  if (!cli) {
    return Promise.reject(
      new Error(
        'The Orca CLI ("orca") was not found on PATH. Install Orca\'s CLI or set OCP_ORCA_CLI to its executable.'
      )
    )
  }
  const args = [...cli.prefixArgs, ...buildAgentLaunchArgs(input.agent, input.workspaceId)]
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS
  return new Promise((resolve, reject) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const child = spawn(cli.command, args, {
      env: cliEnv(env),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    })
    const finish = (error: Error | null, result?: ChatLaunchResult): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (error) reject(error)
      else resolve(result!)
    }
    const kill = (): void => {
      try {
        child.kill()
      } catch {
        // already exited
      }
    }
    timer = setTimeout(() => {
      kill()
      finish(new Error(`Orca CLI timed out after ${Math.round(timeoutMs / 1000)}s launching Chat UI.`))
    }, timeoutMs)
    timer.unref?.()
    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT_BYTES) stdout += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_OUTPUT_BYTES) stderr += chunk.toString('utf8')
    })
    child.on('error', (error) => {
      finish(new Error(`Could not run the Orca CLI (${cli.command}): ${error.message}`))
    })
    child.on('close', (code, signal) => {
      if (settled) return
      if (signal) {
        finish(new Error(`Orca CLI was stopped by ${signal} before launching Chat UI.`))
        return
      }
      try {
        const result = parseAgentLaunchOutput(stdout)
        if (code !== 0 && !result) {
          finish(new Error(`Orca CLI exited with code ${code}.`))
          return
        }
        finish(null, result)
      } catch (error) {
        const payload = readJsonPayload(stdout)
        const detail = payload?.error?.message?.trim() || stderr.trim() || stdout.trim()
        const message = error instanceof Error ? error.message : String(error)
        if (code !== 0 && !payload) {
          finish(new Error(`${message}${detail ? ` ${detail.slice(0, 300)}` : ''}`))
          return
        }
        finish(error instanceof Error ? error : new Error(message))
      }
    })
  })
}
