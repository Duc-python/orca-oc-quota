import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'
import type { PoolSnapshot } from './types'
import { openBridgeTunnel, startFakeHttpProxy, unusedPort } from './test-utils'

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
    const bridgeUrl = snapWithBridge.bridge.url
    assert.match(bridgeUrl, /^http:\/\/127\.0\.0\.1:\d+$/)

    const first = await worker.hooks.fire('agent.launch.before', launchEvent())
    assert.equal(first.kind, 'continue')
    if (first.kind !== 'continue') return
    const env1 = first.event.env
    assert.equal(env1.HTTPS_PROXY, bridgeUrl)
    assert.equal(env1.HTTP_PROXY, bridgeUrl)
    assert.equal(env1.ALL_PROXY, bridgeUrl)
    assert.equal(env1.https_proxy, bridgeUrl)
    assert.equal(env1.http_proxy, bridgeUrl)
    assert.equal(env1.all_proxy, bridgeUrl)
    assert.equal(env1.NO_PROXY, 'localhost,127.0.0.1,::1')
    assert.equal(env1.no_proxy, 'localhost,127.0.0.1,::1')
    assert.equal(env1.KEEP_ME, '1')
    assert.equal(env1.OPENCODE_CONFIG_DIR, undefined)
    assert.equal(env1.OPENCODE_DB, undefined)

    // Launches queue for the bridge; the cursor only advances when a tunnel
    // actually allocates its upstream proxy, so all queued launches report the
    // same next ready proxy (18082 is cooling, so 18081).
    const second = await worker.hooks.fire('agent.launch.before', launchEvent({ terminalId: 't2' }))
    assert.equal(second.kind, 'continue')
    if (second.kind === 'continue') assert.equal(second.event.env.HTTPS_PROXY, bridgeUrl)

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
      ['127.0.0.1:18081', '127.0.0.1:18081']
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
    assert.ok(worker.logs.some((line) => line.includes(`bridge ${bridgeUrl}`)))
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

    const tunnel = await openBridgeTunnel(state.bridge.url, 'example.com:443')
    assert.match(tunnel.status, /^HTTP\/1\.1 200 /)
    tunnel.write('fallback')
    assert.equal(await tunnel.nextData(), 'fallback')
    assert.equal(upstream.requests.length, 1)
    assert.equal(upstream.requests[0].target, 'example.com:443')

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
    assert.equal(snap.bridge.lastTarget, 'example.com:443')
    assert.equal(snap.nextProxyKey, goodKey)
    tunnel.close()
    await tunnel.closed
  } finally {
    await worker?.deactivate()
    fixture.cleanup()
    await upstream.close()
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
