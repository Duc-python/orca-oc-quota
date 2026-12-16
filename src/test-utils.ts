import net from 'node:net'

export type FakeProxyRequest = {
  target: string
  authorization: string
  data: string[]
}

export type FakeHttpProxy = {
  port: number
  requests: FakeProxyRequest[]
  close: () => Promise<void>
}

/** Minimal HTTP CONNECT upstream proxy that echoes tunnel bytes, for tests. */
export async function startFakeHttpProxy(): Promise<FakeHttpProxy> {
  const requests: FakeProxyRequest[] = []
  const sockets = new Set<net.Socket>()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => socket.destroy())
    let pending = ''
    let established = false
    let request: FakeProxyRequest | null = null
    socket.on('data', (chunk: Buffer) => {
      if (established) {
        request?.data.push(chunk.toString('latin1'))
        socket.write(chunk)
        return
      }
      pending += chunk.toString('latin1')
      const index = pending.indexOf('\r\n\r\n')
      if (index < 0) return
      const head = pending.slice(0, index)
      const first = head.split('\r\n')[0] ?? ''
      request = {
        target: /^CONNECT\s+(\S+)/.exec(first)?.[1] ?? first,
        authorization: /^Proxy-Authorization:\s*(.+)$/im.exec(head)?.[1] ?? '',
        data: []
      }
      requests.push(request)
      established = true
      const rest = pending.slice(index + 4)
      pending = ''
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (rest) {
        request.data.push(rest)
        socket.write(rest)
      }
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  return {
    port,
    requests,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}

/** Minimal HTTP CONNECT proxy that relays every tunnel to a fixed local port, for tests. */
export async function startRelayingHttpProxy(targetPort: number): Promise<FakeHttpProxy> {
  const requests: FakeProxyRequest[] = []
  const sockets = new Set<net.Socket>()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => socket.destroy())
    let pending = ''
    let established = false
    let upstream: net.Socket | null = null
    socket.on('data', (chunk: Buffer) => {
      if (established) {
        upstream?.write(chunk)
        return
      }
      pending += chunk.toString('latin1')
      const index = pending.indexOf('\r\n\r\n')
      if (index < 0) return
      const head = pending.slice(0, index)
      const first = head.split('\r\n')[0] ?? ''
      const target = /^CONNECT\s+(\S+)/.exec(first)?.[1] ?? first
      const rest = pending.slice(index + 4)
      pending = ''
      established = true
      requests.push({ target, authorization: '', data: [] })
      upstream = net.connect({ host: '127.0.0.1', port: targetPort }, () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (rest) upstream?.write(Buffer.from(rest, 'latin1'))
      })
      upstream.on('data', (data) => socket.write(data))
      upstream.on('error', () => socket.destroy())
      upstream.on('close', () => socket.destroy())
      socket.on('close', () => upstream?.destroy())
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  return {
    port,
    requests,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}

/** Minimal SOCKS5 proxy (no-auth or user/pass) that echoes tunnel bytes. */
export async function startFakeSocks5Proxy(options: {
  username?: string
  password?: string
} = {}): Promise<FakeHttpProxy> {
  const requests: FakeProxyRequest[] = []
  const sockets = new Set<net.Socket>()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => socket.destroy())
    let state: 'greeting' | 'auth' | 'request' | 'tunnel' = 'greeting'
    let buffer: Buffer = Buffer.alloc(0)
    let request: FakeProxyRequest | null = null
    socket.on('data', (chunk: Buffer) => {
      if (state === 'tunnel') {
        request?.data.push(chunk.toString('latin1'))
        socket.write(chunk)
        return
      }
      buffer = Buffer.concat([buffer, chunk])
      if (state === 'greeting') {
        if (buffer.length < 2 || buffer.length < 2 + buffer[1]) return
        const methods = [...buffer.subarray(2, 2 + buffer[1])]
        buffer = buffer.subarray(2 + buffer[1])
        const needsAuth = Boolean(options.username)
        if (needsAuth) {
          if (!methods.includes(0x02)) {
            socket.end(Buffer.from([0x05, 0xff]))
            return
          }
          socket.write(Buffer.from([0x05, 0x02]))
          state = 'auth'
        } else {
          socket.write(Buffer.from([0x05, 0x00]))
          state = 'request'
        }
      }
      if (state === 'auth') {
        if (buffer.length < 2) return
        const ulen = buffer[1]
        if (buffer.length < 3 + ulen) return
        const plen = buffer[2 + ulen]
        if (buffer.length < 3 + ulen + plen) return
        const user = buffer.subarray(2, 2 + ulen).toString('utf8')
        const pass = buffer.subarray(3 + ulen, 3 + ulen + plen).toString('utf8')
        buffer = buffer.subarray(3 + ulen + plen)
        if (user !== options.username || pass !== options.password) {
          socket.end(Buffer.from([0x01, 0x01]))
          return
        }
        socket.write(Buffer.from([0x01, 0x00]))
        state = 'request'
      }
      if (state === 'request') {
        if (buffer.length < 5) return
        const atyp = buffer[3]
        let host = ''
        let offset = 4
        if (atyp === 1) {
          if (buffer.length < 4 + 4 + 2) return
          host = [...buffer.subarray(4, 8)].join('.')
          offset = 8
        } else if (atyp === 3) {
          const len = buffer[4]
          if (buffer.length < 5 + len + 2) return
          host = buffer.subarray(5, 5 + len).toString('utf8')
          offset = 5 + len
        } else if (atyp === 4) {
          if (buffer.length < 4 + 16 + 2) return
          host = [...buffer.subarray(4, 20)].join('.')
          offset = 20
        } else {
          socket.end()
          return
        }
        const port = buffer.readUInt16BE(offset)
        const rest = buffer.subarray(offset + 2)
        buffer = Buffer.alloc(0)
        request = { target: `${host}:${port}`, authorization: '', data: [] }
        requests.push(request)
        socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]))
        state = 'tunnel'
        if (rest.length) {
          request.data.push(rest.toString('latin1'))
          socket.write(rest)
        }
      }
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  return {
    port,
    requests,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}

export type TunnelClient = {
  socket: net.Socket
  status: string
  write: (text: string) => void
  nextData: (timeoutMs?: number) => Promise<string>
  closed: Promise<void>
  close: () => void
}

/** Opens a CONNECT tunnel through a local HTTP proxy and resolves after its response head. */
export function openBridgeTunnel(proxyUrl: string, target = 'example.com:443'): Promise<TunnelClient> {
  const url = new URL(proxyUrl)
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: url.hostname, port: Number(url.port) })
    let head = Buffer.alloc(0)
    let incoming = ''
    let waiters: { resolve: (text: string) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }[] = []
    let settled = false
    let closedResolve: () => void = () => undefined
    const closed = new Promise<void>((resolveClosed) => {
      closedResolve = resolveClosed
    })
    const flush = (): void => {
      if (!incoming || !waiters.length) return
      const text = incoming
      incoming = ''
      const waiter = waiters.shift()!
      clearTimeout(waiter.timer)
      waiter.resolve(text)
    }
    socket.on('data', (chunk: Buffer) => {
      if (!settled) {
        head = Buffer.concat([head, chunk])
        const index = head.indexOf('\r\n\r\n')
        if (index < 0) return
        const headText = head.subarray(0, index).toString('latin1')
        const rest = head.subarray(index + 4).toString('latin1')
        settled = true
        if (rest) incoming += rest
        const status = headText.split('\r\n')[0] ?? ''
        resolve({
          socket,
          status,
          write: (text: string) => socket.write(text),
          nextData: (timeoutMs = 5000) =>
            new Promise<string>((resolveData, rejectData) => {
              if (incoming) {
                const text = incoming
                incoming = ''
                resolveData(text)
                return
              }
              const timer = setTimeout(() => {
                waiters = waiters.filter((entry) => entry.timer !== timer)
                rejectData(new Error('timed out waiting for tunnel data'))
              }, timeoutMs)
              waiters.push({ resolve: resolveData, reject: rejectData, timer })
            }),
          closed,
          close: () => socket.destroy()
        })
        flush()
        return
      }
      incoming += chunk.toString('latin1')
      flush()
    })
    socket.on('close', () => {
      closedResolve()
      if (!settled) reject(new Error('bridge closed before responding'))
      for (const waiter of waiters) {
        clearTimeout(waiter.timer)
        waiter.reject(new Error('tunnel closed'))
      }
      waiters = []
    })
    socket.on('error', (error) => {
      if (!settled) reject(error)
    })
    socket.on('connect', () => {
      socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`)
    })
  })
}

/** Reserves then releases a loopback port so connections to it fail fast. */
export async function unusedPort(): Promise<number> {
  const server = net.createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}
