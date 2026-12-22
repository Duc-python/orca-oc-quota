// Hosts that should be dialed directly instead of through an oc-quota proxy:
// loopback, LAN/private addresses and the configurable telemetry / catalogue /
// registry host patterns. Bypassed connections never advance the pool cursor.
import net from 'node:net'

export const DEFAULT_BYPASS_HOSTS = '*.posthog.com,models.dev,registry.npmjs.org,*.sentry.io'

export function parseBypassPatterns(input: unknown): string[] {
  const raw = Array.isArray(input) ? input.join(',') : typeof input === 'string' ? input : ''
  const seen = new Set<string>()
  const patterns: string[] = []
  for (const part of raw.split(/[,\s]+/)) {
    const pattern = part.trim().toLowerCase()
    if (!pattern || pattern.length > 200) continue
    if (seen.has(pattern)) continue
    seen.add(pattern)
    patterns.push(pattern)
  }
  return patterns
}

function normalizeHost(raw: string): string {
  let host = String(raw ?? '').trim().toLowerCase()
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  return host.replace(/\.+$/, '')
}

function bareAddress(host: string): string {
  return normalizeHost(host).split('%')[0] ?? ''
}

function mappedIpv4(address: string): string | null {
  if (!address.startsWith('::ffff:')) return null
  const tail = address.slice('::ffff:'.length)
  if (net.isIPv4(tail)) return tail
  const parts = tail.split(':')
  if (parts.length !== 2) return null
  if (!/^[0-9a-f]{1,4}$/.test(parts[0]) || !/^[0-9a-f]{1,4}$/.test(parts[1])) return null
  const high = Number.parseInt(parts[0], 16)
  const low = Number.parseInt(parts[1], 16)
  return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`
}

function isPrivateIpv4(host: string): boolean {
  const parts = host.split('.')
  if (parts.length !== 4) return false
  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : Number.NaN))
  if (octets.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) return false
  const [a, b] = octets
  if (a === 127 || a === 10 || a === 0) return true
  if (a === 100 && b >= 64 && b <= 127) return true // RFC 6598 CGNAT / Tailscale
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 169 && b === 254) return true
  return false
}

function isPrivateIpv6(host: string): boolean {
  const address = bareAddress(host)
  if (address === '::1' || address === '::') return true
  const mapped = mappedIpv4(address)
  if (mapped) return isPrivateIpv4(mapped)
  const first = address.split(':')[0] ?? ''
  if (/^fe[89ab][0-9a-f]$/.test(first)) return true // fe80::/10 link-local
  if (/^f[cd][0-9a-f]{0,2}$/.test(first)) return true // fc00::/7 unique local
  return false
}

/** True for loopback/unspecified addresses and `localhost` names. */
export function isLoopbackHost(host: string): boolean {
  const normalized = normalizeHost(host)
  if (!normalized) return false
  if (normalized === 'localhost' || normalized.endsWith('.localhost')) return true
  const address = bareAddress(normalized)
  const family = net.isIP(address)
  if (family === 4) {
    const first = Number(address.split('.')[0])
    return first === 127 || first === 0
  }
  if (family === 6) {
    if (address === '::1' || address === '::') return true
    const mapped = mappedIpv4(address)
    if (mapped) return isLoopbackHost(mapped)
  }
  return false
}

export function isAlwaysDirect(host: string): boolean {
  const normalized = normalizeHost(host)
  if (!normalized) return false
  if (normalized === 'localhost' || normalized.endsWith('.localhost')) return true
  if (
    normalized.endsWith('.local') ||
    normalized.endsWith('.lan') ||
    normalized.endsWith('.internal') ||
    normalized.endsWith('.home.arpa') ||
    normalized.endsWith('.localdomain') ||
    normalized.endsWith('.test') ||
    normalized.endsWith('.example') ||
    normalized.endsWith('.invalid')
  ) {
    return true
  }
  const address = bareAddress(normalized)
  const family = net.isIP(address)
  if (family === 4) return isPrivateIpv4(address)
  if (family === 6) return isPrivateIpv6(address)
  // Single-label host names resolve on the local network, not the public DNS.
  return !normalized.includes('.')
}

function patternToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`, 'i')
}

function matchesPattern(host: string, pattern: string): boolean {
  if (pattern.includes('*') || pattern.includes('?')) return patternToRegex(pattern).test(host)
  if (pattern.startsWith('.')) {
    const suffix = pattern.slice(1)
    return host === suffix || host.endsWith(pattern)
  }
  return host === pattern || host.endsWith(`.${pattern}`)
}

export function createBypassMatcher(input: unknown): (host: string) => boolean {
  const patterns = parseBypassPatterns(input)
  return (rawHost: string): boolean => {
    const host = normalizeHost(rawHost)
    if (!host) return false
    if (isAlwaysDirect(host)) return true
    for (const pattern of patterns) {
      if (matchesPattern(host, pattern)) return true
    }
    return false
  }
}
