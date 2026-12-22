import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import { parseProxyLine, loadProxies } from './proxies'
import {
  isCooling,
  isLimited,
  loadState,
  markProxy,
  pickProxy,
  poolSummary,
  saveState,
  type OcpState
} from './state'
import { classify } from './classify'
import { loadConfig, resolveConfigDir } from './config'
import { withStateLock } from './lock'
import { mapLimit, mergeNoProxy, NO_PROXY, probeConfig, proxyEnv } from './probe-utils'

test('parseProxyLine accepts oc-quota proxy formats and ignores comments', () => {
  assert.deepEqual(parseProxyLine('1.2.3.4:8080'), {
    key: '1.2.3.4:8080',
    url: 'http://1.2.3.4:8080'
  })
  assert.deepEqual(parseProxyLine('1.2.3.4:8080:alice:s3:cret'), {
    key: '1.2.3.4:8080',
    url: 'http://alice:s3%3Acret@1.2.3.4:8080'
  })
  assert.deepEqual(parseProxyLine('alice:s3:cret@1.2.3.4:8080'), {
    key: '1.2.3.4:8080',
    url: 'http://alice:s3%3Acret@1.2.3.4:8080'
  })
  assert.deepEqual(parseProxyLine('socks5://[2001:db8::1]:1080'), {
    key: '[2001:db8::1]:1080',
    url: 'socks5://[2001:db8::1]:1080'
  })
  assert.equal(parseProxyLine('# comment'), null)
  assert.equal(parseProxyLine(''), null)
  assert.equal(parseProxyLine('bad'), null)
  assert.equal(parseProxyLine('ftp://1.2.3.4:21'), null)
})

test('loadProxies reports a missing file and deduplicates keys', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocp-proxies-'))
  try {
    const missing = loadProxies(path.join(dir, 'missing.txt'))
    assert.equal(missing.proxies.length, 0)
    assert.match(missing.error ?? '', /proxy file not found/)
    const file = path.join(dir, 'proxies.txt')
    fs.writeFileSync(file, '# line\n1.1.1.1:80\n1.1.1.1:80\nhttp://u:p@2.2.2.2:443\n')
    const loaded = loadProxies(file)
    assert.equal(loaded.error, null)
    assert.deepEqual(
      loaded.proxies.map((proxy) => proxy.key),
      ['1.1.1.1:80', '2.2.2.2:443']
    )
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('round-robin skips cooling proxies and marks cooldowns', () => {
  const proxies = ['a:1', 'b:2', 'c:3'].map((line) => parseProxyLine(line)!)
  const now = 2_000_000
  const state: OcpState = {
    cursor: 0,
    entries: {
      'b:2': { status: 'dead', until: now + 60_000, note: 'tcp' },
      'c:3': { status: 'limited', until: now + 3_600_000, note: 'free limit' }
    }
  }

  const first = pickProxy(state, proxies, now)
  assert.equal(first?.key, 'a:1')
  assert.equal(state.cursor, 1)
  // b and c are cooling, so the next pick wraps around to a.
  const second = pickProxy(state, proxies, now)
  assert.equal(second?.key, 'a:1')

  const summary = poolSummary(state, proxies, now)
  assert.deepEqual(summary, {
    total: 3,
    ready: 1,
    limited: 1,
    dead: 1,
    earliestCooldownAt: now + 60_000
  })
  assert.equal(isCooling(state.entries['b:2'], now), true)
  assert.equal(isLimited(state.entries['c:3'], now), true)
  assert.equal(isLimited(state.entries['c:3'], now + 4_000_000), false)

  markProxy(state, proxies[1], 'limited', 'quota', {
    limitCooldownMin: 360,
    deadCooldownMin: 15
  })
  assert.equal(isLimited(state.entries['b:2']), true)
  assert.equal(state.entries['b:2'].note, 'quota')
  markProxy(state, proxies[1], 'ok', '', { limitCooldownMin: 360, deadCooldownMin: 15 })
  assert.equal(isCooling(state.entries['b:2']), false)
})

test('state file round-trips through saveState/loadState', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocp-state-'))
  try {
    const file = path.join(dir, 'nested', 'state.json')
    const state: OcpState = {
      cursor: 4,
      entries: { 'b:2': { status: 'ok', until: 0, note: '', last: 123 } }
    }
    saveState(file, state)
    assert.deepEqual(loadState(file), state)
    fs.writeFileSync(file, '{not json')
    assert.deepEqual(loadState(file), { cursor: 0, entries: {} })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('classify matches oc-quota verdicts', () => {
  assert.deepEqual(classify('Free usage limit reached', 1), {
    status: 'limited',
    note: 'free limit'
  })
  assert.deepEqual(classify('HTTP 429 Too Many Requests', 1), {
    status: 'limited',
    note: 'rate limit'
  })
  assert.deepEqual(classify('Invalid credential (401)', 1), { status: 'dead', note: 'auth' })
  assert.deepEqual(classify('connect ECONNREFUSED', 1), { status: 'dead', note: 'proxy' })
  assert.deepEqual(classify('', -1, { timedOut: true }), { status: 'dead', note: 'timeout' })
  assert.deepEqual(classify('ok\n', 0, { expectOk: true }), { status: 'ok', note: 'reply' })
  assert.deepEqual(classify('anything', 0), { status: 'ok', note: '' })
  assert.deepEqual(classify('boom', 2), { status: 'error', note: 'exit 2' })
  assert.deepEqual(classify('\u001b[31mok\u001b[0m', 0), { status: 'ok', note: '' })
})

test('loadConfig resolves relative files against the config directory', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocp-config-'))
  try {
    fs.writeFileSync(
      path.join(dir, 'config.json'),
      JSON.stringify({
        model: 'opencode/custom-model',
        proxyFile: 'pool/proxies.txt',
        limitCooldownMin: 12,
        deadCooldownMin: 3
      })
    )
    const cfg = loadConfig(dir)
    assert.equal(cfg.configDir, path.resolve(dir))
    assert.equal(cfg.proxyFile, path.join(path.resolve(dir), 'pool', 'proxies.txt'))
    assert.equal(cfg.stateFile, path.join(path.resolve(dir), 'state.json'))
    assert.equal(cfg.model, 'opencode/custom-model')
    assert.equal(cfg.limitCooldownMin, 12)
    assert.equal(cfg.deadCooldownMin, 3)
    assert.equal(cfg.concurrency, 6)
    assert.match(resolveConfigDir(''), /[\\/]\.config[\\/]ocp$/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('withStateLock serializes read-modify-write updates', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocp-lock-'))
  try {
    const file = path.join(dir, 'state.json')
    const bump = async (): Promise<void> => {
      await withStateLock(file, async () => {
        const state = loadState(file)
        const value = Number(state.entries.n?.note ?? 0)
        await new Promise((resolve) => setTimeout(resolve, 5))
        state.entries.n = { status: 'ok', until: 0, note: String(value + 1) }
        saveState(file, state)
      })
    }
    await Promise.all(Array.from({ length: 5 }, () => bump()))
    assert.equal(loadState(file).entries.n.note, '5')
    assert.equal(fs.existsSync(`${file}.lock`), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('probe helpers keep localhost out of the proxy and mapLimit preserves order', async () => {
  const json = JSON.parse(probeConfig('opencode/deepseek-v4.1-flash-free'))
  assert.ok(json.providers.opencode.models['deepseek-v4.1-flash-free'])

  const withProxy = proxyEnv({ url: 'http://127.0.0.1:9999' }, { PATH: '/bin', HTTPS_PROXY: 'old' })
  assert.equal(withProxy.HTTPS_PROXY, 'http://127.0.0.1:9999')
  assert.equal(withProxy.http_proxy, 'http://127.0.0.1:9999')
  assert.equal(withProxy.NO_PROXY, NO_PROXY)
  assert.equal(withProxy.no_proxy, NO_PROXY)
  const withCustomBypass = proxyEnv(
    { url: 'http://127.0.0.1:9999' },
    { PATH: '/bin', NO_PROXY: 'corp.example,localhost', no_proxy: 'lower.example' }
  )
  assert.equal(withCustomBypass.NO_PROXY, `${NO_PROXY},corp.example,lower.example`)
  assert.equal(withCustomBypass.no_proxy, `${NO_PROXY},corp.example,lower.example`)
  assert.equal(mergeNoProxy(NO_PROXY, 'corp.example, LOCALHOST ,,corp.example', 'corp.example'), `${NO_PROXY},corp.example`)
  const withoutProxy = proxyEnv(null, { PATH: '/bin', HTTPS_PROXY: 'old', all_proxy: 'old' })
  assert.equal(withoutProxy.HTTPS_PROXY, undefined)
  assert.equal(withoutProxy.all_proxy, undefined)

  let active = 0
  let maxActive = 0
  const result = await mapLimit([0, 1, 2, 3, 4], 2, async (item) => {
    active++
    maxActive = Math.max(maxActive, active)
    await new Promise((resolve) => setTimeout(resolve, 5))
    active--
    return item * 2
  })
  assert.deepEqual(result, [0, 2, 4, 6, 8])
  assert.equal(maxActive <= 2, true)
})
