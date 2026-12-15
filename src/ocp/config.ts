// Adapted from oc-quota src/config.mjs (MIT, see THIRD_PARTY_NOTICES.md).
// Unlike the CLI (which reads ~/.config/ocp at module import time), the plugin
// resolves a config directory per call so the Settings override works.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const DEFAULT_MODEL = 'opencode/deepseek-v4.1-flash-free'

export type OcpConfig = {
  configDir: string
  configPath: string
  model: string
  proxyFile: string
  stateFile: string
  opencode: string
  maxTries: number
  pickTries: number
  concurrency: number
  runTimeoutSec: number
  probeTimeoutSec: number
  limitCooldownMin: number
  deadCooldownMin: number
}

export function expandHome(input: unknown): string {
  let out = String(input ?? '')
  if (out === '~') return os.homedir()
  if (out.startsWith('~/') || out.startsWith('~\\')) out = path.join(os.homedir(), out.slice(2))
  return out.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => process.env[name] ?? '')
}

export function resolveConfigDir(input?: string | null): string {
  const raw = String(input ?? '').trim()
  return path.resolve(expandHome(raw || path.join(os.homedir(), '.config', 'ocp')))
}

function readConfigFile(file: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function numberOr(value: unknown, fallback: number): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function resolveFile(configDir: string, value: unknown, fallback: string): string {
  const raw = expandHome(value === undefined || value === null || value === '' ? fallback : value)
  return path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(configDir, raw)
}

export function loadConfig(configDirInput?: string | null): OcpConfig {
  const configDir = resolveConfigDir(configDirInput)
  const configPath = path.join(configDir, 'config.json')
  const file = readConfigFile(configPath) ?? {}

  return {
    configDir,
    configPath,
    model:
      typeof file.model === 'string' && file.model.trim() ? file.model : DEFAULT_MODEL,
    proxyFile: resolveFile(configDir, file.proxyFile, path.join(configDir, 'proxies.txt')),
    stateFile: resolveFile(configDir, file.stateFile, path.join(configDir, 'state.json')),
    opencode:
      typeof file.opencode === 'string' && file.opencode.trim() ? file.opencode : 'auto',
    maxTries: numberOr(file.maxTries, 6),
    pickTries: numberOr(file.pickTries, 10),
    concurrency: numberOr(file.concurrency, 6),
    runTimeoutSec: numberOr(file.runTimeoutSec, 420),
    probeTimeoutSec: numberOr(file.probeTimeoutSec, 100),
    limitCooldownMin: numberOr(file.limitCooldownMin, 360),
    deadCooldownMin: numberOr(file.deadCooldownMin, 15)
  }
}
