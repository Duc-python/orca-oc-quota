import { createServer as createHttpServer } from 'node:http'
import net from 'node:net'
import { assert, test } from 'orca/testing'
import { PoolBridge, type BridgeAllocation, type BridgeProxy, type ProxyFailureInfo } from './bridge'
import {
  openBridgeTunnel,
  startFakeHttpProxy,
  startFakeSocks5Proxy,
  unusedPort
} from './test-utils'

async function waitFor<T>(check: () => T | Promise<T>, timeoutMs = 5000): Promise<T> {
  const started = Date.now()
  let lastError: unknown
  while (Date.now() - started < timeoutMs) {
    try {
      return await check()
    } catch (error) {
      lastError = error
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }
  throw lastError instanceof Error ? lastError : new Error('waitFor timed out')
}

function bridgeFor(
  pickProxy: (exclude: ReadonlySet<string>) => { proxy: BridgeProxy | null; error: string | null },
  options: {
    directWhenEmpty?: boolean
    onFailure?: (key: string, note: string, info: ProxyFailureInfo) => void
    onAllocated?: (allocation: BridgeAllocation) => void
    shouldBypass?: (host: string) => boolean
    resolveHost?: (host: string) => Promise<string[]>
    isBridgePort?: (port: number) => boolean
    onLog?: (message: string) => void
  } = {}
): PoolBridge {
  return new PoolBridge({
    port: 0,
    pickProxy,
    directWhenEmpty: () => options.directWhenEmpty ?? false,
    shouldBypass: options.shouldBypass,
    resolveHost: options.resolveHost ?? (async () => []),
    isBridgePort: options.isBridgePort,
    onProxyFailure: (key, note, info) => options.onFailure?.(key, note, info),
    onAllocated: (allocation) => options.onAllocated?.(allocation),
    onLog: options.onLog ?? (() => undefined)
  })
}

test('PoolBridge tunnels CONNECT bytes through an authenticated HTTP upstream', async () => {
  const upstream = await startFakeHttpProxy()
  const allocations: BridgeAllocation[] = []
  const key = `127.0.0.1:${upstream.port}`
  const bridge = bridgeFor(
    () => ({ proxy: { key, url: `http://user:pass@127.0.0.1:${upstream.port}` }, error: null }),
    { onAllocated: (allocation) => allocations.push(allocation) }
  )
  try {
    const state = await bridge.start()
    assert.equal(state.listening, true)
    assert.equal(state.error, null)
    assert.equal(state.port > 0, true)
    assert.equal(state.url, `http://127.0.0.1:${state.port}`)

    const tunnel = await openBridgeTunnel(state.url, 'example.com:443')
    assert.match(tunnel.status, /^HTTP\/1\.1 200 /)
    tunnel.write('ping through pool')
    assert.equal(await tunnel.nextData(), 'ping through pool')

    assert.equal(upstream.requests.length, 1)
    assert.equal(upstream.requests[0].target, 'example.com:443')
    assert.equal(
      upstream.requests[0].authorization,
      `Basic ${Buffer.from('user:pass', 'utf8').toString('base64')}`
    )
    assert.deepEqual(allocations, [
      { proxyKey: key, target: 'example.com:443', at: allocations[0].at, direct: false }
    ])

    const live = bridge.getState()
    assert.equal(live.activeTunnels, 1)
    assert.equal(live.totalTunnels, 1)
    assert.equal(live.lastProxyKey, key)
    assert.equal(live.lastTarget, 'example.com:443')

    tunnel.close()
    await tunnel.closed
    await waitFor(() => bridge.getState().activeTunnels === 0)

    // closeTunnels ends established connections so the next request reconnects.
    const second = await openBridgeTunnel(state.url, 'api.example.com:443')
    second.write('again')
    assert.equal(await second.nextData(), 'again')
    assert.equal(bridge.getState().activeTunnels, 1)
    bridge.closeTunnels()
    await second.closed
    assert.equal(bridge.getState().activeTunnels, 0)
  } finally {
    await bridge.stop()
    await upstream.close()
  }
})

test('PoolBridge classifies a per-target CONNECT 502 separately from a proxy failure', async () => {
  const rejecting = net.createServer((socket) => {
    socket.once('data', () => {
      socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n')
    })
  })
  await new Promise<void>((resolve) => rejecting.listen(0, '127.0.0.1', resolve))
  const rejectingAddress = rejecting.address()
  const rejectingPort = typeof rejectingAddress === 'object' && rejectingAddress ? rejectingAddress.port : 0
  const upstream = await startFakeHttpProxy()
  const badKey = `127.0.0.1:${rejectingPort}`
  const goodKey = `127.0.0.1:${upstream.port}`
  const failures: { key: string; note: string; info: ProxyFailureInfo }[] = []
  const bridge = bridgeFor(
    (exclude) => {
      if (!exclude.has(badKey)) {
        return { proxy: { key: badKey, url: `http://127.0.0.1:${rejectingPort}` }, error: null }
      }
      return { proxy: { key: goodKey, url: `http://127.0.0.1:${upstream.port}` }, error: null }
    },
    { onFailure: (key, note, info) => failures.push({ key, note, info }) }
  )
  try {
    const state = await bridge.start()
    const tunnel = await openBridgeTunnel(state.url, 'blocked.example:443')
    assert.match(tunnel.status, /^HTTP\/1\.1 200 /)
    tunnel.write('works')
    assert.equal(await tunnel.nextData(), 'works')
    assert.equal(failures.length, 1)
    assert.equal(failures[0].key, badKey)
    assert.equal(failures[0].note, 'bridge: upstream CONNECT 502')
    assert.deepEqual(failures[0].info, { target: 'blocked.example:443', kind: 'target' })
    tunnel.close()
  } finally {
    await bridge.stop()
    await upstream.close()
    await new Promise<void>((resolve) => rejecting.close(() => resolve()))
  }
})

test('PoolBridge treats a proxy closing the CONNECT handshake as a target failure', async () => {
  const closing = net.createServer((socket) => {
    socket.once('data', () => socket.destroy())
  })
  await new Promise<void>((resolve) => closing.listen(0, '127.0.0.1', resolve))
  const closingAddress = closing.address()
  const closingPort = typeof closingAddress === 'object' && closingAddress ? closingAddress.port : 0
  const upstream = await startFakeHttpProxy()
  const badKey = `127.0.0.1:${closingPort}`
  const goodKey = `127.0.0.1:${upstream.port}`
  const failures: { key: string; note: string; info: ProxyFailureInfo }[] = []
  const bridge = bridgeFor(
    (exclude) => {
      if (!exclude.has(badKey)) {
        return { proxy: { key: badKey, url: `http://127.0.0.1:${closingPort}` }, error: null }
      }
      return { proxy: { key: goodKey, url: `http://127.0.0.1:${upstream.port}` }, error: null }
    },
    { onFailure: (key, note, info) => failures.push({ key, note, info }) }
  )
  try {
    const state = await bridge.start()
    const tunnel = await openBridgeTunnel(state.url, 'blocked.example:443')
    assert.match(tunnel.status, /^HTTP\/1\.1 200 /)
    tunnel.write('works')
    assert.equal(await tunnel.nextData(), 'works')
    assert.equal(failures.length, 1)
    assert.equal(failures[0].key, badKey)
    assert.match(failures[0].note, /^bridge: upstream closed during handshake/)
    assert.deepEqual(failures[0].info, { target: 'blocked.example:443', kind: 'target' })
    tunnel.close()
  } finally {
    await bridge.stop()
    await upstream.close()
    await new Promise<void>((resolve) => closing.close(() => resolve()))
  }
})

test('PoolBridge forwards plain HTTP requests in origin form without proxy headers', async () => {
  const upstream = await startFakeHttpProxy()
  const bridge = bridgeFor(() => ({
    proxy: { key: `127.0.0.1:${upstream.port}`, url: `http://127.0.0.1:${upstream.port}` },
    error: null
  }))
  try {
    const state = await bridge.start()
    const client = net.connect({ host: '127.0.0.1', port: state.port })
    let received = ''
    client.on('data', (chunk: Buffer) => {
      received += chunk.toString('latin1')
    })
    await new Promise<void>((resolve) => client.once('connect', () => resolve()))
    client.write(
      'GET http://example.com/path?q=1 HTTP/1.1\r\nHost: example.com\r\nX-Keep: yes\r\nProxy-Connection: keep-alive\r\nProxy-Authorization: Basic x\r\n\r\n'
    )
    await waitFor(() => {
      assert.match(received, /X-Keep: yes/)
    })
    assert.match(received, /^GET \/path\?q=1 HTTP\/1\.1\r\n/)
    assert.equal(received.includes('Proxy-Connection'), false)
    assert.equal(received.includes('Proxy-Authorization'), false)
    assert.equal(upstream.requests[0].target, 'example.com:80')
    client.destroy()
  } finally {
    await bridge.stop()
    await upstream.close()
  }
})

test('PoolBridge speaks SOCKS5 with username/password upstreams', async () => {
  const upstream = await startFakeSocks5Proxy({ username: 'alice', password: 's3cr:et' })
  const bridge = bridgeFor(() => ({
    proxy: {
      key: `127.0.0.1:${upstream.port}`,
      url: `socks5://alice:s3cr%3Aet@127.0.0.1:${upstream.port}`
    },
    error: null
  }))
  try {
    const state = await bridge.start()
    const tunnel = await openBridgeTunnel(state.url, 'chat.example.net:443')
    assert.match(tunnel.status, /^HTTP\/1\.1 200 /)
    tunnel.write('socks payload')
    assert.equal(await tunnel.nextData(), 'socks payload')
    assert.equal(upstream.requests.length, 1)
    assert.equal(upstream.requests[0].target, 'chat.example.net:443')
    tunnel.close()
  } finally {
    await bridge.stop()
    await upstream.close()
  }
})

test('PoolBridge fails over from an unreachable proxy, reports it and tries the next', async () => {
  const upstream = await startFakeHttpProxy()
  const deadPort = await unusedPort()
  const deadKey = `127.0.0.1:${deadPort}`
  const goodKey = `127.0.0.1:${upstream.port}`
  const candidates: BridgeProxy[] = [
    { key: deadKey, url: `http://127.0.0.1:${deadPort}` },
    { key: goodKey, url: `http://127.0.0.1:${upstream.port}` }
  ]
  const failures: { key: string; note: string }[] = []
  const bridge = bridgeFor(
    (exclude) => {
      const proxy = candidates.find((candidate) => !exclude.has(candidate.key)) ?? null
      return { proxy, error: proxy ? null : 'no proxy ready (all cooling)' }
    },
    { onFailure: (key, note) => failures.push({ key, note }) }
  )
  try {
    const state = await bridge.start()
    const tunnel = await openBridgeTunnel(state.url, 'example.com:443')
    assert.match(tunnel.status, /^HTTP\/1\.1 200 /)
    tunnel.write('ok')
    assert.equal(await tunnel.nextData(), 'ok')
    assert.equal(failures.length, 1)
    assert.equal(failures[0].key, deadKey)
    assert.match(failures[0].note, /^bridge: /)
    const snap = bridge.getState()
    assert.equal(snap.activeTunnels, 1)
    assert.equal(snap.lastProxyKey, goodKey)
    tunnel.close()
  } finally {
    await bridge.stop()
    await upstream.close()
  }
})

test('PoolBridge answers 503 when the pool is blocked and connects direct when allowed', async () => {
  const blocked = bridgeFor(() => ({ proxy: null, error: 'no proxy ready (all cooling)' }))
  try {
    const state = await blocked.start()
    const tunnel = await openBridgeTunnel(state.url, 'example.com:443')
    assert.match(tunnel.status, /^HTTP\/1\.1 503 /)
    assert.match(await tunnel.nextData(), /no proxy ready \(all cooling\)/)
    assert.equal(blocked.getState().totalTunnels, 0)
  } finally {
    await blocked.stop()
  }

  const echo = net.createServer((socket) => {
    socket.on('data', (chunk) => socket.write(chunk))
    socket.on('error', () => undefined)
  })
  await new Promise<void>((resolve) => echo.listen(0, '127.0.0.1', () => resolve()))
  const address = echo.address()
  const echoPort = typeof address === 'object' && address ? address.port : 0
  const allocations: BridgeAllocation[] = []
  const direct = bridgeFor(() => ({ proxy: null, error: 'proxy list is empty' }), {
    directWhenEmpty: true,
    onAllocated: (allocation) => allocations.push(allocation)
  })
  try {
    const state = await direct.start()
    const tunnel = await openBridgeTunnel(state.url, `127.0.0.1:${echoPort}`)
    assert.match(tunnel.status, /^HTTP\/1\.1 200 /)
    tunnel.write('direct')
    assert.equal(await tunnel.nextData(), 'direct')
    assert.equal(allocations.length, 1)
    assert.equal(allocations[0].direct, true)
    assert.equal(allocations[0].proxyKey, null)
    assert.equal(direct.getState().lastProxyKey, null)
    tunnel.close()
  } finally {
    await direct.stop()
    await new Promise<void>((resolve) => echo.close(() => resolve()))
  }
})

test('PoolBridge settles start when stopped while still binding and can restart', async () => {
  const bridge = bridgeFor(() => ({ proxy: null, error: 'no proxy ready' }))
  const starting = bridge.start()
  const stopping = bridge.stop()
  const [state] = await Promise.all([starting, stopping])
  assert.equal(state.listening, false)
  assert.equal(bridge.getState().listening, false)
  assert.equal(bridge.getState().activeTunnels, 0)

  const restarted = await bridge.start()
  assert.equal(restarted.listening, true)
  assert.equal(restarted.error, null)
  await bridge.stop()
  assert.equal(bridge.getState().listening, false)
})

test('PoolBridge reports a bind error instead of throwing and can retry on another port', async () => {
  const busy = net.createServer()
  await new Promise<void>((resolve) => busy.listen(0, '127.0.0.1', () => resolve()))
  const address = busy.address()
  const busyPort = typeof address === 'object' && address ? address.port : 0
  const bridge = new PoolBridge({
    port: busyPort,
    pickProxy: () => ({ proxy: null, error: null }),
    directWhenEmpty: () => false,
    onProxyFailure: () => undefined,
    onAllocated: () => undefined
  })
  try {
    const state = await bridge.start()
    assert.equal(state.listening, false)
    assert.equal(state.port, busyPort)
    assert.match(state.error ?? '', /already in use/)
    assert.equal(bridge.getStartErrorCode(), 'EADDRINUSE')
    await bridge.stop()
    const retried = new PoolBridge({
      port: 0,
      pickProxy: () => ({ proxy: null, error: null }),
      directWhenEmpty: () => false,
      onProxyFailure: () => undefined,
      onAllocated: () => undefined
    })
    const retriedState = await retried.start()
    assert.equal(retriedState.listening, true)
    assert.equal(retriedState.error, null)
    assert.equal(retried.getStartErrorCode(), null)
    await retried.stop()
  } finally {
    await new Promise<void>((resolve) => busy.close(() => resolve()))
  }
})

function readUntilClose(socket: net.Socket, timeoutMs = 2000): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = ''
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error('timed out waiting for the response to close'))
    }, timeoutMs)
    socket.on('data', (chunk: Buffer) => {
      data += chunk.toString('latin1')
    })
    socket.on('error', () => undefined)
    socket.on('close', () => {
      clearTimeout(timer)
      resolve(data)
    })
  })
}

test('PoolBridge handles repeated plain HTTP requests without leaking absolute-form targets', async () => {
  const seen: { url?: string; connection?: string }[] = []
  const origin = createHttpServer((req, res) => {
    seen.push({ url: req.url, connection: req.headers.connection })
    res.writeHead(200, { 'Content-Type': 'text/plain' })
    res.end(`ok:${req.url}`)
  })
  await new Promise<void>((resolve) => origin.listen(0, '127.0.0.1', () => resolve()))
  const address = origin.address()
  const originPort = typeof address === 'object' && address ? address.port : 0
  const bridge = bridgeFor(() => ({ proxy: null, error: 'no proxy ready' }), {
    shouldBypass: () => true
  })
  try {
    const state = await bridge.start()
    const request = async (path: string): Promise<string> => {
      const client = net.connect({ host: '127.0.0.1', port: state.port })
      const response = readUntilClose(client)
      await new Promise<void>((resolve, reject) => {
        client.once('connect', () => resolve())
        client.once('error', reject)
      })
      client.write(
        `GET http://127.0.0.1:${originPort}${path} HTTP/1.1\r\nHost: 127.0.0.1:${originPort}\r\nConnection: keep-alive\r\n\r\n`
      )
      return response
    }
    const first = await request('/one')
    const second = await request('/two')
    assert.match(first, /^HTTP\/1\.1 200 OK/)
    assert.match(first, /ok:\/one/)
    assert.match(first, /connection: close/i)
    assert.match(second, /ok:\/two/)
    assert.deepEqual(seen, [
      { url: '/one', connection: 'close' },
      { url: '/two', connection: 'close' }
    ])
  } finally {
    await bridge.stop()
    await new Promise<void>((resolve) => origin.close(() => resolve()))
  }
})

test('PoolBridge keeps plain HTTP Upgrade connections piped raw', async () => {
  const originSockets = new Set<net.Socket>()
  const origin = net.createServer((socket) => {
    originSockets.add(socket)
    socket.on('close', () => originSockets.delete(socket))
    socket.on('error', () => socket.destroy())
    let upgraded = false
    socket.on('data', (chunk: Buffer) => {
      if (upgraded) {
        socket.write(chunk)
        return
      }
      const text = chunk.toString('latin1')
      const split = text.indexOf('\r\n\r\n')
      if (split < 0) return
      const head = text.slice(0, split)
      if (!/^upgrade:\s*websocket/im.test(head) || !/^connection:\s*upgrade/im.test(head)) {
        socket.end('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
        return
      }
      upgraded = true
      socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n')
    })
  })
  await new Promise<void>((resolve) => origin.listen(0, '127.0.0.1', () => resolve()))
  const address = origin.address()
  const originPort = typeof address === 'object' && address ? address.port : 0
  const bridge = bridgeFor(() => ({ proxy: null, error: 'no proxy ready' }), {
    shouldBypass: () => true
  })
  try {
    const state = await bridge.start()
    const client = net.connect({ host: '127.0.0.1', port: state.port })
    await new Promise<void>((resolve, reject) => {
      client.once('connect', () => resolve())
      client.once('error', reject)
    })
    let received = ''
    client.on('data', (chunk: Buffer) => {
      received += chunk.toString('latin1')
    })
    client.write(
      `GET http://127.0.0.1:${originPort}/ws HTTP/1.1\r\nHost: 127.0.0.1:${originPort}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`
    )
    await waitFor(() => {
      assert.match(received, /^HTTP\/1\.1 101 Switching Protocols/)
    })
    client.write('ping')
    await waitFor(() => {
      assert.match(received, /ping/)
    })
    client.destroy()
  } finally {
    await bridge.stop()
    for (const socket of originSockets) socket.destroy()
    await new Promise<void>((resolve) => origin.close(() => resolve()))
  }
})

test('PoolBridge refuses to proxy loopback requests back into a bridge port instead of looping', async () => {
  let ownPort = 0
  const logs: string[] = []
  const bridge = bridgeFor(() => ({ proxy: null, error: 'no ready proxy' }), {
    directWhenEmpty: true,
    shouldBypass: (host) => host === '127.0.0.1' || host === 'localhost',
    isBridgePort: (port) => port === ownPort,
    onLog: (message) => logs.push(message)
  })
  const state = await bridge.start()
  ownPort = state.port
  try {
    for (const host of ['127.0.0.1', 'localhost']) {
      const tunnel = await openBridgeTunnel(state.url, `${host}:${state.port}`)
      assert.match(tunnel.status, /^HTTP\/1\.1 502 /)
      const body = await tunnel.nextData().catch(() => '')
      assert.match(body, /cannot proxy/)
    }
    // Neither request became a tunnel, and nothing recursed.
    assert.equal(bridge.getState().totalTunnels, 0)
    assert.equal(bridge.getState().activeTunnels, 0)
    assert.ok(logs.some((line) => line.includes('cannot proxy')))
  } finally {
    await bridge.stop()
  }
})

test('PoolBridge bypasses hostnames that resolve to loopback and blocks self-targets', async () => {
  let originRequest = ''
  const origin = net.createServer((socket) => {
    socket.once('data', (chunk: Buffer) => {
      originRequest = chunk.toString('latin1')
      socket.end('HTTP/1.1 200 OK\r\nContent-Length: 8\r\nConnection: close\r\n\r\nlocal-ok')
    })
    socket.on('error', () => socket.destroy())
  })
  await new Promise<void>((resolve) => origin.listen(0, '127.0.0.1', () => resolve()))
  const address = origin.address()
  const originPort = typeof address === 'object' && address ? address.port : 0
  let ownPort = 0
  let pickCalls = 0
  const allocations: BridgeAllocation[] = []
  const bridge = bridgeFor(
    () => {
      pickCalls++
      return { proxy: null, error: 'no ready proxy' }
    },
    {
      shouldBypass: () => false,
      resolveHost: async (host) =>
        host === 'my-local.testhost' ? ['127.0.0.1'] : ['93.184.216.34'],
      isBridgePort: (port) => port === ownPort,
      onAllocated: (allocation) => allocations.push(allocation)
    }
  )
  try {
    const state = await bridge.start()
    ownPort = state.port
    const client = net.connect({ host: '127.0.0.1', port: state.port })
    const response = readUntilClose(client)
    await new Promise<void>((resolve, reject) => {
      client.once('connect', () => resolve())
      client.once('error', reject)
    })
    client.write(
      `GET http://my-local.testhost:${originPort}/x HTTP/1.1\r\nHost: my-local.testhost:${originPort}\r\nConnection: close\r\n\r\n`
    )
    assert.match(await response, /local-ok/)
    assert.match(originRequest, /^GET \/x HTTP\/1\.1\r\n/)
    assert.equal(pickCalls, 0)
    assert.equal(allocations.length, 1)
    assert.equal(allocations[0]?.direct, true)
    assert.equal(allocations[0]?.proxyKey, null)
    assert.equal(allocations[0]?.target, `my-local.testhost:${originPort}`)

    const selfTunnel = await openBridgeTunnel(state.url, `my-local.testhost:${state.port}`)
    assert.match(selfTunnel.status, /^HTTP\/1\.1 502 /)
    assert.match(await selfTunnel.nextData().catch(() => ''), /cannot proxy/)
    assert.equal(bridge.getState().totalTunnels, 1)
    assert.equal(bridge.getState().lastProxyKey, null)
  } finally {
    await bridge.stop()
    await new Promise<void>((resolve) => origin.close(() => resolve()))
  }
})

test('PoolBridge catches route errors and answers 502 instead of crashing', async () => {
  const logs: string[] = []
  const bridge = bridgeFor(() => ({ proxy: null, error: null }), {
    shouldBypass: () => {
      throw new Error('boom')
    },
    onLog: (message) => logs.push(message)
  })
  try {
    const state = await bridge.start()
    const tunnel = await openBridgeTunnel(state.url, 'example.com:443')
    assert.match(tunnel.status, /^HTTP\/1\.1 502 /)
    assert.match(await tunnel.nextData().catch(() => ''), /internal error: boom/)
    assert.equal(bridge.getState().activeTunnels, 0)
    assert.ok(logs.some((line) => line.includes('request handling failed')))
  } finally {
    await bridge.stop()
  }
})

test('PoolBridge rejects origin-form requests on the proxy port without looping', async () => {
  let originHits = 0
  const origin = createHttpServer((_req, res) => {
    originHits++
    res.writeHead(200)
    res.end('should not be reached')
  })
  await new Promise<void>((resolve) => origin.listen(0, '127.0.0.1', () => resolve()))
  const address = origin.address()
  const originPort = typeof address === 'object' && address ? address.port : 0
  let ownPort = 0
  const bridge = bridgeFor(() => ({ proxy: null, error: 'no proxy ready' }), {
    directWhenEmpty: true,
    shouldBypass: () => true,
    isBridgePort: (port) => port === ownPort
  })
  try {
    const state = await bridge.start()
    ownPort = state.port
    const send = async (request: string): Promise<string> => {
      const client = net.connect({ host: '127.0.0.1', port: state.port })
      const response = readUntilClose(client)
      await new Promise<void>((resolve, reject) => {
        client.once('connect', () => resolve())
        client.once('error', reject)
      })
      client.write(request)
      return response
    }
    const toSelf = await send(
      `GET / HTTP/1.1\r\nHost: 127.0.0.1:${state.port}\r\nConnection: close\r\n\r\n`
    )
    assert.match(toSelf, /^HTTP\/1\.1 400 Bad Request/)
    assert.match(toSelf, /absolute http:\/\/ URL/)
    const toOrigin = await send(
      `GET /one HTTP/1.1\r\nHost: 127.0.0.1:${originPort}\r\nConnection: close\r\n\r\n`
    )
    assert.match(toOrigin, /^HTTP\/1\.1 400 Bad Request/)
    assert.equal(originHits, 0)
    assert.equal(bridge.getState().totalTunnels, 0)
    assert.equal(bridge.getState().activeTunnels, 0)
  } finally {
    await bridge.stop()
    await new Promise<void>((resolve) => origin.close(() => resolve()))
  }
})

test('PoolBridge reports recent proxied tunnel traffic as busy until it goes quiet', async () => {
  const upstream = await startFakeHttpProxy()
  const key = `127.0.0.1:${upstream.port}`
  const bridge = bridgeFor(() => ({
    proxy: { key, url: `http://${key}` },
    error: null
  }))
  try {
    const state = await bridge.start()
    const tunnel = await openBridgeTunnel(state.url, 'api.example.com:443')
    tunnel.write('one')
    assert.equal(await tunnel.nextData(), 'one')
    assert.equal(bridge.hasBusyProxiedTunnels(100), true)
    const quietIn = bridge.nextProxiedQuietIn(100)
    assert.ok(quietIn !== null && quietIn > 0 && quietIn <= 100)
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.equal(bridge.hasBusyProxiedTunnels(100), false)
    assert.equal(bridge.nextProxiedQuietIn(100), null)
    tunnel.close()
    await tunnel.closed
  } finally {
    await bridge.stop()
    await upstream.close()
  }
})

test('PoolBridge keeps a pending proxied request busy after the idle window', async () => {
  const sockets = new Set<net.Socket>()
  const silent = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => socket.destroy())
    let pending = ''
    let established = false
    socket.on('data', (chunk: Buffer) => {
      if (established) return
      pending += chunk.toString('latin1')
      if (pending.indexOf('\r\n\r\n') < 0) return
      established = true
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    })
  })
  await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve))
  const address = silent.address()
  const port = typeof address === 'object' && address ? address.port : 0
  const key = `127.0.0.1:${port}`
  const bridge = bridgeFor(() => ({
    proxy: { key, url: `http://${key}` },
    error: null
  }))
  try {
    const state = await bridge.start()
    const tunnel = await openBridgeTunnel(state.url, 'api.example.com:443')
    tunnel.write('request awaiting response')
    await new Promise((resolve) => setTimeout(resolve, 80))
    assert.equal(bridge.hasBusyProxiedTunnels(50, 5000), true)
    assert.equal(bridge.nextProxiedQuietIn(50), null)
    // After the pending-response window expires it stops blocking rotation
    // even though no response bytes arrived on the opaque tunnel.
    assert.equal(bridge.hasBusyProxiedTunnels(50, 1000, Date.now() + 5000), false)
    tunnel.close()
    await tunnel.closed
  } finally {
    await bridge.stop()
    for (const socket of sockets) socket.destroy()
    sockets.clear()
    await new Promise<void>((resolve) => silent.close(() => resolve()))
  }
})

test('PoolBridge ignores bypass tunnels for busy detection and proxy rotation', async () => {
  const upstream = await startFakeHttpProxy()
  const key = `127.0.0.1:${upstream.port}`
  let echoPort = 0
  const echoServer = net.createServer((socket) => {
    socket.on('error', () => socket.destroy())
    socket.on('data', (chunk: Buffer) => socket.write(chunk))
  })
  await new Promise<void>((resolve) => echoServer.listen(0, '127.0.0.1', () => resolve()))
  const echoAddress = echoServer.address()
  echoPort = typeof echoAddress === 'object' && echoAddress ? echoAddress.port : 0
  const bridge = bridgeFor(
    () => ({
      proxy: { key, url: `http://${key}` },
      error: null
    }),
    { shouldBypass: (host) => host === '127.0.0.1' }
  )
  try {
    const state = await bridge.start()
    const proxied = await openBridgeTunnel(state.url, 'api.example.com:443')
    proxied.write('proxy')
    assert.equal(await proxied.nextData(), 'proxy')
    const bypass = await openBridgeTunnel(state.url, `127.0.0.1:${echoPort}`)
    bypass.write('local')
    assert.equal(await bypass.nextData(), 'local')

    proxied.close()
    await proxied.closed
    bypass.write('gap')
    assert.equal(await bypass.nextData(), 'gap')
    assert.equal(bridge.hasBusyProxiedTunnels(1000), false)
    assert.equal(bridge.nextProxiedQuietIn(1000), null)
    assert.equal(bridge.closeTunnelsExceptProxy('203.0.113.1:8080'), 0)
    bypass.write('still-local')
    assert.equal(await bypass.nextData(), 'still-local')
    bypass.close()
    await bypass.closed
  } finally {
    await bridge.stop()
    await upstream.close()
    await new Promise<void>((resolve) => echoServer.close(() => resolve()))
  }
})

test('PoolBridge retries a proxy handshake on the new sticky proxy after rotation', async () => {
  const upstreamB = await startFakeHttpProxy()
  const keyB = `127.0.0.1:${upstreamB.port}`
  let heldSockets = 0
  const sockets = new Set<net.Socket>()
  const holding = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => socket.destroy())
    socket.once('data', () => {
      heldSockets++
      // Never answer the CONNECT: rotation must abort this handshake.
    })
  })
  await new Promise<void>((resolve) => holding.listen(0, '127.0.0.1', () => resolve()))
  const holdingAddress = holding.address()
  const holdingPort = typeof holdingAddress === 'object' && holdingAddress ? holdingAddress.port : 0
  const keyA = `127.0.0.1:${holdingPort}`
  let activeKey = keyA
  const bridge = bridgeFor(() => ({
    proxy:
      activeKey === keyA
        ? { key: keyA, url: `http://${keyA}` }
        : { key: keyB, url: `http://${keyB}` },
    error: null
  }))
  try {
    const state = await bridge.start()
    const pending = openBridgeTunnel(state.url, 'api.example.com:443')
    await waitFor(() => {
      assert.equal(heldSockets, 1)
    })
    // A request still dialing its upstream proxy blocks rotation just like an
    // established tunnel, and stops blocking once the pending window expires.
    assert.equal(bridge.hasBusyProxiedTunnels(50, 5000), true)
    assert.equal(bridge.nextProxiedQuietIn(50), null)
    assert.equal(bridge.hasBusyProxiedTunnels(50, 1000, Date.now() + 5000), false)
    activeKey = keyB
    bridge.closeTunnelsExceptProxy(keyB)
    const tunnel = await pending
    assert.match(tunnel.status, /^HTTP\/1\.1 200 /)
    tunnel.write('new-proxy')
    assert.equal(await tunnel.nextData(), 'new-proxy')
    assert.equal(upstreamB.requests.length, 1)
    assert.equal(upstreamB.requests[0].target, 'api.example.com:443')
    tunnel.close()
    await tunnel.closed
  } finally {
    await bridge.stop()
    for (const socket of sockets) socket.destroy()
    sockets.clear()
    await new Promise<void>((resolve) => holding.close(() => resolve()))
    await upstreamB.close()
  }
})

test('PoolBridge closes proxied tunnels except those already on the new sticky proxy', async () => {
  const upstreamA = await startFakeHttpProxy()
  const upstreamB = await startFakeHttpProxy()
  const keyA = `127.0.0.1:${upstreamA.port}`
  const keyB = `127.0.0.1:${upstreamB.port}`
  let activeKey = keyA
  const bridge = bridgeFor(() => ({
    proxy:
      activeKey === keyA
        ? { key: keyA, url: `http://${keyA}` }
        : { key: keyB, url: `http://${keyB}` },
    error: null
  }))
  try {
    const state = await bridge.start()
    const first = await openBridgeTunnel(state.url, 'api.example.com:443')
    first.write('a')
    assert.equal(await first.nextData(), 'a')
    activeKey = keyB
    const second = await openBridgeTunnel(state.url, 'api.example.com:443')
    second.write('b')
    assert.equal(await second.nextData(), 'b')
    assert.equal(upstreamA.requests.length, 1)
    assert.equal(upstreamB.requests.length, 1)

    assert.equal(bridge.closeTunnelsExceptProxy(keyB), 1)
    await first.closed
    second.write('still-b')
    assert.equal(await second.nextData(), 'still-b')
    assert.equal(bridge.getState().activeTunnels, 1)
    second.close()
    await second.closed
  } finally {
    await bridge.stop()
    await upstreamA.close()
    await upstreamB.close()
  }
})

test('PoolBridge refuses plain HTTP absolute-form requests aimed at its own port', async () => {
  let ownPort = 0
  const bridge = bridgeFor(() => ({ proxy: null, error: 'no ready proxy' }), {
    directWhenEmpty: true,
    shouldBypass: (host) => host === '127.0.0.1' || host === 'localhost',
    isBridgePort: (port) => port === ownPort
  })
  const state = await bridge.start()
  ownPort = state.port
  try {
    const client = net.connect({ host: '127.0.0.1', port: state.port })
    const response = readUntilClose(client)
    await new Promise<void>((resolve, reject) => {
      client.once('connect', () => resolve())
      client.once('error', reject)
    })
    client.write(
      `GET http://127.0.0.1:${state.port}/loop HTTP/1.1\r\nHost: 127.0.0.1:${state.port}\r\nConnection: close\r\n\r\n`
    )
    const text = await response
    assert.match(text, /^HTTP\/1\.1 502 Bad Gateway/)
    assert.match(text, /cannot proxy/)
    assert.equal(bridge.getState().totalTunnels, 0)
    assert.equal(bridge.getState().activeTunnels, 0)
  } finally {
    await bridge.stop()
  }
})
