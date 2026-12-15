import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'
import type { PoolSnapshot } from './types'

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

test('hook injects the next ready proxy env and rotates past cooling entries', async () => {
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

    const first = await worker.hooks.fire('agent.launch.before', launchEvent())
    assert.equal(first.kind, 'continue')
    if (first.kind !== 'continue') return
    const env1 = first.event.env
    assert.equal(env1.HTTPS_PROXY, 'http://127.0.0.1:18081')
    assert.equal(env1.HTTP_PROXY, 'http://127.0.0.1:18081')
    assert.equal(env1.ALL_PROXY, 'http://127.0.0.1:18081')
    assert.equal(env1.https_proxy, 'http://127.0.0.1:18081')
    assert.equal(env1.NO_PROXY, 'localhost,127.0.0.1,::1')
    assert.equal(env1.no_proxy, 'localhost,127.0.0.1,::1')
    assert.equal(env1.KEEP_ME, '1')
    assert.equal(env1.OPENCODE_CONFIG_DIR, undefined)
    assert.equal(env1.OPENCODE_DB, undefined)

    // The second entry is cooling, so the second launch goes to the third proxy.
    const second = await worker.hooks.fire('agent.launch.before', launchEvent({ terminalId: 't2' }))
    assert.equal(second.kind, 'continue')
    if (second.kind !== 'continue') return
    assert.equal(second.event.env.HTTPS_PROXY, 'http://127.0.0.1:18083')

    const third = await worker.hooks.fire('agent.launch.before', launchEvent({ terminalId: 't3' }))
    assert.equal(third.kind, 'continue')
    if (third.kind !== 'continue') return
    assert.equal(third.event.env.HTTPS_PROXY, 'http://127.0.0.1:18081')

    // Non-OpenCode agents pass through untouched.
    const other = await worker.hooks.fire(
      'agent.launch.before',
      launchEvent({ agent: 'claude', command: 'claude' })
    )
    assert.equal(other.kind, 'continue')
    if (other.kind === 'continue') assert.equal(other.event.env.HTTPS_PROXY, undefined)

    const snap = await worker.request('pool.status')
    assert.equal(snap.pool.total, 3)
    assert.equal(snap.pool.ready, 2)
    assert.equal(snap.pool.dead, 1)
    assert.equal(snap.nextProxyKey, '127.0.0.1:18083')
    assert.deepEqual(
      snap.assignments.map((entry) => entry.proxyKey),
      ['127.0.0.1:18081', '127.0.0.1:18083', '127.0.0.1:18081']
    )
    assert.equal(snap.assignments[0].terminalId, 't3')
    assert.deepEqual(
      snap.assignments.map((entry) => entry.terminalId),
      ['t3', 't2', 'term-1']
    )
    assert.equal(snap.assignments[0].agent, 'opencode')

    // Snapshots, logs and panel posts never carry proxy URLs or credentials.
    const serialized = JSON.stringify(snap)
    assert.equal(serialized.includes('user:pass'), false)
    assert.equal(serialized.includes('http://127.0.0.1:18082'), false)
    assert.equal(worker.logs.join('\n').includes('user:pass'), false)
    assert.equal(JSON.stringify(worker.posts).includes('user:pass'), false)

    // The cursor is persisted asynchronously (after 3 picks from index 0 it is 1).
    await waitFor(() => {
      const saved = JSON.parse(fs.readFileSync(fixture.stateFile, 'utf8'))
      assert.equal(saved.cursor, 1)
    })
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

test('pool.launch focuses the workspace and calls agent.launch', async () => {
  const fixture = makeFixture(['127.0.0.1:18081'])
  let worker: Awaited<ReturnType<typeof mountWorker>> | null = null
  try {
    const mounted = await mountFor(fixture)
    worker = mounted.worker
    const answer = await worker.request('pool.launch', {})
    assert.equal(answer.terminalId, 'term-1')
    assert.equal(answer.snapshot.pool.total, 1)
    assert.deepEqual(mounted.host.callsOf('workspace.readContext'), [undefined])
    assert.deepEqual(mounted.host.callsOf('agent.launch'), [
      { workspaceId: 'ws-1', agent: 'opencode' }
    ])

    await worker.request('pool.launch', { agent: 'opencode2' })
    assert.deepEqual(mounted.host.callsOf('agent.launch'), [
      { workspaceId: 'ws-1', agent: 'opencode' },
      { workspaceId: 'ws-1', agent: 'opencode2' }
    ])
    await worker.deactivate()
    worker = null

    const noWorkspace = await mountFor(fixture, { results: { 'workspace.readContext': null } })
    worker = noWorkspace.worker
    await assert.rejects(() => worker!.request('pool.launch', {}), /No focused workspace/)
  } finally {
    await worker?.deactivate()
    fixture.cleanup()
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
