import { assert, test } from 'orca/testing'
import { createBypassMatcher, parseBypassPatterns } from './bypass'

test('bypass matcher keeps telemetry/registry patterns direct and the model API proxied', () => {
  const matcher = createBypassMatcher('*.posthog.com,models.dev,registry.npmjs.org,telemetry.example')
  // Configured patterns.
  assert.equal(matcher('us.i.posthog.com'), true)
  assert.equal(matcher('posthog.com'), false) // *.posthog.com only matches subdomains
  assert.equal(matcher('models.dev'), true)
  assert.equal(matcher('api.models.dev'), true)
  assert.equal(matcher('registry.npmjs.org'), true)
  assert.equal(matcher('telemetry.example'), true)
  assert.equal(matcher('deep.telemetry.example'), true)
  // Built-in loopback and LAN/private addresses are always direct.
  assert.equal(matcher('localhost'), true)
  assert.equal(matcher('app.localhost'), true)
  assert.equal(matcher('127.0.0.1'), true)
  assert.equal(matcher('127.24.5.9'), true)
  assert.equal(matcher('::1'), true)
  assert.equal(matcher('[::1]'), true)
  assert.equal(matcher('192.168.1.20'), true)
  assert.equal(matcher('10.0.0.8'), true)
  assert.equal(matcher('172.20.1.2'), true)
  assert.equal(matcher('printer.local'), true)
  assert.equal(matcher('my-nas'), true)
  // The model API and unrelated hosts keep using the proxy pool.
  assert.equal(matcher('opencode.ai'), false)
  assert.equal(matcher('api.opencode.ai'), false)
  assert.equal(matcher('openrouter.ai'), false)
  assert.equal(matcher('notposthog.com'), false)
  assert.equal(matcher('posthog.com.evil.test'), false)
  assert.equal(matcher('example.com'), false)
})

test('bypass patterns split on commas/whitespace and dedupe', () => {
  assert.deepEqual(parseBypassPatterns(' A.test, b.test\nA.test  *.c.test '), [
    'a.test',
    'b.test',
    '*.c.test'
  ])
  assert.deepEqual(parseBypassPatterns(''), [])
})
