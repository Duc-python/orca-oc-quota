// No build step: Orca strips the types and compiles the JSX when the panel loads.
import {
  atom,
  Badge,
  Button,
  Card,
  Heading,
  plugin,
  read,
  Row,
  set,
  Stack,
  Text,
  type PanelContext
} from 'orca'
import type { JobView, PoolSnapshot, ProxyView, ReportStatus } from './types'

/** Last snapshot the worker reported; null until it answers. */
const snapshot = atom<PoolSnapshot | null>(null)
/** Which panel action is waiting for the worker, or null. */
const pending = atom<string | null>(null)
/** A short message for the last action. */
const notice = atom<{ tone: 'neutral' | 'success' | 'warning' | 'danger'; text: string } | null>(null)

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

function proxyDescription(proxy: ProxyView): string {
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

async function doAction(
  label: string,
  action: () => Promise<PoolSnapshot>,
  describe: (snap: PoolSnapshot) => string
): Promise<void> {
  if (read(pending)) return
  set(pending, label)
  set(notice, null)
  try {
    const snap = await action()
    set(snapshot, snap)
    set(notice, { tone: 'neutral', text: describe(snap) })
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

async function launchOpenCode(): Promise<void> {
  if (read(pending)) return
  set(pending, 'launch')
  set(notice, null)
  try {
    const answer = await plugin.request('pool.launch', {})
    set(snapshot, answer.snapshot)
    set(notice, { tone: 'success', text: `Opened OpenCode in terminal ${answer.terminalId}` })
  } catch (error) {
    set(notice, { tone: 'danger', text: errorText(error) })
  } finally {
    set(pending, null)
  }
}

function probe(count?: number | 'all'): void {
  void doAction(
    'probe',
    () => plugin.request('pool.probe', count === undefined ? {} : { count }),
    (snap) =>
      snap.busy.probe
        ? `Probing ${snap.lastJob?.total ?? 0} proxies…`
        : (snap.lastJob?.message ?? 'Probe finished')
  )
}

function scan(): void {
  void doAction('scan', () => plugin.request('pool.scan'), (snap) =>
    snap.busy.scan ? 'Scanning TCP reachability…' : (snap.lastJob?.message ?? 'Scan finished')
  )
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

  const working = busy !== null || snap.busy.probe || snap.busy.scan
  const poolBadgeTone = snap.error || snap.pool.total === 0
    ? 'danger'
    : snap.pool.ready > 0
      ? 'success'
      : 'warning'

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

      <Card title="Next proxy">
        <Stack gap="xs">
          <Text weight="medium">{snap.nextProxyKey ?? 'No ready proxy'}</Text>
          <Row gap="xs" wrap>
            <Button
              icon="refresh"
              disabled={working || snap.pool.ready === 0}
              onPress={rotate}
              tooltip="Advance to the next ready proxy for the next OpenCode launch"
            >
              Rotate proxy
            </Button>
            <Button
              tone="accent"
              icon="play"
              disabled={working}
              onPress={() => void launchOpenCode()}
              tooltip="Open a new OpenCode terminal; the next ready proxy is injected by the launch hook"
            >
              Launch OpenCode through proxy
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
        </Stack>
      </Card>

      <Row gap="xs" wrap>
        <Badge tone="success">{snap.pool.ready} ready</Badge>
        <Badge tone="warning">{snap.pool.limited} limited</Badge>
        <Badge tone="danger">{snap.pool.dead} dead/cooling</Badge>
        <Badge>{snap.pool.total} total</Badge>
      </Row>

      <Row gap="xs" wrap>
        <Button
          size="sm"
          variant="outline"
          icon="gauge"
          disabled={working || snap.busy.probe || snap.busy.scan}
          onPress={() => probe()}
        >
          Probe
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={working || snap.busy.probe || snap.busy.scan}
          onPress={() => probe('all')}
        >
          Probe all
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={working || snap.busy.probe || snap.busy.scan}
          onPress={scan}
        >
          Scan TCP
        </Button>
        <Button size="sm" variant="ghost" disabled={busy !== null} onPress={reload}>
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
        {snap.proxies.length === 0 ? (
          <Text muted size="sm">
            No proxies loaded. Add lines to proxies.txt or set the oc-quota config directory in
            Settings.
          </Text>
        ) : null}
        {snap.proxies.map((proxy) => (
          <Card key={proxy.key} title={proxy.key} description={proxyDescription(proxy)}>
            <Row gap="xs" wrap>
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
            </Row>
          </Card>
        ))}
      </Stack>

      <Stack gap="xs">
        <Heading level={3}>Recent OpenCode launches</Heading>
        {snap.assignments.length === 0 ? (
          <Text muted size="sm">
            No OpenCode launch has used a proxy in this worker session yet.
          </Text>
        ) : null}
        {snap.assignments.map((assignment, index) => (
          <Text key={`${assignment.at}-${index}`} size="xs">
            {`${assignment.proxyKey} → ${assignment.agent}${
              assignment.terminalId ? ` (${assignment.terminalId})` : ''
            }${assignment.workspaceId ? ` · ${assignment.workspaceId}` : ''}`}
          </Text>
        ))}
      </Stack>
    </Stack>
  )
}
