// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
import type { PoolSnapshot, ReportStatus } from './types'

export type { AssignmentView, BridgeView, JobView, PoolSnapshot, PoolSummary, ProxyView, ReportStatus, WhenNoProxy } from './types'

export type LaunchAnswer = {
  sessionId: string
  handle: string
  snapshot: PoolSnapshot
}

declare module 'orca' {
  interface PluginRequests {
    /** Current pool state. Never includes proxy URLs. */
    'pool.status': { output: PoolSnapshot }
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
  }
  interface PluginPanelEvents {
    /** Posted by the worker when the pool snapshot changes. */
    'pool.changed': PoolSnapshot
  }
}
