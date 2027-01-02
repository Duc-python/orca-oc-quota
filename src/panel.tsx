// No build step: Orca strips the types and compiles the JSX when the panel loads.
import {
  atom,
  Badge,
  Button,
  Card,
  Code,
  Heading,
  Input,
  plugin,
  read,
  Row,
  set,
  settings,
  Stack,
  Switch,
  Text,
  Textarea,
  type PanelContext
} from 'orca'
import type {
  AutoRotateView,
  EnvironmentView,
  ExitCheckView,
  JobView,
  PoolSnapshot,
  ProxySearchAnswer,
  ProxyView,
  ReportStatus
} from './types'

/** Last snapshot the worker reported; null until it answers. */
const snapshot = atom<PoolSnapshot | null>(null)
/** Which panel action is waiting for the worker, or null. */
const pending = atom<string | null>(null)
/** A short message for the last action. */
const notice = atom<{ tone: 'neutral' | 'success' | 'warning' | 'danger'; text: string } | null>(null)
/** Feedback for the Environment line copy button. */
const copyState = atom<{ tone: 'success' | 'danger'; text: string } | null>(null)
/** Proxy lines typed into the Add proxies box (kept local until sent to the worker). */
const draftProxies = atom('')
/** Which setting is being saved to plugin settings, or null. */
const savingSetting = atom<string | null>(null)
/** Draft text for the timed-rotation interval input (cleared after saving). */
const rotateMinutesDraft = atom<string | null>(null)
/** Server-side search over the full proxy list so huge pools stay out of the panel. */
const proxyFilter = atom('')
const proxySearch = atom<ProxySearchAnswer | null>(null)
const proxySearching = atom(false)
let proxySearchSeq = 0

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0m'
  const minutes = Math.ceil(ms / 60000)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest > 0 ? `${hours}h ${rest}m` : `${hours}h`
}

function clock(at: number | null): string {
  if (at === null) return '—'
  return new Date(at).toLocaleTimeString()
}

function proxyDescription(proxy: ProxyView): string {
  if (proxy.disabled) return 'disabled · excluded from the pool'
  const parts: string[] = []
  if (proxy.cooling && proxy.cooldownMs !== null) {
    parts.push(`${proxy.status} · ${formatDuration(proxy.cooldownMs)} left`)
  } else if (proxy.status === 'ok') {
    parts.push('ok · ready')
  } else {
    parts.push(proxy.status)
  }
  if (proxy.note) parts.push(proxy.note)
  return parts.join(' · ')
}

function jobText(job: JobView): string {
  if (job.message) return job.message
  const label = job.kind === 'probe' ? 'Probe' : 'Scan'
  return `${label} running: ${job.done}/${job.total}`
}

function autoRotateLabel(view: AutoRotateView): string {
  if (view.mode === 'turn') return 'After each turn'
  if (view.mode === 'interval') return `Every ${view.intervalMinutes} min`
  return 'Off'
}

function exitCheckText(check: ExitCheckView): string | null {
  if (check.status === 'checking') return 'Checking exit IP…'
  if (check.status === 'ok' && check.ip) {
    return `Exit IP ${check.ip}${check.proxyKey ? ` via ${check.proxyKey}` : ' (direct)'}${
      check.latencyMs !== null ? ` · ${check.latencyMs} ms` : ''
    }`
  }
  if (check.status === 'error') return `Exit check failed: ${check.error ?? 'unknown error'}`
  return null
}

function environmentStatusText(env: EnvironmentView, bridgeListening: boolean): string {
  if (env.status === 'applied') {
    const agents = env.agents.length > 0 ? env.agents.join(', ') : 'OpenCode'
    return `Environment line auto-applied to Orca: ${agents} — Chat UI uses the bridge.`
  }
  if (env.status === 'applying') {
    return env.useEnvironment && !bridgeListening
      ? 'Waiting for the local bridge before applying the Environment line…'
      : 'Applying Environment line to Orca…'
  }
  if (env.status === 'disabled') {
    return 'Environment line is off — previous Orca values were restored and fresh launches are left untouched.'
  }
  return `Environment line update failed: ${env.error ?? 'unknown error'} — use Copy Environment line to set it manually.`
}

async function saveEnvironmentSetting(useEnvironment: boolean): Promise<void> {
  if (read(savingSetting)) return
  set(savingSetting, 'useEnvironment')
  set(notice, null)
  try {
    await settings.set('useEnvironment', useEnvironment)
    const current = read(snapshot)
    if (current) {
      const env = current.environment
      set(snapshot, {
        ...current,
        environment: {
          ...env,
          useEnvironment,
          status: useEnvironment ? 'applying' : 'disabled',
          agents: [],
          error: null
        }
      })
    }
  } catch (error) {
    set(notice, { tone: 'danger', text: errorText(error) })
  } finally {
    set(savingSetting, null)
  }
}

async function saveAutoRotateTimer(enabled: boolean): Promise<void> {
  if (read(savingSetting)) return
  set(savingSetting, 'autoRotate')
  set(notice, null)
  try {
    await settings.set('autoRotate', enabled ? 'interval' : 'off')
    const current = read(snapshot)
    if (current) {
      set(snapshot, {
        ...current,
        autoRotate: {
          ...current.autoRotate,
          mode: enabled ? 'interval' : 'off',
          nextAt: enabled
            ? Date.now() + current.autoRotate.intervalMinutes * 60000
            : null
        }
      })
    }
  } catch (error) {
    set(notice, { tone: 'danger', text: errorText(error) })
  } finally {
    set(savingSetting, null)
  }
}

async function saveAutoRotateMinutes(rawValue?: string): Promise<void> {
  if (read(savingSetting)) return
  const current = read(snapshot)
  if (!current) return
  const raw = (rawValue ?? read(rotateMinutesDraft) ?? String(current.autoRotate.intervalMinutes)).trim()
  const minutes = Number(raw)
  if (!/^\d+$/.test(raw) || !Number.isInteger(minutes) || minutes < 1 || minutes > 1440) {
    set(notice, { tone: 'warning', text: 'Enter whole minutes between 1 and 1440.' })
    return
  }
  set(savingSetting, 'autoRotateMinutes')
  set(notice, null)
  try {
    await settings.set('autoRotateMinutes', minutes)
    const latest = read(snapshot)
    if (latest) {
      set(snapshot, {
        ...latest,
        autoRotate: {
          ...latest.autoRotate,
          intervalMinutes: minutes,
          nextAt:
            latest.autoRotate.mode === 'interval'
              ? Date.now() + minutes * 60000
              : latest.autoRotate.nextAt
        }
      })
    }
    set(rotateMinutesDraft, null)
  } catch (error) {
    set(notice, { tone: 'danger', text: errorText(error) })
  } finally {
    set(savingSetting, null)
  }
}

async function doAction(
  label: string,
  action: () => Promise<PoolSnapshot>,
  describe: (snap: PoolSnapshot) => string | null
): Promise<void> {
  if (read(pending)) return
  set(pending, label)
  set(notice, null)
  try {
    const snap = await action()
    set(snapshot, snap)
    const text = describe(snap)
    if (text) set(notice, { tone: 'neutral', text })
    refreshActiveProxySearch()
  } catch (error) {
    set(notice, { tone: 'danger', text: errorText(error) })
  } finally {
    set(pending, null)
  }
}

function rotate(): void {
  void doAction('rotate', () => plugin.request('pool.rotate'), (snap) =>
    snap.nextProxyKey ? `Next proxy rotated to ${snap.nextProxyKey}` : 'No ready proxy to rotate to'
  )
}

function checkExit(): void {
  void doAction('exit-check', () => plugin.request('pool.checkExit', {}), () => null)
}

async function copyBridgeEnv(text: string): Promise<void> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
    } else if (typeof document !== 'undefined') {
      const area = document.createElement('textarea')
      area.value = text
      area.setAttribute('readonly', '')
      area.style.position = 'fixed'
      area.style.opacity = '0'
      document.body.appendChild(area)
      area.select()
      const copied = typeof document.execCommand === 'function' ? document.execCommand('copy') : false
      area.remove()
      if (!copied) throw new Error('copy was refused')
    } else {
      throw new Error('clipboard is not available')
    }
    set(copyState, { tone: 'success', text: 'Copied to clipboard.' })
  } catch {
    set(copyState, { tone: 'danger', text: 'Copy failed — select the line and copy it manually.' })
  }
}

async function launchOpenCode(): Promise<void> {
  if (read(pending)) return
  set(pending, 'launch')
  set(notice, null)
  try {
    const answer = await plugin.request('pool.launch', {})
    set(snapshot, answer.snapshot)
    set(notice, { tone: 'success', text: `Opened OpenCode in Orca Chat UI (session ${answer.sessionId})` })
  } catch (error) {
    set(notice, { tone: 'danger', text: errorText(error) })
  } finally {
    set(pending, null)
  }
}

function probe(count?: number | 'all'): void {
  // Progress and results come from snapshot.lastJob / snapshot.busy; no sticky notice.
  void doAction(
    'probe',
    () => plugin.request('pool.probe', count === undefined ? {} : { count }),
    () => null
  )
}

function scan(): void {
  void doAction('scan', () => plugin.request('pool.scan'), () => null)
}

function reload(): void {
  void doAction('reload', () => plugin.request('pool.reload'), (snap) =>
    `Reloaded pool: ${snap.pool.ready}/${snap.pool.total} ready`
  )
}

function report(proxyKey: string, status: ReportStatus): void {
  void doAction(
    `report:${proxyKey}:${status}`,
    () => plugin.request('pool.report', { proxyKey, status }),
    (snap) => `Marked ${proxyKey} as ${status} (${snap.pool.ready}/${snap.pool.total} ready)`
  )
}

async function searchProxies(): Promise<void> {
  const query = read(proxyFilter).trim()
  const seq = ++proxySearchSeq
  if (!query) {
    set(proxySearch, null)
    set(proxySearching, false)
    return
  }
  set(proxySearching, true)
  try {
    const answer = await plugin.request('pool.proxies.search', { query, limit: 50 })
    if (seq !== proxySearchSeq) return
    set(proxySearch, answer)
  } catch (error) {
    if (seq === proxySearchSeq) set(notice, { tone: 'danger', text: errorText(error) })
  } finally {
    if (seq === proxySearchSeq) set(proxySearching, false)
  }
}

function clearProxyFilter(): void {
  proxySearchSeq++
  set(proxyFilter, '')
  set(proxySearch, null)
  set(proxySearching, false)
}

function refreshActiveProxySearch(): void {
  if (read(proxyFilter).trim()) void searchProxies()
}

function updateProxyFilter(value: string): void {
  set(proxyFilter, value)
  if (!value.trim()) {
    proxySearchSeq++
    set(proxySearch, null)
    set(proxySearching, false)
  }
}

async function addProxies(): Promise<void> {
  if (read(pending)) return
  const text = read(draftProxies)
  if (!text.trim()) {
    set(notice, { tone: 'warning', text: 'Paste one or more proxy lines first.' })
    return
  }
  set(pending, 'add proxies')
  set(notice, null)
  try {
    const answer = await plugin.request('pool.proxies.add', { text })
    set(snapshot, answer.snapshot)
    refreshActiveProxySearch()
    if (answer.added.length > 0) set(draftProxies, '')
    const parts: string[] = [
      answer.added.length > 0
        ? `Added ${answer.added.length} prox${answer.added.length === 1 ? 'y' : 'ies'}`
        : 'No proxies added'
    ]
    if (answer.skipped > 0) {
      parts.push(`skipped ${answer.skipped} duplicate${answer.skipped === 1 ? '' : 's'}`)
    }
    if (answer.invalid.length > 0) {
      parts.push(
        `${answer.invalid.length} invalid line${answer.invalid.length === 1 ? '' : 's'} (line ${answer.invalid
          .map((item) => item.line)
          .join(', ')})`
      )
    }
    set(notice, {
      tone: answer.invalid.length > 0 && answer.added.length === 0 ? 'warning' : 'neutral',
      text: parts.join(' · ')
    })
  } catch (error) {
    set(notice, { tone: 'danger', text: errorText(error) })
  } finally {
    set(pending, null)
  }
}

function disableProxy(key: string): void {
  void doAction(
    `disable:${key}`,
    () => plugin.request('pool.proxies.disable', { key }),
    () => `Disabled ${key} — excluded from the pool`
  )
}

function enableProxy(key: string): void {
  void doAction(
    `enable:${key}`,
    () => plugin.request('pool.proxies.enable', { key }),
    () => `Enabled ${key}`
  )
}

function removeProxy(key: string): void {
  void doAction(
    `remove:${key}`,
    () => plugin.request('pool.proxies.remove', { key }),
    () => `Removed ${key}`
  )
}

/** Runs once before the first render; what it pushes to `subscriptions` ends with the panel. */
export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('pool.changed', (payload) => {
      set(snapshot, payload)
    })
  )
  void plugin
    .request('pool.status')
    .then((snap) => set(snapshot, snap))
    .catch((error: unknown) => {
      set(notice, { tone: 'danger', text: errorText(error) })
    })
}

export default function Panel() {
  const snap = read(snapshot)
  const busy = read(pending)
  const message = read(notice)
  const copied = read(copyState)

  if (!snap) {
    return (
      <Stack gap="md">
        <Row justify="between" align="center">
          <Heading>oc-quota Pool</Heading>
          <Badge>Loading</Badge>
        </Row>
        <Text muted size="sm">
          Reading the oc-quota proxy pool…
        </Text>
        {message ? (
          <Text tone={message.tone === 'neutral' ? undefined : message.tone} size="sm">
            {message.text}
          </Text>
        ) : null}
      </Stack>
    )
  }

  const working = busy !== null
  const jobRunning = snap.busy.probe || snap.busy.scan
  const poolBadgeTone = snap.error || snap.pool.total === 0
    ? 'danger'
    : snap.pool.ready > 0
      ? 'success'
      : 'warning'
  const bridgeBadgeTone = snap.bridge.listening ? 'success' : snap.bridge.error ? 'danger' : 'warning'
  // Orca's per-agent Environment field parses space-separated NAME=VALUE entries.
  // OpenCode's ACP process was verified to honor the uppercase trio below.
  const bridgeEnvText = [
    `HTTPS_PROXY=${snap.bridge.url}`,
    `HTTP_PROXY=${snap.bridge.url}`,
    'NO_PROXY=localhost,127.0.0.1,::1,0.0.0.0,.localhost,.local,.lan,.internal,.home.arpa,.localdomain,.test,.example,.invalid'
  ].join(' ')
  const exitLine = exitCheckText(snap.exitCheck)
  const disabledCount = snap.disabledCount
  const saving = read(savingSetting)
  const minutesDraft = read(rotateMinutesDraft)
  const environmentLine = environmentStatusText(snap.environment, snap.bridge.listening)
  const filter = read(proxyFilter)
  const filterQuery = filter.trim()
  const search = read(proxySearch)
  const searching = read(proxySearching)
  const hasFilter = filterQuery.length > 0
  const searchMatchesFilter = Boolean(
    search && search.query.toLowerCase() === filterQuery.toLowerCase()
  )
  const shownProxies = hasFilter && searchMatchesFilter && search ? search.items : snap.proxies
  const showProxyFilter =
    snap.proxiesHidden > 0 || snap.proxiesTotal > snap.proxies.length || hasFilter || search !== null
  let proxyListNote: string | null = null
  if (hasFilter) {
    if (searching) {
      proxyListNote = 'Searching proxies…'
    } else if (search && searchMatchesFilter) {
      proxyListNote =
        search.items.length < search.matched
          ? `Showing first ${search.items.length} of ${search.matched} matches for "${search.query}" — refine the filter to narrow results.`
          : `${search.matched} match${search.matched === 1 ? '' : 'es'} for "${search.query}".`
    } else {
      proxyListNote = 'Press Enter or click Search proxies to filter by proxy key.'
    }
  } else if (snap.proxiesHidden > 0) {
    proxyListNote = `Showing first ${snap.proxies.length} of ${snap.proxiesTotal} proxies (${snap.proxiesHidden} hidden). Search to manage a specific proxy.`
  }

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading>oc-quota Pool</Heading>
        <Badge tone={poolBadgeTone}>
          {`${snap.pool.ready}/${snap.pool.total} ready`}
        </Badge>
      </Row>

      {snap.error ? (
        <Text tone="danger" size="sm">
          {snap.error}
        </Text>
      ) : null}

      <Card>
        <Stack gap="xs">
          <Heading level={3}>Chat UI bridge</Heading>
          <Row gap="xs" align="center" wrap>
            <Badge tone={bridgeBadgeTone}>
              {snap.bridge.listening ? 'Listening' : snap.bridge.error ? 'Error' : 'Starting'}
            </Badge>
            <Text weight="medium">{snap.bridge.url}</Text>
          </Row>
          {snap.bridge.error ? (
            <Text tone="danger" size="sm">
              {snap.bridge.error}
            </Text>
          ) : null}
          <Text muted size="sm">
            {`Turn this on to automatically write the Environment line below into Orca's OpenCode settings and fresh terminal launches. Turn it off to automatically restore the previous Orca Environment line and leave launches untouched. Copy is still available for manual setup.`}
          </Text>
          <Text muted size="xs">
            Settings → Agents → expand the OpenCode row → Environment (replace the field, press Enter):
          </Text>
          <Code block>{bridgeEnvText}</Code>
          <Row gap="xs" align="center" wrap>
            <Button
              size="xs"
              variant="outline"
              icon="copy"
              onPress={() => void copyBridgeEnv(bridgeEnvText)}
            >
              Copy Environment line
            </Button>
            {copied ? (
              <Text size="xs" tone={copied.tone}>
                {copied.text}
              </Text>
            ) : null}
          </Row>
          <Row gap="md" align="center" wrap>
            <Switch
              label="Use Environment line"
              checked={snap.environment.useEnvironment}
              disabled={saving !== null}
              onChange={(checked) => void saveEnvironmentSetting(checked)}
            />
            {saving ? (
              <Text muted size="xs">
                Saving setting…
              </Text>
            ) : null}
          </Row>
          <Text
            size="xs"
            tone={
              snap.environment.status === 'error'
                ? 'danger'
                : snap.environment.status === 'applied'
                  ? 'success'
                  : undefined
            }
          >
            {environmentLine}
          </Text>
          <Text muted size="xs">
            {`Open Chat UI tabs share one sticky proxy until you rotate or it fails; each new terminal tab launched through the hook gets its own bridge and dedicated proxy. Active tunnels: ${snap.bridge.activeTunnels} · total: ${snap.bridge.totalTunnels}${
              snap.bridge.lastProxyKey
                ? ` · last: ${snap.bridge.lastProxyKey} → ${snap.bridge.lastTarget ?? ''}`
                : ''
            }`}
          </Text>
        </Stack>
      </Card>

      <Card title="Next proxy">
        <Stack gap="xs">
          <Text weight="medium">{snap.nextProxyKey ?? 'No ready proxy'}</Text>
          <Row gap="xs" wrap>
            <Button
              icon="refresh"
              disabled={working || snap.pool.ready === 0}
              onPress={rotate}
              tooltip="Advance to the next ready proxy and reset active chat bridge tunnels so the next Chat UI request uses it"
            >
              Rotate proxy
            </Button>
            <Button
              tone="accent"
              icon="play"
              disabled={working}
              onPress={() => void launchOpenCode()}
              tooltip="Open OpenCode in Orca Chat UI (structured chat) in the focused workspace, not a terminal. Chat UI uses the bridge once OpenCode's Environment has the bridge line."
            >
              Launch OpenCode through proxy
            </Button>
            <Button
              variant="outline"
              icon="globe"
              disabled={working || snap.exitCheck.status === 'checking'}
              onPress={checkExit}
              tooltip="Request the exit IP through the live local bridge to confirm which proxy Chat UI traffic is using"
            >
              Check exit IP
            </Button>
          </Row>
          {busy ? (
            <Text muted size="xs">
              Working: {busy}…
            </Text>
          ) : null}
          {message ? (
            <Text tone={message.tone === 'neutral' ? undefined : message.tone} size="sm">
              {message.text}
            </Text>
          ) : null}
          {exitLine ? (
            <Text
              size="sm"
              tone={
                snap.exitCheck.status === 'error'
                  ? 'danger'
                  : snap.exitCheck.status === 'ok'
                    ? 'success'
                    : undefined
              }
            >
              {exitLine}
            </Text>
          ) : null}
          <Text muted size="xs">
            {`Auto-rotate: ${autoRotateLabel(snap.autoRotate)}${
              snap.autoRotate.lastReason ? ` · last: ${snap.autoRotate.lastReason}` : ''
            }${snap.autoRotate.nextAt !== null ? ` · next ${clock(snap.autoRotate.nextAt)}` : ''}`}
          </Text>
          <Row gap="md" align="center" wrap>
            <Switch
              label="Rotate on a timer"
              checked={snap.autoRotate.mode === 'interval'}
              disabled={saving !== null}
              onChange={(checked) => void saveAutoRotateTimer(checked)}
            />
            {snap.autoRotate.mode === 'turn' ? (
              <Text muted size="xs">
                Currently after each turn; turning this on switches to timed rotation.
              </Text>
            ) : null}
          </Row>
          <Row gap="xs" align="center" wrap>
            <Input
              label="Rotate every (minutes)"
              value={minutesDraft ?? String(snap.autoRotate.intervalMinutes)}
              disabled={saving !== null}
              onChange={(value) => set(rotateMinutesDraft, value)}
              onSubmit={(value) => {
                set(rotateMinutesDraft, value)
                void saveAutoRotateMinutes(value)
              }}
            />
            <Button
              size="xs"
              variant="outline"
              disabled={saving !== null}
              onPress={() => void saveAutoRotateMinutes()}
            >
              Save interval
            </Button>
          </Row>
          <Text muted size="xs">
            Timed rotation waits until active OpenCode requests finish before switching proxy, so
            responses are not interrupted.
          </Text>
          <Text muted size="xs">
            {`Direct bypass (no proxy): localhost/LAN${
              snap.bypassHosts.length > 0 ? ` + ${snap.bypassHosts.join(', ')}` : ''
            }`}
          </Text>
          <Text muted size="xs">
            {`Background TCP scan: ${
              snap.healthCheck.minutes > 0
                ? `every ${snap.healthCheck.minutes} min${
                    snap.healthCheck.nextAt !== null ? ` · next ${clock(snap.healthCheck.nextAt)}` : ''
                  }`
                : 'off'
            }`}
          </Text>
        </Stack>
      </Card>

      <Row gap="xs" wrap>
        <Badge tone="success">{snap.pool.ready} ready</Badge>
        <Badge tone="warning">{snap.pool.limited} limited</Badge>
        <Badge tone="danger">{snap.pool.dead} dead/cooling</Badge>
        <Badge>{snap.pool.total} total</Badge>
        {disabledCount > 0 ? <Badge>{disabledCount} disabled</Badge> : null}
      </Row>

      <Row gap="xs" wrap>
        <Button
          size="sm"
          variant="outline"
          icon="gauge"
          disabled={working || jobRunning}
          onPress={() => probe()}
        >
          Probe
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={working || jobRunning}
          onPress={() => probe('all')}
        >
          Probe all
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={working || jobRunning}
          onPress={scan}
        >
          Scan TCP
        </Button>
        <Button size="sm" variant="ghost" disabled={working} onPress={reload}>
          Reload
        </Button>
      </Row>

      {snap.lastJob ? (
        <Text muted size="xs">
          {jobText(snap.lastJob)}
        </Text>
      ) : null}

      <Text muted size="xs">
        Config: {snap.configDir} · when no proxy: {snap.whenNoProxy}
      </Text>

      <Stack gap="xs">
        <Heading level={3}>Proxies</Heading>
        <Card
          title="Add proxies"
          description="Paste one proxy per line (host:port or scheme://username:password@host:port). Credentials stay in proxies.txt."
        >
          <Stack gap="xs">
            <Textarea
              label="Proxy lines"
              value={read(draftProxies)}
              placeholder="host:port or scheme://username:password@host:port"
              rows={3}
              onChange={(value) => set(draftProxies, value)}
              onSubmit={() => void addProxies()}
            />
            <Row gap="xs" align="center" wrap>
              <Button
                size="xs"
                variant="outline"
                icon="add"
                disabled={working}
                onPress={() => void addProxies()}
              >
                Add proxies
              </Button>
              <Text muted size="xs">
                Ctrl+Enter in the box also adds them.
              </Text>
            </Row>
          </Stack>
        </Card>
        {showProxyFilter ? (
          <Card
            title="Find proxies"
            description="Large pools are paged to keep this panel responsive. Search by proxy key to manage any proxy."
          >
            <Stack gap="xs">
              <Input
                label="Filter proxies"
                type="search"
                value={filter}
                placeholder="host:port or part of the key"
                onChange={(value) => updateProxyFilter(value)}
                onSubmit={() => void searchProxies()}
              />
              <Row gap="xs" align="center" wrap>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={working || searching || !hasFilter}
                  onPress={() => void searchProxies()}
                >
                  Search proxies
                </Button>
                {hasFilter || search !== null ? (
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={searching}
                    onPress={clearProxyFilter}
                  >
                    Clear filter
                  </Button>
                ) : null}
                <Text muted size="xs">
                  Keys only — credentials stay in proxies.txt.
                </Text>
              </Row>
            </Stack>
          </Card>
        ) : null}
        {proxyListNote ? (
          <Text muted size="xs">
            {proxyListNote}
          </Text>
        ) : null}
        {snap.proxiesTotal === 0 ? (
          <Text muted size="sm">
            No proxies loaded. Add lines above, edit proxies.txt, or set the oc-quota config directory in
            Settings.
          </Text>
        ) : null}
        {snap.proxiesTotal > 0 &&
        hasFilter &&
        searchMatchesFilter &&
        shownProxies.length === 0 &&
        !searching ? (
          <Text muted size="sm">
            No proxies match this filter.
          </Text>
        ) : null}
        {shownProxies.map((proxy) => (
          <Card key={proxy.key} title={proxy.key} description={proxyDescription(proxy)}>
            <Row gap="xs" wrap>
              {proxy.disabled ? (
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={busy !== null}
                  onPress={() => enableProxy(proxy.key)}
                >
                  Enable
                </Button>
              ) : (
                <>
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={busy !== null}
                    onPress={() => disableProxy(proxy.key)}
                  >
                    Disable
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    tone="warning"
                    disabled={busy !== null}
                    onPress={() => report(proxy.key, 'limited')}
                  >
                    Mark limited
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    tone="danger"
                    disabled={busy !== null}
                    onPress={() => report(proxy.key, 'dead')}
                  >
                    Mark dead
                  </Button>
                  {proxy.status !== 'new' || proxy.cooling ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={busy !== null}
                      onPress={() => report(proxy.key, 'ok')}
                    >
                      Reset
                    </Button>
                  ) : null}
                </>
              )}
              <Button
                size="xs"
                variant="ghost"
                tone="danger"
                disabled={busy !== null}
                onPress={() => removeProxy(proxy.key)}
              >
                Remove
              </Button>
            </Row>
          </Card>
        ))}
      </Stack>

      <Stack gap="xs">
        <Heading level={3}>Recent OpenCode launches</Heading>
        {snap.assignments.length === 0 ? (
          <Text muted size="sm">
            No OpenCode launch has used the bridge in this worker session yet.
          </Text>
        ) : null}
        {snap.assignments.map((assignment, index) => (
          <Text key={`${assignment.at}-${index}`} size="xs">
            {`${assignment.proxyKey} → ${assignment.agent}${
              assignment.terminalId ? ` (${assignment.terminalId})` : ''
            }${assignment.surface === 'chat' ? ' · Chat UI' : ''}${
              assignment.workspaceId ? ` · ${assignment.workspaceId}` : ''
            }`}
          </Text>
        ))}
      </Stack>
    </Stack>
  )
}
