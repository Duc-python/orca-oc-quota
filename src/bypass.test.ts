import { assert, test } from 'orca/testing'
import { createBypassMatcher, isLoopbackHost, parseBypassPatterns } from './bypass'

test('bypass matcher keeps telemetry/registry patterns direct and the model API proxied', () => {
  const matcher = createBypassMatcher('*.posthog.com,models.dev,registry.npmjs.org,telemetry.corp')
  // Configured patterns.
  assert.equal(matcher('us.i.posthog.com'), true)
  assert.equal(matcher('posthog.com'), false) // *.posthog.com only matches subdomains
  assert.equal(matcher('models.dev'), true)
  assert.equal(matcher('api.models.dev'), true)
  assert.equal(matcher('registry.npmjs.org'), true)
  assert.equal(matcher('telemetry.corp'), true)
  assert.equal(matcher('deep.telemetry.corp'), true)
  // Built-in loopback, private/LAN and local-use domains are always direct.
  assert.equal(matcher('localhost'), true)
  assert.equal(matcher('app.localhost'), true)
  assert.equal(matcher('127.0.0.1'), true)
  assert.equal(matcher('127.24.5.9'), true)
  assert.equal(matcher('::1'), true)
  assert.equal(matcher('[::1]'), true)
  assert.equal(matcher('0.0.0.0'), true)
  assert.equal(matcher('192.168.1.20'), true)
  assert.equal(matcher('10.0.0.8'), true)
  assert.equal(matcher('172.20.1.2'), true)
  assert.equal(matcher('169.254.1.2'), true)
  assert.equal(matcher('100.64.0.1'), true)
  assert.equal(matcher('100.127.255.254'), true)
  assert.equal(matcher('100.128.0.1'), false)
  assert.equal(matcher('::ffff:127.0.0.1'), true)
  assert.equal(matcher('::ffff:7f00:1'), true)
  assert.equal(matcher('fe80::1%eth0'), true)
  assert.equal(matcher('fd12:3456::1'), true)
  assert.equal(matcher('printer.local'), true)
  assert.equal(matcher('build.lan'), true)
  assert.equal(matcher('host.docker.internal'), true)
  assert.equal(matcher('my-nas'), true)
  assert.equal(matcher('app.test'), true)
  assert.equal(matcher('app.example'), true)
  assert.equal(matcher('app.invalid'), true)
  assert.equal(matcher('dev.localdomain'), true)
  assert.equal(matcher('printer.local.'), true)
  // The model API and unrelated hosts keep using the proxy pool.
  assert.equal(matcher('opencode.ai'), false)
  assert.equal(matcher('api.opencode.ai'), false)
  assert.equal(matcher('openrouter.ai'), false)
  assert.equal(matcher('notposthog.com'), false)
  assert.equal(matcher('posthog.com.evil.net'), false)
  assert.equal(matcher('example.com'), false)
})

test('isLoopbackHost recognizes loopback names and addresses only', () => {
  assert.equal(isLoopbackHost('localhost'), true)
  assert.equal(isLoopbackHost('LOCALHOST.'), true)
  assert.equal(isLoopbackHost('api.localhost'), true)
  assert.equal(isLoopbackHost('127.0.0.1'), true)
  assert.equal(isLoopbackHost('127.9.8.7'), true)
  assert.equal(isLoopbackHost('[::1]'), true)
  assert.equal(isLoopbackHost('::1'), true)
  assert.equal(isLoopbackHost('::'), true)
  assert.equal(isLoopbackHost('0.0.0.0'), true)
  assert.equal(isLoopbackHost('::ffff:127.0.0.1'), true)
  assert.equal(isLoopbackHost('::ffff:7f00:1'), true)
  assert.equal(isLoopbackHost('192.168.1.10'), false)
  assert.equal(isLoopbackHost('10.0.0.1'), false)
  assert.equal(isLoopbackHost('localtest.me'), false)
  assert.equal(isLoopbackHost('example.com'), false)
})

test('bypass patterns split on commas/whitespace and dedupe', () => {
  assert.deepEqual(parseBypassPatterns(' A.test, b.test\nA.test  *.c.test '), [
    'a.test',
    'b.test',
    '*.c.test'
  ])
  assert.deepEqual(parseBypassPatterns(''), [])
})
