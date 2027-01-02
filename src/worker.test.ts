import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'
import { PoolService, lookupOrcaSessionByNativeId } from './pool-service'
import type { PoolSnapshot, ProxySearchAnswer } from './types'
import { openBridgeTunnel, startFakeHttpProxy, startRelayingHttpProxy, unusedPort } from './test-utils'

// Keep worker tests from ever reaching a real local Orca runtime/settings file
// or the real OpenCode log.
process.env.OCP_ORCA_RUNTIME_FILE = path.join(
  os.tmpdir(),
  `ocp-worker-test-missing-runtime-${process.pid}.json`
)
process.env.OCP_OPENCODE_LOG_FILE = path.join(
  os.tmpdir(),
  `ocp-worker-test-missing-opencode-log-${process.pid}.log`
)
process.env.OCP_ORCA_SESSION_DB = path.join(
  os.tmpdir(),
  `ocp-worker-test-missing-session-db-${process.pid}.sqlite`
)

type Fixture = {
  dir: string
  proxiesFile: string
  stateFile: string
  cleanup: () => void
}

function makeFixture(proxies: string[], state?: unknown): Fixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocp-plugin-test-'))
  const proxiesFile = path.join(dir, 'proxies.txt')
  const stateFile = path.join(dir, 'state.json')
  fs.writeFileSync(proxiesFile, `${proxies.join('\n')}\n`)
  fs.writeFileSync(stateFile, JSON.stringify(state ?? { cursor: 0, entries: {} }, null, 2))
  return {
    dir,
    proxiesFile,
    stateFile,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true })
  }
}

async function mountFor(
  fixture: Fixture,
  options: {
    settings?: Record<string, unknown>
    results?: Record<string, unknown>
  } = {}
): Promise<{ host: ReturnType<typeof mockHost>; worker: Awaited<ReturnType<typeof mountWorker>> }> {
  const host = mockHost({
    settings: {
      configDir: fixture.dir,
      opencodePath: '',
      whenNoProxy: 'block',
      probeCount: 1,
      bridgePort: 0,
      ...options.settings
    },
    results: {
      'statusBar.update': { ok: true },
      'workspace.readContext': {
        workspaceId: 'ws-1',
        branch: 'main',
        displayName: 'demo',
        terminals: []
      },
      'agent.launch': { terminalId: 'term-1' },
      ...options.results
    }
  })
  const worker = await mountWorker(main, { host })
  return { host, worker }
}

function launchEvent(overrides: Record<string, unknown> = {}): {
  agent: string
  workspaceId: string | null
  workspaceKind: 'worktree' | 'folder' | null
  terminalId: string
  command: string
  env: Record<string, string>
} {
  return {
    agent: 'opencode',
    workspaceId: 'ws-1',
    workspaceKind: 'worktree',
    terminalId: 'term-1',
    command: 'opencode',
    env: { KEEP_ME: '1' },
    ...overrides
  }
}

async function waitFor<T>(check: () => T | Promise<T>, timeoutMs = 6000): Promise<T> {
  const started = Date.now()
  let lastError: unknown
  while (Date.now() - started < timeoutMs) {
    try {
      return await check()
    } catch (error) {
      lastError = error
      await new Promise((resolve) => setTimeout(resolve, 30))
    }
  }
  throw lastError instanceof Error ? lastError : new Error('waitFor timed out')
}

test('hook injects the local bridge env and records the queued next proxy', async () => {
  const fixture = makeFixture(
    ['127.0.0.1:18081', 'http://user:pass@127.0.0.1:18082', 'http://127.0.0.1:18083'],
    {
      cursor: 0,
      entries: {
        '127.0.0.1:18082': { status: 'dead', until: Date.now() + 600000, note: 'tcp' }
      }
    }
  )
  let worker: Awaited<ReturnType<typeof mountWorker>> | null = null
  try {
    const mounted = await mountFor(fixture)
    worker = mounted.worker
    const snapWithBridge = await waitFor(async () => {
      const current: PoolSnapshot = await worker!.request('pool.status')
      assert.equal(current.bridge.listening, true)
      return current
    })
    const mainBridgeUrl = snapWithBridge.bridge.url
    assert.match(mainBridgeUrl, /^http:\/\/127\.0\.0\.1:\d+$/)

    const first = await worker.hooks.fire(
      'agent.launch.before',
      launchEvent({
        env: { KEEP_ME: '1', NO_PROXY: 'corp.example', no_proxy: 'lower.example' }
      })
    )
    assert.equal(first.kind, 'continue')
    if (first.kind !== 'continue') return
    const env1 = first.event.env
    const firstBridgeUrl = env1.HTTPS_PROXY
    assert.match(firstBridgeUrl, /^http:\/\/127\.0\.0\.1:\d+$/)
    // Terminal tabs get their own ephemeral loopback bridge, not the shared Chat UI port.
    assert.notEqual(firstBridgeUrl, mainBridgeUrl)
    assert.equal(env1.HTTP_PROXY, firstBridgeUrl)
    assert.equal(env1.ALL_PROXY, firstBridgeUrl)
    assert.equal(env1.https_proxy, firstBridgeUrl)
    assert.equal(env1.http_proxy, firstBridgeUrl)
    assert.equal(env1.all_proxy, firstBridgeUrl)
    const expandedNoProxy =
      'localhost,127.0.0.1,::1,0.0.0.0,.localhost,.local,.lan,.internal,.home.arpa,.localdomain,.test,.example,.invalid'
    assert.equal(env1.NO_PROXY, `${expandedNoProxy},corp.example,lower.example`)
    assert.equal(env1.no_proxy, `${expandedNoProxy},corp.example,lower.example`)
    assert.equal(env1.KEEP_ME, '1')
    assert.equal(env1.OPENCODE_CONFIG_DIR, undefined)
    assert.equal(env1.OPENCODE_DB, undefined)

    // A second terminal tab gets another dedicated bridge pinned to the next
    // ready proxy (18082 is cooling, so the tabs take 18081 and 18083).
    const second = await worker.hooks.fire('agent.launch.before', launchEvent({ terminalId: 't2' }))
    assert.equal(second.kind, 'continue')
    if (second.kind === 'continue') {
      const secondUrl = second.event.env.HTTPS_PROXY
      assert.match(secondUrl, /^http:\/\/127\.0\.0\.1:\d+$/)
      assert.notEqual(secondUrl, firstBridgeUrl)
      assert.notEqual(secondUrl, mainBridgeUrl)
    }

    // Non-OpenCode agents pass through untouched.
    const other = await worker.hooks.fire(
      'agent.launch.before',
      launchEvent({ agent: 'claude', command: 'claude' })
    )
    assert.equal(other.kind, 'continue')
    if (other.kind === 'continue') assert.equal(other.event.env.HTTPS_PROXY, undefined)

    const snap: PoolSnapshot = await worker.request('pool.status')
    assert.equal(snap.pool.total, 3)
    assert.equal(snap.pool.ready, 2)
    assert.equal(snap.pool.dead, 1)
    assert.equal(snap.nextProxyKey, '127.0.0.1:18081')
    assert.deepEqual(
      snap.assignments.map((entry) => entry.proxyKey),
      ['127.0.0.1:18083', '127.0.0.1:18081']
    )
    assert.deepEqual(
      snap.assignments.map((entry) => entry.terminalId),
      ['t2', 'term-1']
    )
    assert.equal(snap.assignments[0].agent, 'opencode')

    // Snapshots, logs and panel posts never carry upstream proxy URLs or credentials.
    const serialized = JSON.stringify(snap)
    assert.equal(serialized.includes('user:pass'), false)
    assert.equal(serialized.includes('http://127.0.0.1:18082'), false)
    assert.equal(worker.logs.join('\n').includes('user:pass'), false)
    assert.equal(JSON.stringify(worker.posts).includes('user:pass'), false)
    assert.ok(worker.logs.some((line) => line.includes(`bridge ${firstBridgeUrl}`)))
  } finally {
    await worker?.deactivate()
    fixture.cleanup()
  }
})

test('when no proxy is ready the hook blocks or allows direct mode', async () => {
  const coolingState = {
    cursor: 0,
    entries: { '127.0.0.1:18081': { status: 'limited', until: Date.now() + 600000, note: 'free limit' } }
  }
  const fixture = makeFixture(['127.0.0.1:18081'], coolingState)
  let worker: Awaited<ReturnType<typeof mountWorker>> | null = null
  try {
    const blocked = await mountFor(fixture)
    worker = blocked.worker
    const denied = await worker.hooks.fire('agent.launch.before', launchEvent())
    assert.equal(denied.kind, 'deny')
    if (denied.kind === 'deny') assert.match(denied.reason, /No ready oc-quota proxy/)
    await worker.deactivate()
    worker = null

    const direct = await mountFor(fixture, { settings: { whenNoProxy: 'direct' } })
    worker = direct.worker
    const passed = await worker.hooks.fire('agent.launch.before', launchEvent())
    assert.equal(passed.kind, 'continue')
    if (passed.kind === 'continue') {
      assert.equal(passed.event.env.HTTPS_PROXY, undefined)
      assert.equal(passed.event.env.KEEP_ME, '1')
    }
  } finally {
    await worker?.deactivate()
    fixture.cleanup()
  }
})

test('empty proxy list yields an error snapshot and blocks launches', async () => {
  const fixture = makeFixture([])
  let worker: Awaited<ReturnType<typeof mountWorker>> | null = null
  try {
    const mounted = await mountFor(fixture)
    worker = mounted.worker
    const snap = await worker.request('pool.status')
    assert.match(snap.error ?? '', /proxy list is empty/)
    assert.equal(snap.pool.total, 0)
    const denied = await worker.hooks.fire('agent.launch.before', launchEvent())
    assert.equal(denied.kind, 'deny')
  } finally {
    await worker?.deactivate()
    fixture.cleanup()
  }
})

test('Rotate proxy advances and persists the next proxy; report updates cooldowns', async () => {
  const fixture = makeFixture(['127.0.0.1:18081', '127.0.0.1:18082', '127.0.0.1:18083'])
  let worker: Awaited<ReturnType<typeof mountWorker>> | null = null
  try {
    const mounted = await mountFor(fixture)
    worker = mounted.worker

    let snap = await worker.request('pool.status')
    assert.equal(snap.nextProxyKey, '127.0.0.1:18081')

    snap = await worker.request('pool.rotate')
    assert.equal(snap.nextProxyKey, '127.0.0.1:18082')
    snap = await worker.request('pool.rotate')
    assert.equal(snap.nextProxyKey, '127.0.0.1:18083')
    snap = await worker.request('pool.rotate')
    assert.equal(snap.nextProxyKey, '127.0.0.1:18081')

    // Rotate also works from the command palette / status bar command.
    assert.equal(await worker.command('ocpool.rotate'), 'Next oc-quota proxy: 127.0.0.1:18082')

    // Reporting limited starts a cooldown and skips that proxy.
    snap = await worker.request('pool.report', {
      proxyKey: '127.0.0.1:18081',
      status: 'limited',
      note: 'free tier exhausted'
    })
    const limited = snap.proxies.find((proxy) => proxy.key === '127.0.0.1:18081')
    assert.equal(limited?.status, 'limited')
    assert.equal(limited?.cooling, true)
    assert.equal(limited?.note, 'free tier exhausted')
    assert.equal((limited?.cooldownMs ?? 0) > 0, true)
    assert.equal(snap.pool.limited, 1)
    assert.equal(snap.pool.ready, 2)
    // Cursor was after 18081 (pointing at 18082), which is still ready.
    assert.equal(snap.nextProxyKey, '127.0.0.1:18082')

    // Rotating from 18082 moves to 18083.
    snap = await worker.request('pool.rotate')
    assert.equal(snap.nextProxyKey, '127.0.0.1:18083')

    const saved = JSON.parse(fs.readFileSync(fixture.stateFile, 'utf8'))
    assert.equal(saved.entries['127.0.0.1:18081'].status, 'limited')
    assert.equal(saved.cursor, 2)

    await assert.rejects(
      () => worker!.request('pool.report', { proxyKey: 'missing:1', status: 'dead' }),
      /proxy not found/
    )
  } finally {
    await worker?.deactivate()
    fixture.cleanup()
  }
})

test('bridge sticks one tab to one proxy and Rotate resets tunnels to the next proxy', async () => {
  const upstreamA = await startFakeHttpProxy()
  const upstreamB = await startFakeHttpProxy()
  const keyA = `127.0.0.1:${upstreamA.port}`
  const keyB = `127.0.0.1:${upstreamB.port}`
  const fixture = makeFixture([`http://user:pass@${keyA}`, `http://${keyB}`])
  let worker: Awaited<ReturnType<typeof mountWorker>> | null = null
  try {
    const mounted = await mountFor(fixture)
    worker = mounted.worker
    const first: PoolSnapshot = await waitFor(async () => {
      const current: PoolSnapshot = await worker!.request('pool.status')
      assert.equal(current.bridge.listening, true)
      return current
    })
    const bridgeUrl = first.bridge.url

    // First new connection takes A (the next ready proxy) and sticks to it.
    const t1 = await openBridgeTunnel(bridgeUrl, 'api.example.com:443')
    assert.match(t1.status, /^HTTP\/1\.1 200 /)
    t1.write('chat-1')
    assert.equal(await t1.nextData(), 'chat-1')
    assert.equal(upstreamA.requests.length, 1)
    assert.equal(upstreamA.requests[0].target, 'api.example.com:443')
    assert.equal(
      upstreamA.requests[0].authorization,
      `Basic ${Buffer.from('user:pass', 'utf8').toString('base64')}`
    )
    let snap: PoolSnapshot = await waitFor(async () => {
      const current: PoolSnapshot = await worker!.request('pool.status')
      assert.equal(current.bridge.totalTunnels, 1)
      return current
    })
    assert.equal(snap.bridge.lastProxyKey, keyA)
    assert.equal(snap.bridge.lastTarget, 'api.example.com:443')
    assert.equal(snap.bridge.activeTunnels, 1)
    assert.equal(snap.nextProxyKey, keyA)

    // A second connection from the same chat tab reuses A instead of burning
    // another proxy; the cursor stays on A.
    const t2 = await openBridgeTunnel(bridgeUrl, 'models.example.com:443')
    assert.match(t2.status, /^HTTP\/1\.1 200 /)
    t2.write('chat-2')
    assert.equal(await t2.nextData(), 'chat-2')
    assert.equal(upstreamA.requests.length, 2)
    assert.equal(upstreamA.requests[1].target, 'models.example.com:443')
    assert.equal(upstreamB.requests.length, 0)
    snap = await waitFor(async () => {
      const current: PoolSnapshot = await worker!.request('pool.status')
      assert.equal(current.bridge.totalTunnels, 2)
      return current
    })
    assert.equal(snap.bridge.lastProxyKey, keyA)
    assert.equal(snap.bridge.activeTunnels, 2)
    assert.equal(snap.nextProxyKey, keyA)
    assert.equal(JSON.parse(fs.readFileSync(fixture.stateFile, 'utf8')).cursor, 0)

    // Rotate moves the sticky pointer past A to B and resets live tunnels so
    // the next request of the same chat reconnects through B.
    const rotated: PoolSnapshot = await worker.request('pool.rotate')
    assert.equal(rotated.nextProxyKey, keyB)
    assert.equal(rotated.bridge.activeTunnels, 0)
    await t1.closed
    await t2.closed
    await waitFor(() => {
      const saved = JSON.parse(fs.readFileSync(fixture.stateFile, 'utf8'))
      assert.equal(saved.cursor, 1)
    })

    const t3 = await openBridgeTunnel(bridgeUrl, 'chat.example.com:443')
    t3.write('after-rotate')
    assert.equal(await t3.nextData(), 'after-rotate')
    assert.equal(upstreamA.requests.length, 2)
    assert.equal(upstreamB.requests.length, 1)
    snap = await waitFor(async () => {
      const current: PoolSnapshot = await worker!.request('pool.status')
      assert.equal(current.bridge.totalTunnels, 3)
      return current
    })
    assert.equal(snap.bridge.lastProxyKey, keyB)
    assert.equal(snap.nextProxyKey, keyB)

    // Connections after the rotate keep sticking to B as well.
    const t4 = await openBridgeTunnel(bridgeUrl, 'api.example.com:443')
    assert.match(t4.status, /^HTTP\/1\.1 200 /)
    t4.write('still-b')
    assert.equal(await t4.nextData(), 'still-b')
    assert.equal(upstreamA.requests.length, 2)
    assert.equal(upstreamB.requests.length, 2)
    snap = await waitFor(async () => {
      const current: PoolSnapshot = await worker!.request('pool.status')
      assert.equal(current.bridge.totalTunnels, 4)
      return current
    })
    assert.equal(snap.bridge.lastProxyKey, keyB)
    assert.equal(snap.nextProxyKey, keyB)
    assert.equal(JSON.parse(fs.readFileSync(fixture.stateFile, 'utf8')).cursor, 1)

    // Upstream proxy URLs and credentials never reach snapshots, logs or panel posts.
    assert.equal(JSON.stringify(snap).includes('user:pass'), false)
    assert.equal(worker.logs.join('\n').includes('user:pass'), false)
    assert.equal(JSON.stringify(worker.posts).includes('user:pass'), false)
    assert.ok(worker.logs.some((line) => line.includes(`${keyA} → api.example.com:443`)))
    t3.close()
    t4.close()
    await t3.closed
    await t4.closed
  } finally {
    await worker?.deactivate()
    fixture.cleanup()
    await upstreamA.close()
    await upstreamB.close()
  }
})

test('bridge marks an unreachable upstream dead and fails over to the next ready proxy', async () => {
  const upstream = await startFakeHttpProxy()
  const deadPort = await unusedPort()
  const deadKey = `127.0.0.1:${deadPort}`
  const goodKey = `127.0.0.1:${upstream.port}`
  const fixture = makeFixture([deadKey, goodKey])
  let worker: Awaited<ReturnType<typeof mountWorker>> | null = null
  try {
    const mounted = await mountFor(fixture)
    worker = mounted.worker
    const state: PoolSnapshot = await waitFor(async () => {
      const current: PoolSnapshot = await worker!.request('pool.status')
      assert.equal(current.bridge.listening, true)
      return current
    })

    const target = '93.184.216.34:443'
    const tunnel = await openBridgeTunnel(state.bridge.url, target)
    assert.match(tunnel.status, /^HTTP\/1\.1 200 /)
    tunnel.write('fallback')
    assert.equal(await tunnel.nextData(), 'fallback')
    assert.equal(upstream.requests.length, 1)
    assert.equal(upstream.requests[0].target, target)

    const snap: PoolSnapshot = await waitFor(async () => {
      const current: PoolSnapshot = await worker!.request('pool.status')
      assert.equal(current.pool.dead, 1)
      assert.equal(current.pool.ready, 1)
      return current
    })
    const dead = snap.proxies.find((proxy) => proxy.key === deadKey)
    assert.equal(dead?.status, 'dead')
    assert.match(dead?.note ?? '', /^bridge: /)
    assert.equal(snap.bridge.lastProxyKey, goodKey)
    assert.equal(snap.bridge.lastTarget, target)
    assert.equal(snap.nextProxyKey, goodKey)
    const recent = snap.bridge.recentTunnels[0]
    assert.equal(recent?.failedOver, true)
    assert.equal(recent?.attempts, 2)
    assert.deepEqual(recent?.failedProxies, [deadKey])
    assert.equal(recent?.proxyKey, goodKey)
    // A failover shows a desktop notification naming the dead proxy key.
    const notifications = mounted.host.callsOf('notifications.show')
    assert.equal(notifications.length, 1)
    const notice = notifications[0] as { title?: string; body?: string }
    assert.match(notice.title ?? '', /oc-quota proxy failed/)
    assert.match(notice.body ?? '', new RegExp(deadKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    assert.match(notice.body ?? '', /failing over/)

    // A bypassed loopback request uses direct TCP without touching the pool.
    const httpServer = net.createServer((socket) => {
      socket.once('data', () => {
        socket.end('HTTP/1.1 200 OK\r\nContent-Length: 9\r\nConnection: close\r\n\r\ndirect-ok')
      })
    })
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()))
    const httpAddress = httpServer.address()
    const httpPort = typeof httpAddress === 'object' && httpAddress ? httpAddress.port : 0
    try {
      const client = net.connect({ host: '127.0.0.1', port: state.bridge.port })
      let response = ''
      client.on('data', (chunk: Buffer) => {
        response += chunk.toString('latin1')
      })
      await new Promise<void>((resolve) => client.once('connect', () => resolve()))
      client.write(
        `GET http://127.0.0.1:${httpPort}/hello HTTP/1.1\r\nHost: 127.0.0.1:${httpPort}\r\nConnection: close\r\n\r\n`
      )
      await waitFor(() => {
        assert.match(response, /direct-ok/)
      })
      client.destroy()
      const afterBypass: PoolSnapshot = await waitFor(async () => {
        const current: PoolSnapshot = await worker!.request('pool.status')
        assert.equal(current.bridge.totalTunnels, 2)
        return current
      })
      assert.equal(afterBypass.bridge.recentTunnels[0]?.bypass, true)
      assert.equal(afterBypass.bridge.recentTunnels[0]?.direct, true)
      assert.equal(afterBypass.bridge.recentTunnels[0]?.target, `127.0.0.1:${httpPort}`)
      assert.equal(afterBypass.bridge.recentTunnels[0]?.proxyKey, null)
      assert.equal(upstream.requests.length, 1)
    } finally {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()))
    }
    tunnel.close()
    await tunnel.closed
  } finally {
    await worker?.deactivate()
    fixture.cleanup()
    await upstream.close()
  }
})

test('bridge keeps a proxy ready after a target-specific CONNECT 502', async () => {
  const rejecting = net.createServer((socket) => {
    socket.once('data', () => {
      socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n')
    })
  })
  await new Promise<void>((resolve) => rejecting.listen(0, '127.0.0.1', resolve))
  const rejectAddress = rejecting.address()
  const rejectPort = typeof rejectAddress === 'object' && rejectAddress ? rejectAddress.port : 0
  const upstream = await startFakeHttpProxy()
  const badKey = `127.0.0.1:${rejectPort}`
  const goodKey = `127.0.0.1:${upstream.port}`
  const fixture = makeFixture([badKey, goodKey])
  let worker: Awaited<ReturnType<typeof mountWorker>> | null = null
  try {
    const mounted = await mountFor(fixture)
    worker = mounted.worker
    const snap: PoolSnapshot = await waitFor(async () => {
      const current: PoolSnapshot = await worker!.request('pool.status')
      assert.equal(current.bridge.listening, true)
      return current
    })

    const first = await openBridgeTunnel(snap.bridge.url, '93.184.216.34:443')
    assert.match(first.status, /^HTTP\/1\.1 200 /)
    first.write('one')
    assert.equal(await first.nextData(), 'one')
    first.close()
    await first.closed

    const second = await openBridgeTunnel(snap.bridge.url, '93.184.216.35:443')
    assert.match(second.status, /^HTTP\/1\.1 200 /)
    second.write('two')
    assert.equal(await second.nextData(), 'two')
    second.close()
    await second.closed

    const after: PoolSnapshot = await waitFor(async () => {
      const current: PoolSnapshot = await worker!.request('pool.status')
      assert.equal(current.bridge.totalTunnels, 2)
      return current
    })
    assert.equal(after.pool.dead, 0)
    assert.equal(after.pool.ready, 2)
    assert.equal(after.proxies.find((proxy) => proxy.key === badKey)?.status, 'new')
    assert.equal(after.nextProxyKey, badKey)
    assert.deepEqual(upstream.requests.map((request) => request.target), [
      '93.184.216.34:443',
      '93.184.216.35:443'
    ])

    // Failure on a third distinct target crosses the strike threshold and
    // finally cools the proxy so the pool moves its sticky pin.
    const third = await openBridgeTunnel(snap.bridge.url, '93.184.216.36:443')
    assert.match(third.status, /^HTTP\/1\.1 200 /)
    third.write('three')
    assert.equal(await third.nextData(), 'three')
    third.close()
    await third.closed
    const retired: PoolSnapshot = await waitFor(async () => {
      const current: PoolSnapshot = await worker!.request('pool.status')
      assert.equal(current.pool.dead, 1)
      return current
    })
    assert.equal(retired.pool.ready, 1)
    const deadBad = retired.proxies.find((proxy) => proxy.key === badKey)
    assert.equal(deadBad?.status, 'dead')
    assert.match(deadBad?.note ?? '', /upstream CONNECT 502/)
    assert.equal(retired.nextProxyKey, goodKey)
    assert.equal(retired.bridge.lastProxyKey, goodKey)
    assert.equal(mounted.host.callsOf('notifications.show').length, 1)
  } finally {
    await worker?.deactivate()
    fixture.cleanup()
    await upstream.close()
    await new Promise<void>((resolve) => rejecting.close(() => resolve()))
  }
})

test('pool.launch opens OpenCode in Orca Chat UI via the Orca CLI, not a terminal', async () => {
  const cliDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocp-fake-cli-'))
  const cliScript = path.join(cliDir, 'fake-orca.cjs')
  const argsFile = path.join(cliDir, 'args.log')
  fs.writeFileSync(
    cliScript,
    `const fs = require('fs');
if (process.env.FAKE_OCP_ARGS) fs.appendFileSync(process.env.FAKE_OCP_ARGS, JSON.stringify(process.argv.slice(2)) + '\\n');
console.log(JSON.stringify({ ok: true, result: { outcome: { kind: 'structured', handle: 'tab-1', sessionId: 'ses-1' }, receipt: { detail: 'structured chat supported' }, worktreeId: 'ws-1' } }));`
  )
  const previousCli = process.env.OCP_ORCA_CLI
  const previousArgs = process.env.FAKE_OCP_ARGS
  process.env.OCP_ORCA_CLI = cliScript
  process.env.FAKE_OCP_ARGS = argsFile
  const fixture = makeFixture(['127.0.0.1:18081'])
  let worker: Awaited<ReturnType<typeof mountWorker>> | null = null
  try {
    const mounted = await mountFor(fixture)
    worker = mounted.worker
    await waitFor(async () => {
      const current: PoolSnapshot = await worker!.request('pool.status')
      assert.equal(current.bridge.listening, true)
      return current
    })
    const answer = await worker.request('pool.launch', {})
    assert.equal(answer.sessionId, 'ses-1')
    assert.equal(answer.handle, 'tab-1')
    assert.equal(answer.snapshot.pool.total, 1)
    assert.equal(answer.snapshot.assignments[0].surface, 'chat')
    assert.equal(answer.snapshot.assignments[0].workspaceId, 'ws-1')
    assert.deepEqual(mounted.host.callsOf('workspace.readContext'), [undefined])
    // The host agent.launch method is terminal-only; Chat UI must use the CLI.
    assert.deepEqual(mounted.host.callsOf('agent.launch'), [])

    await worker.request('pool.launch', { agent: 'opencode2' })
    const calls = fs
      .readFileSync(argsFile, 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as string[])
    assert.deepEqual(calls, [
      [
        'agent',
        'launch',
        '--agent',
        'opencode',
        '--worktree',
        'id:ws-1',
        '--surface',
        'chat',
        '--focus',
        '--json'
      ],
      [
        'agent',
        'launch',
        '--agent',
        'opencode2',
        '--worktree',
        'id:ws-1',
        '--surface',
        'chat',
        '--focus',
        '--json'
      ]
    ])
    assert.ok(worker.logs.some((line) => line.includes('opened opencode in Chat UI (session ses-1')))

    await worker.deactivate()
    worker = null

    const noWorkspace = await mountFor(fixture, { results: { 'workspace.readContext': null } })
    worker = noWorkspace.worker
    await assert.rejects(() => worker!.request('pool.launch', {}), /No focused workspace/)
  } finally {
    await worker?.deactivate()
    if (previousCli === undefined) delete process.env.OCP_ORCA_CLI
    else process.env.OCP_ORCA_CLI = previousCli
    if (previousArgs === undefined) delete process.env.FAKE_OCP_ARGS
    else process.env.FAKE_OCP_ARGS = previousArgs
    fixture.cleanup()
    fs.rmSync(cliDir, { recursive: true, force: true })
  }
})

test('Scan TCP marks a listening proxy ok and a closed one dead', async () => {
  const server = net.createServer((socket) => socket.end())
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const livePort = typeof address === 'object' && address ? address.port : 0

  const closed = net.createServer((socket) => socket.end())
  await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve))
  const closedAddress = closed.address()
  const deadPort = typeof closedAddress === 'object' && closedAddress ? closedAddress.port : 0
  await new Promise<void>((resolve) => closed.close(() => resolve()))

  const fixture = makeFixture([`127.0.0.1:${livePort}`, `127.0.0.1:${deadPort}`])
  let worker: Awaited<ReturnType<typeof mountWorker>> | null = null
  try {
    const mounted = await mountFor(fixture)
    worker = mounted.worker
    const started = await worker.request('pool.scan')
    assert.equal(started.busy.scan, true)

    const snap = await waitFor(async () => {
      const current: PoolSnapshot = await worker!.request('pool.status')
      assert.equal(current.busy.scan, false)
      assert.equal(current.lastJob?.kind, 'scan')
      assert.match(current.lastJob?.message ?? '', /TCP reachable 1\/2/)
      return current
    })
    assert.equal(snap.pool.ready, 1)
    assert.equal(snap.pool.dead, 1)
    const live = snap.proxies.find((proxy) => proxy.key === `127.0.0.1:${livePort}`)
    const dead = snap.proxies.find((proxy) => proxy.key === `127.0.0.1:${deadPort}`)
    assert.equal(live?.status, 'ok')
    assert.equal(dead?.status, 'dead')
    assert.equal(dead?.note, 'tcp')
  } finally {
    await worker?.deactivate()
    fixture.cleanup()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('Scan TCP retries a transient refusal before marking a proxy dead', async () => {
  const live = net.createServer((socket) => socket.end())
  await new Promise<void>((resolve) => live.listen(0, '127.0.0.1', resolve))
  const liveAddress = live.address()
  const livePort = typeof liveAddress === 'object' && liveAddress ? liveAddress.port : 0

  const reserved = net.createServer((socket) => socket.end())
  await new Promise<void>((resolve) => reserved.listen(0, '127.0.0.1', resolve))
  const reservedAddress = reserved.address()
  const flakyPort =
    typeof reservedAddress === 'object' && reservedAddress ? reservedAddress.port : 0
  await new Promise<void>((resolve) => reserved.close(() => resolve()))

  const fixture = makeFixture([`127.0.0.1:${flakyPort}`, `127.0.0.1:${livePort}`])
  let worker: Awaited<ReturnType<typeof mountWorker>> | null = null
  let restarted: net.Server | null = null
  try {
    const mounted = await mountFor(fixture)
    worker = mounted.worker
    const started = await worker.request('pool.scan')
    assert.equal(started.busy.scan, true)

    // Let the first pass refuse the closed proxy, then bring it back before
    // the gentler retry pass starts.
    await waitFor(async () => {
      const current: PoolSnapshot = await worker!.request('pool.status')
      assert.equal(current.lastJob?.done, 2)
      return current
    })
    restarted = net.createServer((socket) => socket.end())
    await new Promise<void>((resolve) => restarted!.listen(flakyPort, '127.0.0.1', () => resolve()))

    const snap = await waitFor(async () => {
      const current: PoolSnapshot = await worker!.request('pool.status')
      assert.equal(current.busy.scan, false)
      assert.equal(current.lastJob?.kind, 'scan')
      return current
    })
    assert.match(snap.lastJob?.message ?? '', /TCP reachable 2\/2/)
    assert.equal(snap.pool.ready, 2)
    assert.equal(snap.pool.dead, 0)
  } finally {
    await worker?.deactivate()
    fixture.cleanup()
    if (restarted) await new Promise<void>((resolve) => restarted!.close(() => resolve()))
    await new Promise<void>((resolve) => live.close(() => resolve()))
  }
})

test('OpenCode quota-limit log marks the sticky proxy limited, rotates and skips it in scans', async () => {
  const upstreamA = await startFakeHttpProxy()
  const upstreamB = await startFakeHttpProxy()
  const keyA = `127.0.0.1:${upstreamA.port}`
  const keyB = `127.0.0.1:${upstreamB.port}`
  const fixture = makeFixture([keyA, keyB])
  const logFile = path.join(fixture.dir, 'opencode.log')
  fs.writeFileSync(logFile, '')
  const logs: string[] = []
  const continues: { orcaSessionId: string; nativeSessionId: string; text: string }[] = []
  const orcaSessionId = '11111111-1111-4111-8111-111111111111'
  const service = new PoolService({
    configDir: fixture.dir,
    bridgePort: 0,
    opencodeLogFile: logFile,
    quotaLogPollMs: 25,
    sendQuotaContinue: async (input) => {
      continues.push(input)
    },
    quotaContinueDelayMs: 0,
    onLog: (message) => logs.push(message)
  })
  try {
    const bridgeUrl = await waitFor(async () => {
      const current = service.snapshot()
      assert.equal(current.bridge.listening, true)
      return current.bridge.url
    })
    const tunnel = await openBridgeTunnel(bridgeUrl, '93.184.216.34:443')
    assert.match(tunnel.status, /^HTTP\/1\.1 200 /)
    tunnel.write('chat')
    assert.equal(await tunnel.nextData(), 'chat')
    await waitFor(() => {
      assert.equal(service.snapshot().nextProxyKey, keyA)
    })

    service.handleAgentStatus({
      state: 'working',
      paneKey: `structured-agent-session-${orcaSessionId}:645edfd5-ffce-49d0-ac68-3682bd34991a`,
      sessionId: 'ses_test'
    })
    const ts = new Date().toISOString()
    fs.appendFileSync(
      logFile,
      `timestamp=${ts} level=ERROR run=abc message="Failed to drain Session" cause="AI.Error: Free usage limit reached. Free models work in OpenCode" role=server sessionID=ses_test\n`
    )
    const after = await waitFor(() => {
      const current = service.snapshot()
      assert.equal(current.pool.limited, 1)
      assert.equal(current.nextProxyKey, keyB)
      assert.equal(continues.length, 1)
      return current
    })
    const limited = after.proxies.find((proxy) => proxy.key === keyA)
    assert.equal(limited?.status, 'limited')
    assert.equal(limited?.cooling, true)
    assert.equal(limited?.note, 'quota: free limit')
    assert.equal(after.pool.ready, 1)
    await tunnel.closed
    assert.equal(continues[0]?.orcaSessionId, orcaSessionId)
    assert.equal(continues[0]?.nativeSessionId, 'ses_test')
    assert.match(continues[0]?.text ?? '', /^Continue from where you were interrupted/)
    assert.ok(logs.some((line) => /quota limit reached/.test(line) && line.includes(keyA)))
    assert.ok(logs.some((line) => line.includes(`rotated to ${keyB}`)))
    assert.ok(logs.some((line) => line.includes(`auto-continue sent for chat ${orcaSessionId}`)))

    // New traffic uses the new sticky proxy. A delayed duplicate error line
    // from the same burst must not also mark the replacement proxy limited.
    const second = await openBridgeTunnel(bridgeUrl, '93.184.216.35:443')
    assert.match(second.status, /^HTTP\/1\.1 200 /)
    second.write('next')
    assert.equal(await second.nextData(), 'next')
    assert.equal(upstreamB.requests.length, 1)
    fs.appendFileSync(
      logFile,
      `timestamp=${new Date(Date.parse(ts) + 2000).toISOString()} level=ERROR run=def message="Failed to drain Session" cause="AI.Error: Free usage limit reached" role=server sessionID=ses_test2\n`
    )
    await new Promise((resolve) => setTimeout(resolve, 120))
    const stable = service.snapshot()
    assert.equal(stable.pool.limited, 1)
    assert.equal(stable.pool.ready, 1)
    assert.equal(stable.nextProxyKey, keyB)
    assert.equal(stable.proxies.find((proxy) => proxy.key === keyB)?.status, 'new')
    assert.equal(continues.length, 1)

    // A duplicate line for the same failed session within the burst window is
    // ignored completely and never resends the continuation.
    fs.appendFileSync(
      logFile,
      `timestamp=${new Date(Date.parse(ts) + 500).toISOString()} level=ERROR run=dup message="Failed to drain Session" cause="AI.Error: Free usage limit reached" role=server sessionID=ses_test\n`
    )
    await new Promise((resolve) => setTimeout(resolve, 120))
    assert.equal(continues.length, 1)
    second.close()
    await second.closed

    // TCP scan leaves limited proxies on their quota cooldown and out of the job.
    const started = service.startScan()
    assert.equal(started.lastJob?.total, 1)
    const scanned = await waitFor(() => {
      const current = service.snapshot()
      assert.equal(current.busy.scan, false)
      return current
    })
    assert.match(scanned.lastJob?.message ?? '', /TCP reachable 1\/1/)
    assert.equal(scanned.lastJob?.total, 1)
    assert.equal(scanned.pool.limited, 1)
    assert.equal(scanned.proxies.find((proxy) => proxy.key === keyA)?.status, 'limited')
  } finally {
    await service.dispose()
    fixture.cleanup()
    await upstreamA.close()
    await upstreamB.close()
  }
})

test('lookupOrcaSessionByNativeId maps live and past OpenCode session ids to Orca chats', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocp-session-db-'))
  const dbFile = path.join(dir, 'agent-session-domain.db')
  const liveOrcaId = '22222222-2222-4222-8222-222222222222'
  const pastOrcaId = '33333333-3333-4333-8333-333333333333'
  const db = new DatabaseSync(dbFile)
  try {
    db.exec(
      'CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL, adopted_native_id TEXT)'
    )
    db.exec(
      'CREATE TABLE agent_session_past_conversations (session_id TEXT NOT NULL, provider TEXT NOT NULL, native_id TEXT NOT NULL)'
    )
    const insert = db.prepare(
      'INSERT INTO agent_session_records (session_id, record_json, adopted_native_id) VALUES (?, ?, ?)'
    )
    insert.run(liveOrcaId, '{}', 'ses_live_native')
    const insertPast = db.prepare(
      'INSERT INTO agent_session_past_conversations (session_id, provider, native_id) VALUES (?, ?, ?)'
    )
    insertPast.run(pastOrcaId, 'opencode', 'ses_past_native')
  } finally {
    db.close()
  }
  try {
    assert.equal(await lookupOrcaSessionByNativeId(dbFile, 'ses_live_native'), liveOrcaId)
    assert.equal(await lookupOrcaSessionByNativeId(dbFile, 'ses_past_native'), pastOrcaId)
    assert.equal(await lookupOrcaSessionByNativeId(dbFile, 'ses_missing'), null)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Probe runs OpenCode in isolated config/db and classifies its exit', async () => {
  const server = net.createServer((socket) => socket.end())
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0

  const fixture = makeFixture([`127.0.0.1:${port}`])
  let worker: Awaited<ReturnType<typeof mountWorker>> | null = null
  try {
    // process.execPath exists, so startProbe's binary check passes; spawning it
    // with OpenCode's argv exits non-zero and exercises the classify/state path
    // without making any model request.
    const mounted = await mountFor(fixture, {
      settings: { opencodePath: process.execPath, probeCount: 1 }
    })
    worker = mounted.worker
    const started = await worker.request('pool.probe', { count: 1 })
    assert.equal(started.busy.probe, true)

    const snap = await waitFor(async () => {
      const current: PoolSnapshot = await worker!.request('pool.status')
      assert.equal(current.busy.probe, false)
      assert.equal(current.lastJob?.kind, 'probe')
      assert.equal(current.lastJob?.done, 1)
      assert.match(current.lastJob?.message ?? '', /Probed 1\/1/)
      return current
    })
    const entry = snap.proxies.find((proxy) => proxy.key === `127.0.0.1:${port}`)
    assert.equal(entry?.status, 'error')
    assert.match(entry?.note ?? '', /^exit \d+$/)
    assert.equal(snap.pool.ready, 0)
    assert.equal(snap.pool.dead, 1)
  } finally {
    await worker?.deactivate()
    fixture.cleanup()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('auto-rotate after each turn moves the sticky Chat UI proxy to the next ready proxy', async () => {
  const upstreamA = await startFakeHttpProxy()
  const upstreamB = await startFakeHttpProxy()
  const keyA = `127.0.0.1:${upstreamA.port}`
  const keyB = `127.0.0.1:${upstreamB.port}`
  const fixture = makeFixture([keyA, keyB])
  let worker: Awaited<ReturnType<typeof mountWorker>> | null = null
  try {
    const mounted = await mountFor(fixture, { settings: { autoRotate: 'turn' } })
    worker = mounted.worker
    const first = await waitFor(async () => {
      const current: PoolSnapshot = await worker!.request('pool.status')
      assert.equal(current.bridge.listening, true)
      return current
    })
    assert.equal(first.autoRotate.mode, 'turn')
    assert.equal(first.autoRotate.nextAt, null)

    const t1 = await openBridgeTunnel(first.bridge.url, 'api.example.com:443')
    t1.write('turn-1')
    assert.equal(await t1.nextData(), 'turn-1')
    assert.equal(upstreamA.requests.length, 1)

    await worker.emit('agent.status.changed', {
      workspaceId: 'ws-1',
      paneKey: 'structured-agent-session-ses-1',
      state: 'done',
      receivedAt: Date.now()
    })
    const rotated = await waitFor(async () => {
      const current: PoolSnapshot = await worker!.request('pool.status')
      assert.match(current.autoRotate.lastReason ?? '', /turn end/)
      assert.equal(current.nextProxyKey, keyB)
      return current
    }, 8000)
    assert.ok(rotated.autoRotate.lastAt !== null)
    await t1.closed
    assert.equal(JSON.parse(fs.readFileSync(fixture.stateFile, 'utf8')).cursor, 1)
    assert.ok(worker.logs.some((line) => line.includes('auto-rotated proxy')))

    const t2 = await openBridgeTunnel(first.bridge.url, 'api.example.com:443')
    t2.write('turn-2')
    assert.equal(await t2.nextData(), 'turn-2')
    assert.equal(upstreamA.requests.length, 1)
    assert.equal(upstreamB.requests.length, 1)
    t2.close()
    await t2.closed
  } finally {
    await worker?.deactivate()
    fixture.cleanup()
    await upstreamA.close()
    await upstreamB.close()
  }
})

test('auto-rotate interval and background scan timers are scheduled and cleared by configure', async () => {
  const fixture = makeFixture(['127.0.0.1:18081'])
  const service = new PoolService({
    configDir: fixture.dir,
    bridgePort: 0,
    autoRotate: 'interval',
    autoRotateMinutes: 5,
    autoScanMinutes: 7
  })
  try {
    const snap = service.snapshot()
    assert.equal(snap.autoRotate.mode, 'interval')
    assert.equal(snap.autoRotate.intervalMinutes, 5)
    assert.equal((snap.autoRotate.nextAt ?? 0) > Date.now(), true)
    assert.equal(snap.healthCheck.minutes, 7)
    assert.equal((snap.healthCheck.nextAt ?? 0) > Date.now(), true)
    assert.ok(snap.bypassHosts.includes('*.posthog.com'))
    assert.ok(snap.bypassHosts.includes('models.dev'))
    assert.equal(snap.exitCheck.status, 'idle')

    const off = service.configure({ autoRotate: 'off', autoScanMinutes: 0 })
    assert.equal(off.autoRotate.mode, 'off')
    assert.equal(off.autoRotate.nextAt, null)
    assert.equal(off.healthCheck.nextAt, null)
  } finally {
    await service.dispose()
    fixture.cleanup()
  }
})

test('timed auto-rotate waits while requests are active and uses the first gap', async () => {
  const upstreamA = await startFakeHttpProxy()
  const upstreamB = await startFakeHttpProxy()
  const keyA = `127.0.0.1:${upstreamA.port}`
  const keyB = `127.0.0.1:${upstreamB.port}`
  const fixture = makeFixture([keyA, keyB])
  const logs: string[] = []
  const service = new PoolService({
    configDir: fixture.dir,
    bridgePort: 0,
    autoRotate: 'interval',
    autoRotateMinutes: 1,
    autoRotateIntervalMs: 120,
    autoRotateGapMs: 150,
    autoRotateIdlePollMs: 30,
    onLog: (line) => logs.push(line)
  })
  try {
    const bridgeUrl = await waitFor(() => {
      const snap = service.snapshot()
      assert.equal(snap.bridge.listening, true)
      return snap.bridge.url
    })
    const tunnel = await openBridgeTunnel(bridgeUrl, 'api.example.com:443')
    tunnel.write('one')
    assert.equal(await tunnel.nextData(), 'one')
    assert.equal(service.snapshot().nextProxyKey, keyA)

    // Keep a request busy across the interval tick: the tunnel must stay open
    // and the sticky proxy must not switch under it.
    let sawWaiting = false
    const until = Date.now() + 280
    while (Date.now() < until) {
      tunnel.write('chunk')
      assert.equal(await tunnel.nextData(), 'chunk')
      const current = service.snapshot()
      assert.equal(current.nextProxyKey, keyA)
      if ((current.autoRotate.lastReason ?? '').includes('waiting for a gap in OpenCode requests')) {
        sawWaiting = true
      }
      await new Promise((resolve) => setTimeout(resolve, 35))
    }
    assert.equal(sawWaiting, true)

    const rotated = await waitFor(() => {
      const snap = service.snapshot()
      assert.equal(snap.nextProxyKey, keyB)
      return snap
    }, 5000)
    assert.match(rotated.autoRotate.lastReason ?? '', /^interval → /)
    assert.ok(rotated.autoRotate.lastAt !== null)
    assert.ok((rotated.autoRotate.nextAt ?? 0) > Date.now())
    await tunnel.closed
    assert.equal(upstreamB.requests.filter((entry) => entry.target === 'api.example.com:443').length, 0)
    assert.ok(logs.some((line) => line.includes('auto-rotated proxy (interval)')))
  } finally {
    await service.dispose()
    fixture.cleanup()
    await upstreamA.close()
    await upstreamB.close()
  }
})

test('timed auto-rotate uses a request gap even while a structured chat session is working', async () => {
  const upstreamA = await startFakeHttpProxy()
  const upstreamB = await startFakeHttpProxy()
  const keyA = `127.0.0.1:${upstreamA.port}`
  const keyB = `127.0.0.1:${upstreamB.port}`
  const fixture = makeFixture([keyA, keyB])
  const logs: string[] = []
  const service = new PoolService({
    configDir: fixture.dir,
    bridgePort: 0,
    autoRotate: 'interval',
    autoRotateMinutes: 1,
    autoRotateIntervalMs: 100,
    autoRotateGapMs: 80,
    autoRotateIdlePollMs: 20,
    onLog: (line) => logs.push(line)
  })
  const paneKey = 'structured-agent-session-11111111-1111-4111-8111-111111111111:turn-1'
  try {
    const bridgeUrl = await waitFor(() => {
      const snap = service.snapshot()
      assert.equal(snap.bridge.listening, true)
      return snap.bridge.url
    })
    const tunnel = await openBridgeTunnel(bridgeUrl, 'api.example.com:443')
    tunnel.write('chat')
    assert.equal(await tunnel.nextData(), 'chat')
    tunnel.close()
    await tunnel.closed

    // A working session still has gaps between individual requests; rotate at
    // the first one instead of waiting for the whole turn to finish.
    service.handleAgentStatus({ state: 'working', paneKey, sessionId: 'ses_working' })
    const rotated = await waitFor(() => {
      const snap = service.snapshot()
      assert.equal(snap.nextProxyKey, keyB)
      return snap
    }, 3000)
    assert.match(rotated.autoRotate.lastReason ?? '', /^interval → /)
    assert.ok(logs.some((line) => line.includes('auto-rotated proxy (interval)')))
  } finally {
    await service.dispose()
    fixture.cleanup()
    await upstreamA.close()
    await upstreamB.close()
  }
})

test('manual rotate cancels a pending timed auto-rotate retry', async () => {
  const upstreamA = await startFakeHttpProxy()
  const upstreamB = await startFakeHttpProxy()
  const keyA = `127.0.0.1:${upstreamA.port}`
  const keyB = `127.0.0.1:${upstreamB.port}`
  const fixture = makeFixture([keyA, keyB])
  const service = new PoolService({
    configDir: fixture.dir,
    bridgePort: 0,
    autoRotate: 'interval',
    autoRotateMinutes: 1,
    autoRotateIntervalMs: 350,
    autoRotateGapMs: 60,
    autoRotateIdlePollMs: 20
  })
  try {
    const bridgeUrl = await waitFor(() => {
      const snap = service.snapshot()
      assert.equal(snap.bridge.listening, true)
      return snap.bridge.url
    })
    const tunnel = await openBridgeTunnel(bridgeUrl, 'api.example.com:443')
    let sawWaiting = false
    const until = Date.now() + 2000
    while (Date.now() < until && !sawWaiting) {
      tunnel.write('busy')
      assert.equal(await tunnel.nextData(), 'busy')
      const current = service.snapshot()
      if ((current.autoRotate.lastReason ?? '').includes('waiting for a gap in OpenCode requests')) {
        sawWaiting = true
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.equal(sawWaiting, true)
    assert.equal(service.snapshot().nextProxyKey, keyA)

    const manual = await service.rotate()
    assert.equal(manual.rotatedTo, keyB)
    assert.match(service.snapshot().autoRotate.lastReason ?? '', /^manual rotate → /)
    await tunnel.closed

    // Fresh traffic on the new proxy would let an uncancelled pending retry
    // rotate a second time as soon as the request gap opens.
    const next = await openBridgeTunnel(bridgeUrl, 'api.example.com:443')
    next.write('new')
    assert.equal(await next.nextData(), 'new')
    next.close()
    await next.closed
    await new Promise((resolve) => setTimeout(resolve, 150))
    const stable = service.snapshot()
    assert.equal(stable.nextProxyKey, keyB)
    assert.match(stable.autoRotate.lastReason ?? '', /^manual rotate → /)
  } finally {
    await service.dispose()
    fixture.cleanup()
    await upstreamA.close()
    await upstreamB.close()
  }
})

test('editing interval minutes keeps a pending turn-end rotation pending', async () => {
  const upstreamA = await startFakeHttpProxy()
  const upstreamB = await startFakeHttpProxy()
  const keyA = `127.0.0.1:${upstreamA.port}`
  const keyB = `127.0.0.1:${upstreamB.port}`
  const fixture = makeFixture([keyA, keyB])
  const service = new PoolService({
    configDir: fixture.dir,
    bridgePort: 0,
    autoRotate: 'turn',
    autoRotateMinutes: 10,
    autoRotateGapMs: 60,
    autoRotateIdlePollMs: 20
  })
  try {
    const bridgeUrl = await waitFor(() => {
      const snap = service.snapshot()
      assert.equal(snap.bridge.listening, true)
      return snap.bridge.url
    })
    const tunnel = await openBridgeTunnel(bridgeUrl, 'api.example.com:443')
    tunnel.write('hello')
    assert.equal(await tunnel.nextData(), 'hello')
    service.handleAgentStatus({
      state: 'done',
      paneKey: 'structured-agent-session-11111111-1111-4111-8111-111111111111:turn-1'
    })

    // Keep traffic flowing across the 1.2s turn-end grace timer so the turn
    // rotation enters the waiting-for-gap state instead of rotating yet.
    let waiting = false
    const until = Date.now() + 2500
    while (Date.now() < until && !waiting) {
      tunnel.write('still-busy')
      assert.equal(await tunnel.nextData(), 'still-busy')
      const snap = service.snapshot()
      if ((snap.autoRotate.lastReason ?? '').includes('waiting for a gap in OpenCode requests')) {
        waiting = true
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.equal(waiting, true)
    assert.equal(service.snapshot().nextProxyKey, keyA)

    const updated = service.configure({ autoRotateMinutes: 20 })
    assert.equal(updated.autoRotate.mode, 'turn')
    assert.equal(updated.autoRotate.intervalMinutes, 20)
    assert.match(updated.autoRotate.lastReason ?? '', /waiting for a gap in OpenCode requests/)

    const rotated = await waitFor(() => {
      const snap = service.snapshot()
      assert.equal(snap.nextProxyKey, keyB)
      assert.match(snap.autoRotate.lastReason ?? '', /^turn end → /)
      return snap
    }, 3000)
    assert.ok(rotated.autoRotate.lastAt !== null)
    await tunnel.closed
  } finally {
    await service.dispose()
    fixture.cleanup()
    await upstreamA.close()
    await upstreamB.close()
  }
})

test('pool proxy edits add, disable, enable, remove lines and auto-reload external changes', async () => {
  const fixture = makeFixture(['http://user:pass@127.0.0.1:18081'])
  let worker: Awaited<ReturnType<typeof mountWorker>> | null = null
  try {
    const mounted = await mountFor(fixture)
    worker = mounted.worker
    const added = await worker.request('pool.proxies.add', {
      text: '127.0.0.1:18082\nhttp://user:pass@127.0.0.1:18081\nnot a proxy\n# comment\nsocks5://user:secret@127.0.0.1:1080'
    })
    assert.deepEqual(added.added, ['127.0.0.1:18082', '127.0.0.1:1080'])
    assert.equal(added.skipped, 1)
    assert.equal(added.invalid.length, 1)
    assert.equal(added.invalid[0].line, 3)
    assert.match(added.invalid[0].reason, /not a valid proxy/)
    assert.equal(JSON.stringify(added).includes('secret'), false)
    assert.equal(JSON.stringify(added).includes('not a proxy'), false)
    assert.equal(added.snapshot.pool.total, 3)
    assert.equal(added.snapshot.pool.ready, 3)
    const rawActive = fs.readFileSync(fixture.proxiesFile, 'utf8')
    assert.match(rawActive, /127\.0\.0\.1:18082/)
    assert.match(rawActive, /socks5:\/\/user:secret@127\.0\.0\.1:1080/)

    let snap = await worker.request('pool.proxies.disable', { key: '127.0.0.1:18081' })
    assert.equal(snap.pool.total, 2)
    const disabled = snap.proxies.find((proxy) => proxy.key === '127.0.0.1:18081')
    assert.equal(disabled?.disabled, true)
    assert.equal(disabled?.status, 'disabled')
    assert.notEqual(snap.nextProxyKey, '127.0.0.1:18081')
    assert.equal(fs.readFileSync(fixture.proxiesFile, 'utf8').includes('18081'), false)
    const offFile = `${fixture.proxiesFile}.off`
    assert.match(fs.readFileSync(offFile, 'utf8'), /user:pass@127\.0\.0\.1:18081/)
    assert.equal(JSON.stringify(snap).includes('user:pass'), false)
    assert.equal(worker.logs.join('\n').includes('user:pass'), false)
    assert.equal(worker.logs.join('\n').includes('secret'), false)
    assert.equal(JSON.stringify(worker.posts).includes('user:pass'), false)

    snap = await worker.request('pool.proxies.enable', { key: '127.0.0.1:18081' })
    assert.equal(snap.pool.total, 3)
    assert.equal(snap.proxies.find((proxy) => proxy.key === '127.0.0.1:18081')?.disabled, false)

    snap = await worker.request('pool.proxies.remove', { key: '127.0.0.1:18082' })
    assert.equal(snap.pool.total, 2)
    assert.equal(fs.readFileSync(fixture.proxiesFile, 'utf8').includes('18082'), false)
    await assert.rejects(
      () => worker!.request('pool.proxies.remove', { key: 'missing:1' }),
      /proxy not found/
    )
    await assert.rejects(
      () => worker!.request('pool.proxies.disable', { key: 'missing:1' }),
      /active proxy not found/
    )

    // An external edit to proxies.txt is picked up by the file watcher.
    fs.appendFileSync(fixture.proxiesFile, '127.0.0.1:18083\n')
    const watched = await waitFor(async () => {
      const current: PoolSnapshot = await worker!.request('pool.status')
      assert.ok(current.proxies.some((proxy) => proxy.key === '127.0.0.1:18083'))
      return current
    }, 5000)
    assert.equal(watched.pool.total, 3)
  } finally {
    await worker?.deactivate()
    fixture.cleanup()
  }
})

test('exit check requests the IP through the live bridge and reports the proxy used', async () => {
  const httpServer = net.createServer((socket) => {
    let seen = ''
    socket.on('data', (chunk: Buffer) => {
      seen += chunk.toString('latin1')
      if (seen.includes('\r\n\r\n')) {
        socket.end(
          'HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 12\r\nConnection: close\r\n\r\n203.0.113.77'
        )
      }
    })
  })
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()))
  const httpAddress = httpServer.address()
  const httpPort = typeof httpAddress === 'object' && httpAddress ? httpAddress.port : 0
  const relay = await startRelayingHttpProxy(httpPort)
  const key = `127.0.0.1:${relay.port}`
  const fixture = makeFixture([key])
  const service = new PoolService({
    configDir: fixture.dir,
    bridgePort: 0,
    exitCheckTarget: { host: 'api.ipify.org', port: 80, path: '/' }
  })
  try {
    await waitFor(() => {
      assert.equal(service.snapshot().bridge.listening, true)
    })
    const snap = await service.checkExit()
    assert.equal(snap.exitCheck.status, 'ok')
    assert.equal(snap.exitCheck.ip, '203.0.113.77')
    assert.equal(snap.exitCheck.proxyKey, key)
    assert.equal(typeof snap.exitCheck.latencyMs, 'number')
    assert.equal(relay.requests.length, 1)
    assert.equal(relay.requests[0]?.target, 'api.ipify.org:80')
    assert.equal(snap.bridge.recentTunnels[0]?.target, 'api.ipify.org:80')
    assert.equal(snap.bridge.recentTunnels[0]?.proxyKey, key)
    assert.equal(snap.bridge.totalTunnels, 1)
  } finally {
    await service.dispose()
    fixture.cleanup()
    await relay.close()
    await new Promise<void>((resolve) => httpServer.close(() => resolve()))
  }
})

test('each terminal tab bridge routes through its own dedicated proxy', async () => {
  const upstreamA = await startFakeHttpProxy()
  const upstreamB = await startFakeHttpProxy()
  const keyA = `127.0.0.1:${upstreamA.port}`
  const keyB = `127.0.0.1:${upstreamB.port}`
  const fixture = makeFixture([keyA, keyB])
  let worker: Awaited<ReturnType<typeof mountWorker>> | null = null
  try {
    const mounted = await mountFor(fixture)
    worker = mounted.worker
    const status: PoolSnapshot = await waitFor(async () => {
      const current: PoolSnapshot = await worker!.request('pool.status')
      assert.equal(current.bridge.listening, true)
      return current
    })
    const first = await worker.hooks.fire('agent.launch.before', launchEvent())
    const second = await worker.hooks.fire('agent.launch.before', launchEvent({ terminalId: 't2' }))
    assert.equal(first.kind, 'continue')
    assert.equal(second.kind, 'continue')
    if (first.kind !== 'continue' || second.kind !== 'continue') return
    const url1 = first.event.env.HTTPS_PROXY
    const url2 = second.event.env.HTTPS_PROXY
    assert.notEqual(url1, url2)
    assert.notEqual(url1, status.bridge.url)

    const t1 = await openBridgeTunnel(url1, 'api.example.com:443')
    t1.write('one')
    assert.equal(await t1.nextData(), 'one')
    const t2 = await openBridgeTunnel(url2, 'api.example.com:443')
    t2.write('two')
    assert.equal(await t2.nextData(), 'two')
    assert.equal(upstreamA.requests.length, 1)
    assert.equal(upstreamA.requests[0]?.target, 'api.example.com:443')
    assert.equal(upstreamB.requests.length, 1)
    assert.equal(upstreamB.requests[0]?.target, 'api.example.com:443')

    const snap: PoolSnapshot = await waitFor(async () => {
      const current: PoolSnapshot = await worker!.request('pool.status')
      assert.equal(current.bridge.totalTunnels, 2)
      return current
    })
    assert.equal(snap.bridge.recentTunnels.length, 2)
    assert.deepEqual(
      snap.assignments.map((entry) => entry.proxyKey),
      [keyB, keyA]
    )
    t1.close()
    t2.close()
    await t1.closed
    await t2.closed
  } finally {
    await worker?.deactivate()
    fixture.cleanup()
    await upstreamA.close()
    await upstreamB.close()
  }
})

test('worker auto-applies and restores the Orca Environment line through the local runtime', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocp-worker-env-'))
  const endpoint =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\ocp-worker-env-${process.pid}-${Date.now()}`
      : path.join(dir, 'runtime.sock')
  const authToken = 'worker-test-token'
  let settings: Record<string, unknown> = {
    defaultTuiAgent: 'opencode',
    agentDefaultEnv: {
      opencode: { KEEP_ME: '1' },
      goose: { GOOSE_MODE: 'auto' }
    }
  }
  const sockets = new Set<net.Socket>()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.setEncoding('utf8')
    let buffer = ''
    socket.on('data', (chunk: string) => {
      buffer += chunk
      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        newline = buffer.indexOf('\n')
        if (!line) continue
        const frame = JSON.parse(line) as {
          id: string
          authToken: string
          method: string
          params?: Record<string, unknown>
        }
        if (frame.authToken !== authToken) {
          socket.write(`${JSON.stringify({ id: frame.id, ok: false, error: { message: 'unauthorized' } })}\n`)
          continue
        }
        if (frame.method === 'settings.get') {
          socket.write(`${JSON.stringify({ id: frame.id, ok: true, result: { settings } })}\n`)
        } else if (frame.method === 'settings.update') {
          settings = { ...settings, ...(frame.params ?? {}) }
          socket.write(`${JSON.stringify({ id: frame.id, ok: true, result: { settings } })}\n`)
        } else {
          socket.write(`${JSON.stringify({ id: frame.id, ok: false, error: { message: 'unknown method' } })}\n`)
        }
      }
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(endpoint, () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  const metadataFile = path.join(dir, 'orca-runtime.json')
  fs.writeFileSync(
    metadataFile,
    JSON.stringify({
      pid: 4321,
      authToken,
      transports: [{ kind: process.platform === 'win32' ? 'named-pipe' : 'unix', endpoint }]
    })
  )
  const previousRuntimeFile = process.env.OCP_ORCA_RUNTIME_FILE
  process.env.OCP_ORCA_RUNTIME_FILE = metadataFile
  const fixture = makeFixture(['127.0.0.1:18081'])
  let worker: Awaited<ReturnType<typeof mountWorker>> | null = null
  try {
    const mounted = await mountFor(fixture, {
      settings: { bridgePort: 0, useEnvironment: true }
    })
    const appliedHost = mounted.host
    worker = mounted.worker
    const applied = await waitFor(async () => {
      const current: PoolSnapshot = await worker!.request('pool.status')
      if (current.environment.status === 'error') {
        throw new Error(`env error: ${current.environment.error}; logs: ${worker!.logs.join(' | ')}`)
      }
      assert.equal(current.environment.status, 'applied')
      return current
    })
    assert.equal(applied.environment.useEnvironment, true)
    assert.deepEqual(applied.environment.agents, ['opencode', 'opencode2'])
    const envMap = settings.agentDefaultEnv as Record<string, Record<string, unknown>>
    assert.equal(envMap.opencode.HTTPS_PROXY, applied.bridge.url)
    assert.equal(envMap.opencode.HTTP_PROXY, applied.bridge.url)
    assert.equal(
      envMap.opencode.NO_PROXY,
      'localhost,127.0.0.1,::1,0.0.0.0,.localhost,.local,.lan,.internal,.home.arpa,.localdomain,.test,.example,.invalid'
    )
    assert.equal(envMap.opencode.KEEP_ME, '1')
    assert.equal(envMap.opencode2.HTTPS_PROXY, applied.bridge.url)
    assert.deepEqual(envMap.goose, { GOOSE_MODE: 'auto' })
    assert.equal(settings.defaultTuiAgent, 'opencode')
    assert.ok(appliedHost.data().storage.environmentBackup)

    await worker.deactivate()
    worker = null
    assert.deepEqual(settings.agentDefaultEnv, {
      opencode: { KEEP_ME: '1' },
      goose: { GOOSE_MODE: 'auto' }
    })

    // With the toggle off on startup, the worker leaves Orca settings untouched.
    const offMounted = await mountFor(fixture, {
      settings: { bridgePort: 0, useEnvironment: false }
    })
    worker = offMounted.worker
    const off = await waitFor(async () => {
      const current: PoolSnapshot = await worker!.request('pool.status')
      assert.equal(current.environment.status, 'disabled')
      return current
    })
    assert.equal(off.environment.useEnvironment, false)
    assert.deepEqual(off.environment.agents, [])
    assert.deepEqual(settings.agentDefaultEnv, {
      opencode: { KEEP_ME: '1' },
      goose: { GOOSE_MODE: 'auto' }
    })
    assert.equal(offMounted.host.data().storage.environmentBackup, undefined)
  } finally {
    await worker?.deactivate()
    if (previousRuntimeFile === undefined) delete process.env.OCP_ORCA_RUNTIME_FILE
    else process.env.OCP_ORCA_RUNTIME_FILE = previousRuntimeFile
    fixture.cleanup()
    fs.rmSync(dir, { recursive: true, force: true })
    for (const socket of sockets) socket.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('pool service retries binding the bridge port while a previous worker releases it', async () => {
  const fixture = makeFixture(['127.0.0.1:18081', '127.0.0.1:18082'])
  const busy = net.createServer()
  await new Promise<void>((resolve) => busy.listen(0, '127.0.0.1', () => resolve()))
  const address = busy.address()
  const port = typeof address === 'object' && address ? address.port : 0
  let busyClosed = false
  const closeBusy = (): Promise<void> => {
    if (busyClosed) return Promise.resolve()
    busyClosed = true
    return new Promise<void>((resolve) => busy.close(() => resolve()))
  }
  const logs: string[] = []
  const service = new PoolService({
    configDir: fixture.dir,
    bridgePort: port,
    autoScanMinutes: 0,
    useEnvironment: false,
    onLog: (line) => logs.push(line)
  })
  try {
    const failed = await waitFor(() => {
      const snap = service.snapshot()
      assert.match(snap.bridge.error ?? '', /already in use/)
      return snap
    })
    assert.equal(failed.bridge.listening, false)
    await closeBusy()
    const ready = await waitFor(() => {
      const snap = service.snapshot()
      assert.equal(snap.bridge.listening, true)
      return snap
    })
    assert.equal(ready.bridge.port, port)
    assert.equal(ready.bridge.error, null)
    assert.equal(logs.filter((line) => line.includes('already in use')).length, 1)
  } finally {
    await service.dispose()
    await closeBusy()
    fixture.cleanup()
  }
})

test('worker caps large proxy snapshots and searches the full pool by key', async () => {
  const proxies: string[] = []
  for (let i = 0; i < 60; i++) proxies.push(`http://user:pass@127.0.0.1:${19000 + i}`)
  const fixture = makeFixture(proxies)
  let worker: Awaited<ReturnType<typeof mountWorker>> | null = null
  try {
    const mounted = await mountFor(fixture)
    worker = mounted.worker
    const snap: PoolSnapshot = await worker.request('pool.status')
    assert.equal(snap.pool.total, 60)
    assert.equal(snap.proxiesTotal, 60)
    assert.equal(snap.proxiesHidden, 40)
    assert.equal(snap.disabledCount, 0)
    assert.equal(snap.proxies.length, 20)
    assert.equal(JSON.stringify(snap).includes('user:pass'), false)

    const found: ProxySearchAnswer = await worker.request('pool.proxies.search', {
      query: '19059',
      limit: 10
    })
    assert.equal(found.query, '19059')
    assert.equal(found.matched, 1)
    assert.equal(found.items.length, 1)
    assert.equal(found.items[0].key, '127.0.0.1:19059')
    assert.equal(JSON.stringify(found).includes('user:pass'), false)

    const many: ProxySearchAnswer = await worker.request('pool.proxies.search', {
      query: '127.0.0.1:190',
      limit: 5
    })
    assert.equal(many.matched, 60)
    assert.equal(many.items.length, 5)

    const none: ProxySearchAnswer = await worker.request('pool.proxies.search', { query: 'not-there' })
    assert.equal(none.matched, 0)
    assert.deepEqual(none.items, [])
  } finally {
    await worker?.deactivate()
    fixture.cleanup()
  }
})
