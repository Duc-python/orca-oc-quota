// End-to-end exit-IP check: opens a CONNECT tunnel through the live local bridge
// (so the request really goes through whichever proxy the bridge would use for
// Chat UI traffic), then requests a plain HTTP endpoint returning the exit IP.
import net from 'node:net'

export type ExitCheckTarget = {
  host: string
  port: number
  path?: string
}

export type ExitCheckResult = {
  ip: string
  latencyMs: number
}

export const DEFAULT_EXIT_CHECK_TARGET: ExitCheckTarget = {
  host: 'api.ipify.org',
  port: 80,
  path: '/'
}

const MAX_RESPONSE_BYTES = 65536

function parseBridgeUrl(bridgeUrl: string): { host: string; port: number } {
  const url = new URL(bridgeUrl)
  const host = url.hostname
  const port = Number(url.port || 80)
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error('local bridge URL is invalid')
  }
  return { host, port }
}

function authority(host: string, port: number): string {
  return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`
}

function decodeChunked(body: string): string {
  let rest = body
  let out = ''
  for (;;) {
    const lineEnd = rest.indexOf('\r\n')
    if (lineEnd < 0) break
    const size = Number.parseInt(rest.slice(0, lineEnd).split(';')[0].trim(), 16)
    if (!Number.isFinite(size) || size <= 0) break
    rest = rest.slice(lineEnd + 2)
    if (rest.length < size) {
      out += rest
      break
    }
    out += rest.slice(0, size)
    rest = rest.slice(size + 2)
  }
  return out
}

function parseHttpResponse(raw: string): { status: number; body: string } {
  const split = raw.indexOf('\r\n\r\n')
  if (split < 0) throw new Error('incomplete HTTP response from exit check')
  const head = raw.slice(0, split)
  let body = raw.slice(split + 4)
  const lines = head.split('\r\n')
  const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})/.exec(lines[0] ?? '')
  if (!statusMatch) throw new Error('invalid HTTP response from exit check')
  if (lines.some((line) => /^transfer-encoding:\s*chunked\b/i.test(line))) body = decodeChunked(body)
  return { status: Number(statusMatch[1]), body }
}

function cleanBody(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 160)
}

export async function checkExitThroughBridge(
  bridgeUrl: string,
  target: ExitCheckTarget = DEFAULT_EXIT_CHECK_TARGET,
  timeoutMs = 12000
): Promise<ExitCheckResult> {
  const bridge = parseBridgeUrl(bridgeUrl)
  const started = Date.now()
  const path = target.path ?? '/'
  const hostHeader = target.port === 80 ? target.host : authority(target.host, target.port)

  return new Promise((resolve, reject) => {
    let settled = false
    let connected = false
    let gotConnectReply = false
    let buffer: Buffer = Buffer.alloc(0)
    const socket = net.connect({ host: bridge.host, port: bridge.port })

    const finish = (error: Error | null, result?: ExitCheckResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.removeAllListeners()
      socket.on('error', () => undefined)
      socket.destroy()
      if (error) reject(error)
      else resolve(result!)
    }

    const timer = setTimeout(() => {
      finish(new Error(`exit check timed out after ${Math.round(timeoutMs / 1000)}s`))
    }, timeoutMs)
    timer.unref?.()

    socket.on('connect', () => {
      connected = true
      socket.setNoDelay(true)
      const targetAuthority = authority(target.host, target.port)
      socket.write(`CONNECT ${targetAuthority} HTTP/1.1\r\nHost: ${targetAuthority}\r\n\r\n`)
    })

    socket.on('data', (chunk: Buffer) => {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk
      if (buffer.length > MAX_RESPONSE_BYTES) {
        finish(new Error('exit check response too large'))
        return
      }
      if (!gotConnectReply) {
        const headEnd = buffer.indexOf('\r\n\r\n')
        if (headEnd < 0) return
        const head = buffer.subarray(0, headEnd).toString('latin1')
        const rest = buffer.subarray(headEnd + 4)
        const statusLine = head.split('\r\n')[0] ?? ''
        const status = /^HTTP\/1\.[01]\s+(\d{3})/.exec(statusLine)
        if (!status) {
          finish(new Error('invalid reply from the local bridge'))
          return
        }
        if (status[1] !== '200') {
          const detail = cleanBody(rest.toString('utf8')) || statusLine
          finish(new Error(`local bridge answered ${status[1]}: ${detail}`))
          return
        }
        gotConnectReply = true
        buffer = Buffer.alloc(0)
        socket.write(
          `GET ${path} HTTP/1.1\r\nHost: ${hostHeader}\r\nUser-Agent: oc-quota-bridge-check\r\nAccept: text/plain\r\nConnection: close\r\n\r\n`
        )
        return
      }
      if (buffer.length >= MAX_RESPONSE_BYTES) {
        // Enough for a small plain-text IP response; finish parsing what we have.
        socket.destroy()
      }
    })

    socket.on('end', () => {
      if (!gotConnectReply) {
        finish(new Error('local bridge closed before opening the tunnel'))
        return
      }
      try {
        const response = parseHttpResponse(buffer.toString('utf8'))
        if (response.status !== 200) {
          finish(
            new Error(
              `exit check endpoint answered ${response.status}${response.body ? `: ${cleanBody(response.body)}` : ''}`
            )
          )
          return
        }
        const ip = response.body.trim()
        if (!net.isIP(ip)) {
          finish(new Error(`exit check endpoint returned no IP address`))
          return
        }
        finish(null, { ip, latencyMs: Math.max(0, Date.now() - started) })
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)))
      }
    })

    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (!connected) {
        finish(new Error(`could not reach the local bridge (${error.code ?? error.message})`))
        return
      }
      if (!gotConnectReply) {
        finish(new Error(`local bridge connection failed (${error.code ?? error.message})`))
        return
      }
      // An abrupt close after the response is fine if we already have a full response.
      const raw = buffer.toString('utf8')
      if (raw.includes('\r\n\r\n')) {
        try {
          const response = parseHttpResponse(raw)
          const ip = response.body.trim()
          if (response.status === 200 && net.isIP(ip)) {
            finish(null, { ip, latencyMs: Math.max(0, Date.now() - started) })
            return
          }
        } catch {
          // fall through to the error below
        }
      }
      finish(new Error(`bridge exit check failed (${error.code ?? error.message})`))
    })

    socket.on('close', () => {
      if (settled) return
      // Some servers close without a clean 'end'; try parsing whatever arrived.
      if (gotConnectReply) {
        try {
          const response = parseHttpResponse(buffer.toString('utf8'))
          const ip = response.body.trim()
          if (response.status === 200 && net.isIP(ip)) {
            finish(null, { ip, latencyMs: Math.max(0, Date.now() - started) })
            return
          }
          finish(new Error(`exit check failed with HTTP ${response.status}`))
          return
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)))
          return
        }
      }
      finish(new Error('local bridge closed before the exit check finished'))
    })
  })
}
