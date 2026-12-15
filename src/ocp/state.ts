// Ported from oc-quota src/state.mjs (MIT, see THIRD_PARTY_NOTICES.md).
import fs from 'node:fs'
import { writePrivate } from './files'
import type { ProxyEntry } from './proxies'

export type StateEntry = {
  status: string
  until: number
  note?: string
  last?: number
}

export type OcpState = {
  cursor: number
  entries: Record<string, StateEntry>
}

export type CooldownConfig = {
  limitCooldownMin?: number
  deadCooldownMin?: number
}

function readRawState(file: string): { cursor?: unknown; entries?: unknown } | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as { cursor?: unknown; entries?: unknown })
      : null
  } catch {
    return null
  }
}

export function loadState(file: string): OcpState {
  const raw = readRawState(file)
  if (!raw) return { cursor: 0, entries: {} }
  const entries =
    raw.entries && typeof raw.entries === 'object' && !Array.isArray(raw.entries)
      ? (raw.entries as Record<string, StateEntry>)
      : {}
  return { cursor: Number(raw.cursor) || 0, entries }
}

export function saveState(file: string, state: OcpState): void {
  const entries: Record<string, StateEntry> = {}
  for (const key of Object.keys(state.entries).sort()) entries[key] = state.entries[key]
  const body = `${JSON.stringify({ cursor: state.cursor, entries }, null, 2)}\n`
  writePrivate(file, body)
}

export function isCooling(entry: StateEntry | undefined, now = Date.now()): boolean {
  return Boolean(entry && entry.until && Number(entry.until) > now)
}

export function isLimited(entry: StateEntry | undefined, now = Date.now()): boolean {
  return Boolean(entry && entry.status === 'limited' && isCooling(entry, now))
}

export function readyProxies(state: OcpState, proxies: ProxyEntry[], now = Date.now()): ProxyEntry[] {
  return proxies.filter((proxy) => !isCooling(state.entries[proxy.key], now))
}

/** Round-robin over the full proxy list; the cursor is an index into it. */
export function pickProxy(
  state: OcpState,
  proxies: ProxyEntry[],
  now = Date.now(),
  exclude: ReadonlySet<string> | null = null
): ProxyEntry | null {
  if (!proxies.length) return null
  const length = proxies.length
  const start = (((Number(state.cursor) || 0) % length) + length) % length

  for (let offset = 0; offset < length; offset++) {
    const index = (start + offset) % length
    const proxy = proxies[index]
    if (exclude && exclude.has(proxy.key)) continue
    if (!isCooling(state.entries[proxy.key], now)) {
      state.cursor = (index + 1) % length
      return proxy
    }
  }
  return null
}

export function poolSummary(
  state: OcpState,
  proxies: ProxyEntry[],
  now = Date.now()
): {
  total: number
  ready: number
  limited: number
  dead: number
  earliestCooldownAt: number | null
} {
  const ready = readyProxies(state, proxies, now)
  const limited = proxies.filter((proxy) => isLimited(state.entries[proxy.key], now)).length
  const cooling = proxies.filter((proxy) => isCooling(state.entries[proxy.key], now)).length
  let earliestCooldownAt: number | null = null
  for (const proxy of proxies) {
    const until = Number(state.entries[proxy.key]?.until) || 0
    if (until > now && (earliestCooldownAt === null || until < earliestCooldownAt)) {
      earliestCooldownAt = until
    }
  }
  return {
    total: proxies.length,
    ready: ready.length,
    limited,
    dead: Math.max(0, cooling - limited),
    earliestCooldownAt
  }
}

export function markProxy(
  state: OcpState,
  proxy: Pick<ProxyEntry, 'key'>,
  status: string,
  note: string,
  cfg: CooldownConfig
): void {
  const now = Date.now()
  if (status === 'ok') {
    state.entries[proxy.key] = { status: 'ok', until: 0, note: '', last: now }
    return
  }
  const minutes = status === 'limited' ? cfg.limitCooldownMin : cfg.deadCooldownMin
  state.entries[proxy.key] = {
    status,
    until: now + Number(minutes || 0) * 60000,
    note: String(note || ''),
    last: now
  }
}
