import { assert, test } from 'orca/testing'
import { classify } from './classify'

test('classify treats quota and rate-limit errors as limited even when an ok line is present', () => {
  assert.deepEqual(
    classify('ok\nAI.Error: Free usage limit reached. Free models work in OpenCode.', 1, {
      expectOk: true
    }),
    { status: 'limited', note: 'free limit' }
  )
  assert.deepEqual(
    classify('ok\n429 Too Many Requests: rate limit exceeded', 1, { expectOk: true }),
    { status: 'limited', note: 'rate limit' }
  )
  assert.deepEqual(classify('ok\n', 0, { expectOk: true }), { status: 'ok', note: 'reply' })
})
