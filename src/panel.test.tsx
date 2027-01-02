import { assert, hostError, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { PoolSnapshot } from './types'

function fixtureSnapshot(overrides: Partial<PoolSnapshot> = {}): PoolSnapshot {
  const proxies: PoolSnapshot['proxies'] = overrides.proxies ?? [
    {
      key: '127.0.0.1:18081',
      status: 'ok',
      cooling: false,
      until: null,
      cooldownMs: null,
      note: '',
      disabled: false
    },
    {
      key: '127.0.0.1:18082',
      status: 'limited',
      cooling: true,
      until: 1_700_000_000_000,
      cooldownMs: 3_600_000,
      note: 'free limit',
      disabled: false
    },
    {
      key: '127.0.0.1:18083',
      status: 'new',
      cooling: false,
      until: null,
      cooldownMs: null,
      note: '',
      disabled: false
    }
  ]
  return {
    configDir: 'C:/Users/demo/.config/ocp',
    configFound: true,
    proxyFile: 'C:/Users/demo/.config/ocp/proxies.txt',
    stateFile: 'C:/Users/demo/.config/ocp/state.json',
    error: null,
    whenNoProxy: 'block',
    pool: { total: 3, ready: 2, limited: 1, dead: 0, earliestCooldownAt: 1_700_000_000_000 },
    nextProxyKey: '127.0.0.1:18081',
    proxies,
    proxiesTotal: overrides.proxiesTotal ?? proxies.length,
    proxiesHidden: overrides.proxiesHidden ?? 0,
    disabledCount: overrides.disabledCount ?? proxies.filter((proxy) => proxy.disabled).length,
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
      lastAt: 1_700_000_000_000,
      recentTunnels: [
        {
          at: 1_700_000_000_000,
          proxyKey: '127.0.0.1:18081',
          target: 'opencode.ai:443',
          direct: false,
          bypass: false,
          attempts: 1,
          failedOver: false,
          failedProxies: [],
          active: false
        },
        {
          at: 1_699_999_999_000,
          proxyKey: '127.0.0.1:18081',
          target: 'api.example.com:443',
          direct: false,
          bypass: false,
          attempts: 2,
          failedOver: true,
          failedProxies: ['127.0.0.1:18083'],
          active: false
        },
        {
          at: 1_699_999_998_000,
          proxyKey: null,
          target: 'us.i.posthog.com:443',
          direct: true,
          bypass: true,
          attempts: 1,
          failedOver: false,
          failedProxies: [],
          active: false
        }
      ]
    },
    bypassHosts: ['*.posthog.com', 'models.dev', 'registry.npmjs.org'],
    exitCheck: { status: 'idle', ip: null, proxyKey: null, latencyMs: null, at: null, error: null },
    autoRotate: {
      mode: 'turn',
      intervalMinutes: 10,
      lastAt: null,
      nextAt: null,
      lastReason: 'turn end → 127.0.0.1:18082'
    },
    healthCheck: { minutes: 15, nextAt: 1_700_000_900_000 },
    environment: {
      useEnvironment: true,
      status: 'applied',
      agents: ['opencode', 'opencode2'],
      error: null,
      updatedAt: 1_700_000_000_000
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
  assert.ok(view.find({ text: /opencode\.ai:443/ }))
  assert.equal(view.find({ text: /Recent tunnels/ }), null)
  assert.equal(view.find({ text: /failover ×2/ }), null)
  assert.equal(view.find({ text: /direct \(bypass\) → us\.i\.posthog\.com:443/ }), null)
  assert.ok(view.find({ text: /Auto-rotate: After each turn · last: turn end → 127\.0\.0\.1:18082/ }))
  assert.ok(view.find({ text: /Direct bypass \(no proxy\): localhost\/LAN \+ \*\.posthog\.com, models\.dev, registry\.npmjs\.org/ }))
  assert.ok(view.find({ text: /Background TCP scan: every 15 min/ }))
  assert.ok(view.find({ label: 'Proxy lines' }))
  assert.ok(view.find({ role: 'button', text: 'Copy Environment line' }))
  assert.ok(view.find({ role: 'button', text: 'Check exit IP' }))
  assert.ok(view.find({ role: 'button', text: 'Add proxies' }))
  assert.ok(view.find({ role: 'button', text: 'Remove' }))
  assert.ok(view.find({ role: 'button', text: 'Disable' }))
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

test('panel shows the Environment line auto-setup toggle and turns it off', async () => {
  const snap = fixtureSnapshot()
  const host = mockHost({ settings: { useEnvironment: true }, requests: { 'pool.status': snap } })
  const view = await mount(panel, { host })
  await view.settled()
  assert.ok(view.find({ text: /Environment line auto-applied to Orca: opencode, opencode2/ }))
  assert.ok(view.find({ role: 'switch', label: 'Use Environment line' }))
  assert.equal(view.find({ label: 'Auto-setup Environment line' }), null)
  assert.ok(view.find({ role: 'switch', label: 'Use Environment line' }))

  await view.toggle({ role: 'switch', label: 'Use Environment line' })
  assert.equal(host.data().settings.useEnvironment, false)
  assert.ok(view.find({ text: /Environment line is off — previous Orca values were restored/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('panel toggles timed rotation and saves the interval', async () => {
  const snap = fixtureSnapshot({
    autoRotate: {
      mode: 'off',
      intervalMinutes: 10,
      lastAt: null,
      nextAt: null,
      lastReason: null
    }
  })
  const host = mockHost({
    settings: { autoRotate: 'off', autoRotateMinutes: 10 },
    requests: { 'pool.status': snap }
  })
  const view = await mount(panel, { host })
  await view.settled()
  assert.ok(view.find({ text: /Auto-rotate: Off/ }))
  assert.ok(view.find({ role: 'switch', label: 'Rotate on a timer' }))
  assert.ok(view.find({ label: 'Rotate every (minutes)' }))

  await view.toggle({ role: 'switch', label: 'Rotate on a timer' })
  assert.equal(host.data().settings.autoRotate, 'interval')
  assert.ok(view.find({ text: /Auto-rotate: Every 10 min/ }))
  // The panel must not invent a next-run time; only the worker snapshot sets it.
  assert.equal(view.find({ text: /Auto-rotate: Every 10 min · next/ }), null)

  await view.type({ label: 'Rotate every (minutes)' }, '15', { replace: true })
  await view.press({ role: 'button', text: 'Save interval' })
  assert.equal(host.data().settings.autoRotateMinutes, 15)
  assert.ok(view.find({ text: /Auto-rotate: Every 15 min/ }))
  assert.equal(view.find({ text: /Auto-rotate: Every 15 min · next/ }), null)
  assert.equal(view.valueOf({ label: 'Rotate every (minutes)' }), '15')

  // Saving the same value must not fabricate a new next-run time either.
  await view.press({ role: 'button', text: 'Save interval' })
  assert.equal(view.find({ text: /Auto-rotate: Every 15 min · next/ }), null)

  await view.type({ label: 'Rotate every (minutes)' }, '0', { replace: true })
  await view.press({ role: 'button', text: 'Save interval' })
  assert.equal(host.data().settings.autoRotateMinutes, 15)
  assert.ok(view.find({ text: /Enter whole minutes between 1 and 1440/ }))

  await view.toggle({ role: 'switch', label: 'Rotate on a timer' })
  assert.equal(host.data().settings.autoRotate, 'off')
  assert.ok(view.find({ text: /Auto-rotate: Off/ }))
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

test('Check exit IP calls the worker and shows the exit IP result', async () => {
  const start = fixtureSnapshot()
  const checked = fixtureSnapshot({
    exitCheck: {
      status: 'ok',
      ip: '203.0.113.5',
      proxyKey: '127.0.0.1:18081',
      latencyMs: 42,
      at: 1_700_000_001_000,
      error: null
    }
  })
  const calls: { name: string; input: unknown }[] = []
  const host = mockHost({
    requests: {
      'pool.status': start,
      'pool.checkExit': (input) => {
        calls.push({ name: 'pool.checkExit', input })
        return checked
      }
    }
  })
  const view = await mount(panel, { host })
  await view.settled()
  assert.equal(view.find({ text: /Exit IP/ }), null)
  await view.press({ text: 'Check exit IP' })
  assert.ok(view.find({ text: 'Exit IP 203.0.113.5 via 127.0.0.1:18081 · 42 ms' }))
  assert.deepEqual(calls, [{ name: 'pool.checkExit', input: {} }])
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('Add proxies, disable, enable and remove buttons forward the expected inputs', async () => {
  const base = fixtureSnapshot()
  const disabledProxy = {
    key: '127.0.0.1:18084',
    status: 'disabled',
    cooling: false,
    until: null,
    cooldownMs: null,
    note: '',
    disabled: true
  }
  const withDisabled = fixtureSnapshot({ proxies: [...base.proxies, disabledProxy] })
  const added = fixtureSnapshot({
    pool: { ...base.pool, total: 4, ready: 3 },
    nextProxyKey: '127.0.0.1:18085',
    proxies: [
      ...base.proxies,
      {
        key: '127.0.0.1:18085',
        status: 'new',
        cooling: false,
        until: null,
        cooldownMs: null,
        note: '',
        disabled: false
      }
    ]
  })
  const calls: { name: string; input: unknown }[] = []
  const host = mockHost({
    requests: {
      'pool.status': base,
      'pool.proxies.add': (input) => {
        calls.push({ name: 'pool.proxies.add', input })
        return { added: ['127.0.0.1:18085'], skipped: 0, invalid: [], snapshot: added }
      },
      'pool.proxies.disable': (input) => {
        calls.push({ name: 'pool.proxies.disable', input })
        return withDisabled
      },
      'pool.proxies.enable': (input) => {
        calls.push({ name: 'pool.proxies.enable', input })
        return base
      },
      'pool.proxies.remove': (input) => {
        calls.push({ name: 'pool.proxies.remove', input })
        return fixtureSnapshot({ proxies: base.proxies.slice(1) })
      }
    }
  })
  const view = await mount(panel, { host })
  await view.settled()

  await view.type({ label: 'Proxy lines' }, '127.0.0.1:18085\nusername:password@127.0.0.1:18086')
  await view.press({ role: 'button', text: 'Add proxies' })
  assert.ok(view.find({ text: 'Added 1 proxy' }))
  assert.ok(view.find({ text: '127.0.0.1:18085' }))
  // The textarea is cleared after a successful add.
  assert.equal(view.valueOf({ label: 'Proxy lines' }), '')

  await view.press({ text: 'Disable' })
  assert.ok(view.find({ text: 'Disabled 127.0.0.1:18081 — excluded from the pool' }))
  assert.ok(view.find({ text: '1 disabled' }))
  assert.ok(view.find({ role: 'button', text: 'Enable' }))

  await view.press({ text: 'Enable' })
  assert.ok(view.find({ text: 'Enabled 127.0.0.1:18084' }))
  assert.equal(view.find({ role: 'button', text: 'Enable' }), null)

  await view.press({ text: 'Remove' })
  assert.ok(view.find({ text: 'Removed 127.0.0.1:18081' }))

  assert.deepEqual(calls, [
    {
      name: 'pool.proxies.add',
      input: { text: '127.0.0.1:18085\nusername:password@127.0.0.1:18086' }
    },
    { name: 'pool.proxies.disable', input: { key: '127.0.0.1:18081' } },
    { name: 'pool.proxies.enable', input: { key: '127.0.0.1:18084' } },
    { name: 'pool.proxies.remove', input: { key: '127.0.0.1:18081' } }
  ])
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('panel caps large proxy lists and searches the full pool on demand', async () => {
  const base = fixtureSnapshot()
  const hiddenProxy = {
    key: '4fb97200.proxyfb.com:48354',
    status: 'new',
    cooling: false,
    until: null,
    cooldownMs: null,
    note: '',
    disabled: false
  }
  const snap = fixtureSnapshot({
    proxies: base.proxies,
    proxiesTotal: 5340,
    proxiesHidden: 5337
  })
  const calls: { name: string; input: unknown }[] = []
  const host = mockHost({
    requests: {
      'pool.status': snap,
      'pool.proxies.search': (input: unknown) => {
        calls.push({ name: 'pool.proxies.search', input })
        return { query: '48354', items: [hiddenProxy], matched: 1 }
      }
    }
  })
  const view = await mount(panel, { host })
  await view.settled()

  assert.ok(view.find({ text: /Showing first 3 of 5340 proxies \(5337 hidden\)/ }))
  assert.equal(view.find({ text: /4fb97200\.proxyfb\.com:48354/ }), null)
  assert.ok(view.find({ label: 'Filter proxies' }))
  await view.type({ label: 'Filter proxies' }, '48354')
  assert.ok(view.find({ text: /Press Enter or click Search proxies/ }))
  await view.press({ role: 'button', text: 'Search proxies' })
  await view.settled()
  assert.ok(view.find({ text: /4fb97200\.proxyfb\.com:48354/ }))
  assert.ok(view.find({ text: /1 match for "48354"/ }))
  assert.deepEqual(calls, [
    { name: 'pool.proxies.search', input: { query: '48354', limit: 50 } }
  ])
  await view.press({ role: 'button', text: 'Clear filter' })
  assert.ok(view.find({ text: /Showing first 3 of 5340 proxies \(5337 hidden\)/ }))
  assert.equal(view.find({ text: /4fb97200\.proxyfb\.com:48354/ }), null)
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
