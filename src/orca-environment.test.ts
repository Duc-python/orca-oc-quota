import { assert, test } from 'orca/testing'
import {
  OrcaEnvironmentManager,
  environmentEntries,
  NO_PROXY_VALUE,
  type EnvironmentStorage
} from './orca-environment'
import type { RuntimeSettingsClient } from './orca-runtime'

type Settings = Record<string, unknown>

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

class FakeRuntime implements RuntimeSettingsClient {
  settings: Settings
  updates: Settings[] = []
  failGet: string | null = null
  failUpdate: string | null = null

  constructor(initial: Settings) {
    this.settings = clone(initial)
  }

  async get(): Promise<Settings> {
    if (this.failGet) throw new Error(this.failGet)
    return clone(this.settings)
  }

  async update(patch: Settings): Promise<Settings> {
    if (this.failUpdate) throw new Error(this.failUpdate)
    this.updates.push(clone(patch))
    this.settings = { ...this.settings, ...clone(patch) }
    return clone(this.settings)
  }
}

class MemoryStorage implements EnvironmentStorage {
  values = new Map<string, unknown>()

  async get(key: string): Promise<unknown> {
    return this.values.has(key) ? clone(this.values.get(key)) : undefined
  }

  async set(key: string, value: unknown): Promise<void> {
    this.values.set(key, clone(value))
  }

  async delete(key: string): Promise<void> {
    this.values.delete(key)
  }
}

function agentEnv(runtime: FakeRuntime, agent: string): Record<string, unknown> {
  const map = runtime.settings.agentDefaultEnv as Record<string, unknown>
  return map[agent] as Record<string, unknown>
}

function baseSettings(): Settings {
  return {
    defaultTuiAgent: 'opencode',
    agentDefaultEnv: {
      opencode: { KEEP_ME: '1', HTTP_PROXY: 'http://old-proxy:8080', EMPTY: '' },
      goose: { GOOSE_MODE: 'auto' },
      claude: { HTTPS_PROXY: 'http://claude-proxy:1' }
    }
  }
}

test('Environment manager auto-applies the bridge line and preserves every other key', async () => {
  const runtime = new FakeRuntime(baseSettings())
  const storage = new MemoryStorage()
  const manager = new OrcaEnvironmentManager({ client: runtime, storage })
  const input = {
    useEnvironment: true,
    bridgeUrl: 'http://127.0.0.1:43128',
    bridgeReady: true,
    bridgeError: null
  }
  const view = await manager.sync(input)
  assert.equal(view.status, 'applied')
  assert.equal(view.useEnvironment, true)
  assert.deepEqual(view.agents, ['opencode', 'opencode2'])
  assert.equal(view.error, null)
  assert.equal(typeof view.updatedAt, 'number')

  const expected = environmentEntries('http://127.0.0.1:43128')
  assert.deepEqual(expected, {
    HTTPS_PROXY: 'http://127.0.0.1:43128',
    HTTP_PROXY: 'http://127.0.0.1:43128',
    NO_PROXY:
      'localhost,127.0.0.1,::1,0.0.0.0,.localhost,.local,.lan,.internal,.home.arpa,.localdomain,.test,.example,.invalid'
  })
  assert.equal(
    NO_PROXY_VALUE,
    'localhost,127.0.0.1,::1,0.0.0.0,.localhost,.local,.lan,.internal,.home.arpa,.localdomain,.test,.example,.invalid'
  )

  const env = runtime.settings.agentDefaultEnv as Record<string, Record<string, unknown>>
  assert.equal(env.opencode.KEEP_ME, '1')
  assert.equal(env.opencode.EMPTY, '')
  assert.equal(env.opencode.HTTPS_PROXY, 'http://127.0.0.1:43128')
  assert.equal(env.opencode.HTTP_PROXY, 'http://127.0.0.1:43128')
  assert.equal(env.opencode.NO_PROXY, NO_PROXY_VALUE)
  assert.deepEqual(env.opencode2, expected)
  // Other agents and unrelated Orca settings are untouched.
  assert.deepEqual(env.goose, { GOOSE_MODE: 'auto' })
  assert.deepEqual(env.claude, { HTTPS_PROXY: 'http://claude-proxy:1' })
  assert.equal(runtime.settings.defaultTuiAgent, 'opencode')
  assert.deepEqual(Object.keys(runtime.updates[0]), ['agentDefaultEnv'])

  const backup = storage.values.get('environmentBackup') as {
    entries: Record<string, Record<string, { had: boolean; original?: string; applied: string }>>
  }
  assert.equal(backup.entries.opencode.HTTP_PROXY.had, true)
  assert.equal(backup.entries.opencode.HTTP_PROXY.original, 'http://old-proxy:8080')
  assert.equal(backup.entries.opencode.HTTPS_PROXY.had, false)
  assert.equal(backup.entries.opencode2.NO_PROXY.had, false)

  // A repeated sync writes nothing new but still reports applied.
  const writes = runtime.updates.length
  const again = await manager.sync(input)
  assert.equal(again.status, 'applied')
  assert.deepEqual(again.agents, ['opencode', 'opencode2'])
  assert.equal(runtime.updates.length, writes)
})

test('bridge URL change rewrites only the bridge line and turning off restores the originals', async () => {
  const runtime = new FakeRuntime(baseSettings())
  const storage = new MemoryStorage()
  const manager = new OrcaEnvironmentManager({ client: runtime, storage })
  const on = { useEnvironment: true, bridgeReady: true, bridgeError: null }

  assert.equal((await manager.sync({ ...on, bridgeUrl: 'http://127.0.0.1:43128' })).status, 'applied')
  const moved = await manager.sync({ ...on, bridgeUrl: 'http://127.0.0.1:43129' })
  assert.equal(moved.status, 'applied')
  const envDuring = runtime.settings.agentDefaultEnv as Record<string, Record<string, unknown>>
  assert.equal(envDuring.opencode.HTTPS_PROXY, 'http://127.0.0.1:43129')
  assert.equal(envDuring.opencode.HTTP_PROXY, 'http://127.0.0.1:43129')
  assert.equal(envDuring.opencode2.HTTP_PROXY, 'http://127.0.0.1:43129')

  const off = await manager.sync({
    useEnvironment: false,
    bridgeUrl: 'http://127.0.0.1:43129',
    bridgeReady: true,
    bridgeError: null
  })
  assert.equal(off.status, 'disabled')
  assert.equal(off.useEnvironment, false)
  assert.deepEqual(off.agents, [])
  const env = runtime.settings.agentDefaultEnv as Record<string, Record<string, unknown>>
  assert.deepEqual(env.opencode, { KEEP_ME: '1', HTTP_PROXY: 'http://old-proxy:8080', EMPTY: '' })
  assert.equal(env.opencode2, undefined)
  assert.deepEqual(env.goose, { GOOSE_MODE: 'auto' })
  assert.deepEqual(env.claude, { HTTPS_PROXY: 'http://claude-proxy:1' })
  assert.equal(storage.values.has('environmentBackup'), false)

  // Off is idempotent and never touches Orca settings again.
  const writes = runtime.updates.length
  assert.equal(
    (
      await manager.sync({
        useEnvironment: false,
        bridgeUrl: 'http://127.0.0.1:43129',
        bridgeReady: true,
        bridgeError: null
      })
    ).status,
    'disabled'
  )
  assert.equal(runtime.updates.length, writes)
})

test('turning off removes a bridge line that was already present before auto-setup', async () => {
  const bridge = 'http://127.0.0.1:43128'
  const runtime = new FakeRuntime({
    agentDefaultEnv: {
      opencode2: {
        HTTPS_PROXY: bridge,
        HTTP_PROXY: bridge,
        NO_PROXY: NO_PROXY_VALUE,
        CUSTOM: 'keep'
      }
    }
  })
  const storage = new MemoryStorage()
  const manager = new OrcaEnvironmentManager({ client: runtime, storage })
  const on = { useEnvironment: true, bridgeReady: true, bridgeError: null }
  const view = await manager.sync({ ...on, bridgeUrl: bridge })
  assert.equal(view.status, 'applied')
  assert.deepEqual(view.agents, ['opencode', 'opencode2'])
  assert.equal(storage.values.has('environmentBackup'), true)

  const off = await manager.sync({
    useEnvironment: false,
    bridgeUrl: bridge,
    bridgeReady: true,
    bridgeError: null
  })
  assert.equal(off.status, 'disabled')
  const env = runtime.settings.agentDefaultEnv as Record<string, Record<string, unknown>>
  assert.deepEqual(env.opencode2, { CUSTOM: 'keep' })
  assert.equal(env.opencode, undefined)
  assert.equal(storage.values.has('environmentBackup'), false)
})

test('turning off keeps keys the person edited or added while the plugin was on', async () => {
  const runtime = new FakeRuntime(baseSettings())
  const storage = new MemoryStorage()
  const manager = new OrcaEnvironmentManager({ client: runtime, storage })
  const on = { useEnvironment: true, bridgeReady: true, bridgeError: null }
  await manager.sync({ ...on, bridgeUrl: 'http://127.0.0.1:43128' })

  const env = runtime.settings.agentDefaultEnv as Record<string, Record<string, unknown>>
  env.opencode.HTTP_PROXY = 'http://manual-proxy:9999'
  env.opencode.MY_VAR = 'mine'
  delete env.opencode2.NO_PROXY
  env.opencode2.USER_ADDED = 'yes'

  const off = await manager.sync({
    useEnvironment: false,
    bridgeUrl: 'http://127.0.0.1:43128',
    bridgeReady: true,
    bridgeError: null
  })
  assert.equal(off.status, 'disabled')
  const after = runtime.settings.agentDefaultEnv as Record<string, Record<string, unknown>>
  // The person's edited HTTP_PROXY is left alone; plugin-written keys that were
  // not touched are removed/restored.
  assert.equal(after.opencode.HTTP_PROXY, 'http://manual-proxy:9999')
  assert.equal(after.opencode.HTTPS_PROXY, undefined)
  assert.equal(after.opencode.NO_PROXY, undefined)
  assert.equal(after.opencode.KEEP_ME, '1')
  assert.equal(after.opencode.MY_VAR, 'mine')
  assert.equal(after.opencode2.USER_ADDED, 'yes')
  assert.equal(after.opencode2.HTTPS_PROXY, undefined)
  assert.equal(after.opencode2.HTTP_PROXY, undefined)
  assert.equal(after.opencode2.NO_PROXY, undefined)
  assert.equal(storage.values.has('environmentBackup'), false)
})

test('restore failures report an error, keep the backup and recover on the next try', async () => {
  const runtime = new FakeRuntime(baseSettings())
  const storage = new MemoryStorage()
  const manager = new OrcaEnvironmentManager({ client: runtime, storage })
  const on = { useEnvironment: true, bridgeReady: true, bridgeError: null }

  runtime.failUpdate = 'Change this setting from the Orca desktop app.'
  const failed = await manager.sync({ ...on, bridgeUrl: 'http://127.0.0.1:43128' })
  assert.equal(failed.status, 'error')
  assert.match(failed.error ?? '', /Change this setting from the Orca desktop app/)
  assert.equal(storage.values.has('environmentBackup'), true)
  assert.deepEqual(
    (runtime.settings.agentDefaultEnv as Record<string, unknown>).opencode,
    { KEEP_ME: '1', HTTP_PROXY: 'http://old-proxy:8080', EMPTY: '' }
  )

  runtime.failUpdate = null
  const retried = await manager.sync({ ...on, bridgeUrl: 'http://127.0.0.1:43128' })
  assert.equal(retried.status, 'applied')
  assert.equal(
    (agentEnv(runtime, 'opencode')).HTTP_PROXY,
    'http://127.0.0.1:43128'
  )

  runtime.failUpdate = 'runtime went away'
  const off = {
    useEnvironment: false,
    bridgeUrl: 'http://127.0.0.1:43128',
    bridgeReady: true,
    bridgeError: null
  }
  const restoreFailed = await manager.sync(off)
  assert.equal(restoreFailed.status, 'error')
  assert.match(restoreFailed.error ?? '', /Could not restore Orca Environment: runtime went away/)
  assert.equal(storage.values.has('environmentBackup'), true)
  assert.equal(agentEnv(runtime, 'opencode').HTTPS_PROXY, 'http://127.0.0.1:43128')

  runtime.failUpdate = null
  const recovered = await manager.sync(off)
  assert.equal(recovered.status, 'disabled')
  assert.equal(agentEnv(runtime, 'opencode').HTTP_PROXY, 'http://old-proxy:8080')
  assert.equal(agentEnv(runtime, 'opencode').HTTPS_PROXY, undefined)
  assert.equal(storage.values.has('environmentBackup'), false)
})

test('waits for the local bridge, reports its error and restores on stop', async () => {
  const runtime = new FakeRuntime(baseSettings())
  const storage = new MemoryStorage()
  const manager = new OrcaEnvironmentManager({ client: runtime, storage })
  const on = { useEnvironment: true, bridgeUrl: 'http://127.0.0.1:43128' }

  const waiting = await manager.sync({ ...on, bridgeReady: false, bridgeError: null })
  assert.equal(waiting.status, 'applying')
  assert.equal(runtime.updates.length, 0)

  assert.equal(
    (await manager.sync({ ...on, bridgeReady: true, bridgeError: null })).status,
    'applied'
  )
  // If the bridge errors, the plugin removes its Environment line and reports why.
  const broken = await manager.sync({ ...on, bridgeReady: false, bridgeError: 'port is busy' })
  assert.equal(broken.status, 'error')
  assert.match(broken.error ?? '', /port is busy/)
  const env = runtime.settings.agentDefaultEnv as Record<string, Record<string, unknown>>
  assert.equal(env.opencode.HTTP_PROXY, 'http://old-proxy:8080')
  assert.equal(env.opencode.HTTPS_PROXY, undefined)
  assert.equal(env.opencode2, undefined)
  assert.equal(storage.values.has('environmentBackup'), false)

  // Re-apply, then a plugin stop restores the previous values through the backup.
  assert.equal(
    (await manager.sync({ ...on, bridgeReady: true, bridgeError: null })).status,
    'applied'
  )
  const stopped = await manager.restore('plugin stopped')
  assert.equal(stopped.ok, true)
  assert.equal(stopped.changed, true)
  assert.equal(agentEnv(runtime, 'opencode').HTTP_PROXY, 'http://old-proxy:8080')
  assert.equal(storage.values.has('environmentBackup'), false)
})

test('Environment manager merges custom NO_PROXY entries and restores them on disable', async () => {
  const runtime = new FakeRuntime({
    agentDefaultEnv: {
      opencode: { KEEP_ME: '1', NO_PROXY: 'my-api.internal.corp,localhost' },
      opencode2: { no_proxy: 'lower.custom.example' }
    }
  })
  const storage = new MemoryStorage()
  const manager = new OrcaEnvironmentManager({ client: runtime, storage })
  const on = {
    useEnvironment: true,
    bridgeUrl: 'http://127.0.0.1:43128',
    bridgeReady: true,
    bridgeError: null
  }
  assert.equal((await manager.sync(on)).status, 'applied')
  const env = runtime.settings.agentDefaultEnv as Record<string, Record<string, unknown>>
  assert.equal(env.opencode.NO_PROXY, `${NO_PROXY_VALUE},my-api.internal.corp`)
  assert.equal(env.opencode.KEEP_ME, '1')
  assert.equal(env.opencode2.NO_PROXY, `${NO_PROXY_VALUE},lower.custom.example`)
  assert.equal(env.opencode2.no_proxy, 'lower.custom.example')

  const writes = runtime.updates.length
  assert.equal((await manager.sync(on)).status, 'applied')
  assert.equal(runtime.updates.length, writes)

  const off = await manager.sync({ ...on, useEnvironment: false })
  assert.equal(off.status, 'disabled')
  const after = runtime.settings.agentDefaultEnv as Record<string, Record<string, unknown>>
  assert.equal(after.opencode.NO_PROXY, 'my-api.internal.corp,localhost')
  assert.equal(after.opencode2.NO_PROXY, undefined)
  assert.equal(after.opencode2.no_proxy, 'lower.custom.example')
  assert.equal(storage.values.has('environmentBackup'), false)
})

test('Environment manager upgrades an older plugin NO_PROXY value without losing the original', async () => {
  const oldNoProxy = 'localhost,127.0.0.1,::1'
  const customNoProxy = 'legacy.corp.example,localhost'
  const bridge = 'http://127.0.0.1:43128'
  const runtime = new FakeRuntime({
    agentDefaultEnv: {
      opencode: {
        HTTPS_PROXY: bridge,
        HTTP_PROXY: bridge,
        NO_PROXY: oldNoProxy
      }
    }
  })
  const storage = new MemoryStorage()
  await storage.set('environmentBackup', {
    version: 1,
    entries: {
      opencode: {
        HTTPS_PROXY: { had: false, applied: bridge },
        HTTP_PROXY: { had: false, applied: bridge },
        NO_PROXY: { had: true, original: customNoProxy, applied: oldNoProxy }
      }
    }
  })
  const manager = new OrcaEnvironmentManager({ client: runtime, storage })
  const on = {
    useEnvironment: true,
    bridgeUrl: bridge,
    bridgeReady: true,
    bridgeError: null
  }
  assert.equal((await manager.sync(on)).status, 'applied')
  const env = runtime.settings.agentDefaultEnv as Record<string, Record<string, unknown>>
  assert.equal(env.opencode.NO_PROXY, `${NO_PROXY_VALUE},legacy.corp.example`)
  const backup = storage.values.get('environmentBackup') as {
    entries: Record<string, Record<string, { original?: string; applied: string }>>
  }
  assert.equal(backup.entries.opencode.NO_PROXY.original, customNoProxy)

  assert.equal((await manager.sync({ ...on, useEnvironment: false })).status, 'disabled')
  const after = runtime.settings.agentDefaultEnv as Record<string, Record<string, unknown>>
  assert.equal(after.opencode.NO_PROXY, customNoProxy)
  assert.equal(after.opencode.HTTP_PROXY, undefined)
})
