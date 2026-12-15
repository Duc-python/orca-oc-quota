import net from 'node:net'
import { assert, test } from 'orca/testing'
import { PoolBridge, type BridgeAllocation, type BridgeProxy } from './bridge'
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
    onFailure?: (key: string, note: string) => void
    onAllocated?: (allocation: BridgeAllocation) => void
  } = {}
): PoolBridge {
  return new PoolBridge({
    port: 0,
    pickProxy,
    directWhenEmpty: () => options.directWhenEmpty ?? false,
    onProxyFailure: (key, note) => options.onFailure?.(key, note),
    onAllocated: (allocation) => options.onAllocated?.(allocation),
    onLog: () => undefined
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
    await retried.stop()
  } finally {
    await new Promise<void>((resolve) => busy.close(() => resolve()))
  }
})
