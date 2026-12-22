// Auto-applies / restores the OpenCode proxy Environment line in Orca's agent
// settings (`agentDefaultEnv.opencode` and `agentDefaultEnv.opencode2`).
// Only keys the plugin actually wrote are restored; values the user edits
// outside the plugin are kept. Raw settings never leave this module.
import type { EnvironmentView } from './types'
import type { RuntimeSettingsClient } from './orca-runtime'
import { NO_PROXY as NO_PROXY_VALUE, mergeNoProxy } from './ocp/probe-utils'

export type EnvironmentStorage = {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<void>
}

export type EnvironmentSyncInput = {
  useEnvironment: boolean
  bridgeUrl: string
  bridgeReady: boolean
  bridgeError: string | null
}

export type RestoreAnswer = {
  ok: boolean
  error: string | null
  agents: string[]
  changed: boolean
}

export type OrcaEnvironmentManagerOptions = {
  client: RuntimeSettingsClient
  storage: EnvironmentStorage
  onLog?: (message: string) => void
}

export const MANAGED_AGENTS = ['opencode', 'opencode2'] as const
export { NO_PROXY_VALUE }
const BACKUP_KEY = 'environmentBackup'

type BackupEntry = {
  had: boolean
  original?: string
  applied: string
}

type Backup = {
  version: 1
  entries: Record<string, Record<string, BackupEntry>>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.replace(/\s+/g, ' ').trim().slice(0, 300) || 'unknown error'
}

export function environmentEntries(
  bridgeUrl: string,
  existingNoProxy?: string
): Record<string, string> {
  return {
    HTTPS_PROXY: bridgeUrl,
    HTTP_PROXY: bridgeUrl,
    NO_PROXY: mergeNoProxy(NO_PROXY_VALUE, existingNoProxy)
  }
}

function cloneBackup(value: unknown): Backup {
  const backup: Backup = { version: 1, entries: {} }
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.entries)) return backup
  for (const [agent, rawKeys] of Object.entries(value.entries)) {
    if (!isRecord(rawKeys)) continue
    const keys: Record<string, BackupEntry> = {}
    for (const [key, rawEntry] of Object.entries(rawKeys)) {
      if (!isRecord(rawEntry)) continue
      if (typeof rawEntry.applied !== 'string') continue
      if (typeof rawEntry.had !== 'boolean') continue
      const entry: BackupEntry = {
        had: rawEntry.had,
        applied: rawEntry.applied
      }
      if (typeof rawEntry.original === 'string') entry.original = rawEntry.original
      keys[key] = entry
    }
    if (Object.keys(keys).length > 0) backup.entries[agent] = keys
  }
  return backup
}

function hasBackupEntries(backup: Backup): boolean {
  return Object.values(backup.entries).some((keys) => Object.keys(keys).length > 0)
}

export class OrcaEnvironmentManager {
  private readonly client: RuntimeSettingsClient
  private readonly storage: EnvironmentStorage
  private readonly onLog?: (message: string) => void
  private chain: Promise<unknown> = Promise.resolve()
  private lastLog = ''

  constructor(options: OrcaEnvironmentManagerOptions) {
    this.client = options.client
    this.storage = options.storage
    this.onLog = options.onLog
  }

  private log(message: string): void {
    if (message === this.lastLog) return
    this.lastLog = message
    this.onLog?.(`oc-quota: ${message}`)
  }

  /** Serializes environment synchronizations and returns the view after this input. */
  sync(input: EnvironmentSyncInput): Promise<EnvironmentView> {
    const run = this.chain.then(
      () => this.runSync(input),
      () => this.runSync(input)
    )
    this.chain = run.catch(() => undefined)
    return run
  }

  /** Restores every key the plugin wrote that still holds the plugin's value. */
  restore(reason = 'plugin stopped'): Promise<RestoreAnswer> {
    const run = this.chain.then(
      () => this.restoreInternal(reason),
      () => this.restoreInternal(reason)
    )
    this.chain = run.catch(() => undefined)
    return run
  }

  private view(
    input: EnvironmentSyncInput,
    status: EnvironmentView['status'],
    agents: string[] = [],
    error: string | null = null
  ): EnvironmentView {
    return {
      useEnvironment: input.useEnvironment,
      status,
      agents: [...agents],
      error,
      updatedAt: Date.now()
    }
  }

  private async runSync(input: EnvironmentSyncInput): Promise<EnvironmentView> {
    try {
      if (!input.useEnvironment) {
        const restored = await this.restoreInternal('Use Environment line is off')
        return restored.ok
          ? this.view(input, 'disabled')
          : this.view(input, 'error', restored.agents, `Could not restore Orca Environment: ${restored.error}`)
      }
      if (!input.bridgeReady) {
        if (input.bridgeError) {
          const restored = await this.restoreInternal('the local bridge is unavailable')
          return this.view(
            input,
            'error',
            restored.agents,
            restored.ok
              ? `local bridge is unavailable (${input.bridgeError})`
              : `local bridge is unavailable (${input.bridgeError}); restore failed: ${restored.error}`
          )
        }
        return this.view(input, 'applying')
      }
      return await this.applyBridgeUrl(input)
    } catch (error) {
      const message = errorMessage(error)
      this.log(`Environment auto-setup failed: ${message}`)
      return this.view(input, 'error', [], message)
    }
  }

  private async saveBackup(backup: Backup): Promise<void> {
    if (hasBackupEntries(backup)) {
      await this.storage.set(BACKUP_KEY, backup)
    } else {
      await this.storage.delete(BACKUP_KEY)
    }
  }

  private async applyBridgeUrl(input: EnvironmentSyncInput): Promise<EnvironmentView> {
    const settings = await this.client.get()
    const currentEnvMap: Record<string, unknown> = isRecord(settings.agentDefaultEnv)
      ? { ...settings.agentDefaultEnv }
      : {}
    const backup = cloneBackup(await this.storage.get(BACKUP_KEY))
    let backupChanged = false
    let changed = false
    const activeAgents: string[] = []

    for (const agent of MANAGED_AGENTS) {
      const rawAgentEnv = currentEnvMap[agent]
      const existingAgent = isRecord(rawAgentEnv) ? rawAgentEnv : null
      const agentEnv: Record<string, unknown> = existingAgent ? { ...existingAgent } : {}
      const backupAgent: Record<string, BackupEntry> = backup.entries[agent]
        ? { ...backup.entries[agent] }
        : {}
      let agentChanged = false

      // For NO_PROXY, merge the person's own entries (from before the plugin
      // claimed the key, or edits they made while it was on) with the built-in
      // local ranges instead of replacing them.
      const currentNoProxy =
        typeof agentEnv.NO_PROXY === 'string' ? (agentEnv.NO_PROXY as string) : undefined
      const currentLowerNoProxy =
        typeof agentEnv.no_proxy === 'string' ? (agentEnv.no_proxy as string) : undefined
      const noProxyPrior = backupAgent.NO_PROXY
      const userNoProxy =
        noProxyPrior && currentNoProxy === noProxyPrior.applied
          ? noProxyPrior.had
            ? noProxyPrior.original
            : undefined
          : currentNoProxy
      const desired = environmentEntries(
        input.bridgeUrl,
        mergeNoProxy(userNoProxy, currentLowerNoProxy)
      )

      for (const [key, desiredValue] of Object.entries(desired)) {
        const current = Object.prototype.hasOwnProperty.call(agentEnv, key) && typeof agentEnv[key] === 'string'
          ? (agentEnv[key] as string)
          : undefined
        const prior = backupAgent[key]

        if (current === desiredValue) {
          if (prior) {
            if (prior.applied !== desiredValue) {
              prior.applied = desiredValue
              backupAgent[key] = prior
              backupChanged = true
            }
          } else {
            // The bridge line is already present (for example pasted manually
            // before auto-setup was turned on): claim it so turning the toggle
            // off removes it again.
            backupAgent[key] = { had: false, applied: desiredValue }
            backupChanged = true
          }
          agentEnv[key] = desiredValue
          continue
        }

        if (prior) {
          // If the value no longer equals what the plugin wrote, the person
          // changed it outside the plugin; remember their value before overwriting.
          if (current !== prior.applied) {
            const had = typeof current === 'string'
            if (prior.had !== had || (had && prior.original !== current)) {
              prior.had = had
              if (had) prior.original = current as string
              else delete prior.original
              backupChanged = true
            }
          }
          if (prior.applied !== desiredValue) {
            prior.applied = desiredValue
            backupChanged = true
          }
          backupAgent[key] = prior
        } else {
          const entry: BackupEntry = {
            had: typeof current === 'string',
            applied: desiredValue
          }
          if (typeof current === 'string') entry.original = current
          backupAgent[key] = entry
          backupChanged = true
        }

        agentEnv[key] = desiredValue
        agentChanged = true
        changed = true
      }

      if (Object.keys(backupAgent).length > 0) backup.entries[agent] = backupAgent
      if (agentChanged || existingAgent) currentEnvMap[agent] = agentEnv
      if (Object.entries(desired).every(([key, value]) => agentEnv[key] === value)) {
        activeAgents.push(agent)
      }
    }

    // Persist the backup before changing Orca settings so a crash after the
    // write still leaves enough information to restore the person's values.
    if (changed) {
      if (backupChanged) await this.saveBackup(backup)
      await this.client.update({ agentDefaultEnv: currentEnvMap })
      this.log(
        `auto-applied Environment line to Orca for ${activeAgents.join(', ') || 'OpenCode'} (${input.bridgeUrl})`
      )
      return this.view(input, 'applied', activeAgents)
    }
    if (backupChanged) await this.saveBackup(backup)
    return this.view(input, 'applied', activeAgents)
  }

  private async restoreInternal(reason: string): Promise<RestoreAnswer> {
    try {
      const raw = await this.storage.get(BACKUP_KEY)
      const backup = cloneBackup(raw)
      if (!hasBackupEntries(backup)) {
        if (raw !== null && raw !== undefined) await this.storage.delete(BACKUP_KEY)
        return { ok: true, error: null, agents: [], changed: false }
      }

      const settings = await this.client.get()
      if (!isRecord(settings.agentDefaultEnv)) {
        await this.storage.delete(BACKUP_KEY)
        return { ok: true, error: null, agents: [], changed: false }
      }
      const envMap: Record<string, unknown> = { ...settings.agentDefaultEnv }
      const restoredAgents: string[] = []
      let changed = false

      for (const [agent, keys] of Object.entries(backup.entries)) {
        const rawAgentEnv = envMap[agent]
        if (!isRecord(rawAgentEnv)) continue
        const agentEnv: Record<string, unknown> = { ...rawAgentEnv }
        let agentChanged = false
        for (const [key, entry] of Object.entries(keys)) {
          if (!Object.prototype.hasOwnProperty.call(agentEnv, key)) continue
          if (agentEnv[key] !== entry.applied) continue // Changed by the person since; keep it.
          if (entry.had && typeof entry.original === 'string') {
            if (agentEnv[key] !== entry.original) {
              agentEnv[key] = entry.original
              agentChanged = true
              changed = true
            }
          } else {
            delete agentEnv[key]
            agentChanged = true
            changed = true
          }
        }
        if (agentChanged) {
          const allKeysWereAdded = Object.values(keys).every((entry) => !entry.had)
          if (Object.keys(agentEnv).length === 0 && allKeysWereAdded) {
            delete envMap[agent]
          } else {
            envMap[agent] = agentEnv
          }
          restoredAgents.push(agent)
        }
      }

      if (changed) await this.client.update({ agentDefaultEnv: envMap })
      await this.storage.delete(BACKUP_KEY)
      if (changed) {
        this.log(`restored previous Orca Environment line (${reason})`)
      } else {
        this.log(`cleared Orca Environment backup (${reason}; no plugin-written values remained)`)
      }
      return { ok: true, error: null, agents: restoredAgents, changed }
    } catch (error) {
      const message = errorMessage(error)
      this.log(`could not restore Orca Environment line (${reason}): ${message}`)
      return { ok: false, error: message, agents: [], changed: false }
    }
  }
}
