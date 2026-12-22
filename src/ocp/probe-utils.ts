// Helpers adapted from oc-quota src/commands.mjs (MIT, see THIRD_PARTY_NOTICES.md).
import type { ProxyEntry } from './proxies'

export const NO_PROXY =
  'localhost,127.0.0.1,::1,0.0.0.0,.localhost,.local,.lan,.internal,.home.arpa,.localdomain,.test,.example,.invalid'

/**
 * Joins NO_PROXY lists while preserving order and dropping duplicates. Existing
 * entries from the person's environment are kept instead of being overwritten.
 */
export function mergeNoProxy(...sources: Array<string | undefined | null>): string {
  const seen = new Set<string>()
  const entries: string[] = []
  for (const source of sources) {
    if (typeof source !== 'string') continue
    for (const raw of source.split(/[,\s]+/)) {
      const entry = raw.trim()
      if (!entry) continue
      const key = entry.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      entries.push(entry)
    }
  }
  return entries.join(',')
}

const PROXY_ENV_KEYS = [
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'ALL_PROXY',
  'https_proxy',
  'http_proxy',
  'all_proxy'
] as const

/** Environment passed to a child OpenCode process for one proxy. */
export function proxyEnv(
  proxy: Pick<ProxyEntry, 'url'> | null,
  baseEnv: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value === 'string') env[key] = value
  }
  const noProxy = mergeNoProxy(NO_PROXY, baseEnv.NO_PROXY, baseEnv.no_proxy)
  env.NO_PROXY = noProxy
  env.no_proxy = noProxy
  for (const key of PROXY_ENV_KEYS) {
    if (proxy) env[key] = proxy.url
    else delete env[key]
  }
  return env
}

/** A throwaway OpenCode config that asks the public provider for a one-word reply. */
export function probeConfig(model: string): string {
  const modelID = String(model).includes('/') ? String(model).split('/').pop() : String(model)
  return JSON.stringify(
    {
      $schema: 'https://opencode.ai/config.json',
      providers: {
        opencode: {
          name: 'OpenCode',
          package: '@opencode/ai/providers/openai-compatible',
          settings: {
            baseURL: 'https://opencode.ai/inference/openai/v1',
            apiKey: 'public'
          },
          models: {
            [modelID ?? model]: {
              name: 'probe',
              capabilities: {
                tools: true,
                input: ['text'],
                output: ['text'],
                reasoning: { supported: true }
              },
              limit: { context: 200000, output: 32000 }
            }
          }
        }
      }
    },
    null,
    2
  )
}

/** Run `fn` over `items` with at most `limit` concurrent calls. */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const size = Math.max(1, Math.min(Number(limit) || 1, items.length))
  const workers = Array.from({ length: size }, async () => {
    while (true) {
      const index = next++
      if (index >= items.length) return
      results[index] = await fn(items[index], index)
    }
  })
  await Promise.all(workers)
  return results
}
