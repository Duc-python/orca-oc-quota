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
import { mapLimit, probeConfig, proxyEnv } from './ocp/probe-utils'
import {
  PoolBridge,
  type BridgeAllocation,
  type BridgeState,
  type ProxyFailureInfo
} from './bridge'
import { sendAgentMessage } from './chat-launch'
import { createBypassMatcher, DEFAULT_BYPASS_HOSTS, parseBypassPatterns } from './bypass'
import {
  addProxyLines,
  disabledProxyFile,
  readProxyEntries,
  removeProxy,
  setProxyDisabled
} from './proxy-files'
import {
  checkExitThroughBridge,
  DEFAULT_EXIT_CHECK_TARGET,
  type ExitCheckTarget
} from './exit-check'
import type {
  AddProxiesAnswer,
  AssignmentView,
  AutoRotateMode,
  AutoRotateView,
  BridgeView,
  EnvironmentView,
  ExitCheckView,
  HealthCheckView,
  JobView,
  PoolSnapshot,
  ProxySearchAnswer,
  ProxyView,
  ReportStatus,
  TunnelView,
  WhenNoProxy
} from './types'

const MAX_TAB_BRIDGES = 24
// During a plugin reload the old worker can hold the bridge port briefly while
// the new worker starts. Retry EADDRINUSE for a few seconds before giving up.
const BRIDGE_BIND_RETRY_DELAYS_MS = [100, 250, 500, 1000, 2000, 4000]
const AUTO_TURN_GRACE_MS = 1200
// Automatic rotation only needs a short gap between OpenCode requests: no
// proxied tunnel bytes for this window and no request still awaiting its first
// response. It does not wait for the whole agent turn to become idle.
const AUTO_ROTATE_GAP_MS = 400
const AUTO_ROTATE_PENDING_MS = 300000
const AUTO_ROTATE_IDLE_POLL_MS = 300
// The panel cannot render thousands of proxy cards or parse a huge snapshot at
// startup. Keep the live snapshot small and offer a search RPC for the rest.
const SNAPSHOT_PROXY_LIMIT = 20
const PROXY_SEARCH_DEFAULT_LIMIT = 50
const PROXY_SEARCH_MAX_LIMIT = 100
// Per-target proxy failures (CONNECT 5xx, blocked-host handshake stalls) only
// justify retiring a proxy after it fails several distinct destinations.
const SOFT_FAILURE_WINDOW_MS = 120000
const SOFT_FAILURE_TARGETS = 3
const SOFT_FAILURE_MAX_ENTRIES = 500
const QUOTA_ERROR_DEDUPE_MS = 5000
const QUOTA_BURST_MS = 5000
const QUOTA_ATTRIBUTION_WINDOW_MS = 180000
const QUOTA_LOG_POLL_MS = 1000
const QUOTA_LOG_CHUNK_BYTES = 262144
const QUOTA_LOG_READ_BUDGET_BYTES = 2097152
const QUOTA_CONTINUE_DELAY_MS = 750
const QUOTA_CONTINUE_MAX_ATTEMPTS = 4
const QUOTA_CONTINUE_WINDOW_MS = 10 * 60_000
const QUOTA_CONTINUE_MESSAGE =
  'Continue from where you were interrupted by the proxy quota limit. The proxy has been rotated; do not repeat already completed work.'
const PROXY_ACTIVITY_LIMIT = 500
const SESSION_MAP_LIMIT = 500
const ORCA_SESSION_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type QuotaContinueInput = {
  orcaSessionId: string
  nativeSessionId: string
  text: string
}

export type PoolServiceOptions = {
  configDir?: string
  opencodePath?: string
  whenNoProxy?: WhenNoProxy
  probeCount?: number
  bridgePort?: number
  bypassHosts?: string
  autoRotate?: AutoRotateMode
  autoRotateMinutes?: number
  /** Test/tuning overrides for automatic rotation timing (milliseconds). */
  autoRotateGapMs?: number
  autoRotateIdlePollMs?: number
  autoRotateIntervalMs?: number
  autoScanMinutes?: number
  notifyOnFailover?: boolean
  useEnvironment?: boolean
  autoContinueOnQuota?: boolean
  exitCheckTarget?: ExitCheckTarget
  /** Test hook for local-hostname bypass detection; defaults to DNS lookup. */
  resolveHost?: (host: string) => Promise<string[]>
  /** OpenCode server log watched for automatic quota-limit handling. */
  opencodeLogFile?: string
  quotaLogPollMs?: number
  /** Orca's agent-session DB, used to map OpenCode session ids to Orca chats. */
  orcaSessionDbFile?: string
  resolveOrcaSession?: (
    nativeSessionId: string
  ) => Promise<string | null> | string | null
  sendQuotaContinue?: (input: QuotaContinueInput) => Promise<unknown> | unknown
  quotaContinueDelayMs?: number
  onLog?: (message: string) => void
  onNotify?: (title: string, body: string) => void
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

type TabBridgeEntry = {
  label: string
  bridge: PoolBridge
  url: string
  pinnedKey: string
  createdAt: number
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function defaultOpencodeLogFile(): string {
  const override = String(process.env.OCP_OPENCODE_LOG_FILE ?? '').trim()
  if (override) return path.resolve(override)
  const xdg = String(process.env.XDG_DATA_HOME ?? '').trim()
  const dataDir = xdg
    ? path.join(xdg, 'opencode')
    : path.join(os.homedir(), '.local', 'share', 'opencode')
  return path.join(dataDir, 'log', 'opencode.log')
}

function parseLogTimestamp(line: string): number | null {
  const match = /(?:^|\s)timestamp=(\S+)/.exec(line)
  if (!match) return null
  const parsed = Date.parse(match[1])
  return Number.isFinite(parsed) ? parsed : null
}

function parseLogSessionId(line: string): string {
  const match = /(?:^|\s)sessionID=(\S+)/.exec(line)
  return match ? match[1].slice(0, 200) : ''
}

function orcaSessionIdFromPaneKey(paneKey: string): string | null {
  const prefix = 'structured-agent-session-'
  if (!paneKey.startsWith(prefix)) return null
  const id = paneKey.slice(prefix.length).split(':')[0]?.trim() ?? ''
  return ORCA_SESSION_ID_RE.test(id) ? id : null
}

function shortSessionId(id: string): string {
  const clean = id.trim()
  return clean.length > 18 ? `${clean.slice(0, 18)}…` : clean
}

function defaultOrcaSessionDbFile(): string {
  const override = String(process.env.OCP_ORCA_SESSION_DB ?? '').trim()
  if (override) return path.resolve(override)
  const candidates: string[] = []
  if (process.platform === 'win32') {
    const appData = String(process.env.APPDATA ?? '').trim()
    if (appData) {
      candidates.push(
        path.join(appData, 'orca', 'agent-session-domain.db'),
        path.join(appData, 'Orca', 'agent-session-domain.db')
      )
    }
  } else if (process.platform === 'darwin') {
    candidates.push(
      path.join(os.homedir(), 'Library', 'Application Support', 'orca', 'agent-session-domain.db'),
      path.join(os.homedir(), 'Library', 'Application Support', 'Orca', 'agent-session-domain.db')
    )
  } else {
    const configDir =
      String(process.env.XDG_CONFIG_HOME ?? '').trim() || path.join(os.homedir(), '.config')
    candidates.push(
      path.join(configDir, 'orca', 'agent-session-domain.db'),
      path.join(configDir, 'Orca', 'agent-session-domain.db')
    )
  }
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate
    } catch {
      // try the next location
    }
  }
  return candidates[0] ?? ''
}

type SqliteStatement = { get: (...params: unknown[]) => unknown }
type SqliteDatabase = {
  prepare: (sql: string) => SqliteStatement
  close: () => void
}
type SqliteModule = {
  DatabaseSync?: new (file: string, options?: Record<string, unknown>) => SqliteDatabase
}

let sqliteLoadPromise: Promise<SqliteModule[]> | null = null

async function loadSqliteModules(): Promise<SqliteModule[]> {
  if (!sqliteLoadPromise) {
    sqliteLoadPromise = (async () => {
      const modules: SqliteModule[] = []
      for (const specifier of ['node:sqlite', 'bun:sqlite']) {
        try {
          const mod = (await import(specifier)) as SqliteModule
          if (mod?.DatabaseSync) modules.push(mod)
        } catch {
          // runtime does not provide this sqlite module
        }
      }
      return modules
    })()
  }
  return sqliteLoadPromise
}

export async function lookupOrcaSessionByNativeId(
  dbFile: string,
  nativeSessionId: string
): Promise<string | null> {
  const native = nativeSessionId.trim()
  if (!native || !dbFile) return null
  try {
    if (!fs.statSync(dbFile).isFile()) return null
  } catch {
    return null
  }
  const modules = await loadSqliteModules()
  const queries = [
    'SELECT session_id FROM agent_session_records WHERE adopted_native_id = ? LIMIT 1',
    'SELECT session_id FROM agent_session_past_conversations WHERE native_id = ? ORDER BY rowid DESC LIMIT 1'
  ]
  for (let moduleIndex = 0; moduleIndex < modules.length; moduleIndex++) {
    const mod = modules[moduleIndex]
    let db: SqliteDatabase | null = null
    let opened = false
    try {
      const DatabaseSync = mod.DatabaseSync!
      const openOptions =
        moduleIndex === 0
          ? [{ readOnly: true }, { readonly: true }]
          : [{ readonly: true }, { readOnly: true }]
      let lastError: unknown = null
      for (const options of openOptions) {
        try {
          db = new DatabaseSync(dbFile, options)
          lastError = null
          break
        } catch (error) {
          lastError = error
        }
      }
      if (lastError || !db) throw lastError ?? new Error('could not open session database')
      opened = true
      for (const sql of queries) {
        try {
          const row = db.prepare(sql).get(native)
          const candidate =
            row && typeof row === 'object' && 'session_id' in row
              ? (row as { session_id?: unknown }).session_id
              : null
          if (typeof candidate === 'string' && ORCA_SESSION_ID_RE.test(candidate.trim())) {
            return candidate.trim()
          }
        } catch {
          // table or generated column missing in an older Orca schema
        }
      }
    } catch {
      // try the next sqlite implementation
    } finally {
      try {
        db?.close()
      } catch {
        // best effort
      }
    }
    if (opened) return null
  }
  return null
}

function isServerQuotaLogLine(rawLine: string): boolean {
  const line = rawLine.length > 8192 ? rawLine.slice(0, 8192) : rawLine
  if (!/(?:^|\s)role=server(?:\s|$)/.test(line)) return false
  if (!/(?:^|\s)level=ERROR(?:\s|$)/.test(line)) return false
  return /AI\.Error(?:\.QuotaExceeded|\.RateLimit)?[^\r\n]{0,200}(?:Free usage limit reached|rate.?limit|too many requests|\b429\b)|FreeUsageLimitError|QuotaExceeded|Free usage limit reached/i.test(
    line
  )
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

function normalizeAutoRotate(value: unknown): AutoRotateMode {
  return value === 'turn' || value === 'interval' ? value : 'off'
}

function normalizeAutoRotateMinutes(value: unknown): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return 10
  return Math.max(1, Math.min(1440, Math.trunc(parsed)))
}

function normalizeAutoScanMinutes(value: unknown): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return 15
  return Math.max(0, Math.min(1440, Math.trunc(parsed)))
}

function normalizeExitTarget(input?: ExitCheckTarget): ExitCheckTarget {
  const host =
    typeof input?.host === 'string' && input.host.trim()
      ? input.host.trim()
      : DEFAULT_EXIT_CHECK_TARGET.host
  const rawPort = Number(input?.port ?? DEFAULT_EXIT_CHECK_TARGET.port)
  const port =
    Number.isInteger(rawPort) && rawPort > 0 && rawPort <= 65535
      ? rawPort
      : DEFAULT_EXIT_CHECK_TARGET.port
  const checkPath =
    typeof input?.path === 'string' && input.path.startsWith('/') ? input.path : '/'
  return { host, port, path: checkPath }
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
    lastAt: null,
    recentTunnels: []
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
    lastAt: state.lastAt,
    recentTunnels: state.recentTunnels.map((entry) => ({
      ...entry,
      failedProxies: [...entry.failedProxies]
    }))
  }
}

function targetText(host: string, port: number): string {
  return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`
}

export class PoolService {
  private configDirInput: string
  private opencodePath: string
  private whenNoProxy: WhenNoProxy
  private probeCount: number
  private bridgePort: number
  private bypassHosts: string
  private bypassPatterns: string[]
  private bypassMatcher: (host: string) => boolean
  private autoRotateMode: AutoRotateMode
  private autoRotateMinutes: number
  private readonly autoRotateGapMs: number
  private readonly autoRotateIdlePollMs: number
  private readonly autoRotateIntervalMsOverride: number | null
  private autoScanMinutes: number
  private notifyOnFailover: boolean
  private autoContinueOnQuota: boolean
  private readonly resolveHost?: (host: string) => Promise<string[]>
  private exitCheckTarget: ExitCheckTarget
  private readonly onLog?: (message: string) => void
  private readonly onNotify?: (title: string, body: string) => void
  private cache: PoolCache | null = null
  private cacheStamp = ''
  private cursorValue: number | null = null
  private bridgeProxyKey: string | null = null
  private assignments: AssignmentView[] = []
  private busy = { probe: false, scan: false }
  private lastJob: JobView | null = null
  private persistChain: Promise<void> = Promise.resolve()
  private bridge: PoolBridge | null = null
  private bridgeChain: Promise<void> = Promise.resolve()
  private bridgeRetryTimer: ReturnType<typeof setTimeout> | null = null
  private bridgeRetryAttempt = 0
  private tabBridges: TabBridgeEntry[] = []
  private tabCursorValue: number | null = null
  private emitTimer: ReturnType<typeof setTimeout> | null = null
  private lastEmitAt = 0
  private disposed = false
  // Auto-rotate: per-turn (triggered by worker agent.status.changed) or interval.
  private hadBridgeTraffic = false
  private autoRotateLastAt: number | null = null
  private autoRotateLastReason: string | null = null
  private autoRotateNextAt: number | null = null
  private autoRotateTimer: ReturnType<typeof setTimeout> | null = null
  private autoTurnTimer: ReturnType<typeof setTimeout> | null = null
  private autoRotating = false
  private autoRotatePendingReason: 'turn end' | 'interval' | null = null
  // Background TCP scan.
  private healthNextAt: number | null = null
  private healthTimer: ReturnType<typeof setTimeout> | null = null
  // Exit IP check result.
  private exitCheckState: ExitCheckView = {
    status: 'idle',
    ip: null,
    proxyKey: null,
    latencyMs: null,
    at: null,
    error: null
  }
  private environmentView: EnvironmentView
  private exitCheckInFlight: Promise<PoolSnapshot> | null = null
  private lastNotifyAt = new Map<string, number>()
  private softBridgeFailures = new Map<string, { at: number; targets: Set<string> }>()
  // Recent proxied main-bridge allocations, used to attribute OpenCode quota
  // errors to the exact proxy that handled the model connection.
  private proxyActivity: { at: number; proxyKey: string }[] = []
  private opencodeLogFile: string
  private quotaLogPollMs: number
  private quotaLogTimer: ReturnType<typeof setInterval> | null = null
  private quotaLogOffset: number | null = null
  private quotaLogPartial = ''
  private quotaLogBusy = false
  private quotaBurstUntil = 0
  private quotaBurstProxyKey: string | null = null
  private quotaSuppressUntil = 0
  private quotaChain: Promise<void> = Promise.resolve()
  private rotatingSticky = false
  private orcaSessionDbFile: string
  private quotaContinueDelayMs: number
  private readonly resolveOrcaSessionOption?: PoolServiceOptions['resolveOrcaSession']
  private readonly sendQuotaContinueOption?: PoolServiceOptions['sendQuotaContinue']
  private nativeSessionToOrca = new Map<string, string>()
  private lastQuotaErrorBySession = new Map<string, number>()
  private autoContinueAttempts = new Map<string, number[]>()
  private pendingAutoContinue = new Set<string>()
  // File watching for proxies.txt / config.json / proxies.txt.off.
  private watchers: fs.FSWatcher[] = []
  private watchedDirsKey = ''
  private watchTimer: ReturnType<typeof setTimeout> | null = null

  onChange: ((snapshot: PoolSnapshot) => void) | null = null

  constructor(options: PoolServiceOptions = {}) {
    this.configDirInput = String(options.configDir ?? '').trim()
    this.opencodePath = String(options.opencodePath ?? '').trim()
    this.whenNoProxy = options.whenNoProxy === 'direct' ? 'direct' : 'block'
    this.probeCount = this.normalizeCount(options.probeCount)
    this.bridgePort = normalizeBridgePort(options.bridgePort ?? 43128)
    this.bypassHosts =
      options.bypassHosts === undefined ? DEFAULT_BYPASS_HOSTS : String(options.bypassHosts)
    this.bypassPatterns = parseBypassPatterns(this.bypassHosts)
    this.bypassMatcher = createBypassMatcher(this.bypassPatterns)
    this.autoRotateMode = normalizeAutoRotate(options.autoRotate)
    this.autoRotateMinutes = normalizeAutoRotateMinutes(options.autoRotateMinutes)
    const gapMs = Number(options.autoRotateGapMs ?? AUTO_ROTATE_GAP_MS)
    this.autoRotateGapMs = Number.isFinite(gapMs) ? Math.max(0, Math.trunc(gapMs)) : AUTO_ROTATE_GAP_MS
    const idlePollMs = Number(options.autoRotateIdlePollMs ?? AUTO_ROTATE_IDLE_POLL_MS)
    this.autoRotateIdlePollMs = Number.isFinite(idlePollMs)
      ? Math.max(20, Math.trunc(idlePollMs))
      : AUTO_ROTATE_IDLE_POLL_MS
    const intervalMs = Number(options.autoRotateIntervalMs)
    this.autoRotateIntervalMsOverride =
      options.autoRotateIntervalMs !== undefined && Number.isFinite(intervalMs) && intervalMs > 0
        ? Math.max(20, Math.trunc(intervalMs))
        : null
    this.autoScanMinutes = normalizeAutoScanMinutes(options.autoScanMinutes)
    this.notifyOnFailover = options.notifyOnFailover !== false
    this.autoContinueOnQuota = options.autoContinueOnQuota !== false
    this.orcaSessionDbFile =
      String(options.orcaSessionDbFile ?? '').trim() || defaultOrcaSessionDbFile()
    this.resolveOrcaSessionOption = options.resolveOrcaSession
    this.sendQuotaContinueOption = options.sendQuotaContinue
    const continueDelay = Number(options.quotaContinueDelayMs ?? QUOTA_CONTINUE_DELAY_MS)
    this.quotaContinueDelayMs = Number.isFinite(continueDelay)
      ? Math.max(0, Math.trunc(continueDelay))
      : QUOTA_CONTINUE_DELAY_MS
    this.resolveHost = options.resolveHost
    const useEnvironment = options.useEnvironment !== false
    this.environmentView = {
      useEnvironment,
      status: useEnvironment ? 'applying' : 'disabled',
      agents: [],
      error: null,
      updatedAt: null
    }
    this.exitCheckTarget = normalizeExitTarget(options.exitCheckTarget)
    this.opencodeLogFile = String(options.opencodeLogFile ?? '').trim() || defaultOpencodeLogFile()
    const pollMs = Number(options.quotaLogPollMs ?? QUOTA_LOG_POLL_MS)
    this.quotaLogPollMs = Number.isFinite(pollMs) ? Math.max(20, Math.trunc(pollMs)) : QUOTA_LOG_POLL_MS
    this.onLog = options.onLog
    this.onNotify = options.onNotify
    this.scheduleBridgeRestart()
    this.restartAutoRotateTimer()
    this.restartHealthTimer()
    this.startQuotaLogWatcher()
    this.ensureWatchers()
  }

  private normalizeCount(value: unknown): number {
    const parsed = Number(value)
    if (!Number.isFinite(parsed)) return 10
    return Math.max(1, Math.min(1000, Math.trunc(parsed)))
  }

  private scheduleBridgeRestart(): void {
    if (this.bridgeRetryTimer) {
      clearTimeout(this.bridgeRetryTimer)
      this.bridgeRetryTimer = null
    }
    this.bridgeRetryAttempt = 0
    this.queueBridgeStart()
  }

  private scheduleBridgeBindRetry(): boolean {
    const delay = BRIDGE_BIND_RETRY_DELAYS_MS[this.bridgeRetryAttempt]
    if (delay === undefined || this.disposed) return false
    this.bridgeRetryAttempt++
    if (this.bridgeRetryTimer) clearTimeout(this.bridgeRetryTimer)
    this.bridgeRetryTimer = setTimeout(() => {
      this.bridgeRetryTimer = null
      if (this.disposed) return
      this.queueBridgeStart()
    }, delay)
    this.bridgeRetryTimer.unref?.()
    return true
  }

  private queueBridgeStart(): void {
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
          shouldBypass: (host) => this.bypassMatcher(host),
          resolveHost: this.resolveHost,
          isBridgePort: (port) => this.isBridgePort(port),
          onProxyFailure: (proxyKey, note, info) => this.handleBridgeFailure(proxyKey, note, info),
          onAllocated: (allocation) => this.handleBridgeAllocation(allocation),
          onTunnelEnd: () => this.handleTunnelEnd(),
          onLog: (message) => this.onLog?.(message)
        })
        this.bridge = bridge
        const state = await bridge.start()
        if (this.bridge !== bridge) {
          await bridge.stop().catch(() => undefined)
          return
        }
        if (state.error) {
          const firstAttempt = this.bridgeRetryAttempt === 0
          if (firstAttempt) this.onLog?.(`oc-quota: ${state.error}`)
          if (bridge.getStartErrorCode() === 'EADDRINUSE') this.scheduleBridgeBindRetry()
        } else {
          this.bridgeRetryAttempt = 0
          this.onLog?.(`oc-quota: Chat UI bridge listening on ${state.url}`)
        }
        this.emitChange()
      })
      .catch((error: unknown) => {
        this.onLog?.(`oc-quota: could not start bridge: ${errorMessage(error)}`)
      })
  }

  private maybeNotify(id: string, title: string, body: string): void {
    if (this.disposed || !this.notifyOnFailover || !this.onNotify) return
    const now = Date.now()
    const last = this.lastNotifyAt.get(id) ?? 0
    if (now - last < 5000) return
    this.lastNotifyAt.set(id, now)
    if (this.lastNotifyAt.size > 100) {
      for (const [key, at] of this.lastNotifyAt) {
        if (now - at > 60000) this.lastNotifyAt.delete(key)
      }
    }
    try {
      this.onNotify(title.slice(0, 120), body.replace(/\s+/g, ' ').trim().slice(0, 400))
    } catch {
      // Notifications are best effort and never break traffic handling.
    }
  }

  private pruneSoftBridgeFailures(now: number, keepKey?: string): void {
    for (const [key, value] of this.softBridgeFailures) {
      if (now - value.at > SOFT_FAILURE_WINDOW_MS) this.softBridgeFailures.delete(key)
    }
    while (this.softBridgeFailures.size > SOFT_FAILURE_MAX_ENTRIES) {
      let oldestKey: string | null = null
      let oldestAt = Number.POSITIVE_INFINITY
      for (const [key, value] of this.softBridgeFailures) {
        if (key !== keepKey && value.at < oldestAt) {
          oldestAt = value.at
          oldestKey = key
        }
      }
      if (!oldestKey) break
      this.softBridgeFailures.delete(oldestKey)
    }
  }

  private handleBridgeFailure(proxyKey: string, note: string, info: ProxyFailureInfo): void {
    if (this.disposed) return
    const now = Date.now()
    if (info.kind === 'target') {
      // A proxy answering CONNECT 502 for one blocked host (for example a
      // Cloudflare challenge) is still healthy for everything else. Keep it
      // sticky and only cool it after it fails several different targets.
      let entry = this.softBridgeFailures.get(proxyKey)
      if (!entry || now - entry.at > SOFT_FAILURE_WINDOW_MS) {
        entry = { at: now, targets: new Set() }
        this.softBridgeFailures.set(proxyKey, entry)
      }
      entry.targets.add(info.target)
      if (entry.targets.size < SOFT_FAILURE_TARGETS) {
        if (this.softBridgeFailures.size > SOFT_FAILURE_MAX_ENTRIES) {
          this.pruneSoftBridgeFailures(now, proxyKey)
        }
        return
      }
      this.softBridgeFailures.delete(proxyKey)
      this.pruneSoftBridgeFailures(now)
    } else {
      this.softBridgeFailures.delete(proxyKey)
    }
    // Let the next attempt pick a fresh proxy instead of retrying this one.
    if (this.bridgeProxyKey === proxyKey) this.bridgeProxyKey = null
    this.maybeNotify(
      `fail:${proxyKey}`,
      'oc-quota proxy failed',
      `${proxyKey} failed (${note}); marking it dead and failing over to the next ready proxy.`
    )
    // Bridge connections are opaque TLS tunnels, so only connection-level
    // failures reach here; park the proxy on the short dead cooldown.
    void this.report(proxyKey, 'dead', note)
      .then(() => this.scheduleEmit())
      .catch((error: unknown) => {
        this.onLog?.(`oc-quota: could not record bridge failure for ${proxyKey}: ${errorMessage(error)}`)
      })
  }

  private handleBridgeAllocation(allocation: BridgeAllocation): void {
    // Any proxied tunnel means a turn/interval has real traffic to rotate away from.
    if (allocation.proxyKey !== null) {
      this.hadBridgeTraffic = true
      if (!allocation.direct) {
        this.proxyActivity.push({ at: allocation.at, proxyKey: allocation.proxyKey })
        const cutoff = allocation.at - QUOTA_ATTRIBUTION_WINDOW_MS
        while (
          this.proxyActivity.length > PROXY_ACTIVITY_LIMIT ||
          (this.proxyActivity.length > 0 && this.proxyActivity[0].at < cutoff)
        ) {
          this.proxyActivity.shift()
        }
      }
    }
    this.scheduleEmit()
  }

  private handleTabBridgeAllocation(allocation: BridgeAllocation): void {
    if (allocation.proxyKey !== null) this.hadBridgeTraffic = true
    this.scheduleEmit()
  }

  // ---- Automatic quota-limit handling -------------------------------------

  private startQuotaLogWatcher(): void {
    if (this.disposed || !this.opencodeLogFile || this.quotaLogTimer) return
    this.quotaLogTimer = setInterval(() => this.pollQuotaLog(), this.quotaLogPollMs)
    this.quotaLogTimer.unref?.()
    this.pollQuotaLog()
  }

  private pollQuotaLog(): void {
    if (this.disposed || this.quotaLogBusy) return
    let stat: fs.Stats
    try {
      stat = fs.statSync(this.opencodeLogFile)
    } catch {
      return
    }
    if (this.quotaLogOffset === null) {
      // Only react to lines written after the worker started; old errors belong
      // to proxies the pool may have rotated away from long ago.
      this.quotaLogOffset = stat.size
      return
    }
    if (stat.size < this.quotaLogOffset) {
      this.quotaLogOffset = 0
      this.quotaLogPartial = ''
    }
    let remaining = stat.size - this.quotaLogOffset
    if (remaining <= 0) return
    this.quotaLogBusy = true
    let fd: number | null = null
    try {
      fd = fs.openSync(this.opencodeLogFile, 'r')
      let budget = QUOTA_LOG_READ_BUDGET_BYTES
      while (remaining > 0 && budget > 0 && !this.disposed) {
        const want = Math.min(remaining, QUOTA_LOG_CHUNK_BYTES, budget)
        const buffer = Buffer.allocUnsafe(want)
        const read = fs.readSync(fd, buffer, 0, want, this.quotaLogOffset)
        if (read <= 0) break
        this.quotaLogOffset += read
        remaining -= read
        budget -= read
        this.consumeQuotaLogChunk(buffer.subarray(0, read).toString('utf8'))
      }
    } catch {
      // The log file may be locked or rotated while OpenCode is writing.
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd)
        } catch {
          // Best effort.
        }
      }
      this.quotaLogBusy = false
    }
  }

  private consumeQuotaLogChunk(chunk: string): void {
    const lines = (this.quotaLogPartial + chunk).split('\n')
    this.quotaLogPartial = lines.pop() ?? ''
    if (this.quotaLogPartial.length > 65536) {
      this.quotaLogPartial = this.quotaLogPartial.slice(-65536)
    }
    for (const raw of lines) {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
      if (!line || !isServerQuotaLogLine(line)) continue
      this.enqueueQuotaLimit(parseLogTimestamp(line) ?? Date.now(), parseLogSessionId(line))
    }
  }

  private enqueueQuotaLimit(errorAt: number, nativeSessionId: string): void {
    // Probe runs its own isolated OpenCode processes and classifies each one;
    // its log lines must never be attributed to the main Chat UI sticky proxy.
    if (this.busy.probe || Date.now() < this.quotaSuppressUntil) return
    const key = nativeSessionId || '__global__'
    const now = Date.now()
    const previous = this.lastQuotaErrorBySession.get(key)
    if (previous !== undefined && now - previous < QUOTA_ERROR_DEDUPE_MS) return
    this.lastQuotaErrorBySession.set(key, now)
    if (this.lastQuotaErrorBySession.size > SESSION_MAP_LIMIT) {
      const oldest = this.lastQuotaErrorBySession.keys().next().value
      if (typeof oldest === 'string') this.lastQuotaErrorBySession.delete(oldest)
    }
    this.quotaChain = this.quotaChain
      .then(() => this.handleQuotaLimit(errorAt, nativeSessionId, now))
      .catch((error: unknown) => {
        this.onLog?.(`oc-quota: quota handler failed: ${errorMessage(error)}`)
      })
  }

  private resolveQuotaProxyKey(errorAt: number): string | null {
    const upper = errorAt + 1500
    const lower = errorAt - QUOTA_ATTRIBUTION_WINDOW_MS
    for (let index = this.proxyActivity.length - 1; index >= 0; index--) {
      const entry = this.proxyActivity[index]
      if (entry.at > upper) continue
      if (entry.at < lower) return null
      return entry.proxyKey
    }
    return null
  }

  private async rotateAwayFromSticky(proxyKey: string, reason: string): Promise<string | null> {
    if (this.disposed || this.bridgeProxyKey !== proxyKey || this.rotatingSticky) return null
    this.rotatingSticky = true
    try {
      const { rotatedTo } = await this.rotate()
      this.autoRotateLastReason = `${reason} → ${rotatedTo}`
      this.onLog?.(`oc-quota: ${reason} on ${proxyKey}; rotated to ${rotatedTo}`)
      this.scheduleEmit()
      return rotatedTo
    } catch (error) {
      this.onLog?.(
        `oc-quota: could not rotate away from ${proxyKey} after ${reason}: ${probeError(error)}`
      )
      return null
    } finally {
      this.rotatingSticky = false
    }
  }

  private async handleQuotaLimit(
    errorAt: number,
    nativeSessionId: string,
    receivedAt: number
  ): Promise<void> {
    if (this.disposed) return
    const proxyKey = this.resolveQuotaProxyKey(errorAt)
    if (!proxyKey) {
      this.onLog?.(
        'oc-quota: OpenCode reported a quota limit without recent proxied bridge traffic; no proxy was marked limited'
      )
      return
    }
    const cache = this.refreshSync()
    const now = Date.now()
    if (!cache.proxies.some((proxy) => proxy.key === proxyKey)) return
    const inBurst = receivedAt < this.quotaBurstUntil
    let limitedProxyKey = proxyKey
    let rotatedTo: string | null = null
    if (!inBurst) {
      this.quotaBurstUntil = now + QUOTA_BURST_MS
      this.quotaBurstProxyKey = proxyKey
      const alreadyCooling = isCooling(cache.state.entries[proxyKey], now)
      if (!alreadyCooling) {
        await this.report(proxyKey, 'limited', 'quota: free limit')
      } else if (this.bridgeProxyKey === proxyKey) {
        await this.rotateAwayFromSticky(proxyKey, 'quota limit')
      }
      const current = this.bridgeProxyKey
      if (current && current !== proxyKey) rotatedTo = current
      if (rotatedTo) {
        this.autoRotateLastReason = `quota limit → ${rotatedTo}`
        this.onLog?.(
          `oc-quota: quota limit reached on ${proxyKey}; marked limited and rotated to ${rotatedTo}`
        )
        this.maybeNotify(
          `quota:${proxyKey}`,
          'oc-quota proxy quota limit',
          `${proxyKey} hit its quota limit; marked limited and rotated to ${rotatedTo}.`
        )
      } else {
        this.onLog?.(`oc-quota: quota limit reached on ${proxyKey}; marked limited`)
      }
    } else {
      // Another session's failure from the same burst can be logged after the
      // bridge already rotated; never blame the fresh replacement proxy for it.
      limitedProxyKey = this.quotaBurstProxyKey ?? proxyKey
      const current = this.bridgeProxyKey
      if (current && current !== limitedProxyKey) rotatedTo = current
      this.onLog?.(
        `oc-quota: quota limit also reported on ${proxyKey} during the same burst; keeping ${limitedProxyKey} limited`
      )
    }
    this.scheduleEmit()
    if (this.autoContinueOnQuota) {
      void this.autoContinueAfterQuota({
        nativeSessionId,
        limitedProxyKey
      }).catch((error: unknown) => {
        this.onLog?.(`oc-quota: auto-continue failed: ${probeError(error)}`)
      })
    }
  }

  private rememberOrcaSession(nativeSessionId: string, orcaSessionId: string): void {
    const native = nativeSessionId.trim()
    const orca = orcaSessionId.trim()
    if (!native || !orca) return
    if (this.nativeSessionToOrca.has(native)) this.nativeSessionToOrca.delete(native)
    this.nativeSessionToOrca.set(native, orca)
    while (this.nativeSessionToOrca.size > SESSION_MAP_LIMIT) {
      const oldest = this.nativeSessionToOrca.keys().next().value
      if (typeof oldest !== 'string') break
      this.nativeSessionToOrca.delete(oldest)
    }
  }

  private recordAgentSession(event: { paneKey?: string; sessionId?: string | null }): void {
    const native = String(event.sessionId ?? '').trim()
    const orca = orcaSessionIdFromPaneKey(String(event.paneKey ?? ''))
    if (!native || !orca || native === orca) return
    this.rememberOrcaSession(native, orca)
  }

  private async resolveOrcaSessionId(nativeSessionId: string): Promise<string | null> {
    const native = nativeSessionId.trim()
    if (!native) return null
    const mapped = this.nativeSessionToOrca.get(native)
    if (mapped) return mapped
    if (this.resolveOrcaSessionOption) {
      try {
        const resolved = await this.resolveOrcaSessionOption(native)
        if (typeof resolved === 'string' && resolved.trim()) {
          this.rememberOrcaSession(native, resolved.trim())
          return resolved.trim()
        }
      } catch {
        // fall through to Orca's session DB
      }
    }
    const fromDb = await lookupOrcaSessionByNativeId(this.orcaSessionDbFile, native)
    if (fromDb) this.rememberOrcaSession(native, fromDb)
    return fromDb
  }

  private async autoContinueAfterQuota(input: {
    nativeSessionId: string
    limitedProxyKey: string
  }): Promise<void> {
    if (this.disposed || !this.autoContinueOnQuota) return
    if (!input.nativeSessionId) {
      this.onLog?.('oc-quota: quota limit log had no session id; chat was not auto-continued')
      return
    }
    const currentKey = this.bridgeProxyKey
    if (!currentKey || currentKey === input.limitedProxyKey) {
      this.onLog?.('oc-quota: no replacement proxy is sticky yet; chat was not auto-continued')
      return
    }
    const checkCurrent = (): boolean => {
      if (this.disposed) return false
      const key = this.bridgeProxyKey
      if (!key || key === input.limitedProxyKey) return false
      const view = this.refreshSync()
      if (isCooling(view.state.entries[key], Date.now())) return false
      return Boolean(this.bridge?.getState().listening)
    }
    if (!checkCurrent()) return
    const orcaSessionId = await this.resolveOrcaSessionId(input.nativeSessionId)
    if (this.disposed) return
    if (!orcaSessionId) {
      this.onLog?.(
        `oc-quota: no Orca chat matches OpenCode session ${shortSessionId(input.nativeSessionId)}; chat was not auto-continued`
      )
      return
    }
    if (this.pendingAutoContinue.has(orcaSessionId)) return
    const now = Date.now()
    const attempts = (this.autoContinueAttempts.get(orcaSessionId) ?? []).filter(
      (at) => now - at < QUOTA_CONTINUE_WINDOW_MS
    )
    if (attempts.length >= QUOTA_CONTINUE_MAX_ATTEMPTS) {
      this.autoContinueAttempts.set(orcaSessionId, attempts)
      this.onLog?.(
        `oc-quota: auto-continue limit reached for chat ${orcaSessionId}; not sending another continuation`
      )
      return
    }
    attempts.push(now)
    this.autoContinueAttempts.set(orcaSessionId, attempts)
    if (this.autoContinueAttempts.size > SESSION_MAP_LIMIT) {
      const oldest = this.autoContinueAttempts.keys().next().value
      if (typeof oldest === 'string') this.autoContinueAttempts.delete(oldest)
    }
    this.pendingAutoContinue.add(orcaSessionId)
    try {
      if (this.quotaContinueDelayMs > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, this.quotaContinueDelayMs)
          timer.unref?.()
        })
      }
      if (!checkCurrent()) return
      const targetProxy = this.bridgeProxyKey ?? ''
      try {
        if (this.sendQuotaContinueOption) {
          await this.sendQuotaContinueOption({
            orcaSessionId,
            nativeSessionId: input.nativeSessionId,
            text: QUOTA_CONTINUE_MESSAGE
          })
        } else {
          await sendAgentMessage({ sessionId: orcaSessionId, text: QUOTA_CONTINUE_MESSAGE })
        }
        this.onLog?.(
          `oc-quota: auto-continue sent for chat ${orcaSessionId} via ${targetProxy}`
        )
      } catch (error) {
        this.onLog?.(
          `oc-quota: could not auto-continue chat ${orcaSessionId}: ${probeError(error)}`
        )
      }
    } finally {
      this.pendingAutoContinue.delete(orcaSessionId)
    }
  }

  /** True when a loopback target port belongs to the main or a per-tab bridge. */
  private isBridgePort(port: number): boolean {
    const main = this.bridge?.getState()
    if (main && main.port === port) return true
    for (const entry of this.tabBridges) {
      if (entry.bridge.getState().port === port) return true
    }
    return false
  }

  private handleTunnelEnd(): void {
    this.scheduleEmit()
    // A tunnel closing can be the start of a request gap: check for the
    // pending rotation promptly instead of waiting for the next poll tick.
    if (this.autoRotatePendingReason && !this.autoRotating) {
      if (this.autoRotateTimer) {
        clearTimeout(this.autoRotateTimer)
        this.autoRotateTimer = null
      }
      this.scheduleAutoRotateRetry(10)
    }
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
    const main = this.bridge?.getState() ?? null
    const all: BridgeState[] = main ? [main] : []
    for (const entry of this.tabBridges) all.push(entry.bridge.getState())
    const base = main ? bridgeView(main) : bridgeDefaults(this.bridgePort)
    let active = 0
    let total = 0
    const recent: TunnelView[] = []
    for (const state of all) {
      active += state.activeTunnels
      total += state.totalTunnels
      for (const entry of state.recentTunnels) {
        recent.push({ ...entry, failedProxies: [...entry.failedProxies] })
      }
    }
    recent.sort((left, right) => right.at - left.at)
    const recentTunnels = recent.slice(0, 20)
    const latestProxied = recentTunnels.find((entry) => entry.proxyKey !== null && !entry.direct)
    const lastProxyKey = latestProxied ? latestProxied.proxyKey : base.lastProxyKey
    const lastTarget = latestProxied ? latestProxied.target : base.lastTarget
    const lastAt = latestProxied ? latestProxied.at : base.lastAt
    return {
      ...base,
      activeTunnels: active,
      totalTunnels: total,
      lastProxyKey,
      lastTarget,
      lastAt,
      recentTunnels
    }
  }

  configure(options: {
    configDir?: string
    opencodePath?: string
    whenNoProxy?: WhenNoProxy
    probeCount?: number
    bridgePort?: number
    bypassHosts?: string
    autoRotate?: AutoRotateMode
    autoRotateMinutes?: number
    autoScanMinutes?: number
    notifyOnFailover?: boolean
    useEnvironment?: boolean
    autoContinueOnQuota?: boolean
  }): PoolSnapshot {
    const nextDir =
      options.configDir === undefined ? this.configDirInput : String(options.configDir).trim()
    const dirChanged = nextDir !== this.configDirInput
    this.configDirInput = nextDir
    if (options.opencodePath !== undefined) this.opencodePath = String(options.opencodePath).trim()
    if (options.whenNoProxy !== undefined) {
      this.whenNoProxy = options.whenNoProxy === 'direct' ? 'direct' : 'block'
    }
    if (options.probeCount !== undefined) this.probeCount = this.normalizeCount(options.probeCount)
    if (options.useEnvironment !== undefined) {
      const useEnvironment = options.useEnvironment !== false
      if (useEnvironment !== this.environmentView.useEnvironment) {
        this.environmentView = {
          useEnvironment,
          status: useEnvironment ? 'applying' : 'disabled',
          agents: [],
          error: null,
          updatedAt: null
        }
      }
    }
    if (options.bypassHosts !== undefined) {
      this.bypassHosts = String(options.bypassHosts ?? '')
      this.bypassPatterns = parseBypassPatterns(this.bypassHosts)
      this.bypassMatcher = createBypassMatcher(this.bypassPatterns)
    }
    if (options.autoRotate !== undefined) {
      const mode = normalizeAutoRotate(options.autoRotate)
      if (mode !== this.autoRotateMode) {
        this.autoRotateMode = mode
        if (this.autoTurnTimer) {
          clearTimeout(this.autoTurnTimer)
          this.autoTurnTimer = null
        }
        this.restartAutoRotateTimer()
      }
    }
    if (options.autoRotateMinutes !== undefined) {
      const minutes = normalizeAutoRotateMinutes(options.autoRotateMinutes)
      if (minutes !== this.autoRotateMinutes) {
        this.autoRotateMinutes = minutes
        // Interval minutes do not affect a pending per-turn rotation.
        if (this.autoRotateMode === 'interval') this.restartAutoRotateTimer()
      }
    }
    if (options.autoScanMinutes !== undefined) {
      const minutes = normalizeAutoScanMinutes(options.autoScanMinutes)
      if (minutes !== this.autoScanMinutes) {
        this.autoScanMinutes = minutes
        this.restartHealthTimer()
      }
    }
    if (options.notifyOnFailover !== undefined) {
      this.notifyOnFailover = options.notifyOnFailover !== false
    }
    if (options.autoContinueOnQuota !== undefined) {
      this.autoContinueOnQuota = options.autoContinueOnQuota !== false
    }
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
      this.tabCursorValue = null
      this.closeTabBridges()
      this.ensureWatchers(true)
    }
    this.refreshSync()
    return this.snapshot()
  }

  private fileStamp(files: string[]): string {
    return files
      .map((file) => {
        try {
          const stat = fs.statSync(file)
          return `${file}:${stat.mtimeMs}:${stat.size}`
        } catch {
          return `${file}:missing`
        }
      })
      .join('|')
  }

  private refreshSync(force = false): PoolCache {
    const config = loadConfig(this.configDirInput)
    const stamp = this.fileStamp([
      config.configPath,
      config.proxyFile,
      config.stateFile,
      disabledProxyFile(config)
    ])
    // Snapshots are emitted on bridge activity too. Only re-read the big proxy
    // and state files when one of them actually changed since the last read.
    if (!force && this.cache && stamp === this.cacheStamp) return this.cache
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
    this.cacheStamp = stamp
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
    const start = ((Math.trunc(this.cursorValue ?? 0) % count) + count) % count
    if (this.bridgeProxyKey) {
      const sticky = cache.proxies.find((entry) => entry.key === this.bridgeProxyKey)
      if (sticky && !isCooling(cache.state.entries[sticky.key], now)) {
        if (!exclude?.has(sticky.key)) return { proxy: sticky, error: null }
        // The sticky proxy is still healthy; it only failed this one target.
        // Use a temporary fallback for this connection without moving the pin.
        for (let offset = 0; offset < count; offset++) {
          const index = (start + offset) % count
          const proxy = cache.proxies[index]
          if (exclude?.has(proxy.key)) continue
          if (isCooling(cache.state.entries[proxy.key], now)) continue
          return { proxy, error: null }
        }
        return { proxy: null, error: 'no proxy ready (all cooling)' }
      }
    }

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

  private autoRotateView(): AutoRotateView {
    return {
      mode: this.autoRotateMode,
      intervalMinutes: this.autoRotateMinutes,
      lastAt: this.autoRotateLastAt,
      nextAt: this.autoRotateNextAt,
      lastReason: this.autoRotateLastReason
    }
  }

  private healthCheckView(): HealthCheckView {
    return { minutes: this.autoScanMinutes, nextAt: this.healthNextAt }
  }

  private disabledEntries(cache: PoolCache): ProxyEntry[] {
    const activeKeys = new Set(cache.proxies.map((proxy) => proxy.key))
    return readProxyEntries(disabledProxyFile(cache.config)).filter((proxy) => !activeKeys.has(proxy.key))
  }

  private proxyView(
    proxy: ProxyEntry,
    disabled: boolean,
    state: OcpState,
    now: number
  ): ProxyView {
    if (disabled) {
      return {
        key: proxy.key,
        status: 'disabled',
        cooling: false,
        until: null,
        cooldownMs: null,
        note: '',
        disabled: true
      }
    }
    const entry = state.entries[proxy.key]
    const cooling = isCooling(entry, now)
    const until = cooling ? Number(entry?.until) : null
    return {
      key: proxy.key,
      status: entry?.status ?? 'new',
      cooling,
      until,
      cooldownMs: until !== null ? Math.max(0, until - now) : null,
      note: entry?.note ?? '',
      disabled: false
    }
  }

  private selectProxyViews(
    cache: PoolCache,
    disabled: ProxyEntry[],
    queryLower: string,
    limit: number,
    now: number
  ): { items: ProxyView[]; matched: number } {
    const items: ProxyView[] = []
    let matched = 0
    const consider = (proxy: ProxyEntry, isDisabled: boolean): void => {
      if (queryLower && !proxy.key.toLowerCase().includes(queryLower)) return
      matched++
      if (items.length < limit) {
        items.push(this.proxyView(proxy, isDisabled, cache.state, now))
      }
    }
    for (const proxy of cache.proxies) consider(proxy, false)
    for (const proxy of disabled) consider(proxy, true)
    return { items, matched }
  }

  /** Searches all active/disabled proxy keys without sending the whole list to the panel. */
  searchProxies(input: { query?: unknown; limit?: unknown } = {}): ProxySearchAnswer {
    const rawQuery = typeof input.query === 'string' ? input.query : ''
    const query = rawQuery.trim()
    const rawLimit = Number(input.limit)
    const limit =
      Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.min(PROXY_SEARCH_MAX_LIMIT, Math.max(1, Math.trunc(rawLimit)))
        : PROXY_SEARCH_DEFAULT_LIMIT
    const cache = this.refreshSync()
    const disabled = this.disabledEntries(cache)
    const selected = this.selectProxyViews(
      cache,
      disabled,
      query.toLowerCase(),
      limit,
      Date.now()
    )
    return { query, items: selected.items, matched: selected.matched }
  }

  snapshot(): PoolSnapshot {
    const cache = this.refreshSync()
    const now = Date.now()
    const summary = poolSummary(cache.state, cache.proxies, now)
    const disabled = this.disabledEntries(cache)
    const selected = this.selectProxyViews(cache, disabled, '', SNAPSHOT_PROXY_LIMIT, now)
    const proxiesTotal = cache.proxies.length + disabled.length

    return {
      configDir: cache.config.configDir,
      configFound: cache.configFound,
      proxyFile: cache.config.proxyFile,
      stateFile: cache.config.stateFile,
      error: cache.error,
      whenNoProxy: this.whenNoProxy,
      pool: summary,
      nextProxyKey: this.peekNextKey(cache, now),
      proxies: selected.items,
      proxiesTotal,
      proxiesHidden: Math.max(0, proxiesTotal - selected.items.length),
      disabledCount: disabled.length,
      assignments: this.assignments.map((entry) => ({ ...entry })),
      busy: { ...this.busy },
      lastJob: this.lastJob ? { ...this.lastJob } : null,
      bridge: this.bridgeState(),
      bypassHosts: [...this.bypassPatterns],
      exitCheck: { ...this.exitCheckState },
      autoRotate: this.autoRotateView(),
      healthCheck: this.healthCheckView(),
      environment: { ...this.environmentView, agents: [...this.environmentView.agents] }
    }
  }

  /** Replaces the Environment line setup state produced by the worker's sync. */
  setEnvironment(view: EnvironmentView): void {
    this.environmentView = { ...view, agents: [...view.agents] }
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
    this.tabCursorValue = null
    this.refreshSync(true)
    this.ensureWatchers(true)
    return this.snapshot()
  }

  /**
   * Point the bridge (and the next launch) at the next ready proxy, persist
   * the cursor and drop live tunnels so existing chats reconnect through it.
   */
  async rotate(
    options: { automatic?: boolean } = {}
  ): Promise<{ rotatedTo: string; snapshot: PoolSnapshot }> {
    const cache = this.refreshSync()
    const count = cache.proxies.length
    if (!count) throw new Error(cache.error ?? 'proxy list is empty')

    const now = Date.now()
    const start = ((Math.trunc(this.cursorValue ?? 0) % count) + count) % count

    // The proxy currently pointed at (sticky for the bridge, or the next
    // launch's proxy), then the next ready proxy after it. Keep the reference
    // index even when the current sticky proxy is already cooling (for example
    // right after quota detection marked it limited), so the immediate next
    // ready proxy is selected instead of skipping it.
    let referenceIndex = start
    if (this.bridgeProxyKey) {
      const stickyIndex = cache.proxies.findIndex((proxy) => proxy.key === this.bridgeProxyKey)
      if (stickyIndex >= 0) referenceIndex = stickyIndex
    }

    for (let offset = 1; offset <= count; offset++) {
      const index = (referenceIndex + offset) % count
      const proxy = cache.proxies[index]
      if (isCooling(cache.state.entries[proxy.key], now)) continue
      if (!options.automatic) this.cancelPendingAutoRotateForExternalRotation()
      this.cursorValue = index
      this.bridgeProxyKey = proxy.key
      // Switch the sticky proxy synchronously before any await so a request
      // arriving during cursor persistence already picks the new proxy.
      this.hadBridgeTraffic = false
      this.autoRotateLastReason = `manual rotate → ${proxy.key}`
      // Close proxied tunnels not using the new sticky proxy, including any
      // leftovers from an older/fallback proxy; bypass/direct and tunnels
      // already on the new proxy stay alive. Automatic rotation waits for a
      // request gap first; manual/quota rotations reconnect promptly.
      this.bridge?.closeTunnelsExceptProxy(proxy.key)
      await this.persistCursor()
      this.refreshSync()
      return { rotatedTo: proxy.key, snapshot: this.snapshot() }
    }
    throw new Error('no proxy ready to rotate to (all cooling)')
  }

  // ---- Auto-rotate -------------------------------------------------------

  /**
   * Called by the worker when Orca reports an agent turn reached `done`.
   * Only structured Chat UI sessions and terminals launched through our hook
   * (recorded assignments) count as turns, so unrelated agents do not rotate
   * the Chat UI bridge.
   */
  handleAgentStatus(event: {
    state?: string
    paneKey?: string
    sessionId?: string | null
    terminalId?: string
  }): void {
    if (this.disposed) return
    this.recordAgentSession(event)
    const paneKey = event.paneKey ?? ''
    const isChat = paneKey.startsWith('structured-agent-session-')
    if (this.autoRotateMode !== 'turn' || event.state !== 'done') return
    const isTrackedTerminal = Boolean(
      event.terminalId &&
        this.assignments.some(
          (assignment) =>
            assignment.terminalId === event.terminalId &&
            (assignment.agent === 'opencode' || assignment.agent === 'opencode2')
        )
    )
    if (!isChat && !isTrackedTerminal) return
    if (this.autoTurnTimer) return
    this.autoTurnTimer = setTimeout(() => {
      this.autoTurnTimer = null
      if (this.disposed) return
      if (this.autoRotating) {
        this.autoRotatePendingReason = 'turn end'
        this.scheduleAutoRotateRetry()
        return
      }
      void this.runAutoRotate('turn end')
    }, AUTO_TURN_GRACE_MS)
    this.autoTurnTimer.unref?.()
  }

  private restartAutoRotateTimer(): void {
    if (this.autoRotateTimer) {
      clearTimeout(this.autoRotateTimer)
      this.autoRotateTimer = null
    }
    this.autoRotatePendingReason = null
    this.autoRotateNextAt = null
    if (this.disposed || this.autoRotateMode !== 'interval') return
    this.scheduleAutoRotateTick()
  }

  private autoRotateIntervalMs(): number {
    if (this.autoRotateIntervalMsOverride !== null) return this.autoRotateIntervalMsOverride
    return Math.max(1, this.autoRotateMinutes) * 60000
  }

  private scheduleAutoRotateTick(): void {
    if (this.disposed || this.autoRotateMode !== 'interval' || this.autoRotateTimer) return
    const ms = this.autoRotateIntervalMs()
    this.autoRotateNextAt = Date.now() + ms
    this.autoRotateTimer = setTimeout(() => {
      this.autoRotateTimer = null
      this.autoRotateNextAt = null
      if (this.disposed) return
      if (this.autoRotating) {
        this.autoRotatePendingReason = 'interval'
        this.scheduleAutoRotateRetry()
        return
      }
      void this.runAutoRotate('interval')
    }, ms)
    this.autoRotateTimer.unref?.()
  }

  private scheduleAutoRotateRetry(delayMs = this.autoRotateIdlePollMs): void {
    if (this.disposed || this.autoRotateTimer) return
    const pending = this.autoRotatePendingReason
    if (!pending) return
    if (this.autoRotateMode === 'off') return
    if (pending === 'turn end' && this.autoRotateMode !== 'turn') return
    if (pending === 'interval' && this.autoRotateMode !== 'interval') return
    const wait = Number.isFinite(delayMs)
      ? Math.max(5, Math.trunc(delayMs))
      : this.autoRotateIdlePollMs
    this.autoRotateNextAt = null
    this.autoRotateTimer = setTimeout(() => {
      this.autoRotateTimer = null
      if (this.disposed) return
      if (this.autoRotating) {
        this.scheduleAutoRotateRetry()
        return
      }
      if (this.autoRotatePendingReason !== pending) return
      if (this.autoRotateMode === 'off') return
      void this.runAutoRotate(pending)
    }, wait)
    this.autoRotateTimer.unref?.()
  }

  private cancelPendingAutoRotateForExternalRotation(): void {
    if (this.autoTurnTimer) {
      clearTimeout(this.autoTurnTimer)
      this.autoTurnTimer = null
    }
    if (this.autoRotatePendingReason === null) return
    this.autoRotatePendingReason = null
    if (this.autoRotateTimer) {
      clearTimeout(this.autoRotateTimer)
      this.autoRotateTimer = null
    }
    if (!this.disposed && this.autoRotateMode === 'interval') this.scheduleAutoRotateTick()
  }

  private hasBusyOpenCodeTraffic(): boolean {
    const bridge = this.bridge
    if (!bridge) return false
    return bridge.hasBusyProxiedTunnels(
      this.autoRotateGapMs,
      AUTO_ROTATE_PENDING_MS,
      Date.now()
    )
  }

  private autoRotateRetryDelay(): number {
    const bridge = this.bridge
    if (!bridge) return this.autoRotateIdlePollMs
    const quietIn = bridge.nextProxiedQuietIn(this.autoRotateGapMs, Date.now())
    return quietIn === null ? this.autoRotateIdlePollMs : quietIn
  }

  private scheduleNextIntervalAfterAttempt(): void {
    if (this.disposed || this.autoRotateMode !== 'interval') return
    if (this.autoRotateTimer) return
    this.scheduleAutoRotateTick()
  }

  private async runAutoRotate(reason: 'turn end' | 'interval'): Promise<void> {
    if (this.disposed || this.autoRotating) return
    if (reason === 'turn end' && this.autoRotateMode !== 'turn') return
    if (reason === 'interval' && this.autoRotateMode !== 'interval') return
    if (!this.hadBridgeTraffic) {
      this.autoRotatePendingReason = null
      this.autoRotateLastReason = `${reason}: no proxied traffic since last rotation`
      this.scheduleEmit()
      if (reason === 'interval') this.scheduleNextIntervalAfterAttempt()
      return
    }
    if (this.hasBusyOpenCodeTraffic()) {
      const firstWait = this.autoRotatePendingReason !== reason
      this.autoRotatePendingReason = reason
      this.autoRotateNextAt = null
      this.autoRotateLastReason = `${reason}: waiting for a gap in OpenCode requests`
      if (firstWait) {
        this.onLog?.('oc-quota: auto-rotate waiting for a gap in OpenCode requests')
        this.scheduleEmit()
      }
      this.scheduleAutoRotateRetry(this.autoRotateRetryDelay())
      return
    }
    const cache = this.refreshSync()
    const now = Date.now()
    const ready = cache.proxies.filter(
      (proxy) => !isCooling(cache.state.entries[proxy.key], now)
    )
    if (ready.length < 2) {
      this.autoRotatePendingReason = null
      this.autoRotateLastReason = `${reason}: needs at least two ready proxies`
      this.scheduleEmit()
      if (reason === 'interval') this.scheduleNextIntervalAfterAttempt()
      return
    }
    this.autoRotatePendingReason = null
    if (this.autoRotateTimer) {
      clearTimeout(this.autoRotateTimer)
      this.autoRotateTimer = null
    }
    this.autoRotating = true
    try {
      const before = this.peekNextKey(cache, now)
      const { rotatedTo } = await this.rotate({ automatic: true })
      if (rotatedTo === before) {
        this.autoRotateLastReason = `${reason}: next proxy unchanged`
        this.scheduleEmit()
      } else {
        this.autoRotateLastAt = Date.now()
        this.autoRotateLastReason = `${reason} → ${rotatedTo}`
        this.onLog?.(`oc-quota: auto-rotated proxy (${reason}) to ${rotatedTo}`)
        this.emitChange()
      }
    } catch (error) {
      this.autoRotateLastReason = `${reason}: ${probeError(error)}`
      this.onLog?.(`oc-quota: auto-rotate failed: ${probeError(error)}`)
      this.scheduleEmit()
    } finally {
      this.autoRotating = false
      if (reason === 'interval') this.scheduleNextIntervalAfterAttempt()
    }
  }

  // ---- Background TCP scan ------------------------------------------------

  private restartHealthTimer(): void {
    if (this.healthTimer) {
      clearTimeout(this.healthTimer)
      this.healthTimer = null
    }
    this.healthNextAt = null
    if (this.disposed || this.autoScanMinutes <= 0) return
    this.scheduleHealthTick()
  }

  private scheduleHealthTick(): void {
    if (this.disposed || this.autoScanMinutes <= 0) return
    const ms = this.autoScanMinutes * 60000
    this.healthNextAt = Date.now() + ms
    this.healthTimer = setTimeout(() => {
      this.healthTimer = null
      this.healthNextAt = null
      if (this.disposed) return
      if (!this.busy.probe && !this.busy.scan) {
        const snap = this.startScan()
        if (snap.busy.scan) this.emitChange()
      }
      if (!this.disposed && this.autoScanMinutes > 0) this.scheduleHealthTick()
    }, ms)
    this.healthTimer.unref?.()
  }

  // ---- Proxy list edits ---------------------------------------------------

  addProxies(text: string): { snapshot: PoolSnapshot; result: AddProxiesAnswer } {
    const config = loadConfig(this.configDirInput)
    const result = addProxyLines(config, text)
    if (result.added.length > 0) {
      this.refreshSync()
      this.ensureWatchers(true)
      this.onLog?.(
        `oc-quota: added ${result.added.length} prox${result.added.length === 1 ? 'y' : 'ies'} from the panel`
      )
      this.emitChange()
    }
    return { snapshot: this.snapshot(), result }
  }

  removeProxyByKey(key: string): PoolSnapshot {
    const config = loadConfig(this.configDirInput)
    const exists =
      readProxyEntries(config.proxyFile).some((proxy) => proxy.key === key) ||
      readProxyEntries(disabledProxyFile(config)).some((proxy) => proxy.key === key)
    if (!exists) throw new Error(`proxy not found: ${key}`)
    removeProxy(config, key)
    this.afterProxyMutation(`removed ${key}`)
    return this.snapshot()
  }

  setProxyEnabled(key: string, enabled: boolean): PoolSnapshot {
    const config = loadConfig(this.configDirInput)
    if (!setProxyDisabled(config, key, !enabled)) {
      throw new Error(enabled ? `disabled proxy not found: ${key}` : `active proxy not found: ${key}`)
    }
    this.afterProxyMutation(`${enabled ? 'enabled' : 'disabled'} ${key}`)
    return this.snapshot()
  }

  private afterProxyMutation(message: string): void {
    this.refreshSync()
    this.ensureWatchers(true)
    this.onLog?.(`oc-quota: ${message}`)
    this.emitChange()
  }

  // ---- File watcher -------------------------------------------------------

  private ensureWatchers(force = false): void {
    if (this.disposed) return
    const config = loadConfig(this.configDirInput)
    const files = [config.proxyFile, config.configPath, disabledProxyFile(config)]
    const dirs: string[] = []
    for (const file of files) {
      const dir = path.dirname(file)
      if (!dirs.includes(dir)) dirs.push(dir)
    }
    const key = dirs.join('|')
    if (!force && key === this.watchedDirsKey) return
    this.closeWatchers()
    const names = new Set(files.map((file) => path.basename(file).toLowerCase()))
    for (const dir of dirs) {
      if (!fs.existsSync(dir)) continue
      try {
        const watcher = fs.watch(dir, { persistent: false }, (_event, filename) => {
          if (this.disposed) return
          if (filename) {
            const name = String(filename).toLowerCase()
            if (!names.has(name)) return
          }
          this.queueWatchReload()
        })
        watcher.on('error', () => undefined)
        watcher.unref?.()
        this.watchers.push(watcher)
      } catch {
        // Directory vanished or is unwatchable; panel Reload still works.
      }
    }
    this.watchedDirsKey = key
  }

  private closeWatchers(): void {
    for (const watcher of this.watchers) {
      try {
        watcher.close()
      } catch {
        // Already closed.
      }
    }
    this.watchers = []
    this.watchedDirsKey = ''
  }

  private queueWatchReload(): void {
    if (this.watchTimer) clearTimeout(this.watchTimer)
    this.watchTimer = setTimeout(() => {
      this.watchTimer = null
      if (this.disposed) return
      this.refreshSync()
      this.onLog?.('oc-quota: proxy files changed on disk; reloaded')
      this.scheduleEmit()
    }, 150)
    this.watchTimer.unref?.()
  }

  // ---- Exit IP check ------------------------------------------------------

  checkExit(): Promise<PoolSnapshot> {
    if (this.exitCheckInFlight) return this.exitCheckInFlight
    const bridge = this.bridgeState()
    if (!bridge.listening) {
      const reason = bridge.error ?? 'not listening'
      this.exitCheckState = {
        status: 'error',
        ip: null,
        proxyKey: null,
        latencyMs: null,
        at: Date.now(),
        error: `local bridge is unavailable (${reason})`
      }
      this.emitChange()
      return Promise.resolve(this.snapshot())
    }
    const startedAt = Date.now()
    const target = this.exitCheckTarget
    this.exitCheckState = {
      status: 'checking',
      ip: null,
      proxyKey: null,
      latencyMs: null,
      at: null,
      error: null
    }
    this.emitChange()
    const task = (async (): Promise<PoolSnapshot> => {
      try {
        const result = await checkExitThroughBridge(bridge.url, target, 12000)
        const wanted = targetText(target.host, target.port)
        const match = this.bridgeState().recentTunnels.find(
          (entry) => entry.target === wanted && entry.at >= startedAt
        )
        const proxyKey = match && !match.bypass && !match.direct ? match.proxyKey : null
        this.exitCheckState = {
          status: 'ok',
          ip: result.ip,
          proxyKey,
          latencyMs: result.latencyMs,
          at: Date.now(),
          error: null
        }
        this.onLog?.(
          `oc-quota: exit IP ${result.ip}${proxyKey ? ` via ${proxyKey}` : ' (direct)'} in ${result.latencyMs} ms`
        )
      } catch (error) {
        this.exitCheckState = {
          status: 'error',
          ip: null,
          proxyKey: null,
          latencyMs: null,
          at: Date.now(),
          error: probeError(error)
        }
        this.onLog?.(`oc-quota: exit check failed: ${probeError(error)}`)
      } finally {
        this.exitCheckInFlight = null
      }
      this.emitChange()
      return this.snapshot()
    })()
    this.exitCheckInFlight = task
    return task
  }

  // ---- Per-terminal-tab dedicated bridges ---------------------------------

  private closeTabBridges(): void {
    const entries = this.tabBridges
    this.tabBridges = []
    for (const entry of entries) {
      void entry.bridge.stop().catch(() => undefined)
    }
  }

  private pruneTabBridges(): void {
    while (this.tabBridges.length >= MAX_TAB_BRIDGES) {
      const idleIndex = this.tabBridges.findIndex(
        (entry) => entry.bridge.getState().activeTunnels === 0
      )
      if (idleIndex < 0) break
      const [removed] = this.tabBridges.splice(idleIndex, 1)
      void removed.bridge.stop().catch(() => undefined)
    }
  }

  /**
   * Open a private loopback bridge for one terminal launch, pinned to a dedicated
   * ready proxy (round-robin over the pool, preferring a proxy not already pinned
   * to another terminal tab). Chat UI keeps using the main bridge port because
   * Orca stores its environment globally.
   */
  async openTabBridge(label = 'terminal'): Promise<{ url: string; proxyKey: string } | null> {
    if (this.disposed) return null
    const cache = this.refreshSync()
    const count = cache.proxies.length
    if (!count) return null
    const now = Date.now()
    let stickyIndex = -1
    if (this.bridgeProxyKey) {
      stickyIndex = cache.proxies.findIndex((proxy) => proxy.key === this.bridgeProxyKey)
    }
    const base =
      this.tabCursorValue ??
      (stickyIndex >= 0
        ? stickyIndex + 1
        : Math.trunc(this.cursorValue ?? 0))
    const used = new Set(this.tabBridges.map((entry) => entry.pinnedKey))
    let chosen: ProxyEntry | null = null
    let chosenIndex = -1
    let fallback: ProxyEntry | null = null
    let fallbackIndex = -1
    for (let offset = 0; offset < count; offset++) {
      const index = (((base + offset) % count) + count) % count
      const proxy = cache.proxies[index]
      if (isCooling(cache.state.entries[proxy.key], now)) continue
      if (!used.has(proxy.key)) {
        chosen = proxy
        chosenIndex = index
        break
      }
      if (!fallback) {
        fallback = proxy
        fallbackIndex = index
      }
    }
    if (!chosen) {
      chosen = fallback
      chosenIndex = fallbackIndex
    }
    if (!chosen || chosenIndex < 0) return null
    this.tabCursorValue = (chosenIndex + 1) % count
    let pinned = chosen

    const bridge = new PoolBridge({
      port: 0,
      pickProxy: (exclude) => {
        const current = this.refreshSync()
        const total = current.proxies.length
        if (!total) return { proxy: null, error: current.error ?? 'proxy list is empty' }
        const time = Date.now()
        const start = ((Math.trunc(this.tabCursorValue ?? 0) % total) + total) % total
        const found = current.proxies.find((proxy) => proxy.key === pinned.key)
        if (found && !isCooling(current.state.entries[found.key], time)) {
          if (!exclude?.has(found.key)) return { proxy: found, error: null }
          // Temporary fallback for a target-specific failure; keep this tab
          // pinned to its dedicated proxy.
          for (let offset = 0; offset < total; offset++) {
            const index = (start + offset) % total
            const candidate = current.proxies[index]
            if (exclude?.has(candidate.key)) continue
            if (isCooling(current.state.entries[candidate.key], time)) continue
            return { proxy: candidate, error: null }
          }
          return { proxy: null, error: 'no proxy ready (all cooling)' }
        }
        for (let offset = 0; offset < total; offset++) {
          const index = (start + offset) % total
          const candidate = current.proxies[index]
          if (exclude?.has(candidate.key)) continue
          if (isCooling(current.state.entries[candidate.key], time)) continue
          this.tabCursorValue = (index + 1) % total
          pinned = candidate
          return { proxy: candidate, error: null }
        }
        return { proxy: null, error: 'no proxy ready (all cooling)' }
      },
      directWhenEmpty: () => this.whenNoProxy === 'direct',
      shouldBypass: (host) => this.bypassMatcher(host),
      resolveHost: this.resolveHost,
      isBridgePort: (port) => this.isBridgePort(port),
      onProxyFailure: (proxyKey, note, info) => this.handleBridgeFailure(proxyKey, note, info),
      onAllocated: (allocation) => this.handleTabBridgeAllocation(allocation),
      onTunnelEnd: () => this.handleTunnelEnd(),
      onLog: (message) => this.onLog?.(message)
    })
    const state = await bridge.start()
    if (this.disposed || state.error || !state.listening) {
      await bridge.stop().catch(() => undefined)
      return null
    }
    this.pruneTabBridges()
    this.tabBridges.push({
      label,
      bridge,
      url: state.url,
      pinnedKey: pinned.key,
      createdAt: Date.now()
    })
    this.onLog?.(
      `oc-quota: ${label} tab bridge ${state.url} pinned to ${pinned.key}`
    )
    this.scheduleEmit()
    return { url: state.url, proxyKey: pinned.key }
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
    if (status !== 'ok') await this.rotateAwayFromSticky(proxyKey, `marked ${status}`)
    return this.snapshot()
  }

  startScan(): PoolSnapshot {
    if (this.busy.scan || this.busy.probe) return this.snapshot()
    const cache = this.refreshSync()
    const now = Date.now()
    const total = cache.proxies.filter(
      (proxy) => !isLimited(cache.state.entries[proxy.key], now)
    ).length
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
      const now = Date.now()
      // Limited proxies are on a quota cooldown; TCP reachability cannot clear
      // that, so leave them out of the sweep entirely.
      const proxies = cache.proxies.filter(
        (proxy) => !isLimited(cache.state.entries[proxy.key], now)
      )
      if (!proxies.length) {
        this.lastJob = {
          kind: 'scan',
          at: startedAt,
          total: 0,
          done: 0,
          ok: 0,
          limited: 0,
          dead: 0,
          message:
            cache.error ??
            (cache.proxies.length > 0 ? 'no proxies to scan (all limited)' : 'no proxies to scan')
        }
        return
      }

      let done = 0
      let aliveCount = 0
      let deadCount = 0
      // Sweep with bounded concurrency, then give failures a second, gentler
      // pass before marking them dead. Bursting 50 TCP connects at once can
      // transiently refuse healthy proxies and otherwise poisons them for the
      // whole dead cooldown.
      const firstPass = await mapLimit(
        proxies,
        Math.min(30, proxies.length),
        async (proxy) => {
          const alive = await proxyAlive(proxy, 3000)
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
      const finalAlive = new Map(firstPass.map((entry) => [entry.proxy.key, entry.alive]))
      const failedFirst = firstPass.filter((entry) => !entry.alive).map((entry) => entry.proxy)
      if (failedFirst.length > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 300)
          timer.unref?.()
        })
        const retried = await mapLimit(failedFirst, Math.min(10, failedFirst.length), async (proxy) => ({
          proxy,
          alive: await proxyAlive(proxy, 5000)
        }))
        for (const entry of retried) finalAlive.set(entry.proxy.key, entry.alive)
        aliveCount = 0
        deadCount = 0
        for (const proxy of proxies) {
          if (finalAlive.get(proxy.key)) aliveCount++
          else deadCount++
        }
        if (this.lastJob && this.lastJob.kind === 'scan') {
          this.lastJob.ok = aliveCount
          this.lastJob.dead = deadCount
        }
      }
      const results = proxies.map((proxy) => ({
        proxy,
        alive: Boolean(finalAlive.get(proxy.key))
      }))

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
    if (status === 'limited' || status === 'dead') {
      await this.rotateAwayFromSticky(proxy.key, `probe ${status}`)
    }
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
      this.quotaSuppressUntil = Date.now() + 3000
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
    if (this.autoRotateTimer) {
      clearTimeout(this.autoRotateTimer)
      this.autoRotateTimer = null
    }
    if (this.autoTurnTimer) {
      clearTimeout(this.autoTurnTimer)
      this.autoTurnTimer = null
    }
    if (this.healthTimer) {
      clearTimeout(this.healthTimer)
      this.healthTimer = null
    }
    if (this.quotaLogTimer) {
      clearInterval(this.quotaLogTimer)
      this.quotaLogTimer = null
    }
    if (this.watchTimer) {
      clearTimeout(this.watchTimer)
      this.watchTimer = null
    }
    if (this.bridgeRetryTimer) {
      clearTimeout(this.bridgeRetryTimer)
      this.bridgeRetryTimer = null
    }
    this.closeWatchers()
    this.closeTabBridges()
    const bridge = this.bridge
    this.bridge = null
    if (bridge) await bridge.stop().catch(() => undefined)
    await this.bridgeChain.catch(() => undefined)
    killAllProcesses()
  }
}
