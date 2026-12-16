import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import { createOrcaRuntimeSettingsClient } from './orca-runtime'

test('runtime client talks newline-delimited JSON over the local transport and redacts the token', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocp-runtime-test-'))
  const endpoint =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\ocp-runtime-test-${process.pid}-${Date.now()}`
      : path.join(dir, 'runtime.sock')
  const authToken = 'test-token-secret-123456'
  let settings: Record<string, unknown> = {
    agentDefaultEnv: { opencode: { KEEP_ME: '1' } },
    defaultTuiAgent: 'opencode'
  }
  const seen: { method: string; authenticated: boolean }[] = []
  const sockets = new Set<net.Socket>()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.setEncoding('utf8')
    let buffer = ''
    socket.on('data', (chunk: string) => {
      buffer += chunk
      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        newline = buffer.indexOf('\n')
        if (!line) continue
        const frame = JSON.parse(line) as {
          id: string
          authToken: string
          method: string
          params?: Record<string, unknown>
        }
        const authenticated = frame.authToken === authToken
        seen.push({ method: frame.method, authenticated })
        if (!authenticated) {
          socket.write(`${JSON.stringify({ id: frame.id, ok: false, error: { message: 'unauthorized' } })}\n`)
          continue
        }
        if (frame.method === 'settings.get') {
          socket.write(`${JSON.stringify({ id: frame.id, ok: true, result: { settings } })}\n`)
        } else if (frame.method === 'settings.update') {
          if (frame.params && '__triggerError' in frame.params) {
            const message = `refused secret ${authToken} for ${frame.method}`
            socket.write(`${JSON.stringify({ id: frame.id, ok: false, error: { message } })}\n`)
            continue
          }
          settings = { ...settings, ...(frame.params ?? {}) }
          socket.write(`${JSON.stringify({ id: frame.id, ok: true, result: { settings } })}\n`)
        } else {
          const message = `refused secret ${authToken} for ${frame.method}`
          socket.write(`${JSON.stringify({ id: frame.id, ok: false, error: { message } })}\n`)
        }
      }
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(endpoint, () => {
      server.removeListener('error', reject)
      resolve()
    })
  })

  const metadataFile = path.join(dir, 'orca-runtime.json')
  fs.writeFileSync(
    metadataFile,
    JSON.stringify({
      pid: 1234,
      authToken,
      transports: [
        {
          kind: process.platform === 'win32' ? 'named-pipe' : 'unix',
          endpoint
        }
      ]
    })
  )

  try {
    const client = createOrcaRuntimeSettingsClient({ runtimeFile: metadataFile })
    const first = await client.get()
    assert.deepEqual(first, {
      agentDefaultEnv: { opencode: { KEEP_ME: '1' } },
      defaultTuiAgent: 'opencode'
    })

    const updated = await client.update({
      agentDefaultEnv: {
        opencode: { KEEP_ME: '1', HTTPS_PROXY: 'http://127.0.0.1:43128' }
      }
    })
    assert.deepEqual(updated.agentDefaultEnv, {
      opencode: { KEEP_ME: '1', HTTPS_PROXY: 'http://127.0.0.1:43128' }
    })
    assert.deepEqual(seen, [
      { method: 'settings.get', authenticated: true },
      { method: 'settings.update', authenticated: true }
    ])

    // The server error message contains the token; the client must not surface it.
    let failure: unknown = null
    try {
      await client.update({ __triggerError: true })
    } catch (error) {
      failure = error
    }
    assert.ok(failure instanceof Error)
    assert.match((failure as Error).message, /refused secret \[redacted\]/)
    assert.equal((failure as Error).message.includes(authToken), false)

    const missing = createOrcaRuntimeSettingsClient({
      runtimeFile: path.join(dir, 'missing-runtime.json')
    })
    let missingError: unknown = null
    try {
      await missing.get()
    } catch (error) {
      missingError = error
    }
    assert.ok(missingError instanceof Error)
    assert.match((missingError as Error).message, /runtime metadata not found/)
  } finally {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
