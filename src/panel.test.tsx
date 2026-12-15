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
    ...overrides
  }
}

test('panel shows the pool, recent launch and English proxy controls', async () => {
  const snap = fixtureSnapshot()
  const host = mockHost({ requests: { 'pool.status': snap } })
  const view = await mount(panel, { host })
  await view.settled()

  assert.ok(view.find({ text: '2/3 ready' }))
  assert.ok(view.find({ text: '2 ready' }))
  assert.ok(view.find({ text: '1 limited' }))
  assert.ok(view.find({ text: '0 dead/cooling' }))
  assert.ok(view.find({ text: '127.0.0.1:18081' }))
  assert.ok(view.find({ text: /127\.0\.0\.1:18081 → opencode \(term-1\)/ }))
  assert.ok(view.find({ role: 'button', text: 'Rotate proxy' }))
  assert.ok(view.find({ role: 'button', text: 'Launch OpenCode through proxy' }))
  assert.ok(view.find({ role: 'button', text: 'Probe' }))
  assert.ok(view.find({ role: 'button', text: 'Probe all' }))
  assert.ok(view.find({ role: 'button', text: 'Scan TCP' }))
  assert.ok(view.find({ role: 'button', text: 'Reload' }))
  // No proxy URL (or credentials) ever reaches the panel.
  assert.equal(JSON.stringify(view.tree()).includes('http://'), false)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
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
        return { terminalId: 'term-9', snapshot: launched }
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
  assert.ok(view.find({ text: 'Opened OpenCode in terminal term-9' }))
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
