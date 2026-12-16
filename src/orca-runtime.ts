// Minimal client for Orca's own local runtime settings API. The plugin worker
// runs on the same machine as the local Orca runtime; the runtime publishes its
// local transport and a one-run auth token in `<userData>/orca-runtime.json`.
// Used only by the Environment line auto-setup (`useEnvironment`).
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

export type RuntimeSettingsClient = {
  get(): Promise<Record<string, unknown>>
  update(patch: Record<string, unknown>): Promise<Record<string, unknown>>
}

type RuntimeTransport = { kind: string; endpoint: string }

type RuntimeMetadata = {
  authToken: string
  transports: RuntimeTransport[]
}

const RPC_TIMEOUT_MS = 1500
const MAX_RPC_RESPONSE_CHARS = 4 * 1024 * 1024

function candidateRuntimeFiles(runtimeFile?: string): string[] {
  if (runtimeFile) return [runtimeFile]
  const override = process.env.OCP_ORCA_RUNTIME_FILE?.trim()
  if (override) return [override]
  const files: string[] = []
  const userData = process.env.ORCA_USER_DATA_PATH?.trim()
  if (userData) files.push(path.join(userData, 'orca-runtime.json'))
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA?.trim()
    if (appData) {
      files.push(path.join(appData, 'orca', 'orca-runtime.json'))
      files.push(path.join(appData, 'Orca', 'orca-runtime.json'))
    }
  } else if (process.platform === 'darwin') {
    files.push(path.join(os.homedir(), 'Library', 'Application Support', 'orca', 'orca-runtime.json'))
    files.push(path.join(os.homedir(), 'Library', 'Application Support', 'Orca', 'orca-runtime.json'))
  } else {
    const configHome = process.env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), '.config')
    files.push(path.join(configHome, 'orca', 'orca-runtime.json'))
    files.push(path.join(configHome, 'Orca', 'orca-runtime.json'))
  }
  return [...new Set(files)]
}

function parseMetadata(text: string): RuntimeMetadata | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  const record = parsed as Record<string, unknown>
  const authToken = record.authToken
  if (typeof authToken !== 'string' || !authToken) return null
  const rawTransports = record.transports
  if (!Array.isArray(rawTransports)) return null
  const transports: RuntimeTransport[] = []
  for (const entry of rawTransports) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const transport = entry as Record<string, unknown>
    if (
      (transport.kind === 'named-pipe' || transport.kind === 'unix') &&
      typeof transport.endpoint === 'string' &&
      transport.endpoint
    ) {
      transports.push({ kind: transport.kind, endpoint: transport.endpoint })
    }
  }
  if (transports.length === 0) return null
  return { authToken, transports }
}

/** Reads Orca's runtime metadata, preferring the most recently written metadata file. */
function readRuntimeMetadata(runtimeFile?: string): RuntimeMetadata {
  let best: { metadata: RuntimeMetadata; mtimeMs: number } | null = null
  for (const file of candidateRuntimeFiles(runtimeFile)) {
    try {
      const stat = fs.statSync(file)
      if (!stat.isFile()) continue
      const metadata = parseMetadata(fs.readFileSync(file, 'utf8'))
      if (!metadata) continue
      if (!best || stat.mtimeMs > best.mtimeMs) best = { metadata, mtimeMs: stat.mtimeMs }
    } catch {
      // Try the next candidate path.
    }
  }
  if (!best) {
    throw new Error('Orca runtime settings API is unavailable (runtime metadata not found)')
  }
  return best.metadata
}

function sanitizeMessage(raw: unknown, authToken: string): string {
  const text = raw instanceof Error ? raw.message : typeof raw === 'string' ? raw : 'Orca runtime request failed'
  const withoutToken = authToken ? text.split(authToken).join('[redacted]') : text
  return withoutToken.replace(/\s+/g, ' ').trim().slice(0, 300)
}

/** Sends one newline-delimited JSON request over Orca's local runtime pipe/socket. */
function callRuntime(
  metadata: RuntimeMetadata,
  method: string,
  params?: Record<string, unknown>
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const transport = metadata.transports[0]
    if (!transport) {
      reject(new Error('Orca runtime has no local pipe or socket transport'))
      return
    }
    const id = randomUUID()
    const socket = net.createConnection(transport.endpoint)
    let buffer = ''
    let settled = false
    const timer = setTimeout(() => {
      finish(new Error(`Orca runtime did not answer ${method} in time`))
    }, RPC_TIMEOUT_MS)
    timer.unref?.()

    const finish = (error: Error | null, result?: Record<string, unknown>): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (error) reject(error)
      else resolve(result ?? {})
    }

    socket.setEncoding('utf8')
    socket.once('connect', () => {
      const frame: Record<string, unknown> = { id, authToken: metadata.authToken, method }
      if (params !== undefined) frame.params = params
      socket.write(`${JSON.stringify(frame)}\n`)
    })
    socket.once('error', (error) => {
      finish(new Error(sanitizeMessage(error, metadata.authToken)))
    })
    socket.once('close', () => {
      finish(new Error(`Orca runtime closed the connection before answering ${method}`))
    })
    socket.on('data', (chunk: string) => {
      if (settled) return
      buffer += chunk
      if (buffer.length > MAX_RPC_RESPONSE_CHARS) {
        finish(new Error('Orca runtime response was too large'))
        return
      }
      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        if (!line) {
          newline = buffer.indexOf('\n')
          continue
        }
        let frame: unknown
        try {
          frame = JSON.parse(line)
        } catch {
          finish(new Error('Orca runtime returned an invalid response'))
          return
        }
        if (typeof frame !== 'object' || frame === null || Array.isArray(frame)) {
          newline = buffer.indexOf('\n')
          continue
        }
        const record = frame as Record<string, unknown>
        if (record.id !== id) {
          newline = buffer.indexOf('\n')
          continue
        }
        if (record.ok === false) {
          const error = record.error
          const message =
            typeof error === 'object' && error !== null && typeof (error as Record<string, unknown>).message === 'string'
              ? String((error as Record<string, unknown>).message)
              : 'Orca runtime refused the settings request'
          finish(new Error(sanitizeMessage(message, metadata.authToken)))
          return
        }
        const result = record.result
        if (typeof result === 'object' && result !== null && !Array.isArray(result)) {
          finish(null, result as Record<string, unknown>)
        } else {
          finish(new Error('Orca runtime returned no result'))
        }
        return
      }
    })
  })
}

function readSettingsFrom(result: Record<string, unknown>, authToken: string): Record<string, unknown> {
  const settings = result.settings
  if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) {
    throw new Error(sanitizeMessage('Orca runtime returned invalid settings', authToken))
  }
  return settings as Record<string, unknown>
}

/**
 * Talks to the running local Orca runtime (`settings.get` / `settings.update`).
 * Every call re-reads the runtime metadata because Orca can restart between calls.
 */
export function createOrcaRuntimeSettingsClient(options: {
  runtimeFile?: string
} = {}): RuntimeSettingsClient {
  return {
    async get(): Promise<Record<string, unknown>> {
      const metadata = readRuntimeMetadata(options.runtimeFile)
      try {
        const result = await callRuntime(metadata, 'settings.get')
        return readSettingsFrom(result, metadata.authToken)
      } catch (error) {
        throw new Error(sanitizeMessage(error, metadata.authToken))
      }
    },
    async update(patch: Record<string, unknown>): Promise<Record<string, unknown>> {
      const metadata = readRuntimeMetadata(options.runtimeFile)
      try {
        const result = await callRuntime(metadata, 'settings.update', patch)
        return readSettingsFrom(result, metadata.authToken)
      } catch (error) {
        throw new Error(sanitizeMessage(error, metadata.authToken))
      }
    }
  }
}
