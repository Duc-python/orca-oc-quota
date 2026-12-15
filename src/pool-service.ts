import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig, type OcpConfig } from './ocp/config'
import { loadProxies, type ProxyEntry } from './ocp/proxies'
import {
  isCooling,
  isLimited,
  loadState,
  markProxy,
  poolSummary,
  readyProxies,
  saveState,
  type OcpState
} from './ocp/state'
import { withStateLock } from './ocp/lock'
import { proxyAlive } from './ocp/net'
import { classify, clean } from './ocp/classify'
import { killAllProcesses, runProcess } from './ocp/process'
import { findOpencode } from './ocp/opencode'
import { NO_PROXY, mapLimit, probeConfig, proxyEnv } from './ocp/probe-utils'
import { PoolBridge, type BridgeAllocation, type BridgeState } from './bridge'
import type {
  AssignmentView,
  BridgeView,
  JobView,
  PoolSnapshot,
  ProxyView,
  ReportStatus,
  WhenNoProxy
} from './types'

export type PoolServiceOptions = {
  configDir?: string
  opencodePath?: string
  whenNoProxy?: WhenNoProxy
  probeCount?: number
  bridgePort?: number
  onLog?: (message: string) => void
}

type PoolCache = {
  config: OcpConfig
  proxies: ProxyEntry[]
  state: OcpState
  error: string | null
  configFound: boolean
}

type ProbeResult = {
  proxy: string
  status: string
  note: string
  seconds: number
  reply: string
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function probeError(error: unknown): string {
  // Never surface a proxy URL or other long environment string in the panel.
  return errorMessage(error).replace(/\s+/g, ' ').trim().slice(0, 160)
}

function normalizeBridgePort(value: unknown): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return 43128
  const port = Math.trunc(parsed)
  if (port === 0) return 0 // tests: bind an ephemeral loopback port
  return Math.max(1024, Math.min(65535, port))
}

function bridgeDefaults(port: number): BridgeView {
  return {
    listening: false,
    host: '127.0.0.1',
    port,
    url: `http://127.0.0.1:${port}`,
    error: null,
    activeTunnels: 0,
    totalTunnels: 0,
    lastProxyKey: null,
    lastTarget: null,
    lastAt: null
  }
}

function bridgeView(state: BridgeState): BridgeView {
  return {
    listening: state.listening,
    host: state.host,
    port: state.port,
    url: state.url,
    error: state.error,
    activeTunnels: state.activeTunnels,
    totalTunnels: state.totalTunnels,
    lastProxyKey: state.lastProxyKey,
    lastTarget: state.lastTarget,
    lastAt: state.lastAt
  }
}

export class PoolService {
  private configDirInput: string
  private opencodePath: string
  private whenNoProxy: WhenNoProxy
  private probeCount: number
  private bridgePort: number
  private readonly onLog?: (message: string) => void
  private cache: PoolCache | null = null
  private cursorValue: number | null = null
  private bridgeProxyKey: string | null = null
  private assignments: AssignmentView[] = []
  private busy = { probe: false, scan: false }
  private lastJob: JobView | null = null
  private persistChain: Promise<void> = Promise.resolve()
  private bridge: PoolBridge | null = null
  private bridgeChain: Promise<void> = Promise.resolve()
  private emitTimer: ReturnType<typeof setTimeout> | null = null
  private lastEmitAt = 0
  private disposed = false

  onChange: ((snapshot: PoolSnapshot) => void) | null = null

  constructor(options: PoolServiceOptions = {}) {
    this.configDirInput = String(options.configDir ?? '').trim()
    this.opencodePath = String(options.opencodePath ?? '').trim()
    this.whenNoProxy = options.whenNoProxy === 'direct' ? 'direct' : 'block'
    this.probeCount = this.normalizeCount(options.probeCount)
    this.bridgePort = normalizeBridgePort(options.bridgePort ?? 43128)
    this.onLog = options.onLog
    this.scheduleBridgeRestart()
  }

  private normalizeCount(value: unknown): number {
    const parsed = Number(value)
    if (!Number.isFinite(parsed)) return 10
    return Math.max(1, Math.min(1000, Math.trunc(parsed)))
  }

  private scheduleBridgeRestart(): void {
    this.bridgeChain = this.bridgeChain
      .then(async () => {
        const previous = this.bridge
        this.bridge = null
        if (previous) await previous.stop().catch(() => undefined)
        if (this.disposed) return

        const bridge = new PoolBridge({
          port: this.bridgePort,
          pickProxy: (exclude) => this.pickBridgeProxy(exclude),
          directWhenEmpty: () => this.whenNoProxy === 'direct',
          onProxyFailure: (proxyKey, note) => this.handleBridgeFailure(proxyKey, note),
          onAllocated: (allocation) => this.handleBridgeAllocation(allocation),
          onLog: (message) => this.onLog?.(message)
        })
        this.bridge = bridge
        const state = await bridge.start()
        if (this.bridge !== bridge) {
          await bridge.stop().catch(() => undefined)
          return
        }
        if (state.error) this.onLog?.(`oc-quota: ${state.error}`)
        else this.onLog?.(`oc-quota: Chat UI bridge listening on ${state.url}`)
        this.emitChange()
      })
      .catch((error: unknown) => {
        this.onLog?.(`oc-quota: could not start bridge: ${errorMessage(error)}`)
      })
  }

  private handleBridgeFailure(proxyKey: string, note: string): void {
    if (this.disposed) return
    // Let the next attempt pick a fresh proxy instead of retrying this one.
    if (this.bridgeProxyKey === proxyKey) this.bridgeProxyKey = null
    // Bridge connections are opaque TLS tunnels, so only connection-level
    // failures reach here; park the proxy on the short dead cooldown.
    void this.report(proxyKey, 'dead', note)
      .then(() => this.scheduleEmit())
      .catch((error: unknown) => {
        this.onLog?.(`oc-quota: could not record bridge failure for ${proxyKey}: ${errorMessage(error)}`)
      })
  }

  private handleBridgeAllocation(_allocation: BridgeAllocation): void {
    // Connections reuse the bridge's current proxy, so an allocation usually
    // leaves the cursor unchanged; emit a coalesced update for the tunnel
    // counters and any failover pick that did move the cursor.
    this.scheduleEmit()
  }

  private scheduleEmit(): void {
    if (this.disposed) return
    const now = Date.now()
    const elapsed = now - this.lastEmitAt
    if (elapsed >= 750) {
      this.lastEmitAt = now
      this.emitChange()
      return
    }
    if (this.emitTimer) return
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null
      if (this.disposed) return
      this.lastEmitAt = Date.now()
      this.emitChange()
    }, 750 - elapsed)
    this.emitTimer.unref?.()
  }

  private bridgeState(): BridgeView {
    const state = this.bridge?.getState()
    return state ? bridgeView(state) : bridgeDefaults(this.bridgePort)
  }

  configure(options: {
    configDir?: string
    opencodePath?: string
    whenNoProxy?: WhenNoProxy
    probeCount?: number
    bridgePort?: number
  }): PoolSnapshot {
    const nextDir = String(options.configDir ?? '').trim()
    const dirChanged = nextDir !== this.configDirInput
    this.configDirInput = nextDir
    if (options.opencodePath !== undefined) this.opencodePath = String(options.opencodePath).trim()
    if (options.whenNoProxy !== undefined) {
      this.whenNoProxy = options.whenNoProxy === 'direct' ? 'direct' : 'block'
    }
    if (options.probeCount !== undefined) this.probeCount = this.normalizeCount(options.probeCount)
    if (options.bridgePort !== undefined) {
      const nextPort = normalizeBridgePort(options.bridgePort)
      if (nextPort !== this.bridgePort) {
        this.bridgePort = nextPort
        this.scheduleBridgeRestart()
      }
    }
    if (dirChanged) {
      this.cursorValue = null
      this.bridgeProxyKey = null
    }
    this.refreshSync()
    return this.snapshot()
  }

  private refreshSync(): PoolCache {
    const config = loadConfig(this.configDirInput)
    const loaded = loadProxies(config.proxyFile)
    const state = loadState(config.stateFile)
    if (this.cursorValue !== null) state.cursor = this.cursorValue
    else this.cursorValue = Number(state.cursor) || 0
    const error =
      loaded.error ?? (loaded.proxies.length === 0 ? `proxy list is empty: ${config.proxyFile}` : null)
    const cache: PoolCache = {
      config,
      proxies: loaded.proxies,
      state,
      error,
      configFound: fs.existsSync(config.configPath)
    }
    this.cache = cache
    return cache
  }

  private async updateState<T>(mutate: (state: OcpState, config: OcpConfig) => T): Promise<T> {
    const config = loadConfig(this.configDirInput)
    const result = await withStateLock(config.stateFile, () => {
      const state = loadState(config.stateFile)
      const output = mutate(state, config)
      saveState(config.stateFile, state)
      return output
    })
    this.refreshSync()
    return result
  }

  private scheduleCursorPersist(): void {
    this.persistChain = this.persistChain
      .then(async () => {
        const config = loadConfig(this.configDirInput)
        const cursor = Math.max(0, Math.trunc(this.cursorValue ?? 0))
        await withStateLock(config.stateFile, () => {
          const state = loadState(config.stateFile)
          state.cursor = cursor
          saveState(config.stateFile, state)
        })
      })
      .catch((error: unknown) => {
        this.onLog?.(`oc-quota: could not persist cursor: ${errorMessage(error)}`)
      })
  }

  private async persistCursor(): Promise<void> {
    this.scheduleCursorPersist()
    await this.persistChain
  }

  /**
   * Pick the proxy for a new bridge connection. An open chat or terminal keeps
   * its connections on one sticky proxy so a single tab does not burn through
   * the pool; the sticky proxy only changes on Rotate, Reload, or when that
   * proxy cools down / fails (then the next ready proxy is picked and the
   * cursor stays on it). The cursor is persisted asynchronously.
   */
  private pickBridgeProxy(exclude: ReadonlySet<string> | null = null): {
    proxy: ProxyEntry | null
    error: string | null
  } {
    const cache = this.refreshSync()
    const count = cache.proxies.length
    if (!count) return { proxy: null, error: cache.error ?? 'proxy list is empty' }

    const now = Date.now()
    if (this.bridgeProxyKey && !exclude?.has(this.bridgeProxyKey)) {
      const sticky = cache.proxies.find((entry) => entry.key === this.bridgeProxyKey)
      if (sticky && !isCooling(cache.state.entries[sticky.key], now)) {
        return { proxy: sticky, error: null }
      }
    }

    const start = ((Math.trunc(this.cursorValue ?? 0) % count) + count) % count
    for (let offset = 0; offset < count; offset++) {
      const index = (start + offset) % count
      const proxy = cache.proxies[index]
      if (exclude?.has(proxy.key)) continue
      if (isCooling(cache.state.entries[proxy.key], now)) continue
      // The cursor stays on the active sticky proxy; Rotate advances past it.
      this.cursorValue = index
      cache.state.cursor = index
      this.bridgeProxyKey = proxy.key
      this.scheduleCursorPersist()
      return { proxy, error: null }
    }
    return { proxy: null, error: 'no proxy ready (all cooling)' }
  }

  /** Read pool readiness for the launch hook without advancing the cursor. */
  poolAvailability(): { ready: number; nextProxyKey: string | null; error: string | null } {
    const cache = this.refreshSync()
    const now = Date.now()
    const summary = poolSummary(cache.state, cache.proxies, now)
    return {
      ready: summary.ready,
      nextProxyKey: this.peekNextKey(cache, now),
      error: cache.error
    }
  }

  private peekNextKey(cache: PoolCache, now: number): string | null {
    const count = cache.proxies.length
    if (!count) return null
    if (this.bridgeProxyKey) {
      const sticky = cache.proxies.find((entry) => entry.key === this.bridgeProxyKey)
      if (sticky && !isCooling(cache.state.entries[sticky.key], now)) return sticky.key
    }
    const start = ((Math.trunc(this.cursorValue ?? 0) % count) + count) % count
    for (let offset = 0; offset < count; offset++) {
      const index = (start + offset) % count
      const proxy = cache.proxies[index]
      if (!isCooling(cache.state.entries[proxy.key], now)) return proxy.key
    }
    return null
  }

  snapshot(): PoolSnapshot {
    const cache = this.refreshSync()
    const now = Date.now()
    const summary = poolSummary(cache.state, cache.proxies, now)

    const proxies: ProxyView[] = cache.proxies.map((proxy) => {
      const entry = cache.state.entries[proxy.key]
      const cooling = isCooling(entry, now)
      const until = cooling ? Number(entry?.until) : null
      return {
        key: proxy.key,
        status: entry?.status ?? 'new',
        cooling,
        until,
        cooldownMs: until !== null ? Math.max(0, until - now) : null,
        note: entry?.note ?? ''
      }
    })

    return {
      configDir: cache.config.configDir,
      configFound: cache.configFound,
      proxyFile: cache.config.proxyFile,
      stateFile: cache.config.stateFile,
      error: cache.error,
      whenNoProxy: this.whenNoProxy,
      pool: summary,
      nextProxyKey: this.peekNextKey(cache, now),
      proxies,
      assignments: this.assignments.map((entry) => ({ ...entry })),
      busy: { ...this.busy },
      lastJob: this.lastJob ? { ...this.lastJob } : null,
      bridge: this.bridgeState()
    }
  }

  emitChange(): void {
    if (this.disposed) return
    try {
      this.onChange?.(this.snapshot())
    } catch (error) {
      this.onLog?.(`oc-quota: could not publish snapshot: ${errorMessage(error)}`)
    }
  }

  recordAssignment(assignment: AssignmentView): void {
    this.assignments.unshift({ ...assignment })
    if (this.assignments.length > 20) this.assignments.length = 20
  }

  async reload(): Promise<PoolSnapshot> {
    await this.persistChain
    this.cursorValue = null
    this.bridgeProxyKey = null
    this.refreshSync()
    return this.snapshot()
  }

  /**
   * Point the bridge (and the next launch) at the next ready proxy, persist
   * the cursor and drop live tunnels so existing chats reconnect through it.
   */
  async rotate(): Promise<{ rotatedTo: string; snapshot: PoolSnapshot }> {
    const cache = this.refreshSync()
    const count = cache.proxies.length
    if (!count) throw new Error(cache.error ?? 'proxy list is empty')

    const now = Date.now()
    const start = ((Math.trunc(this.cursorValue ?? 0) % count) + count) % count

    // The proxy currently pointed at (sticky for the bridge, or the next
    // launch's proxy), then the next ready proxy after it. The cursor is kept
    // on the active proxy, so rotatedTo's index becomes the new cursor.
    let currentIndex = -1
    for (let offset = 0; offset < count; offset++) {
      const index = (start + offset) % count
      if (!isCooling(cache.state.entries[cache.proxies[index].key], now)) {
        currentIndex = index
        break
      }
    }
    if (currentIndex < 0) throw new Error('no proxy ready to rotate to (all cooling)')

    for (let offset = 1; offset <= count; offset++) {
      const index = (currentIndex + offset) % count
      const proxy = cache.proxies[index]
      if (isCooling(cache.state.entries[proxy.key], now)) continue
      this.cursorValue = index
      this.bridgeProxyKey = proxy.key
      await this.persistCursor()
      this.refreshSync()
      // Force live tunnels to reconnect so the next request uses the new proxy.
      this.bridge?.closeTunnels()
      return { rotatedTo: proxy.key, snapshot: this.snapshot() }
    }
    throw new Error('no proxy ready to rotate to (all cooling)')
  }

  async report(proxyKey: string, status: ReportStatus, note = ''): Promise<PoolSnapshot> {
    const allowed: ReadonlySet<string> = new Set(['ok', 'limited', 'dead'])
    if (!allowed.has(status)) throw new Error('status must be ok, limited or dead')

    const cache = this.refreshSync()
    const proxy = cache.proxies.find((entry) => entry.key === proxyKey)
    if (!proxy) throw new Error(`proxy not found: ${proxyKey}`)

    const safeNote = String(note ?? '')
      .replace(/[\r\n]+/g, ' ')
      .trim()
      .slice(0, 200)
    await this.updateState((state, config) => markProxy(state, proxy, status, safeNote, config))
    this.refreshSync()
    return this.snapshot()
  }

  startScan(): PoolSnapshot {
    if (this.busy.scan || this.busy.probe) return this.snapshot()
    const cache = this.refreshSync()
    const total = cache.proxies.length
    this.busy.scan = true
    this.lastJob = {
      kind: 'scan',
      at: Date.now(),
      total,
      done: 0,
      ok: 0,
      limited: 0,
      dead: 0
    }
    void this.executeScan()
    return this.snapshot()
  }

  private async executeScan(): Promise<void> {
    const startedAt = Date.now()
    try {
      const cache = this.refreshSync()
      const proxies = [...cache.proxies]
      if (!proxies.length) {
        this.lastJob = {
          kind: 'scan',
          at: startedAt,
          total: 0,
          done: 0,
          ok: 0,
          limited: 0,
          dead: 0,
          message: cache.error ?? 'no proxies to scan'
        }
        return
      }

      let done = 0
      let aliveCount = 0
      let deadCount = 0
      const results = await mapLimit(
        proxies,
        Math.min(50, proxies.length),
        async (proxy) => {
          const alive = await proxyAlive(proxy, 2500)
          done++
          if (alive) aliveCount++
          else deadCount++
          if (this.lastJob && this.lastJob.kind === 'scan') {
            this.lastJob.done = done
            this.lastJob.ok = aliveCount
            this.lastJob.dead = deadCount
          }
          return { proxy, alive }
        }
      )

      await this.updateState((state, config) => {
        for (const { proxy, alive } of results) {
          // A TCP sweep proves reachability, not quota: never erase a limited cooldown.
          if (!isLimited(state.entries[proxy.key], Date.now())) {
            markProxy(state, proxy, alive ? 'ok' : 'dead', alive ? '' : 'tcp', config)
          }
        }
      })

      const limited = this.snapshot().pool.limited
      this.lastJob = {
        kind: 'scan',
        at: startedAt,
        total: proxies.length,
        done: proxies.length,
        ok: aliveCount,
        limited,
        dead: deadCount,
        message: `TCP reachable ${aliveCount}/${proxies.length}`
      }
    } catch (error) {
      this.lastJob = {
        kind: 'scan',
        at: startedAt,
        total: this.lastJob?.total ?? 0,
        done: this.lastJob?.done ?? 0,
        ok: this.lastJob?.ok ?? 0,
        limited: this.lastJob?.limited ?? 0,
        dead: this.lastJob?.dead ?? 0,
        message: `Scan failed: ${probeError(error)}`
      }
    } finally {
      this.busy.scan = false
      this.emitChange()
    }
  }

  startProbe(countInput?: number | 'all'): PoolSnapshot {
    if (this.busy.probe || this.busy.scan) return this.snapshot()

    const cache = this.refreshSync()
    const configured = this.opencodePath || (cache.config.opencode !== 'auto' ? cache.config.opencode : '')
    const exe = findOpencode({ configured })
    if (!exe) {
      throw new Error(
        'opencode binary not found. Set "OpenCode binary for probe" in Settings, or oc-quota config.opencode.'
      )
    }

    const ready = readyProxies(cache.state, cache.proxies)
    const requested =
      countInput === 'all' ? ready.length : this.normalizeCount(countInput ?? this.probeCount)
    const batch = ready.slice(0, Math.max(0, Math.min(ready.length, requested)))
    const startedAt = Date.now()

    if (!batch.length) {
      this.lastJob = {
        kind: 'probe',
        at: startedAt,
        total: 0,
        done: 0,
        ok: 0,
        limited: 0,
        dead: 0,
        message: cache.error ?? 'no proxy ready to probe; wait for cooldowns'
      }
      this.emitChange()
      return this.snapshot()
    }

    this.busy.probe = true
    const job: JobView = {
      kind: 'probe',
      at: startedAt,
      total: batch.length,
      done: 0,
      ok: 0,
      limited: 0,
      dead: 0
    }
    this.lastJob = job
    void this.executeProbe(batch, exe, cache.config, job, startedAt)
    return this.snapshot()
  }

  private async updateStateForProbe(
    proxy: ProxyEntry,
    status: string,
    note: string
  ): Promise<void> {
    await this.updateState((state, config) => {
      // A concurrent probe may have marked this proxy limited while the model
      // call was in flight; a TCP/ok result must not erase that quota window.
      if (isLimited(state.entries[proxy.key], Date.now()) && status === 'ok') return
      markProxy(state, proxy, status, note, config)
    })
  }

  private async executeProbe(
    batch: ProxyEntry[],
    exe: string,
    config: OcpConfig,
    job: JobView,
    startedAt: number
  ): Promise<void> {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ocp-probe-'))
    try {
      const concurrency = Math.max(
        1,
        Math.min(Math.min(Number(config.concurrency) || 6, 20), batch.length)
      )
      const timeoutMs = Math.max(0, Number(config.probeTimeoutSec || 100) * 1000)

      await mapLimit(batch, concurrency, async (proxy, index): Promise<ProbeResult> => {
        if (this.disposed) {
          return { proxy: proxy.key, status: 'aborted', note: 'worker stopped', seconds: 0, reply: '' }
        }

        let result: ProbeResult
        try {
          const alive = await proxyAlive(proxy, 2500)
          if (!alive) {
            if (!this.disposed) await this.updateStateForProbe(proxy, 'dead', 'tcp')
            result = {
              proxy: proxy.key,
              status: 'dead',
              note: 'tcp',
              seconds: 0,
              reply: 'tcp unreachable'
            }
          } else if (this.disposed) {
            result = {
              proxy: proxy.key,
              status: 'aborted',
              note: 'worker stopped',
              seconds: 0,
              reply: ''
            }
          } else {
            const dir = path.join(base, `p${index + 1}`)
            const configDir = path.join(dir, 'config')
            fs.mkdirSync(configDir, { recursive: true })
            fs.writeFileSync(path.join(configDir, 'opencode.json'), probeConfig(config.model), {
              mode: 0o600
            })
            // Per-probe config/db: concurrent probes must not share OpenCode's
            // auth/session writes, and Orca's own overlay env must not leak in.
            const env: NodeJS.ProcessEnv = {
              ...proxyEnv(proxy),
              OPENCODE_CONFIG_DIR: configDir,
              OPENCODE_CONFIG_PROJECT_DISABLE: '1',
              OPENCODE_DB: path.join(dir, 'oc.db'),
              OPENCODE_DISABLE_MODELS_FETCH: '1',
              OPENCODE_DISABLE_AUTOUPDATE: '1',
              OPENCODE_DISABLE_FILEWATCHER: '1',
              OPENCODE_LOG_LEVEL: 'error'
            }
            const run = await runProcess(
              exe,
              ['run', '--standalone', '--model', config.model, 'Reply with exactly: ok'],
              { env, cwd: dir, timeoutMs }
            )
            const verdict = classify(`${run.stdout}\n${run.stderr}`, run.code, {
              timedOut: run.timedOut,
              expectOk: true
            })
            if (run.aborted || this.disposed) {
              result = {
                proxy: proxy.key,
                status: 'aborted',
                note: 'worker stopped',
                seconds: Math.round(run.ms / 1000),
                reply: ''
              }
            } else {
              await this.updateStateForProbe(proxy, verdict.status, verdict.note)
              const reply = clean(`${run.stdout} ${run.stderr}`)
                .replace(/\s+/g, ' ')
                .trim()
                .slice(0, 60)
              result = {
                proxy: proxy.key,
                status: verdict.status,
                note: verdict.note,
                seconds: Math.round(run.ms / 1000),
                reply
              }
            }
          }
        } catch (error) {
          result = {
            proxy: proxy.key,
            status: 'error',
            note: probeError(error),
            seconds: 0,
            reply: ''
          }
        }

        if (result.status === 'limited') job.limited++
        else if (result.status === 'ok') job.ok++
        else if (result.status === 'dead') job.dead++
        job.done++
        this.emitChange()
        return result
      })

      job.message = `Probed ${job.done}/${job.total}: ${job.ok} ok, ${job.limited} limited, ${job.dead} dead`
    } catch (error) {
      job.message = `Probe failed: ${probeError(error)}`
    } finally {
      try {
        fs.rmSync(base, { recursive: true, force: true })
      } catch {
        // Temp cleanup is best effort.
      }
      this.busy.probe = false
      // Preserve the final counts on the job even when the loop threw early.
      this.lastJob = {
        ...job,
        at: startedAt,
        message: job.message ?? `Probed ${job.done}/${job.total}`
      }
      this.emitChange()
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    if (this.emitTimer) {
      clearTimeout(this.emitTimer)
      this.emitTimer = null
    }
    const bridge = this.bridge
    this.bridge = null
    if (bridge) await bridge.stop().catch(() => undefined)
    await this.bridgeChain.catch(() => undefined)
    killAllProcesses()
  }
}
