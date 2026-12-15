// Helpers adapted from oc-quota src/commands.mjs (MIT, see THIRD_PARTY_NOTICES.md).
import type { ProxyEntry } from './proxies'

export const NO_PROXY = 'localhost,127.0.0.1,::1'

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
  env.NO_PROXY = NO_PROXY
  env.no_proxy = NO_PROXY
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
