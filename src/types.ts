export type WhenNoProxy = 'block' | 'direct'
export type ReportStatus = 'ok' | 'limited' | 'dead'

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
  proxies: ProxyView[]
  assignments: AssignmentView[]
  busy: { probe: boolean; scan: boolean }
  lastJob: JobView | null
  bridge: BridgeView
}
