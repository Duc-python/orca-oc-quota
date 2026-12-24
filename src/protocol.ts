// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
import type { AddProxiesAnswer, PoolSnapshot, ProxySearchAnswer, ReportStatus } from './types'

export type {
  AddProxiesAnswer,
  AssignmentView,
  AutoRotateMode,
  AutoRotateView,
  BridgeView,
  EnvironmentStatus,
  EnvironmentView,
  ExitCheckView,
  HealthCheckView,
  JobView,
  PoolSnapshot,
  PoolSummary,
  ProxyListIssue,
  ProxySearchAnswer,
  ProxyView,
  ReportStatus,
  TunnelView,
  WhenNoProxy
} from './types'

export type LaunchAnswer = {
  sessionId: string
  handle: string
  snapshot: PoolSnapshot
}

export type AddProxiesOutput = AddProxiesAnswer & { snapshot: PoolSnapshot }

declare module 'orca' {
  interface PluginRequests {
    /** Current pool state. Never includes proxy URLs; proxies is a capped slice. */
    'pool.status': { output: PoolSnapshot }
    /** Search all active and disabled proxy keys without sending the whole list. */
    'pool.proxies.search': {
      input: { query?: string; limit?: number }
      output: ProxySearchAnswer
    }
    /** Advance the next-proxy pointer to the next ready proxy and persist the cursor. */
    'pool.rotate': { output: PoolSnapshot }
    /** Read the pool files again from disk. */
    'pool.reload': { output: PoolSnapshot }
    /** Record a verdict for one proxy key. */
    'pool.report': { input: { proxyKey: string; status: ReportStatus; note?: string }; output: PoolSnapshot }
    /** Start probing ready proxies in the background (defaults to the probeCount setting). */
    'pool.probe': { input: { count?: number | 'all' }; output: PoolSnapshot }
    /** Start a TCP reachability scan of every proxy in the background. */
    'pool.scan': { output: PoolSnapshot }
    /** Open OpenCode in Orca Chat UI (structured ACP) in the focused workspace. */
    'pool.launch': { input: { agent?: 'opencode' | 'opencode2' }; output: LaunchAnswer }
    /** Parse pasted proxy lines, append new ones to proxies.txt and report keys (never raw lines). */
    'pool.proxies.add': { input: { text: string }; output: AddProxiesOutput }
    /** Remove a proxy line from the active or disabled proxy file. */
    'pool.proxies.remove': { input: { key: string }; output: PoolSnapshot }
    /** Move an active proxy line to the disabled file (excluded from pool/cursor). */
    'pool.proxies.disable': { input: { key: string }; output: PoolSnapshot }
    /** Move a disabled proxy line back into proxies.txt. */
    'pool.proxies.enable': { input: { key: string }; output: PoolSnapshot }
    /** Check the exit IP by making a request through the live local bridge. */
    'pool.checkExit': { input: Record<string, never>; output: PoolSnapshot }
  }
  interface PluginPanelEvents {
    /** Posted by the worker when the pool snapshot changes. */
    'pool.changed': PoolSnapshot
  }
}
