// Panel-side edits of the oc-quota proxy list. Active lines live in proxies.txt;
// disabled lines are moved to a sibling `<proxyFile>.off` file so the oc-quota CLI
// never picks them. Raw lines (which may contain credentials) stay in those files
// and are never returned to the panel or logged — callers only get proxy keys and
// line numbers of invalid input.
import fs from 'node:fs'
import type { OcpConfig } from './ocp/config'
import { writePrivate } from './ocp/files'
import { parseProxyLine, type ProxyEntry } from './ocp/proxies'
import type { AddProxiesAnswer } from './types'

export function disabledProxyFile(config: Pick<OcpConfig, 'proxyFile'>): string {
  return `${config.proxyFile}.off`
}

function readLines(file: string): string[] {
  try {
    return fs.readFileSync(file, 'utf8').split(/\r?\n/)
  } catch {
    return []
  }
}

function dropTrailingBlank(lines: string[]): string[] {
  const copy = [...lines]
  while (copy.length > 0 && copy[copy.length - 1].trim() === '') copy.pop()
  return copy
}

function writeLines(file: string, lines: string[]): void {
  const cleaned = dropTrailingBlank(lines)
  writePrivate(file, cleaned.length ? `${cleaned.join('\n')}\n` : '')
}

/** Parses the active or disabled proxy file without surfacing its contents on error. */
export function readProxyEntries(file: string): ProxyEntry[] {
  const seen = new Set<string>()
  const entries: ProxyEntry[] = []
  for (const line of readLines(file)) {
    const proxy = parseProxyLine(line)
    if (!proxy || seen.has(proxy.key)) continue
    seen.add(proxy.key)
    entries.push(proxy)
  }
  return entries
}

function activeKeys(entries: ProxyEntry[]): Set<string> {
  return new Set(entries.map((entry) => entry.key))
}

export function addProxyLines(config: Pick<OcpConfig, 'proxyFile'>, text: unknown): AddProxiesAnswer {
  const input = typeof text === 'string' ? text : ''
  const rawLines = input.split(/\r?\n/)
  const active = readLines(config.proxyFile)
  const offFile = disabledProxyFile(config)
  const off = readLines(offFile)
  const keys = activeKeys([
    ...readProxyEntries(config.proxyFile),
    ...readProxyEntries(offFile)
  ])

  const answer: AddProxiesAnswer = { added: [], skipped: 0, invalid: [] }
  const append: string[] = []
  rawLines.forEach((raw, index) => {
    const line = raw.trim()
    if (!line || line.startsWith('#')) return
    const proxy = parseProxyLine(line)
    if (!proxy) {
      answer.invalid.push({
        line: index + 1,
        reason: 'not a valid proxy (expected host:port, user:pass@host:port or scheme://host:port)'
      })
      return
    }
    if (keys.has(proxy.key)) {
      answer.skipped++
      return
    }
    keys.add(proxy.key)
    answer.added.push(proxy.key)
    append.push(line)
  })

  if (append.length > 0) writeLines(config.proxyFile, [...dropTrailingBlank(active), ...append])
  return answer
}

export function removeProxy(config: Pick<OcpConfig, 'proxyFile'>, key: string): boolean {
  const offFile = disabledProxyFile(config)
  const removeFrom = (file: string): { changed: boolean; removed: boolean } => {
    const lines = readLines(file)
    if (lines.length === 0) return { changed: false, removed: false }
    let removed = false
    const kept = lines.filter((line) => {
      const proxy = parseProxyLine(line)
      if (proxy && proxy.key === key) {
        removed = true
        return false
      }
      return true
    })
    if (removed) writeLines(file, kept)
    return { changed: removed, removed }
  }
  const active = removeFrom(config.proxyFile)
  const off = removeFrom(offFile)
  return active.removed || off.removed
}

export function setProxyDisabled(
  config: Pick<OcpConfig, 'proxyFile'>,
  key: string,
  disabled: boolean
): boolean {
  const offFile = disabledProxyFile(config)
  if (disabled) {
    const active = readLines(config.proxyFile)
    const matched = active.find((line) => parseProxyLine(line)?.key === key)
    if (!matched) return false
    const kept = active.filter((line) => parseProxyLine(line)?.key !== key)
    const off = readLines(offFile)
    const alreadyOff = off.some((line) => parseProxyLine(line)?.key === key)
    writeLines(config.proxyFile, kept)
    if (!alreadyOff) writeLines(offFile, [...dropTrailingBlank(off), matched.trim()])
    return true
  }
  const off = readLines(offFile)
  const matched = off.find((line) => parseProxyLine(line)?.key === key)
  if (!matched) return false
  const offKept = off.filter((line) => parseProxyLine(line)?.key !== key)
  const active = readLines(config.proxyFile)
  const alreadyActive = active.some((line) => parseProxyLine(line)?.key === key)
  writeLines(offFile, offKept)
  if (!alreadyActive) writeLines(config.proxyFile, [...dropTrailingBlank(active), matched.trim()])
  return true
}
