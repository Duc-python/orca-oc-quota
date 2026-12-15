import type { OrcaWorkerApi } from 'orca/worker'
import { PoolService } from './pool-service'
import { launchAgentChat } from './chat-launch'
import { NO_PROXY } from './ocp/probe-utils'
import type { PoolSnapshot, WhenNoProxy } from './types'

type PluginSettings = {
  configDir: string
  opencodePath: string
  whenNoProxy: WhenNoProxy
  probeCount: number
  bridgePort: number
}

let activeService: PoolService | null = null

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function readSettings(orca: OrcaWorkerApi): Promise<PluginSettings> {
  const raw = await orca.settings.get()
  const probeCount = typeof raw.probeCount === 'number' && Number.isFinite(raw.probeCount)
    ? Math.max(1, Math.min(1000, Math.trunc(raw.probeCount)))
    : 10
  const rawPort = typeof raw.bridgePort === 'number' && Number.isFinite(raw.bridgePort)
    ? Math.trunc(raw.bridgePort)
    : 43128
  const bridgePort = rawPort === 0 ? 0 : Math.max(1024, Math.min(65535, rawPort))
  return {
    configDir: typeof raw.configDir === 'string' ? raw.configDir.trim() : '',
    opencodePath: typeof raw.opencodePath === 'string' ? raw.opencodePath.trim() : '',
    whenNoProxy: raw.whenNoProxy === 'direct' ? 'direct' : 'block',
    probeCount,
    bridgePort
  }
}

export async function deactivate(): Promise<void> {
  const service = activeService
  activeService = null
  await service?.dispose()
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  let settings = await readSettings(orca)

  const service = new PoolService({
    configDir: settings.configDir,
    opencodePath: settings.opencodePath,
    whenNoProxy: settings.whenNoProxy,
    probeCount: settings.probeCount,
    bridgePort: settings.bridgePort,
    onLog: (message) => orca.log(message)
  })
  activeService = service

  const updateStatusBar = async (snap: PoolSnapshot): Promise<void> => {
    if (!orca.host.has('statusBar.update')) return
    const { ready, total, limited, dead } = snap.pool
    const tone =
      snap.error || total === 0
        ? 'danger'
        : ready === 0
          ? 'warning'
          : ready <= Math.max(1, Math.floor(total / 4))
            ? 'warning'
            : 'success'
    const text = total > 0 ? `ocp ${ready}/${total}` : 'ocp –'
    const tooltip = [
      `oc-quota: ${ready} ready, ${limited} limited, ${dead} dead/cooling`,
      snap.nextProxyKey ? `next: ${snap.nextProxyKey}` : 'no proxy ready',
      snap.bridge.listening ? `bridge: ${snap.bridge.url}` : snap.bridge.error,
      snap.busy.probe ? 'probing' : snap.busy.scan ? 'scanning' : null,
      snap.error ? snap.error : null
    ]
      .filter((part): part is string => Boolean(part))
      .join(' — ')
    // The host rejects status bar tooltips longer than 256 characters.
    const shortTooltip = tooltip.length > 256 ? `${tooltip.slice(0, 255)}…` : tooltip
    try {
      await orca.host.call('statusBar.update', { id: 'pool', text, tone, tooltip: shortTooltip })
    } catch {
      // Status bar updates are best effort; the panel still shows the state.
    }
  }

  const postSnapshot = (snap: PoolSnapshot): void => {
    try {
      orca.panels.post('pool.changed', snap)
    } catch {
      // No open panel, or the worker is shutting down.
    }
  }

  const publish = async (snap: PoolSnapshot): Promise<void> => {
    postSnapshot(snap)
    await updateStatusBar(snap)
  }

  service.onChange = (snap) => {
    postSnapshot(snap)
    void updateStatusBar(snap)
  }

  // ---- Hook: point fresh OpenCode terminal launches at the local bridge ----
  orca.hooks.on('agent.launch.before', (event, next) => {
    if (event.agent !== 'opencode' && event.agent !== 'opencode2') return

    const availability = service.poolAvailability()
    if (availability.ready === 0) {
      const reason = availability.error ?? 'no proxy ready (all cooling)'
      if (settings.whenNoProxy === 'direct') {
        orca.log(`oc-quota: ${reason}; launching ${event.agent} directly`)
        return next(event)
      }
      orca.log(`oc-quota: ${reason}; blocking ${event.agent} launch`)
      return {
        deny: `No ready oc-quota proxy (${reason}). Add proxies, wait for cooldowns, or set whenNoProxy to direct.`
      }
    }

    const bridge = service.snapshot().bridge
    if (!bridge.listening) {
      const reason = bridge.error ?? 'bridge is not listening'
      if (settings.whenNoProxy === 'direct') {
        orca.log(`oc-quota: ${reason}; launching ${event.agent} directly`)
        return next(event)
      }
      orca.log(`oc-quota: ${reason}; blocking ${event.agent} launch`)
      return {
        deny: `Local oc-quota bridge is unavailable (${reason}). Free port ${settings.bridgePort} or change the bridge port in Settings.`
      }
    }

    const env: Record<string, string> = {
      ...event.env,
      HTTP_PROXY: bridge.url,
      HTTPS_PROXY: bridge.url,
      ALL_PROXY: bridge.url,
      http_proxy: bridge.url,
      https_proxy: bridge.url,
      all_proxy: bridge.url,
      NO_PROXY,
      no_proxy: NO_PROXY
    }

    // Connections from an open OpenCode chat stick to one ready proxy until
    // Rotate proxy or a failure moves the bridge to the next ready proxy; the
    // hook only records which proxy is queued for it.
    service.recordAssignment({
      terminalId: event.terminalId ?? null,
      workspaceId: event.workspaceId,
      workspaceKind: event.workspaceKind,
      agent: event.agent,
      proxyKey: availability.nextProxyKey ?? 'next ready proxy',
      at: Date.now(),
      surface: 'terminal'
    })
    orca.log(
      `oc-quota: ${event.agent} launch via bridge ${bridge.url} (next proxy ${availability.nextProxyKey ?? 'auto'})`
    )
    queueMicrotask(() => service.emitChange())
    return next({ ...event, env })
  })

  // ---- Settings changes ----
  orca.settings.onDidChange(({ key }) => {
    if (
      key !== 'configDir' &&
      key !== 'opencodePath' &&
      key !== 'whenNoProxy' &&
      key !== 'probeCount' &&
      key !== 'bridgePort'
    ) {
      return
    }
    void (async () => {
      try {
        settings = await readSettings(orca)
        const snap = service.configure({
          configDir: settings.configDir,
          opencodePath: settings.opencodePath,
          whenNoProxy: settings.whenNoProxy,
          probeCount: settings.probeCount,
          bridgePort: settings.bridgePort
        })
        await publish(snap)
      } catch (error) {
        orca.log(`oc-quota: could not apply settings: ${errorMessage(error)}`)
      }
    })()
  })

  // ---- Panel RPC ----
  orca.panels.handle('pool.status', async () => service.snapshot())

  orca.panels.handle('pool.reload', async () => {
    const snap = await service.reload()
    await publish(snap)
    return snap
  })

  orca.panels.handle('pool.rotate', async () => {
    const { rotatedTo, snapshot } = await service.rotate()
    orca.log(`oc-quota: rotated next proxy to ${rotatedTo}`)
    await publish(snapshot)
    return snapshot
  })

  orca.panels.handle('pool.report', async ({ proxyKey, status, note }) => {
    const snap = await service.report(proxyKey, status, note ?? '')
    orca.log(`oc-quota: reported ${proxyKey} as ${status}`)
    await publish(snap)
    return snap
  })

  orca.panels.handle('pool.probe', async (input) => {
    const count = input?.count === 'all' ? 'all' : input?.count
    const snap = service.startProbe(count)
    await publish(snap)
    return snap
  })

  orca.panels.handle('pool.scan', async () => {
    const snap = service.startScan()
    await publish(snap)
    return snap
  })

  orca.panels.handle('pool.launch', async (input) => {
    const agent = input?.agent === 'opencode2' ? 'opencode2' : 'opencode'
    const context = await orca.host.call('workspace.readContext')
    const workspaceId = context?.workspaceId
    if (!workspaceId) {
      throw new Error('No focused workspace. Open a workspace before launching OpenCode.')
    }
    const availability = service.poolAvailability()
    if (settings.whenNoProxy === 'block') {
      if (availability.ready === 0) {
        const reason = availability.error ?? 'no proxy ready (all cooling)'
        throw new Error(`No ready oc-quota proxy (${reason}). Add proxies, wait for cooldowns, or set whenNoProxy to direct.`)
      }
      const bridge = service.snapshot().bridge
      if (!bridge.listening) {
        const reason = bridge.error ?? 'bridge is not listening'
        throw new Error(`Local oc-quota bridge is unavailable (${reason}). Free port ${settings.bridgePort} or change the bridge port in Settings.`)
      }
    }
    const launched = await launchAgentChat({ agent, workspaceId })
    service.recordAssignment({
      terminalId: null,
      workspaceId,
      workspaceKind: null,
      agent,
      proxyKey: availability.nextProxyKey ?? 'next ready proxy',
      at: Date.now(),
      surface: 'chat'
    })
    const snapshot = service.snapshot()
    await publish(snapshot)
    orca.log(
      `oc-quota: opened ${agent} in Chat UI (session ${launched.sessionId}, queued proxy ${availability.nextProxyKey ?? 'auto'})`
    )
    return { sessionId: launched.sessionId, handle: launched.handle, snapshot }
  })

  // ---- Commands (palette + status bar click) ----
  orca.commands.register('ocpool.probe', async () => {
    try {
      const before = service.snapshot()
      if (before.busy.probe || before.busy.scan) return 'An oc-quota job is already running.'
      const snap = service.startProbe()
      await publish(snap)
      return snap.busy.probe
        ? `Probing ${snap.lastJob?.total ?? 0} oc-quota proxies…`
        : (snap.lastJob?.message ?? 'No oc-quota proxy was probed.')
    } catch (error) {
      const message = errorMessage(error)
      orca.log(`oc-quota: probe failed to start: ${message}`)
      return `oc-quota probe failed: ${message}`
    }
  })

  orca.commands.register('ocpool.rotate', async () => {
    try {
      const { rotatedTo, snapshot } = await service.rotate()
      await publish(snapshot)
      return `Next oc-quota proxy: ${rotatedTo}`
    } catch (error) {
      return `oc-quota rotate failed: ${errorMessage(error)}`
    }
  })

  orca.commands.register('ocpool.reload', async () => {
    try {
      const snap = await service.reload()
      await publish(snap)
      return `oc-quota pool reloaded: ${snap.pool.ready}/${snap.pool.total} ready`
    } catch (error) {
      return `oc-quota reload failed: ${errorMessage(error)}`
    }
  })

  await updateStatusBar(service.snapshot())
}
