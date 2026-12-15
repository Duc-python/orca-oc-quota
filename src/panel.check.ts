import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineCheck } from 'orca/testing'

// Check runs these scenarios against the real worker (no `requests` stubs), so
// each one also proves the panel's plugin.request names match the handlers.
const here = path.dirname(fileURLToPath(import.meta.url))

export default defineCheck({
  empty: {
    settings: { configDir: path.join(here, 'fixtures', 'missing') },
    results: { 'statusBar.update': { ok: true } }
  },
  loaded: {
    settings: { configDir: path.join(here, 'fixtures', 'sample') },
    results: { 'statusBar.update': { ok: true } }
  }
})
