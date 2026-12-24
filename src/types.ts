export type WhenNoProxy = 'block' | 'direct'
export type ReportStatus = 'ok' | 'limited' | 'dead'
export type AutoRotateMode = 'off' | 'turn' | 'interval'

export type PoolSummary = {
  total: number
  ready: number
  limited: number
  dead: number
  earliestCooldownAt: number | null
}

export type ProxyView = {
  key: string
  status: string
  cooling: boolean
  until: number | null
  cooldownMs: number | null
  note: string
  disabled: boolean
}

export type AssignmentView = {
  terminalId: string | null
  workspaceId: string | null
  workspaceKind: string | null
  agent: string
  proxyKey: string
  at: number
  surface?: 'chat' | 'terminal'
}

export type JobView = {
  kind: 'probe' | 'scan'
  at: number
  total: number
  done: number
  ok: number
  limited: number
  dead: number
  message?: string
}

export type TunnelView = {
  at: number
  proxyKey: string | null
  target: string
  direct: boolean
  bypass: boolean
  attempts: number
  failedOver: boolean
  failedProxies: string[]
  active: boolean
}

export type BridgeView = {
  listening: boolean
  host: string
  port: number
  url: string
  error: string | null
  activeTunnels: number
  totalTunnels: number
  lastProxyKey: string | null
  lastTarget: string | null
  lastAt: number | null
  recentTunnels: TunnelView[]
}

export type ExitCheckView = {
  status: 'idle' | 'checking' | 'ok' | 'error'
  ip: string | null
  proxyKey: string | null
  latencyMs: number | null
  at: number | null
  error: string | null
}

export type AutoRotateView = {
  mode: AutoRotateMode
  intervalMinutes: number
  lastAt: number | null
  nextAt: number | null
  lastReason: string | null
}

export type HealthCheckView = {
  minutes: number
  nextAt: number | null
}

export type EnvironmentStatus = 'applying' | 'applied' | 'disabled' | 'error'

export type EnvironmentView = {
  useEnvironment: boolean
  status: EnvironmentStatus
  agents: string[]
  error: string | null
  updatedAt: number | null
}

export type ProxyListIssue = {
  line: number
  reason: string
}

export type AddProxiesAnswer = {
  added: string[]
  skipped: number
  invalid: ProxyListIssue[]
}

export type ProxySearchAnswer = {
  query: string
  items: ProxyView[]
  matched: number
}

export type PoolSnapshot = {
  configDir: string
  configFound: boolean
  proxyFile: string
  stateFile: string
  error: string | null
  whenNoProxy: WhenNoProxy
  pool: PoolSummary
  nextProxyKey: string | null
  /** A capped slice so very large proxy files cannot stall panel loading. */
  proxies: ProxyView[]
  proxiesTotal: number
  proxiesHidden: number
  disabledCount: number
  assignments: AssignmentView[]
  busy: { probe: boolean; scan: boolean }
  lastJob: JobView | null
  bridge: BridgeView
  bypassHosts: string[]
  exitCheck: ExitCheckView
  autoRotate: AutoRotateView
  healthCheck: HealthCheckView
  environment: EnvironmentView
}
