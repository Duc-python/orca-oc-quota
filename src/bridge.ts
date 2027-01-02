// Local HTTP proxy that forwards every new client connection through the next
// ready oc-quota upstream proxy. Chat UI (structured ACP) inherits Orca's
// configured proxy environment, so pointing it at this bridge gives the Chat UI
// the same pool and rotation as terminal launches.
import { lookup } from 'node:dns/promises'
import net from 'node:net'
import tls from 'node:tls'
import { isAlwaysDirect, isLoopbackHost } from './bypass'

export type BridgeProxy = {
  key: string
  url: string
}

export type BridgeAllocation = {
  proxyKey: string | null
  target: string
  at: number
  direct: boolean
}

export type BridgeState = {
  listening: boolean
  host: string
  port: number
  url: string
  error: string | null
  activeTunnels: number
  totalTunnels: number
  lastProxyKey: string | null
  lastTarget: string | null
  lastAt: number | null
  recentTunnels: BridgeTunnel[]
}

export type BridgeTunnel = {
  at: number
  proxyKey: string | null
  target: string
  direct: boolean
  bypass: boolean
  attempts: number
  failedOver: boolean
  failedProxies: string[]
  active: boolean
}

export type ProxyFailureInfo = {
  target: string
  /** `proxy` means the upstream itself failed; `target` means it could not reach this one target. */
  kind: 'proxy' | 'target'
}

export type BridgeOptions = {
  port: number
  host?: string
  pickProxy: (exclude: ReadonlySet<string>) => { proxy: BridgeProxy | null; error: string | null }
  directWhenEmpty: () => boolean
  shouldBypass?: (host: string) => boolean
  /** Overrides DNS resolution used to detect hostnames that point at local/private addresses. */
  resolveHost?: (host: string) => Promise<string[]>
  /** True for ports owned by any of this plugin's bridges (prevents self-proxy loops). */
  isBridgePort?: (port: number) => boolean
  onProxyFailure: (proxyKey: string, note: string, info: ProxyFailureInfo) => void
  onAllocated: (allocation: BridgeAllocation) => void
  onTunnelEnd?: () => void
  onLog?: (message: string) => void
}

type ActiveTunnel = {
  client: net.Socket
  upstream: net.Socket
  target: string
  proxyKey: string
  entry: BridgeTunnel
  startedAt: number
  lastClientAt: number
  lastUpstreamAt: number
  awaitingResponse: boolean
}

type ReadWaiter =
  | { kind: 'exact'; need: number; resolve: (value: Buffer) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  | { kind: 'until'; delim: Buffer; max: number; resolve: (value: Buffer) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }

const HANDSHAKE_TIMEOUT_MS = 15000
const HEADER_LIMIT = 65536
const MAX_ATTEMPTS = 3
const DNS_CACHE_TTL_MS = 30000
const DNS_LOOKUP_TIMEOUT_MS = 500
const DNS_CACHE_LIMIT = 256

async function defaultResolveHost(host: string): Promise<string[]> {
  const results = await lookup(host, { all: true, verbatim: true })
  return results.map((entry) => entry.address)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// HTTP/SOCKS proxies often answer CONNECT with 5xx, or stall the target
// handshake, for one unreachable/blocked target while the proxy itself works
// fine for every other destination. Only failures that prove the proxy or its
// credentials are unusable should be treated as proxy-level failures.
class TargetConnectError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TargetConnectError'
  }
}

/** Runs a post-TCP proxy handshake step; transport/handshake errors are target-level. */
async function readProxyStep<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (error) {
    if (error instanceof TargetConnectError) throw error
    throw new TargetConnectError(errorMessage(error))
  }
}

function shortError(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code
  const text = code ? String(code) : errorMessage(error)
  return text.replace(/\s+/g, ' ').trim().slice(0, 80)
}

function stripBrackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
}

function bareHost(host: string): string {
  return stripBrackets(host).split('%')[0] ?? ''
}

function formatHostPort(host: string, port: number): string {
  return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`
}

function parseAuthority(authority: string, defaultPort: number): { host: string; port: number } {
  let host = ''
  let port = defaultPort
  if (authority.startsWith('[')) {
    const end = authority.indexOf(']')
    if (end < 0) throw new Error('invalid IPv6 authority')
    host = authority.slice(1, end)
    const rest = authority.slice(end + 1)
    if (rest.startsWith(':')) port = Number(rest.slice(1))
  } else {
    const index = authority.lastIndexOf(':')
    if (index > 0 && authority.indexOf(':') === index) {
      host = authority.slice(0, index)
      port = Number(authority.slice(index + 1))
    } else {
      host = authority
    }
  }
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`invalid target: ${authority}`)
  }
  return { host, port }
}

function routeAbortError(): Error {
  const error = new Error('route aborted')
  error.name = 'AbortError'
  return error
}

function connectTcp(
  host: string,
  port: number,
  useTls: boolean,
  timeoutMs = 10000,
  signal?: AbortSignal
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(routeAbortError())
      return
    }
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const socket = useTls
      ? tls.connect({
          host,
          port,
          servername: net.isIP(host) ? undefined : host
        })
      : net.connect({ host, port })

    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      socket.removeListener(useTls ? 'secureConnect' : 'connect', onReady)
      socket.removeListener('error', onError)
      if (error) {
        if (!socket.destroyed) socket.destroy()
        reject(error)
      } else {
        resolve(socket)
      }
    }
    const onReady = (): void => finish()
    const onError = (error: Error): void => finish(error)
    const onAbort = (): void => finish(routeAbortError())
    timer = setTimeout(() => finish(new Error('connect timeout')), timeoutMs)
    socket.once(useTls ? 'secureConnect' : 'connect', onReady)
    socket.once('error', onError)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Buffers socket bytes while a proxy handshake reads exact fields. */
class SocketReader {
  private buffer: Buffer = Buffer.alloc(0)
  private waiter: ReadWaiter | null = null
  private failure: Error | null = null
  private closed = false

  constructor(private readonly socket: net.Socket) {
    socket.on('data', this.onData)
    socket.on('error', this.onError)
    socket.on('close', this.onClose)
  }

  private readonly onData = (chunk: Buffer): void => {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk
    this.check()
  }

  private readonly onError = (error: Error): void => {
    this.failure = error
    this.rejectWaiter(error)
  }

  private readonly onClose = (): void => {
    this.closed = true
    this.rejectWaiter(new Error('upstream closed during handshake'))
  }

  private rejectWaiter(error: Error): void {
    const waiter = this.waiter
    if (!waiter) return
    this.waiter = null
    clearTimeout(waiter.timer)
    waiter.reject(error)
  }

  private check(): void {
    const waiter = this.waiter
    if (!waiter) return
    if (waiter.kind === 'exact') {
      if (this.buffer.length < waiter.need) return
      const value = this.buffer.subarray(0, waiter.need)
      this.buffer = this.buffer.subarray(waiter.need)
      this.waiter = null
      clearTimeout(waiter.timer)
      waiter.resolve(value)
      return
    }
    const index = this.buffer.indexOf(waiter.delim)
    if (index < 0) {
      if (this.buffer.length > waiter.max) {
        this.rejectWaiter(new Error('proxy handshake response too large'))
      }
      return
    }
    const value = this.buffer.subarray(0, index)
    this.buffer = this.buffer.subarray(index + waiter.delim.length)
    this.waiter = null
    clearTimeout(waiter.timer)
    waiter.resolve(value)
  }

  readExact(count: number, timeoutMs = HANDSHAKE_TIMEOUT_MS): Promise<Buffer> {
    if (this.failure) return Promise.reject(this.failure)
    if (this.closed) return Promise.reject(new Error('upstream closed during handshake'))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.rejectWaiter(new Error('upstream handshake timeout'))
      }, timeoutMs)
      this.waiter = { kind: 'exact', need: count, resolve, reject, timer }
      this.check()
    })
  }

  readUntil(delim: Buffer, max = HEADER_LIMIT, timeoutMs = HANDSHAKE_TIMEOUT_MS): Promise<Buffer> {
    if (this.failure) return Promise.reject(this.failure)
    if (this.closed) return Promise.reject(new Error('upstream closed during handshake'))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.rejectWaiter(new Error('upstream handshake timeout'))
      }, timeoutMs)
      this.waiter = { kind: 'until', delim, max, resolve, reject, timer }
      this.check()
    })
  }

  /** Detach handshake listeners, pause the socket, and return unconsumed bytes. */
  release(): Buffer {
    this.socket.removeListener('data', this.onData)
    this.socket.removeListener('error', this.onError)
    this.socket.removeListener('close', this.onClose)
    this.socket.pause()
    if (this.waiter) {
      clearTimeout(this.waiter.timer)
      this.waiter = null
    }
    const rest = this.buffer
    this.buffer = Buffer.alloc(0)
    return rest
  }
}

function parseIpv4(host: string): Buffer | null {
  const parts = host.split('.')
  if (parts.length !== 4) return null
  const bytes: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const value = Number(part)
    if (value < 0 || value > 255) return null
    bytes.push(value)
  }
  return Buffer.from(bytes)
}

function parseIpv6(host: string): Buffer | null {
  const address = host.split('%')[0]
  if (!net.isIPv6(address)) return null
  const halves = address.split('::')
  if (halves.length > 2) return null
  const parseSide = (side: string): number[] | null => {
    if (!side) return []
    const groups: number[] = []
    for (const part of side.split(':')) {
      if (part.includes('.')) {
        const ipv4 = parseIpv4(part)
        if (!ipv4) return null
        groups.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3])
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(part)) return null
        groups.push(Number.parseInt(part, 16))
      }
    }
    return groups
  }
  const head = parseSide(halves[0])
  const tail = halves.length === 2 ? parseSide(halves[1]) : []
  if (!head || !tail) return null
  const groups =
    halves.length === 2
      ? [...head, ...new Array<number>(Math.max(0, 8 - head.length - tail.length)).fill(0), ...tail]
      : head
  if (groups.length !== 8 || head.length + tail.length > 8) return null
  const out = Buffer.alloc(16)
  for (let index = 0; index < 8; index++) out.writeUInt16BE(groups[index], index * 2)
  return out
}

function encodeSocks5Address(host: string): Buffer {
  const ipv4 = parseIpv4(host)
  if (ipv4) return Buffer.concat([Buffer.from([1]), ipv4])
  const ipv6 = parseIpv6(host)
  if (ipv6) return Buffer.concat([Buffer.from([4]), ipv6])
  const name = Buffer.from(host, 'utf8')
  if (name.length > 255) throw new Error('target host name too long')
  return Buffer.concat([Buffer.from([3, name.length]), name])
}

function portBytes(port: number): Buffer {
  const bytes = Buffer.alloc(2)
  bytes.writeUInt16BE(port, 0)
  return bytes
}

async function connectThroughHttpProxy(
  url: URL,
  user: string,
  pass: string,
  host: string,
  port: number,
  useTls: boolean,
  signal?: AbortSignal
): Promise<{ socket: net.Socket; leftover: Buffer }> {
  const proxyHost = stripBrackets(url.hostname)
  const proxyPort = Number(url.port || (useTls ? 443 : 80))
  const socket = await connectTcp(proxyHost, proxyPort, useTls, 10000, signal)
  if (signal?.aborted) {
    if (!socket.destroyed) socket.destroy()
    throw routeAbortError()
  }
  const reader = new SocketReader(socket)
  const onAbort = (): void => {
    if (!socket.destroyed) socket.destroy()
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const target = formatHostPort(host, port)
    const auth =
      user || pass
        ? `Proxy-Authorization: Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}\r\n`
        : ''
    socket.write(
      `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Connection: Keep-Alive\r\n${auth}\r\n`
    )
    const head = (
      await readProxyStep(() => reader.readUntil(Buffer.from('\r\n\r\n')))
    ).toString('latin1')
    if (signal?.aborted) throw routeAbortError()
    const status = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/i.exec(head)
    if (!status) throw new TargetConnectError('invalid upstream proxy reply')
    if (status[1] !== '200') {
      const message = `upstream CONNECT ${status[1]}`
      const code = Number(status[1])
      if (code === 401 || code === 402 || code === 403 || code === 407) throw new Error(message)
      throw new TargetConnectError(message)
    }
    return { socket, leftover: reader.release() }
  } catch (error) {
    reader.release()
    if (!socket.destroyed) socket.destroy()
    throw signal?.aborted ? routeAbortError() : error
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
}

async function connectThroughSocks5(
  url: URL,
  user: string,
  pass: string,
  host: string,
  port: number,
  signal?: AbortSignal
): Promise<{ socket: net.Socket; leftover: Buffer }> {
  let address: Buffer
  try {
    address = encodeSocks5Address(host)
  } catch (error) {
    throw new TargetConnectError(errorMessage(error))
  }
  const socket = await connectTcp(
    stripBrackets(url.hostname),
    Number(url.port || 1080),
    false,
    10000,
    signal
  )
  if (signal?.aborted) {
    if (!socket.destroyed) socket.destroy()
    throw routeAbortError()
  }
  const reader = new SocketReader(socket)
  const onAbort = (): void => {
    if (!socket.destroyed) socket.destroy()
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const methods = user || pass ? [0x00, 0x02] : [0x00]
    socket.write(Buffer.from([0x05, methods.length, ...methods]))
    const greeting = await readProxyStep(() => reader.readExact(2))
    if (greeting[0] !== 0x05) throw new TargetConnectError('invalid SOCKS5 reply')
    if (greeting[1] === 0xff) throw new Error('SOCKS5 proxy rejected authentication methods')
    if (greeting[1] === 0x02) {
      const userBytes = Buffer.from(user, 'utf8')
      const passBytes = Buffer.from(pass, 'utf8')
      if (userBytes.length > 255 || passBytes.length > 255) throw new Error('SOCKS5 credentials too long')
      socket.write(
        Buffer.concat([
          Buffer.from([0x01, userBytes.length]),
          userBytes,
          Buffer.from([passBytes.length]),
          passBytes
        ])
      )
      const auth = await readProxyStep(() => reader.readExact(2))
      if (auth[1] !== 0x00) throw new Error('SOCKS5 authentication failed')
    } else if (greeting[1] !== 0x00) {
      throw new Error('SOCKS5 proxy chose an unsupported auth method')
    }

    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), address, portBytes(port)]))
    const reply = await readProxyStep(() => reader.readExact(4))
    if (reply[0] !== 0x05) throw new TargetConnectError('invalid SOCKS5 reply')
    if (reply[1] !== 0x00) throw new TargetConnectError(`SOCKS5 CONNECT failed (${reply[1]})`)
    if (reply[3] === 0x01) await readProxyStep(() => reader.readExact(4 + 2))
    else if (reply[3] === 0x04) await readProxyStep(() => reader.readExact(16 + 2))
    else if (reply[3] === 0x03) {
      const length = await readProxyStep(() => reader.readExact(1))
      await readProxyStep(() => reader.readExact(length[0] + 2))
    } else throw new TargetConnectError('invalid SOCKS5 bound address')
    if (signal?.aborted) throw routeAbortError()
    return { socket, leftover: reader.release() }
  } catch (error) {
    reader.release()
    if (!socket.destroyed) socket.destroy()
    throw signal?.aborted ? routeAbortError() : error
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
}

async function connectThroughSocks4(
  url: URL,
  user: string,
  host: string,
  port: number,
  socks4a: boolean,
  signal?: AbortSignal
): Promise<{ socket: net.Socket; leftover: Buffer }> {
  const ipv4 = parseIpv4(host)
  if (!ipv4 && !socks4a) throw new TargetConnectError('SOCKS4 requires an IPv4 target')
  const socket = await connectTcp(
    stripBrackets(url.hostname),
    Number(url.port || 1080),
    false,
    10000,
    signal
  )
  if (signal?.aborted) {
    if (!socket.destroyed) socket.destroy()
    throw routeAbortError()
  }
  const reader = new SocketReader(socket)
  const onAbort = (): void => {
    if (!socket.destroyed) socket.destroy()
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const parts: Buffer[] = [Buffer.from([0x04, 0x01]), portBytes(port)]
    if (ipv4) {
      parts.push(ipv4)
    } else {
      parts.push(Buffer.from([0x00, 0x00, 0x00, 0x01]))
    }
    parts.push(Buffer.from(`${user}\0`, 'utf8'))
    if (!ipv4) parts.push(Buffer.from(`${host}\0`, 'utf8'))
    socket.write(Buffer.concat(parts))
    const reply = await readProxyStep(() => reader.readExact(8))
    if (reply[1] !== 0x5a) throw new TargetConnectError(`SOCKS4 CONNECT failed (${reply[1]})`)
    if (signal?.aborted) throw routeAbortError()
    return { socket, leftover: reader.release() }
  } catch (error) {
    reader.release()
    if (!socket.destroyed) socket.destroy()
    throw signal?.aborted ? routeAbortError() : error
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
}

export async function connectThroughProxy(
  proxy: BridgeProxy,
  host: string,
  port: number,
  signal?: AbortSignal
): Promise<{ socket: net.Socket; leftover: Buffer }> {
  let url: URL
  try {
    url = new URL(proxy.url)
  } catch {
    throw new Error('invalid upstream proxy URL')
  }
  const scheme = url.protocol.replace(/:$/, '').toLowerCase()
  const user = url.username ? decodeURIComponent(url.username) : ''
  const pass = url.password ? decodeURIComponent(url.password) : ''
  if (scheme === 'http' || scheme === 'https') {
    return connectThroughHttpProxy(url, user, pass, host, port, scheme === 'https', signal)
  }
  if (scheme === 'socks5' || scheme === 'socks5h') {
    return connectThroughSocks5(url, user, pass, host, port, signal)
  }
  if (scheme === 'socks4' || scheme === 'socks4a') {
    return connectThroughSocks4(url, user, host, port, scheme === 'socks4a', signal)
  }
  throw new Error(`unsupported upstream proxy scheme: ${scheme}`)
}

type ParsedRequest = {
  method: string
  targetHost: string
  targetPort: number
  /** Request head to forward inside the tunnel (origin-form for plain HTTP). */
  forwardHead: string
  connect: boolean
}

function parseRequestHead(head: string): ParsedRequest {
  const lines = head.split('\r\n')
  const requestLine = lines[0] ?? ''
  const match = /^([A-Z]+)\s+(\S+)\s+(HTTP\/1\.[01])$/.exec(requestLine)
  if (!match) throw new Error('invalid HTTP proxy request')
  const method = match[1]
  const rawTarget = match[2]
  const version = match[3]
  const headers = lines.slice(1)

  if (method === 'CONNECT') {
    const { host, port } = parseAuthority(rawTarget, 443)
    return { method, targetHost: host, targetPort: port, forwardHead: head, connect: true }
  }

  // This listener is an HTTP proxy, not an origin server: plain HTTP requests
  // must carry an absolute URL (`GET http://host/path`). Origin-form requests
  // (for example a tool pointed straight at the bridge port) used to be routed
  // from their Host header, which turns a request for the bridge itself into a
  // self-connection loop. Reject them explicitly.
  if (!/^https?:\/\//i.test(rawTarget)) {
    throw new Error('HTTP proxy requests must use an absolute http:// URL')
  }
  let targetHost: string
  let targetPort: number
  let originPath: string
  let url: URL
  try {
    url = new URL(rawTarget)
  } catch {
    throw new Error('invalid HTTP proxy URL')
  }
  targetHost = stripBrackets(url.hostname)
  targetPort = Number(url.port || (url.protocol === 'https:' ? 443 : 80))
  originPath = `${url.pathname}${url.search}`
  if (!targetHost || !Number.isInteger(targetPort) || targetPort <= 0 || targetPort > 65535) {
    throw new Error('invalid HTTP target')
  }
  const hasUpgradeHeader = headers.some((line) => /^upgrade:\s*\S/i.test(line))
  const connectionUpgrade = headers.some((line) => {
    if (!/^connection:/i.test(line)) return false
    return line
      .slice(line.indexOf(':') + 1)
      .split(',')
      .some((token) => token.trim().toLowerCase() === 'upgrade')
  })
  const upgrade = hasUpgradeHeader && connectionUpgrade
  const filtered = headers.filter((line) => {
    if (/^proxy-(connection|authorization):/i.test(line)) return false
    if (!upgrade && /^(?:connection|keep-alive):/i.test(line)) return false
    return true
  })
  // A proxy connection carries exactly one rewritten plain-HTTP request. Ask
  // the origin to close after the response so a keep-alive client's next
  // request reconnects and gets rewritten too (instead of leaking the next
  // absolute-form proxy request straight to the origin). Upgrades (WebSocket)
  // stay open and are piped raw after their handshake.
  if (!upgrade) filtered.push('Connection: close')
  return {
    method,
    targetHost,
    targetPort,
    forwardHead: `${method} ${originPath} ${version}\r\n${filtered.join('\r\n')}\r\n\r\n`,
    connect: false
  }
}

function sendProxyError(client: net.Socket, status: number, reason: string, detail: string): void {
  if (client.destroyed) return
  const body = detail
  client.end(
    `HTTP/1.1 ${status} ${reason}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`
  )
}

export class PoolBridge {
  private readonly host: string
  private configuredPort: number
  private actualPort: number
  private readonly pickProxy: BridgeOptions['pickProxy']
  private readonly directWhenEmpty: BridgeOptions['directWhenEmpty']
  private readonly shouldBypass?: BridgeOptions['shouldBypass']
  private readonly resolveHost: NonNullable<BridgeOptions['resolveHost']>
  private readonly isBridgePort?: BridgeOptions['isBridgePort']
  private readonly onProxyFailure: BridgeOptions['onProxyFailure']
  private readonly onAllocated: BridgeOptions['onAllocated']
  private readonly onTunnelEnd: BridgeOptions['onTunnelEnd']
  private readonly onLog: BridgeOptions['onLog']
  private readonly resolvedHosts = new Map<string, { at: number; addresses: string[] }>()
  private server: net.Server | null = null
  private cancelStart: (() => void) | null = null
  private state: BridgeState
  private readonly tunnels = new Set<ActiveTunnel>()
  private readonly pendingProxyRoutes = new Map<
    AbortController,
    { proxyKey: string; startedAt: number }
  >()
  private routeEpoch = 0
  private stopped = false
  private startErrorCode: string | null = null

  constructor(options: BridgeOptions) {
    this.host = options.host ?? '127.0.0.1'
    this.configuredPort = options.port
    this.actualPort = options.port
    this.pickProxy = options.pickProxy
    this.directWhenEmpty = options.directWhenEmpty
    this.shouldBypass = options.shouldBypass
    this.resolveHost = options.resolveHost ?? defaultResolveHost
    this.isBridgePort = options.isBridgePort
    this.onProxyFailure = options.onProxyFailure
    this.onAllocated = options.onAllocated
    this.onTunnelEnd = options.onTunnelEnd
    this.onLog = options.onLog
    this.state = this.freshState()
  }

  private freshState(): BridgeState {
    const port = this.actualPort || this.configuredPort
    return {
      listening: false,
      host: this.host,
      port,
      url: `http://${this.host}:${port}`,
      error: null,
      activeTunnels: 0,
      totalTunnels: 0,
      lastProxyKey: null,
      lastTarget: null,
      lastAt: null,
      recentTunnels: []
    }
  }

  getState(): BridgeState {
    return {
      ...this.state,
      activeTunnels: this.tunnels.size,
      recentTunnels: this.state.recentTunnels.map((entry) => ({
        ...entry,
        failedProxies: [...entry.failedProxies]
      }))
    }
  }

  getStartErrorCode(): string | null {
    return this.startErrorCode
  }

  async start(): Promise<BridgeState> {
    if (this.server) return this.getState()
    this.stopped = false
    this.startErrorCode = null
    this.state = this.freshState()
    const port = this.configuredPort
    const server = net.createServer((socket) => {
      void this.handleClient(socket).catch((error: unknown) => {
        this.onLog?.(`oc-quota bridge: connection handler failed: ${shortError(error)}`)
        if (!socket.destroyed) socket.destroy()
      })
    })
    this.server = server

    await new Promise<void>((resolve) => {
      let settled = false
      const finish = (error: Error | null): void => {
        if (settled) return
        settled = true
        this.cancelStart = null
        server.removeListener('error', onStartError)
        // stop() may win the race while the socket is still binding; the
        // listen callback then never runs, so settle here instead of hanging.
        if (this.stopped) {
          this.state.listening = false
          if (this.server === server) this.server = null
          resolve()
          return
        }
        if (error) {
          const code = (error as NodeJS.ErrnoException | null)?.code
          this.startErrorCode = code ?? null
          this.state.listening = false
          this.state.error =
            code === 'EADDRINUSE'
              ? `bridge port ${port} is already in use; set a different bridge port in Settings`
              : `bridge could not listen on ${this.host}:${port}: ${shortError(error)}`
          if (this.server === server) this.server = null
          try {
            server.close()
          } catch {
            // The server never started listening or was already closed.
          }
          resolve()
          return
        }
        if (!server.listening) {
          this.state.listening = false
          if (this.server === server) this.server = null
          resolve()
          return
        }
        const address = server.address()
        if (address && typeof address === 'object') {
          this.actualPort = address.port
          this.state.port = address.port
          this.state.url = `http://${this.host}:${address.port}`
        }
        this.startErrorCode = null
        this.state.listening = true
        this.state.error = null
        resolve()
      }
      const onStartError = (error: Error): void => finish(error)
      this.cancelStart = () => finish(null)
      server.once('error', onStartError)
      server.listen(port, this.host, () => finish(null))
    })

    if (this.server) {
      this.server.on('error', (error: Error) => {
        this.state.error = `bridge error: ${shortError(error)}`
        this.onLog?.(`oc-quota bridge: ${this.state.error}`)
      })
    }
    return this.getState()
  }

  async stop(): Promise<void> {
    this.stopped = true
    // Capture the server before cancelling a pending start: the start
    // cancellation clears this.server, and the socket still needs closing.
    const server = this.server
    this.server = null
    this.cancelStart?.()
    this.closeTunnels()
    if (!server) {
      this.state.listening = false
      return
    }
    await new Promise<void>((resolve) => {
      let settled = false
      const done = (): void => {
        if (settled) return
        settled = true
        resolve()
      }
      if (!server.listening) {
        // Binding may still be in flight; close() aborts it and fires its
        // callback, but do not depend on that callback to settle stop().
        try {
          server.close(() => done())
        } catch {
          done()
        }
        const timer = setTimeout(done, 250)
        timer.unref?.()
        return
      }
      try {
        server.close(() => done())
      } catch {
        done()
        return
      }
      // `close` waits for open sockets; tunnels were destroyed above, but a
      // client that never sent bytes can still hold a connection.
      try {
        ;(server as net.Server & { closeAllConnections?: () => void }).closeAllConnections?.()
      } catch {
        // Not available on older Node versions.
      }
    }).catch(() => undefined)
    this.state.listening = false
    this.state.activeTunnels = 0
  }

  private abortPendingProxyRoutes(keepProxyKey?: string): void {
    for (const [controller, entry] of [...this.pendingProxyRoutes]) {
      if (keepProxyKey !== undefined && entry.proxyKey === keepProxyKey) continue
      this.pendingProxyRoutes.delete(controller)
      controller.abort()
    }
  }

  closeTunnels(): void {
    this.routeEpoch++
    this.abortPendingProxyRoutes()
    const active = [...this.tunnels]
    this.tunnels.clear()
    this.state.activeTunnels = 0
    for (const tunnel of active) {
      tunnel.entry.active = false
      if (!tunnel.client.destroyed) tunnel.client.destroy()
      if (!tunnel.upstream.destroyed) tunnel.upstream.destroy()
    }
    if (active.length > 0) this.onTunnelEnd?.()
  }

  /**
   * Close proxied tunnels not using the new sticky proxy, leaving bypass/direct
   * connections and any tunnel already on the new proxy untouched. In-flight
   * proxy handshakes for older proxies are aborted so they retry on the new one.
   */
  closeTunnelsExceptProxy(proxyKey: string): number {
    this.routeEpoch++
    this.abortPendingProxyRoutes(proxyKey)
    let closed = 0
    for (const tunnel of [...this.tunnels]) {
      if (tunnel.entry.direct || tunnel.entry.bypass) continue
      if (tunnel.entry.proxyKey === proxyKey) continue
      this.tunnels.delete(tunnel)
      tunnel.entry.active = false
      if (!tunnel.client.destroyed) tunnel.client.destroy()
      if (!tunnel.upstream.destroyed) tunnel.upstream.destroy()
      closed++
    }
    if (closed > 0) {
      this.state.activeTunnels = this.tunnels.size
      this.onTunnelEnd?.()
    }
    return closed
  }

  /**
   * True while a proxied tunnel is handling a request: bytes moved within the
   * request-gap window or the client sent data more recently than the server
   * answered (response pending). A short gap between requests is enough for an
   * automatic rotation.
   */
  hasBusyProxiedTunnels(idleMs: number, pendingMaxMs = 300000, now = Date.now()): boolean {
    for (const route of this.pendingProxyRoutes.values()) {
      // A request still dialing its upstream proxy is in flight even though no
      // relay tunnel exists yet.
      if (now - route.startedAt < pendingMaxMs) return true
    }
    for (const tunnel of this.tunnels) {
      if (tunnel.entry.direct || tunnel.entry.bypass) continue
      const last = Math.max(tunnel.startedAt, tunnel.lastClientAt, tunnel.lastUpstreamAt)
      if (now - last < idleMs) return true
      // The client sent data after the last server bytes and has not seen a
      // response yet (for example the model is still thinking).
      if (tunnel.awaitingResponse && now - tunnel.lastClientAt < pendingMaxMs) {
        return true
      }
    }
    return false
  }

  /**
   * Milliseconds until all recently-active proxied tunnels reach the quiet gap
   * threshold, or null when no tunnel has recent bytes (for example because a
   * request is still awaiting its first response byte). Used to wake rotation
   * exactly when a gap opens instead of polling past it.
   */
  nextProxiedQuietIn(idleMs: number, now = Date.now()): number | null {
    if (this.pendingProxyRoutes.size > 0) return null
    let latest = 0
    for (const tunnel of this.tunnels) {
      if (tunnel.entry.direct || tunnel.entry.bypass) continue
      const last = Math.max(tunnel.startedAt, tunnel.lastClientAt, tunnel.lastUpstreamAt)
      if (now - last < idleMs) latest = Math.max(latest, last)
    }
    if (latest === 0) return null
    return Math.max(1, latest + idleMs - now)
  }

  private async handleClient(client: net.Socket): Promise<void> {
    client.on('error', () => {
      if (!client.destroyed) client.destroy()
    })
    if (this.stopped) {
      client.destroy()
      return
    }
    const remote = client.remoteAddress
    if (remote && remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') {
      client.destroy()
      return
    }
    client.setNoDelay(true)

    let buffer: Buffer = Buffer.alloc(0)
    let routed = false
    const timer = setTimeout(() => {
      if (!routed) client.destroy()
    }, 30000)
    timer.unref?.()

    const onData = (chunk: Buffer): void => {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk
      if (buffer.length > HEADER_LIMIT) {
        clearTimeout(timer)
        client.removeListener('data', onData)
        sendProxyError(client, 431, 'Request Header Fields Too Large', 'request headers too large')
        return
      }
      const index = buffer.indexOf('\r\n\r\n')
      if (index < 0) return
      clearTimeout(timer)
      client.removeListener('data', onData)
      client.pause()
      routed = true
      const head = buffer.subarray(0, index).toString('latin1')
      const rest = buffer.subarray(index + 4)
      buffer = Buffer.alloc(0)
      void this.route(client, head, rest).catch((error: unknown) => {
        this.onLog?.(`oc-quota bridge: request handling failed: ${shortError(error)}`)
        if (!client.destroyed) {
          try {
            sendProxyError(
              client,
              502,
              'Bad Gateway',
              `oc-quota bridge internal error: ${shortError(error)}`
            )
          } catch {
            client.destroy()
          }
        }
      })
    }
    client.on('data', onData)
    client.on('close', () => clearTimeout(timer))
  }

  /** Resolves a hostname, caching results briefly; failures fall back to proxying. */
  private async lookupHost(host: string): Promise<string[]> {
    const key = host.toLowerCase()
    const now = Date.now()
    const cached = this.resolvedHosts.get(key)
    if (cached && now - cached.at < DNS_CACHE_TTL_MS) return cached.addresses
    let timer: ReturnType<typeof setTimeout> | null = null
    let addresses: string[]
    try {
      addresses = await Promise.race([
        this.resolveHost(host),
        new Promise<string[]>((resolve) => {
          timer = setTimeout(() => resolve([]), DNS_LOOKUP_TIMEOUT_MS)
          timer.unref?.()
        })
      ])
    } catch {
      addresses = []
    } finally {
      if (timer) clearTimeout(timer)
    }
    const clean = addresses
      .filter((address): address is string => typeof address === 'string' && address.trim().length > 0)
      .map((address) => address.trim())
    if (this.resolvedHosts.size >= DNS_CACHE_LIMIT) {
      let oldestKey: string | null = null
      let oldestAt = Number.POSITIVE_INFINITY
      for (const [candidate, entry] of this.resolvedHosts) {
        if (entry.at < oldestAt) {
          oldestAt = entry.at
          oldestKey = candidate
        }
      }
      if (oldestKey) this.resolvedHosts.delete(oldestKey)
    }
    this.resolvedHosts.set(key, { at: Date.now(), addresses: clean })
    return clean
  }

  private async route(client: net.Socket, rawHead: string, rest: Buffer): Promise<void> {
    let request: ParsedRequest
    try {
      request = parseRequestHead(rawHead)
    } catch (error) {
      sendProxyError(client, 400, 'Bad Request', shortError(error))
      return
    }
    const target = formatHostPort(request.targetHost, request.targetPort)

    // Telemetry, package registries, loopback/LAN hosts and hostnames that
    // resolve to local/private addresses go direct without touching the pool
    // cursor. Recent tunnels carry the bypass marker for internal accounting.
    let bypass = this.shouldBypass?.(request.targetHost) ?? false
    let dialHost = request.targetHost
    let resolvedAddresses: string[] = []
    const bridgePortTarget = this.isBridgePort?.(request.targetPort) ?? false
    const needsLoopbackCheck =
      bridgePortTarget && !isLoopbackHost(request.targetHost)
    if (
      (!bypass || needsLoopbackCheck) &&
      !net.isIP(stripBrackets(request.targetHost))
    ) {
      resolvedAddresses = await this.lookupHost(request.targetHost)
      if (
        !bypass &&
        resolvedAddresses.length > 0 &&
        resolvedAddresses.every((address) => isAlwaysDirect(address))
      ) {
        bypass = true
        const preferred =
          resolvedAddresses.find((address) => net.isIP(bareHost(address)) === 4) ?? resolvedAddresses[0]
        if (preferred) dialHost = preferred
      }
    }

    // Refuse to proxy back into one of this plugin's own bridge ports on
    // loopback: that would accept a connection on the same listener again and
    // recurse forever ("boom") until the worker runs out of resources.
    const loopbackTarget =
      isLoopbackHost(request.targetHost) ||
      (resolvedAddresses.length > 0
        ? resolvedAddresses.some((address) => isLoopbackHost(address))
        : bypass && dialHost !== request.targetHost && isLoopbackHost(dialHost))
    if (loopbackTarget && bridgePortTarget) {
      const detail = `oc-quota bridge cannot proxy ${target} through itself`
      this.onLog?.(`oc-quota bridge: ${detail}`)
      sendProxyError(client, 502, 'Bad Gateway', detail)
      return
    }

    if (bypass) {
      let upstream: net.Socket
      try {
        upstream = await connectTcp(dialHost, request.targetPort, false)
      } catch (error) {
        const reason = shortError(error)
        this.onLog?.(`oc-quota bridge: bypass connection to ${target} failed: ${reason}`)
        sendProxyError(
          client,
          502,
          'Bad Gateway',
          `oc-quota bridge could not reach ${target} directly: ${reason}`
        )
        return
      }
      if (this.stopped || client.destroyed) {
        if (!upstream.destroyed) upstream.destroy()
        return
      }
      this.startTunnel({
        client,
        upstream,
        target,
        proxyKey: null,
        direct: true,
        bypass: true,
        attempts: 1,
        failedProxies: [],
        request,
        rest,
        leftover: Buffer.alloc(0)
      })
      return
    }

    const exclude = new Set<string>()
    const failedProxies: string[] = []
    let lastError = 'no upstream proxy available'
    let blockedByPool = false
    let attempt = 0
    let rotationRetries = 0

    while (attempt < MAX_ATTEMPTS && rotationRetries < MAX_ATTEMPTS) {
      const routeEpoch = this.routeEpoch
      const picked = this.pickProxy(exclude)
      let proxy = picked.proxy
      let direct = false
      if (!proxy) {
        if (this.directWhenEmpty()) {
          direct = true
        } else {
          lastError = picked.error ?? 'no ready proxy'
          blockedByPool = true
          break
        }
      }

      let upstream: net.Socket
      let leftover: Buffer
      if (direct) {
        try {
          upstream = await connectTcp(request.targetHost, request.targetPort, false)
          leftover = Buffer.alloc(0)
        } catch (error) {
          lastError = shortError(error)
          break
        }
      } else if (proxy) {
        const chosen = proxy
        exclude.add(chosen.key)
        const controller = new AbortController()
        this.pendingProxyRoutes.set(controller, { proxyKey: chosen.key, startedAt: Date.now() })
        try {
          const opened = await connectThroughProxy(
            chosen,
            request.targetHost,
            request.targetPort,
            controller.signal
          )
          if (this.routeEpoch !== routeEpoch) {
            if (!opened.socket.destroyed) opened.socket.destroy()
            exclude.delete(chosen.key)
            if (this.stopped || client.destroyed) {
              if (!client.destroyed) client.destroy()
              return
            }
            rotationRetries++
            continue
          }
          upstream = opened.socket
          leftover = opened.leftover
        } catch (error) {
          if (this.routeEpoch !== routeEpoch) {
            exclude.delete(chosen.key)
            if (this.stopped || client.destroyed) {
              if (!client.destroyed) client.destroy()
              return
            }
            rotationRetries++
            continue
          }
          lastError = shortError(error)
          failedProxies.push(chosen.key)
          this.onProxyFailure(chosen.key, `bridge: ${lastError}`, {
            target,
            kind: error instanceof TargetConnectError ? 'target' : 'proxy'
          })
          if (this.stopped) {
            sendProxyError(client, 503, 'Service Unavailable', 'bridge stopped')
            return
          }
          attempt++
          continue
        } finally {
          this.pendingProxyRoutes.delete(controller)
        }
      } else {
        break
      }

      if (this.stopped || client.destroyed) {
        if (!upstream.destroyed) upstream.destroy()
        return
      }

      this.startTunnel({
        client,
        upstream,
        target,
        proxyKey: direct ? null : (proxy?.key ?? null),
        direct,
        bypass: false,
        attempts: attempt + 1,
        failedProxies: [...failedProxies],
        request,
        rest,
        leftover
      })
      return
    }

    // No upstream could be reached (or the pool is empty in block mode).
    const status = blockedByPool ? 503 : 502
    const reason = status === 503 ? 'Service Unavailable' : 'Bad Gateway'
    this.onLog?.(`oc-quota bridge: ${reason} for ${target}: ${lastError}`)
    sendProxyError(
      client,
      status,
      reason,
      status === 503
        ? `oc-quota pool: ${lastError}`
        : `oc-quota bridge could not reach ${target}: ${lastError}`
    )
  }

  private startTunnel(input: {
    client: net.Socket
    upstream: net.Socket
    target: string
    proxyKey: string | null
    direct: boolean
    bypass: boolean
    attempts: number
    failedProxies: string[]
    request: ParsedRequest
    rest: Buffer
    leftover: Buffer
  }): void {
    const {
      client,
      upstream,
      target,
      proxyKey,
      direct,
      bypass,
      attempts,
      failedProxies,
      request,
      rest,
      leftover
    } = input
    const at = Date.now()
    const entry: BridgeTunnel = {
      at,
      proxyKey,
      target,
      direct,
      bypass,
      attempts,
      failedOver: failedProxies.length > 0,
      failedProxies,
      active: true
    }
    const tunnel: ActiveTunnel = {
      client,
      upstream,
      target,
      proxyKey: proxyKey ?? 'direct',
      entry,
      startedAt: at,
      lastClientAt: at,
      lastUpstreamAt: at,
      awaitingResponse: !request.connect || rest.length > 0
    }
    this.tunnels.add(tunnel)
    this.state.activeTunnels = this.tunnels.size
    this.state.totalTunnels++
    this.state.recentTunnels.unshift(entry)
    if (this.state.recentTunnels.length > 20) this.state.recentTunnels.length = 20
    if (!bypass) {
      this.state.lastProxyKey = proxyKey
      this.state.lastTarget = target
      this.state.lastAt = at
    }
    this.onAllocated({
      proxyKey,
      target,
      at,
      direct
    })
    this.onLog?.(
      bypass
        ? `oc-quota bridge: direct (bypass) → ${target}`
        : direct
          ? `oc-quota bridge: direct connection to ${target} (no proxy ready)`
          : `oc-quota bridge: ${proxyKey} → ${target}${
              failedProxies.length ? ` (failover after ${failedProxies.join(', ')} failed)` : ''
            }`
    )

    let counted = false
    const cleanup = (): void => {
      if (counted) return
      counted = true
      entry.active = false
      this.tunnels.delete(tunnel)
      this.state.activeTunnels = this.tunnels.size
      if (!client.destroyed) client.destroy()
      if (!upstream.destroyed) upstream.destroy()
      this.onTunnelEnd?.()
    }
    client.once('error', cleanup)
    client.once('close', cleanup)
    upstream.once('error', cleanup)
    upstream.once('close', cleanup)
    client.on('data', () => {
      tunnel.lastClientAt = Date.now()
      tunnel.awaitingResponse = true
    })
    upstream.on('data', () => {
      tunnel.lastUpstreamAt = Date.now()
      tunnel.awaitingResponse = false
    })

    upstream.setNoDelay(true)
    if (request.connect) {
      client.write('HTTP/1.1 200 Connection Established\r\nProxy-Agent: oc-quota-pool\r\n\r\n')
      if (leftover.length) client.write(leftover)
      if (rest.length) upstream.write(rest)
    } else {
      upstream.write(request.forwardHead)
      if (rest.length) upstream.write(rest)
      if (leftover.length) client.write(leftover)
    }
    client.pipe(upstream)
    upstream.pipe(client)
    client.resume()
  }
}
