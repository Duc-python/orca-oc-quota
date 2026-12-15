import { assert, hostError, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { PoolSnapshot } from './types'

function fixtureSnapshot(overrides: Partial<PoolSnapshot> = {}): PoolSnapshot {
  return {
    configDir: 'C:/Users/demo/.config/ocp',
    configFound: true,
    proxyFile: 'C:/Users/demo/.config/ocp/proxies.txt',
    stateFile: 'C:/Users/demo/.config/ocp/state.json',
    error: null,
    whenNoProxy: 'block',
    pool: { total: 3, ready: 2, limited: 1, dead: 0, earliestCooldownAt: 1_700_000_000_000 },
    nextProxyKey: '127.0.0.1:18081',
    proxies: [
      { key: '127.0.0.1:18081', status: 'ok', cooling: false, until: null, cooldownMs: null, note: '' },
      {
        key: '127.0.0.1:18082',
        status: 'limited',
        cooling: true,
        until: 1_700_000_000_000,
        cooldownMs: 3_600_000,
        note: 'free limit'
      },
      { key: '127.0.0.1:18083', status: 'new', cooling: false, until: null, cooldownMs: null, note: '' }
    ],
    assignments: [
      {
        terminalId: 'term-1',
        workspaceId: 'ws-1',
        workspaceKind: 'worktree',
        agent: 'opencode',
        proxyKey: '127.0.0.1:18081',
        at: 1_700_000_000_000
      }
    ],
    busy: { probe: false, scan: false },
    lastJob: null,
    bridge: {
      listening: true,
      host: '127.0.0.1',
      port: 43128,
      url: 'http://127.0.0.1:43128',
      error: null,
      activeTunnels: 1,
      totalTunnels: 4,
      lastProxyKey: '127.0.0.1:18081',
      lastTarget: 'opencode.ai:443',
      lastAt: 1_700_000_000_000
    },
    ...overrides
  }
}

test('panel shows the pool, Chat UI bridge, recent launch and English proxy controls', async () => {
  const base = fixtureSnapshot()
  const snap = fixtureSnapshot({
    assignments: [
      {
        terminalId: null,
        workspaceId: 'ws-1',
        workspaceKind: null,
        agent: 'opencode',
        proxyKey: '127.0.0.1:18081',
        at: 1_700_000_000_000,
        surface: 'chat'
      },
      ...base.assignments
    ]
  })
  const host = mockHost({ requests: { 'pool.status': snap } })
  const view = await mount(panel, { host })
  await view.settled()

  assert.ok(view.find({ text: '2/3 ready' }))
  assert.ok(view.find({ text: '2 ready' }))
  assert.ok(view.find({ text: '1 limited' }))
  assert.ok(view.find({ text: '0 dead/cooling' }))
  assert.ok(view.find({ text: '127.0.0.1:18081' }))
  assert.ok(view.find({ text: /127\.0\.0\.1:18081 → opencode · Chat UI · ws-1/ }))
  assert.ok(view.find({ text: /127\.0\.0\.1:18081 → opencode \(term-1\)/ }))
  assert.ok(view.find({ text: 'Chat UI bridge' }))
  assert.ok(view.find({ text: 'Listening' }))
  assert.ok(view.find({ text: 'http://127.0.0.1:43128' }))
  assert.ok(view.find({ text: /Agents → expand the OpenCode row → Environment/ }))
  assert.ok(view.find({ text: /HTTPS_PROXY=http:\/\/127\.0\.0\.1:43128 HTTP_PROXY=/ }))
  assert.ok(view.find({ text: /Active tunnels: 1 · total: 4 · last: 127\.0\.0\.1:18081 → opencode\.ai:443/ }))
  assert.ok(view.find({ role: 'button', text: 'Copy Environment line' }))
  await view.press({ text: 'Copy Environment line' })
  assert.ok(view.find({ text: /Copy failed — select the line and copy it manually/ }))
  assert.ok(view.find({ role: 'button', text: 'Rotate proxy' }))
  assert.ok(view.find({ role: 'button', text: 'Launch OpenCode through proxy' }))
  assert.ok(view.find({ role: 'button', text: 'Probe' }))
  assert.ok(view.find({ role: 'button', text: 'Probe all' }))
  assert.ok(view.find({ role: 'button', text: 'Scan TCP' }))
  assert.ok(view.find({ role: 'button', text: 'Reload' }))
  // Only the local loopback bridge URL reaches the panel, never an upstream
  // proxy URL or credentials.
  const tree = JSON.stringify(view.tree())
  assert.equal(tree.includes('user:pass'), false)
  const urls = [...new Set(tree.match(/http:\/\/[^"\\\s]+/g) ?? [])]
  assert.deepEqual(urls, ['http://127.0.0.1:43128'])
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('panel shows bridge bind errors and non-listening state', async () => {
  const base = fixtureSnapshot()
  const snap = fixtureSnapshot({
    bridge: {
      ...base.bridge,
      listening: false,
      error: 'bridge port 43128 is already in use; set a different bridge port in Settings'
    }
  })
  const host = mockHost({ requests: { 'pool.status': snap } })
  const view = await mount(panel, { host })
  await view.settled()
  assert.ok(view.find({ text: 'Error' }))
  assert.ok(view.find({ text: /already in use/ }))
  assert.ok(view.find({ text: /HTTPS_PROXY=http:\/\/127\.0\.0\.1:43128/ }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('Rotate proxy and Launch OpenCode call the worker and update the panel', async () => {
  const start = fixtureSnapshot()
  const rotated = fixtureSnapshot({ nextProxyKey: '127.0.0.1:18082' })
  const launched = fixtureSnapshot({ nextProxyKey: '127.0.0.1:18083' })
  const requestCalls: { name: string; input: unknown }[] = []
  const host = mockHost({
    requests: {
      'pool.status': start,
      'pool.rotate': (input) => {
        requestCalls.push({ name: 'pool.rotate', input })
        return rotated
      },
      'pool.launch': (input) => {
        requestCalls.push({ name: 'pool.launch', input })
        return { sessionId: 'ses-9', handle: 'tab-9', snapshot: launched }
      }
    }
  })
  const view = await mount(panel, { host })
  await view.settled()
  assert.ok(view.find({ text: '127.0.0.1:18081' }))

  await view.press({ text: 'Rotate proxy' })
  assert.ok(view.find({ text: 'Next proxy rotated to 127.0.0.1:18082' }))
  assert.ok(view.find({ text: '127.0.0.1:18082' }))

  await view.press({ text: 'Launch OpenCode through proxy' })
  assert.ok(view.find({ text: 'Opened OpenCode in Orca Chat UI (session ses-9)' }))
  assert.ok(view.find({ text: '127.0.0.1:18083' }))

  assert.deepEqual(
    requestCalls.map((call) => call.name),
    ['pool.rotate', 'pool.launch']
  )
  assert.deepEqual(requestCalls[0].input, undefined)
  assert.deepEqual(requestCalls[1].input, {})
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('Probe, Probe all and report buttons forward the expected inputs', async () => {
  const snap = fixtureSnapshot()
  const calls: { name: string; input: unknown }[] = []
  const capture = (name: string, answer: PoolSnapshot) => (input: unknown) => {
    calls.push({ name, input })
    return answer
  }
  const host = mockHost({
    requests: {
      'pool.status': snap,
      'pool.probe': capture('pool.probe', { ...snap, lastJob: { kind: 'probe', at: 1, total: 0, done: 0, ok: 0, limited: 0, dead: 0, message: 'Probed 0/0: 0 ok, 0 limited, 0 dead' } }),
      'pool.scan': capture('pool.scan', snap),
      'pool.reload': capture('pool.reload', snap),
      'pool.report': capture('pool.report', snap)
    }
  })
  const view = await mount(panel, { host })

  await view.press({ text: 'Probe' })
  await view.press({ text: 'Probe all' })
  await view.press({ text: 'Scan TCP' })
  await view.press({ text: 'Mark limited' })

  assert.deepEqual(
    calls.map((call) => call.name),
    ['pool.probe', 'pool.probe', 'pool.scan', 'pool.report']
  )
  assert.deepEqual(calls[0].input, {})
  assert.deepEqual(calls[1].input, { count: 'all' })
  assert.deepEqual(calls[2].input, undefined)
  assert.deepEqual(calls[3].input, { proxyKey: '127.0.0.1:18081', status: 'limited' })
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('panel surfaces worker errors without crashing', async () => {
  const snap = fixtureSnapshot()
  const host = mockHost({
    requests: {
      'pool.status': snap,
      'pool.rotate': () => {
        throw hostError('conflict', 'no proxy ready to rotate to (all cooling)')
      }
    }
  })
  const view = await mount(panel, { host })
  await view.press({ text: 'Rotate proxy' })
  assert.ok(view.find({ text: 'no proxy ready to rotate to (all cooling)' }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})
