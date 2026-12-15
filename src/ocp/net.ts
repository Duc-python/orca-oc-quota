// Ported from oc-quota src/net.mjs (MIT, see THIRD_PARTY_NOTICES.md).
import net from 'node:net'

export function proxyAddress(proxy: { url: string }): { host: string; port: number } {
  const url = new URL(proxy.url)
  return {
    host: url.hostname,
    port: Number(url.port || (url.protocol === 'https:' ? 443 : 80))
  }
}

export function tcpCheck(host: string, port: number, timeoutMs = 3000): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const socket = net.connect({ host, port })

    const done = (value: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve(value)
    }

    const timer = setTimeout(() => done(false), timeoutMs)
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
    socket.once('timeout', () => done(false))
  })
}

export async function proxyAlive(proxy: { url: string }, timeoutMs = 3000): Promise<boolean> {
  try {
    const { host, port } = proxyAddress(proxy)
    return await tcpCheck(host, port, timeoutMs)
  } catch {
    return false
  }
}
