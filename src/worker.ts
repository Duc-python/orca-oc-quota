import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import { PoolService } from './pool-service'
import { launchAgentChat } from './chat-launch'
import { NO_PROXY, mergeNoProxy } from './ocp/probe-utils'
import { DEFAULT_BYPASS_HOSTS } from './bypass'
import { OrcaEnvironmentManager, type RestoreAnswer } from './orca-environment'
import { createOrcaRuntimeSettingsClient } from './orca-runtime'
import type { AutoRotateMode, EnvironmentView, PoolSnapshot, WhenNoProxy } from './types'

type PluginSettings = {
  configDir: string
  opencodePath: string
  whenNoProxy: WhenNoProxy
  probeCount: number
  bridgePort: number
  bypassHosts: string
  autoRotate: AutoRotateMode
  autoRotateMinutes: number
  autoScanMinutes: number
  notifyOnFailover: boolean
  useEnvironment: boolean
  autoContinueOnQuota: boolean
}

let activeService: PoolService | null = null
let activeEnvManager: OrcaEnvironmentManager | null = null

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function clampInteger(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(parsed)))
}

async function readSettings(orca: OrcaWorkerApi): Promise<PluginSettings> {
  const raw = await orca.settings.get()
  const probeCount = clampInteger(raw.probeCount, 10, 1, 1000)
  const rawPort = typeof raw.bridgePort === 'number' && Number.isFinite(raw.bridgePort)
    ? Math.trunc(raw.bridgePort)
    : 43128
  const bridgePort = rawPort === 0 ? 0 : Math.max(1024, Math.min(65535, rawPort))
  const autoRotate: AutoRotateMode =
    raw.autoRotate === 'turn' || raw.autoRotate === 'interval' ? raw.autoRotate : 'off'
  return {
    configDir: typeof raw.configDir === 'string' ? raw.configDir.trim() : '',
    opencodePath: typeof raw.opencodePath === 'string' ? raw.opencodePath.trim() : '',
    whenNoProxy: raw.whenNoProxy === 'direct' ? 'direct' : 'block',
    probeCount,
    bridgePort,
    bypassHosts: typeof raw.bypassHosts === 'string' ? raw.bypassHosts : DEFAULT_BYPASS_HOSTS,
    autoRotate,
    autoRotateMinutes: clampInteger(raw.autoRotateMinutes, 10, 1, 1440),
    autoScanMinutes: clampInteger(raw.autoScanMinutes, 15, 0, 1440),
    notifyOnFailover: typeof raw.notifyOnFailover === 'boolean' ? raw.notifyOnFailover : true,
    useEnvironment: typeof raw.useEnvironment === 'boolean' ? raw.useEnvironment : true,
    autoContinueOnQuota:
      typeof raw.autoContinueOnQuota === 'boolean' ? raw.autoContinueOnQuota : true
  }
}

function exitCheckText(snap: PoolSnapshot): string {
  const check = snap.exitCheck
  if (check.status === 'ok' && check.ip) {
    return `Exit IP: ${check.ip}${check.proxyKey ? ` via ${check.proxyKey}` : ' (direct)'}${
      check.latencyMs !== null ? ` (${check.latencyMs} ms)` : ''
    }`
  }
  if (check.status === 'error') return `Exit IP check failed: ${check.error ?? 'unknown error'}`
  return check.status === 'checking' ? 'Checking exit IP…' : 'Exit IP has not been checked yet.'
}

export async function deactivate(): Promise<void> {
  const envManager = activeEnvManager
  activeEnvManager = null
  if (envManager) {
    try {
      const answer: RestoreAnswer = await envManager.restore('plugin stopped')
      if (!answer.ok) {
        // The manager already logged why; Orca is shutting the worker down.
      }
    } catch {
      // Best effort; the stored backup lets the next worker run restore it.
    }
  }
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
    bypassHosts: settings.bypassHosts,
    autoRotate: settings.autoRotate,
    autoRotateMinutes: settings.autoRotateMinutes,
    autoScanMinutes: settings.autoScanMinutes,
    notifyOnFailover: settings.notifyOnFailover,
    useEnvironment: settings.useEnvironment,
    autoContinueOnQuota: settings.autoContinueOnQuota,
    onLog: (message) => orca.log(message),
    onNotify: (title, body) => {
      if (!settings.notifyOnFailover) return
      if (!orca.host.has('notifications.show')) return
      void orca.host.call('notifications.show', { title, body }).catch((error: unknown) => {
        orca.log(`oc-quota: notification failed: ${errorMessage(error)}`)
      })
    }
  })
  activeService = service

  const envManager = new OrcaEnvironmentManager({
    client: createOrcaRuntimeSettingsClient(),
    storage: {
      get: (key) => orca.storage.get(key),
      set: (key, value) => orca.storage.set(key, value as JsonValue),
      delete: (key) => orca.storage.delete(key)
    },
    onLog: (message) => orca.log(message)
  })
  activeEnvManager = envManager

  let lastStatusBarPayload = ''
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
      snap.autoRotate.mode === 'interval'
        ? `auto-rotate: every ${snap.autoRotate.intervalMinutes}m`
        : snap.autoRotate.mode === 'turn'
          ? 'auto-rotate: after each turn'
          : null,
      snap.busy.probe ? 'probing' : snap.busy.scan ? 'scanning' : null,
      snap.error ? snap.error : null
    ]
      .filter((part): part is string => Boolean(part))
      .join(' — ')
    // The host rejects status bar tooltips longer than 256 characters.
    const shortTooltip = tooltip.length > 256 ? `${tooltip.slice(0, 255)}…` : tooltip
    const payload = JSON.stringify([text, tone, shortTooltip])
    if (payload === lastStatusBarPayload) return
    try {
      await orca.host.call('statusBar.update', { id: 'pool', text, tone, tooltip: shortTooltip })
      lastStatusBarPayload = payload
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

  // ---- Environment line auto-setup (Orca agentDefaultEnv) ----
  let envScheduledKey = ''
  let envSyncSeq = 0
  let envSyncChain: Promise<void> = Promise.resolve()
  const syncEnvironment = (force = false, provided?: PoolSnapshot): Promise<void> => {
    if (!activeEnvManager || activeEnvManager !== envManager) return Promise.resolve()
    const current = provided ?? service.snapshot()
    const input = {
      useEnvironment: current.environment.useEnvironment,
      bridgeUrl: current.bridge.url,
      bridgeReady: current.bridge.listening && !current.bridge.error,
      bridgeError: current.bridge.error
    }
    const key = JSON.stringify([
      input.useEnvironment,
      input.bridgeReady,
      input.bridgeError,
      input.bridgeUrl
    ])
    if (!force && key === envScheduledKey) return envSyncChain
    envScheduledKey = key
    const seq = ++envSyncSeq
    const run = async (): Promise<void> => {
      if (seq !== envSyncSeq) return
      const view: EnvironmentView = await envManager.sync(input)
      if (activeEnvManager !== envManager || activeService !== service || seq !== envSyncSeq) return
      service.setEnvironment(view)
      const next = service.snapshot()
      postSnapshot(next)
      await updateStatusBar(next)
    }
    envSyncChain = envSyncChain.then(run, run).catch((error: unknown) => {
      orca.log(`oc-quota: environment sync failed: ${errorMessage(error)}`)
    })
    return envSyncChain
  }

  service.onChange = (snap) => {
    postSnapshot(snap)
    void updateStatusBar(snap)
    void syncEnvironment(false, snap)
  }

  // ---- Auto-rotate trigger: agent turn finished (Chat UI and terminals) ----
  orca.events.on('agent.status.changed', (event) => {
    service.handleAgentStatus(event)
  })

  // ---- Hook: point fresh OpenCode terminal launches at a per-tab bridge ----
  orca.hooks.on('agent.launch.before', async (event, next) => {
    if (event.agent !== 'opencode' && event.agent !== 'opencode2') return
    if (!settings.useEnvironment) {
      orca.log(`oc-quota: Use Environment line is off; launching ${event.agent} untouched`)
      return next(event)
    }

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

    const mainBridge = service.snapshot().bridge
    if (!mainBridge.listening) {
      const reason = mainBridge.error ?? 'bridge is not listening'
      if (settings.whenNoProxy === 'direct') {
        orca.log(`oc-quota: ${reason}; launching ${event.agent} directly`)
        return next(event)
      }
      orca.log(`oc-quota: ${reason}; blocking ${event.agent} launch`)
      return {
        deny: `Local oc-quota bridge is unavailable (${reason}). Free port ${settings.bridgePort} or change the bridge port in Settings.`
      }
    }

    // Each fresh terminal tab gets its own ephemeral bridge and dedicated proxy,
    // so concurrent terminals do not rotate each other's traffic.
    const label = event.terminalId ?? event.workspaceId ?? event.agent
    const tab = await service.openTabBridge(label)
    const bridgeUrl = tab?.url ?? mainBridge.url
    const proxyKey = tab?.proxyKey ?? availability.nextProxyKey ?? 'next ready proxy'

    const noProxy = mergeNoProxy(NO_PROXY, event.env?.NO_PROXY, event.env?.no_proxy)
    const env: Record<string, string> = {
      ...event.env,
      HTTP_PROXY: bridgeUrl,
      HTTPS_PROXY: bridgeUrl,
      ALL_PROXY: bridgeUrl,
      http_proxy: bridgeUrl,
      https_proxy: bridgeUrl,
      all_proxy: bridgeUrl,
      NO_PROXY: noProxy,
      no_proxy: noProxy
    }

    service.recordAssignment({
      terminalId: event.terminalId ?? null,
      workspaceId: event.workspaceId,
      workspaceKind: event.workspaceKind,
      agent: event.agent,
      proxyKey,
      at: Date.now(),
      surface: 'terminal'
    })
    orca.log(
      `oc-quota: ${event.agent} launch via tab bridge ${bridgeUrl} (dedicated proxy ${proxyKey})`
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
      key !== 'bridgePort' &&
      key !== 'bypassHosts' &&
      key !== 'autoRotate' &&
      key !== 'autoRotateMinutes' &&
      key !== 'autoScanMinutes' &&
      key !== 'notifyOnFailover' &&
      key !== 'useEnvironment' &&
      key !== 'autoContinueOnQuota'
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
          bridgePort: settings.bridgePort,
          bypassHosts: settings.bypassHosts,
          autoRotate: settings.autoRotate,
          autoRotateMinutes: settings.autoRotateMinutes,
          autoScanMinutes: settings.autoScanMinutes,
          notifyOnFailover: settings.notifyOnFailover,
          useEnvironment: settings.useEnvironment,
          autoContinueOnQuota: settings.autoContinueOnQuota
        })
        await publish(snap)
        void syncEnvironment(true)
      } catch (error) {
        orca.log(`oc-quota: could not apply settings: ${errorMessage(error)}`)
      }
    })()
  })

  // ---- Panel RPC ----
  orca.panels.handle('pool.status', async () => service.snapshot())

  orca.panels.handle('pool.proxies.search', async (input) => {
    const args: Record<string, unknown> =
      input !== null && typeof input === 'object' && !Array.isArray(input) ? input : {}
    return service.searchProxies({
      query: typeof args.query === 'string' ? args.query : '',
      limit: args.limit
    })
  })

  orca.panels.handle('pool.reload', async () => {
    const snap = await service.reload()
    await publish(snap)
    void syncEnvironment(true)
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

  orca.panels.handle('pool.proxies.add', async (input) => {
    const answer = service.addProxies(input?.text ?? '')
    await publish(answer.snapshot)
    return { ...answer.result, snapshot: answer.snapshot }
  })

  orca.panels.handle('pool.proxies.remove', async (input) => {
    const snap = service.removeProxyByKey(String(input?.key ?? ''))
    await publish(snap)
    return snap
  })

  orca.panels.handle('pool.proxies.disable', async (input) => {
    const snap = service.setProxyEnabled(String(input?.key ?? ''), false)
    await publish(snap)
    return snap
  })

  orca.panels.handle('pool.proxies.enable', async (input) => {
    const snap = service.setProxyEnabled(String(input?.key ?? ''), true)
    await publish(snap)
    return snap
  })

  orca.panels.handle('pool.checkExit', async () => {
    const snap = await service.checkExit()
    await publish(snap)
    return snap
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

  orca.commands.register('ocpool.check', async () => {
    try {
      const snap = await service.checkExit()
      await publish(snap)
      return exitCheckText(snap)
    } catch (error) {
      return `oc-quota exit check failed: ${errorMessage(error)}`
    }
  })

  await updateStatusBar(service.snapshot())
  void syncEnvironment(true)
}
