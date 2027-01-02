# oc-quota Pool for Orca

An Orca plugin that runs **OpenCode in Orca Chat UI (structured ACP)** and **fresh OpenCode
terminal tabs** through the proxy pool of [oc-quota](https://github.com/Duc-python/oc-quota).
Chat UI sessions share one local loopback bridge on `127.0.0.1:43128` and stick to one proxy until
**Rotate proxy**, auto-rotate or failover; each terminal tab launched through the hook gets its own
ephemeral loopback bridge pinned to a dedicated ready proxy. The plugin contributes:

- a `trusted-worker` that reads the oc-quota pool, runs the **Chat UI bridge** (default
  `127.0.0.1:43128`) and starts ephemeral **per-tab bridges** for terminal launches. Bridges
  forward connections through the next ready upstream proxy (HTTP, HTTPS, SOCKS4/4a or SOCKS5/5h,
  with optional credentials);
- an **agent.launch.before** hook that points fresh OpenCode terminal launches at their own tab
  bridge and dedicated proxy instead of a single fixed upstream proxy;
- an **oc-quota Pool** sidebar panel with the bridge status and setup line, a single **Use
  Environment line** toggle (on = automatically apply the line in Orca, off = automatically restore
  the previous line), next-proxy and rotate controls, exit IP check, proxy management (add,
  disable/enable, remove), pool controls, scan/probe progress and per-proxy verdicts;
- a status bar item showing `ocp <ready>/<total>`;
- commands: **oc-quota: Probe proxies**, **oc-quota: Rotate proxy**, **oc-quota: Reload pool** and
  **oc-quota: Check exit IP**;
- optional **auto-rotate** (after each agent turn or every N minutes, toggleable and configurable
  in the panel), which switches at the first short gap in proxied OpenCode requests instead of
  waiting for the whole turn to finish; direct **bypass** for localhost/LAN and telemetry/registry hosts,
  a **background TCP scan**, and desktop **notifications** when the bridge marks a failing proxy
  dead and fails over.

The oc-quota core (proxy parsing, cooldowns, TCP checks, output classification and the OpenCode
probe request) is vendored under `src/ocp/` — no globally installed `ocp` CLI is required.
WARP integration is intentionally not included.

## Requirements

- Orca `>= 1.4.248` (plugin API version 1). Launching Chat UI and auto-continuing a chat after a
  quota rotation both need Orca's CLI (`orca`) reachable from the plugin worker, i.e. Orca's
  `resources/bin` directory on `PATH` (Orca puts it there for plugin workers) or `OCP_ORCA_CLI`
  pointing at `orca` / `orca.exe`.
- For automatic Environment line setup, the local Orca runtime metadata file (for example
  `%APPDATA%\orca\orca-runtime.json` on Windows or
  `~/Library/Application Support/orca/orca-runtime.json` on macOS, or
  `OCP_ORCA_RUNTIME_FILE=<path>`) must be readable by the plugin worker. Without it the
  **Copy Environment line** button still works for manual setup.
- An oc-quota configuration directory at `~/.config/ocp` (or a custom directory set in the
  plugin's **oc-quota config directory** setting) containing `config.json`, `proxies.txt` and
  `state.json` as used by oc-quota. The plugin reads these files directly and shares `state.json`
  with the `ocp` CLI using oc-quota's `.lock` file.
- For **Probe**: an `opencode` binary. It is read from the plugin's **OpenCode binary for probe**
  setting, then oc-quota's `config.json` `opencode` value, then auto-detected from `PATH` and
  common install locations.

## Install

From a Git checkout or GitHub repository:

```sh
orca plugin install Duc-python/orca-oc-quota
```

The manifest asks for `trusted-worker` execution and six capabilities: `settings:own`,
`storage:own` (Environment line backup), `agent:launch`, `agent:read` (to hear
`agent.status.changed` for turn-end auto-rotate), `workspace:read` and `notifications:show`
(failover desktop notifications). Orca prints the approval fingerprint on first install; re-run with
`--approve <fingerprint>` (or approve in the Plugins page) to load it.

For local development:

```sh
orca plugin dev watch .
```

## Chat UI setup (auto-setup toggle or manual)

Orca runs structured **Chat UI** agents over ACP, outside the `agent.launch.before` hook. The
**Chat UI bridge** card has one switch, **Use Environment line**:

- **On (default):** the plugin automatically writes the Environment line
  (`HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY=localhost,127.0.0.1,::1,0.0.0.0,.localhost,.local,.lan,.internal,.home.arpa,.localdomain,.test,.example,.invalid`)
  into Orca's `agentDefaultEnv` for `opencode` and `opencode2` through Orca's local runtime
  settings API, and routes fresh OpenCode terminal launches through a tab bridge. Any custom
  `NO_PROXY` entries already present are merged after the built-in list (and restored when the
  switch is turned off). It updates the line automatically when the **Local bridge port** changes
  and re-applies after a plugin or Orca restart.
- **Off:** the plugin automatically removes the Environment line it wrote (restoring any previous
  values that were there before), leaves fresh OpenCode launches untouched, and does not touch
  Orca settings again while off. Turning it off does not remove keys the person added or edited
  outside the plugin; only the keys the plugin actually wrote are restored.

Before writing, the plugin saves the previous values for those keys in its own plugin storage, so
other agent environments (`goose`, `claude`, etc.) and other keys inside OpenCode's environment
are preserved. If the local bridge fails to start, the plugin restores the previous line and shows
the bridge error in the panel. If Orca's runtime settings API is unreachable, the panel shows the
error and the copy-ready line can still be set manually:

1. Open the **oc-quota Pool** panel and copy the line in the **Chat UI bridge** card. In Orca open
   **Settings → Agents**, expand the **OpenCode** row and paste the line into its **Environment**
   field (space-separated `NAME=VALUE` tokens), then press **Enter** (or leave the field) so Orca
   saves it. The line sets `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY`
   (`localhost,127.0.0.1,::1,0.0.0.0,.localhost,.local,.lan,.internal,.home.arpa,.localdomain,.test,.example,.invalid`)
   for the OpenCode chat process — the trio OpenCode's `acp` server was verified to honor.
   Append any extra local domains of your own to `NO_PROXY` after the built-in entries.
   Re-paste it if you change the **Local bridge port** setting while auto-setup is off.
2. Or set Orca's global **HTTP proxy URL** (`httpProxyUrl`) to the bridge URL shown in the card
   (`http://127.0.0.1:43128` by default).

Orca only reads this setting for chat processes started **after** it is saved: close an already
open chat tab and launch a new chat (or restart the Chat UI session) to pick up the bridge.

HTTPS and `wss://` connections are relayed as opaque `CONNECT` tunnels.

## Panel: oc-quota Pool

Open the **oc-quota Pool** panel from Orca's Plugins page. Every control is in English.

- **Chat UI bridge** shows whether the main loopback bridge is `Listening` (with its URL),
  `Starting` or `Error`, the copy-ready Environment line for OpenCode (with a **Copy Environment
  line** button), the single **Use Environment line** switch with its current status (for example
  `Environment line auto-applied to Orca: opencode, opencode2` or the restore/off state), and live
  counters across the main bridge and all terminal tab bridges: active tunnels, total tunnels and
  the last proxied `proxy → target` pair. It never shows upstream proxy URLs or credentials.
- **Next proxy** shows the sticky proxy the next main-bridge/Chat UI connection will use (and the
  proxy queued for a manual **Launch OpenCode through proxy**), never a URL or credentials. Its
  controls:
  - **Rotate proxy** advances the pointer from the sticky proxy to the next ready (not cooling)
    proxy, persists the cursor to `state.json` under the state lock, and closes proxied
    main-bridge tunnels not using the new proxy so the next Chat UI request reconnects through the new
    proxy. Per-tab terminal bridges keep their dedicated proxies. A single chat session normally
    uses only the sticky proxy for all its connections until rotate, reload, auto-rotate or
    failure.
  - **Rotate on a timer** switches timed auto-rotation on/off (`autoRotate` = `interval` or
    `off`); **Rotate every (minutes)** sets `autoRotateMinutes` (whole minutes, 1–1440) and has a
    **Save interval** button. Timed rotation switches at the first short gap with no active
    proxied OpenCode request rather than waiting for the whole turn to become idle.
  - **Launch OpenCode through proxy** opens OpenCode in **Orca Chat UI (structured chat)** in the
    focused workspace — not a terminal — and brings it to focus. The worker resolves the focused
    workspace with `workspace.readContext` and runs Orca's CLI
    `orca agent launch --agent opencode --worktree id:<workspaceId> --surface chat --focus --json`.
    If Orca reports that it fell back to a terminal (`outcome.kind !== "structured"`), the plugin
    surfaces an error instead of claiming a chat was opened. With `whenNoProxy` set to `block` the
    button first checks that a proxy is ready and the bridge is listening; `direct` lets the chat
    start anyway and the bridge connects directly when nothing is ready.
  - **Check exit IP** asks the worker to open a plain HTTP request through the live main bridge to
    `http://api.ipify.org/` (port 80), so the result reflects the route Chat UI traffic uses. The
    panel then shows `Exit IP <ip> via <proxyKey> · <ms> ms` (or `(direct)` when the bridge went
    direct) or an error. The same action is the command **oc-quota: Check exit IP**.
  - Info lines beneath the buttons show **Auto-rotate** (mode, last reason such as
    `turn end → 203.0.113.10:8080` or why it skipped, and the next interval time), **Direct bypass
    (no proxy)** (always localhost/LAN plus the configured `bypassHosts` patterns) and
    **Background TCP scan** (interval and next run, or `off`).
- Pool badges summarize `ready`, `limited`, `dead/cooling`, `total` and, when present, `disabled`
  proxies.
- **Probe** checks the first `probeCount` ready proxies; **Probe all** checks every ready proxy.
  Each probe runs `opencode run --standalone` through that proxy with an isolated temporary
  `OPENCODE_CONFIG_DIR` / `OPENCODE_DB` and classifies the result (ok, limited / rate limit, auth,
  proxy down, timeout, exit code). Results are written to `state.json` with cooldowns. If a probe
  marks the current sticky proxy `limited` or `dead`, the plugin immediately rotates to the next
  ready proxy and closes live main-bridge tunnels.
- **Scan TCP** tests TCP reachability of every active proxy except proxies on a quota (`limited`)
  cooldown, which are skipped and left untouched. Failed probes are retried once after a short pause
  at lower concurrency with a longer timeout before a proxy is marked dead (`tcp`); TCP reachability
  never clears a quota (`limited`) cooldown.
- **Automatic quota detection during Chat UI traffic** watches the OpenCode server log
  (`~/.local/share/opencode/log/opencode.log`; override with `OCP_OPENCODE_LOG_FILE`) for new
  `role=server` errors such as `AI.Error: Free usage limit reached` or rate-limit errors. The error
  is attributed to the main-bridge proxy that carried recent proxied traffic, marked `limited`
  (`quota: free limit`, long quota cooldown), and if it was the sticky proxy the plugin immediately
  rotates to the next ready proxy and closes live main-bridge tunnels so Chat UI reconnects through
  the new proxy. Errors are deduplicated in 5-second bursts, old lines written before the worker
  started are ignored, and lines emitted while a Probe is running are never attributed to the
  sticky proxy. Only structured Chat UI (`role=server`) traffic is watched; terminal tab proxies
  are still checked with **Probe**.
- **Auto-continue the interrupted chat** (setting `autoContinueOnQuota`, default `true`): after a
  quota rotation, the plugin maps the log's OpenCode `sessionID` to its Orca chat (from
  `agent.status.changed` events, or Orca's local `agent-session-domain.db`;
  `OCP_ORCA_SESSION_DB` overrides the path) and runs `orca agent send <session> "Continue…" --json`
  so the chat resumes through the new proxy without a manual retry. The continuation waits for the
  new bridge proxy to be ready, is capped at 4 attempts per chat in 10 minutes, and is skipped when
  no replacement proxy is sticky or the CLI is unavailable. Another session's error logged during
  the same 5-second burst never blames the fresh replacement proxy. Turn the setting off to rotate
  only and resume chats manually.
- **Reload** re-reads the pool files from disk, discarding cached state.
- **Add proxies** (in the Proxies section) is a multi-line box: paste one proxy per line and press
  **Add proxies** or `Ctrl+Enter`. Valid new lines are appended to `proxies.txt`; lines that match
  a proxy already active or disabled are skipped (reported only as a count); invalid lines are
  reported by line number with a generic reason. The raw lines — which may contain credentials —
  stay in the proxy files and are never returned to the panel or logged. The box clears after at
  least one proxy is added.
- Each **active** proxy card has **Disable** (moves its raw line out of `proxies.txt` into the
  sibling `<proxyFile>.off`, e.g. `proxies.txt.off`, so `oc-quota` and the CLI ignore it),
  **Mark limited** (quota cooldown), **Mark dead** (short cooldown) and **Reset** (clear cooldown /
  mark ok). Marking the current sticky proxy limited or dead also rotates to the next ready proxy
  and closes live main-bridge tunnels. Each card also has **Remove**, which deletes the line from
  the active or disabled file.
  A disabled proxy card shows `disabled · excluded from the pool` with **Enable** (moves the raw
  line back into `proxies.txt`) and **Remove**. Worker logs and snapshots still never include raw
  lines or credentials.
- **Large proxy pools stay responsive**: `pool.status` and `pool.changed` snapshots carry only the
  first 20 proxies plus `proxiesTotal`, `proxiesHidden` and `disabledCount`, so thousands of
  proxies cannot stall the panel or the Orca Plugins page. When proxies are hidden, the Proxies
  section shows **Find proxies**: type a host, port or key fragment and press Enter / **Search
  proxies** to search every active and disabled proxy key in the worker (first 50 matches shown,
  up to 100 per request, keys only — never credentials). **Clear filter** returns to the default
  slice. The count badges still reflect the full pool. The worker caches the parsed pool/state
  files keyed by file mtime and size, so bridge activity snapshots do not repeatedly re-read huge
  proxy lists, and identical status bar updates are skipped.
- The worker watches the config directory for changes to `proxies.txt`, `config.json` and the
  `.off` file and reloads automatically after a short debounce (150 ms), logging `proxy files
  changed on disk; reloaded`. External edits therefore appear in the panel and in the next
  launches without pressing **Reload**; **Reload** still forces an immediate re-read.
- **Recent OpenCode launches** lists the last launch assignments (proxy key, agent, terminal id,
  Chat UI marker, workspace), capped at 20.
- The status bar item shows `ocp <ready>/<total>` with a tone based on pool health; its tooltip
  adds the next proxy, bridge state and auto-rotate mode. Clicking it runs **oc-quota: Probe
  proxies**. The same actions are available from the command palette:

| Command | Action |
| --- | --- |
| `oc-quota: Probe proxies` | Probe ready proxies (starts a background probe) |
| `oc-quota: Rotate proxy` | Advance the main bridge's sticky proxy and reset its live tunnels |
| `oc-quota: Reload pool` | Re-read `proxies.txt`, `state.json` and `config.json` |
| `oc-quota: Check exit IP` | Request the exit IP through the main bridge and report the proxy used |

## Settings

| Key | Type | Default | Meaning |
| --- | --- | --- | --- |
| `configDir` | string | `""` | Folder holding `config.json`, `proxies.txt` and `state.json`. Empty uses `~/.config/ocp`. |
| `opencodePath` | string | `""` | OpenCode executable used by Probe. Empty uses oc-quota's `config.json` `opencode` value or auto-detects. |
| `whenNoProxy` | `block` \| `direct` | `block` | What to do when no proxy is ready (all cooling or empty pool). `block` refuses launches (and bridge connections) without a ready proxy; `direct` lets OpenCode run and has the bridge connect directly without a proxy. |
| `probeCount` | integer 1–1000 | `10` | How many ready proxies Probe checks by default. |
| `bridgePort` | integer 1024–65535 | `43128` | Loopback port of the main Chat UI bridge. Changing it restarts the bridge and automatically updates the Orca Environment line while **Use Environment line** is on. Terminal tab bridges always use ephemeral ports. |
| `bypassHosts` | string | `*.posthog.com,models.dev,registry.npmjs.org,*.sentry.io` | Comma/whitespace-separated host patterns (wildcards `*` and `?` allowed) that the bridge dials directly instead of through the pool. Localhost, single-label names and LAN/private addresses are always direct. Empty disables the extra patterns but never localhost/LAN. |
| `useEnvironment` | boolean | `true` | One switch for the Environment line: when on, automatically apply the bridge Environment line to Orca's `opencode`/`opencode2` settings and fresh terminal launches; when off, automatically restore the previous Orca values and leave launches untouched. |
| `autoRotate` | `off` \| `turn` \| `interval` | `off` | Automatically rotate the main Chat UI bridge: off, after each OpenCode agent turn ends, or every `autoRotateMinutes`. Only rotates after proxied bridge traffic since the last rotation and when at least two proxies are ready. Scheduled rotations wait for a short gap with no active proxied OpenCode request; they do not wait for the whole agent turn to finish. The panel switch **Rotate on a timer** toggles `interval`/`off`. |
| `autoRotateMinutes` | integer 1–1440 | `10` | Timed-rotation interval in minutes used when `autoRotate` is `interval`. After the interval elapses, the rotation happens at the first gap in OpenCode requests, then the next interval is counted from there. Editable in the panel as **Rotate every (minutes)**. |
| `autoScanMinutes` | integer 0–1440 | `15` | Run the background TCP reachability scan on this interval in minutes. `0` turns the scheduled scan off. |
| `notifyOnFailover` | boolean | `true` | Show an Orca desktop notification when the bridge marks a failing proxy dead and fails over. |
| `autoContinueOnQuota` | boolean | `true` | When OpenCode reports a quota/rate limit and the Chat UI proxy rotates, send a continuation message to the interrupted Orca chat so it keeps working without a manual retry. |

## How traffic is routed

### Main bridge (`src/bridge.ts`)

The worker listens on `127.0.0.1:<bridgePort>` and accepts only loopback clients
(`127.0.0.1`, `::1`, `::ffff:127.0.0.1`). It speaks:

- HTTP `CONNECT host:port` (used by HTTPS/WSS-style TLS tunnels — the bytes stay end-to-end
  encrypted between OpenCode and the destination);
- plain HTTP proxying in absolute-form (`GET http://host/path HTTP/1.1`), forwarded to the origin
  as origin-form with `Proxy-Connection` and `Proxy-Authorization` stripped. Each plain HTTP
  request uses a fresh origin connection (`Connection: close` is sent unless the request is an
  `Upgrade`), so keep-alive clients cannot leak a second absolute-form request to the first
  origin. Origin-form requests sent directly to the proxy port are rejected with `400` instead of
  being routed from their `Host` header.

Requests that target the bridge's own loopback port (including a hostname that resolves to it)
are refused with `502` instead of reconnecting into the same listener and recursing.

For a **new client connection** the bridge first checks whether the target host should bypass the
pool (see below). Otherwise it asks the pool which proxy to use. The first connection after
startup, reload or a rotate picks the next ready proxy (round-robin over `proxies.txt`, skipping
cooling proxies) and the bridge **sticks to it**: every further connection from open Chat UI
sessions reuses that same proxy without moving the cursor. One Chat UI tab therefore consumes one
proxy (even though OpenCode opens several tunnels for the API, telemetry and package checks), and
several Chat UI tabs share the current sticky proxy. The bridge dials the upstream through HTTP,
HTTPS, SOCKS4/4a or SOCKS5/5h (credentials included) and pipes bytes both ways.

If the upstream itself cannot be reached (TCP connect failure, connect timeout or proxy auth
rejection), the bridge reports that proxy as `dead` (`bridge: …` note, short cooldown), clears the
sticky choice and fails over to the following ready proxy within the same connection (up to 3
attempts); the sticky pointer then stays on the proxy that worked. Failures on the CONNECT/handshake
path after the upstream accepted TCP (for example `upstream CONNECT 502`, a stalled or closed
handshake, or a SOCKS connect refusal for one host) are treated as target-specific: that connection
still fails over to another ready proxy, but the sticky proxy is kept and is only cooled if it fails
3 distinct targets within 2 minutes. When the bridge retires a proxy it also calls Orca's
`notifications.show` (when `notifyOnFailover` is on and the host API is available), throttled to at
most once per proxy every 5 seconds; notifications name the proxy key and failure note, never
credentials. If the pool is blocked (all cooling in `block` mode) the
bridge answers `503 Service Unavailable`; in `direct` mode it connects to the target directly. Bad
requests get `400`/`431`; unreachable origins through a proxy get `502`. The cursor sits on the
sticky proxy and is persisted to `state.json`, shared with terminals, the panel and the `ocp` CLI.

Each bridge keeps the newest 20 tunnel records internally (`at`, `proxyKey`, `target`, `direct`,
`bypass`, `attempts`, `failedOver`, `failedProxies`, `active`) for exit-check attribution and failover
accounting; the panel shows only the live tunnel counters and last target, not a tunnel list.

### Bypass: direct connections

The bridge dials these targets **directly from the bridge process**, never through a proxy:

- Always direct: `localhost`, `*.localhost`, `*.local`, `*.lan`, `*.internal`, `*.home.arpa`,
  `*.localdomain`, `*.test`, `*.example`, `*.invalid`, single-label host names without a dot, and
  loopback/private/link-local IP literals (IPv4 `127.0.0.0/8`, `10/8`, `172.16/12`,
  `192.168/16`, `169.254/16`, `100.64/10`, `0/8`; IPv6 `::1`, `::`, `fc00::/7`, `fe80::/10`,
  IPv4-mapped private addresses).
- Any other hostname that DNS resolves **only** to local/private addresses (for example a custom
  `/etc/hosts` or internal DNS name pointing at `127.0.0.1` or a LAN IP) is also dialed directly
  using the resolved address. Resolution is cached for 30 seconds and bounded by a 500 ms timeout;
  a lookup failure keeps the request on the proxy path.
- Plus `bypassHosts` patterns (case-insensitive, split on commas or whitespace):
  - `*` and `?` wildcards match the whole host (`*.posthog.com` matches `us.i.posthog.com` but not
    bare `posthog.com`; use `posthog.com` or `*posthog.com` to include the apex);
  - a plain pattern matches that host and any subdomain (`models.dev` matches `models.dev` and
    `api.models.dev`, not `notmodels.dev`);
  - a pattern starting with a dot matches that suffix and its subdomains (`.example.com` matches
    `example.com` and `a.example.com`).

The defaults bypass `*.posthog.com`, `models.dev`, `registry.npmjs.org` and `*.sentry.io` so
telemetry and registry/model-catalogue checks do not spend proxy quota; model API hosts such as
`opencode.ai` stay proxied. Bypassed connections still pass through the local bridge, are counted
in Active/Total tunnels, and are recorded internally as bypassed, but they are not attributed as
`lastProxyKey` and never select or advance the proxy pool cursor.

### Terminal launches: one bridge and proxy per tab

1. On a fresh OpenCode launch (`opencode` or `opencode2`), Orca fires the
   `agent.launch.before` hook before the process starts.
2. The hook checks pool readiness synchronously (no TCP probe or CLI call inside the hook, well
   within its 2-second deadline). If no proxy is ready it refuses the launch with an explanation
   in `block` mode, or passes the launch through untouched in `direct` mode. It also refuses when
   the main bridge is not listening in `block` mode.
3. Otherwise the hook calls the local service (still inside the hook, no external process) to open
   an **ephemeral per-tab bridge** on `127.0.0.1:<random free port>`. The tab bridge is pinned to
   its own **dedicated ready proxy**, chosen round-robin over the ready (not cooling) proxies while
   preferring a proxy that is not already pinned to another live tab; if there are fewer ready
   proxies than tabs it reuses one. Up to 24 tab bridges are kept; when opening another, the oldest
   idle one is stopped, while tabs with active tunnels keep running. If no tab bridge could start
   (for example no proxy is ready at that instant), the hook falls back to the main bridge URL.
4. The hook injects `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, their lowercase forms and
   `NO_PROXY` / `no_proxy` (the same built-in local list as auto-setup, merged with any existing
   `NO_PROXY` / `no_proxy` entries from the launch event) pointing at the **tab bridge URL** into
   the terminal environment and records the assignment (terminal id, workspace, agent, dedicated
   proxy, up to 20 recent). It never sets `OPENCODE_CONFIG_DIR`, `OPENCODE_DB` or `ORCA_*`
   variables and leaves other agents untouched.
5. The terminal's connections go through its tab bridge to its dedicated proxy. If that proxy
   itself fails, the tab bridge reports it `dead` (`bridge: …`) and fails over within the same
   connection to the next ready proxy, keeping the tab on the new proxy. A target-specific
   CONNECT/handshake failure uses a temporary fallback for that connection and keeps the tab pinned
   unless the proxy fails 3 distinct targets within 2 minutes. Other tabs keep their own proxies.
   Other agent launches pass through untouched.

**Rotate proxy** and auto-rotate act on the **main Chat UI bridge** only. Terminal tab bridges keep
their dedicated pinned proxy until it fails or cools; **Reload** re-reads the files without
stopping live terminal tabs, and changing the oc-quota config directory closes tab bridges.

### Chat UI (structured ACP) launches

Structured chat sessions cannot be started through the plugin host's `agent.launch` method (that
binding is terminal-only) and do not fire `agent.launch.before`. Instead:

1. **Launch** calls the Orca CLI `agent launch --surface chat`, as described above. The chat tab
   opens in the focused workspace and receives focus.
2. OpenCode's chat process picks up the bridge URL from its **Environment** line, which the plugin
   auto-applies to Orca's `opencode`/`opencode2` settings while **Use Environment line** is on (or
   apply the copy-ready line manually, or set Orca's global HTTP proxy URL).
3. Its connections arrive at the main bridge and stick to its current ready proxy. Open Chat UI
   sessions share that sticky proxy until you rotate, auto-rotate, reload, or the proxy fails
   (then the bridge fails over to the next ready proxy exactly like terminal traffic).

### Rotating proxies, auto-rotate and background scan

**Rotate proxy** (panel button, command palette, or `pool.rotate`) advances the pointer from the
current sticky proxy to the following ready proxy, persists it as the new sticky proxy, and calls
`bridge.closeTunnelsExceptProxy(newProxy)` on the **main** bridge. That destroys every proxied
client/upstream socket not already on the new proxy (including leftovers from older or fallback
proxies) and aborts in-flight proxy handshakes so they retry on the new sticky proxy. Bypass/direct
connections and any tunnel already opened on the new proxy stay alive. Manual rotation and
quota/dead-proxy rotation act immediately, so they can interrupt an in-flight Chat UI stream.
**Reload** clears the sticky choice and re-reads the cursor from `state.json`.

**Auto-rotate** (`autoRotate`, default `off`) automates main-bridge rotation. It is configurable in
Orca Settings or directly in the panel with the **Rotate on a timer** switch and **Rotate every
(minutes)** field:

- `turn` — after each turn. The worker subscribes to Orca's `agent.status.changed` event. When an
  event reports `state: "done"` for a structured chat session (pane key starting with
  `structured-agent-session-`) or for a terminal launched through the hook with a matching
  `terminalId`, the service arms a 1.2-second grace timer (coalescing quick consecutive events)
  and then tries to rotate at the first request gap.
- `interval` — every `autoRotateMinutes` minutes (1–1440, default 10). At each interval tick the
  service tries to rotate; if proxied requests are active it defers and retries until the first
  gap, then the next interval is counted from that completed rotation. It does **not** wait for
  the whole agent turn or a structured chat session to leave `working`.

Both modes rotate only when **proxied** bridge traffic occurred since the last rotation (bypassed
or direct connections do not count) and at least **two** ready proxies exist. Otherwise they skip
and record why in `autoRotate.lastReason` (for example
`turn end: no proxied traffic since last rotation` or `turn end: needs at least two ready proxies`),
which is shown next to **Auto-rotate** in the panel.

**Gap-safe rotation.** Before an automatic rotation the service checks the main bridge for proxied
tunnel activity:

- no proxied tunnel has relayed bytes in either direction within the last 400 ms (the request-gap
  window), and
- no proxied tunnel has a client request still awaiting its first response bytes (protected for up
  to 5 minutes, so a model thinking before answering is not cut off).

Direct/bypass tunnels are ignored, and terminal tab bridges are never part of this check. If a
request is in flight the rotation is deferred: nothing is closed and the sticky proxy stays the
same. The panel shows `... waiting for a gap in OpenCode requests`. The service retries at the
exact quiet deadline and immediately when a tunnel closes, so it rotates at the first short gap
rather than waiting for the whole session to become idle. Once a gap is found it switches the
sticky proxy synchronously before persisting the cursor, closes proxied tunnels not on the new
proxy (aborting stale in-flight proxy connects so they retry on the new proxy), resets the traffic
flag and updates `lastAt` / `lastReason`. A manual or quota rotation cancels any pending automatic
retry and restarts the timed interval. Successful rotations log
`auto-rotated proxy (...) to <key>`. Direct/bypass tunnels and terminal tab bridges are not
auto-rotated or closed.

**Background TCP scan** (`autoScanMinutes`, default 15, `0` = off) runs the same TCP
reachability check as **Scan TCP** for every active proxy on that interval, but only when no probe
or scan is already running (a tick during a running job is skipped and the next tick is scheduled
from then). Proxies on a quota (`limited`) cooldown are skipped. Failed probes are retried once with
a longer timeout at lower concurrency; proxies that still do not answer are marked dead with the
`tcp` note on the short cooldown. Reachable proxies are marked ok, and TCP checks never clear a quota
(`limited`) cooldown. The panel shows the interval and next run time.

### Limitations

- **Terminal tabs do not share Chat UI's sticky proxy** and **Rotate proxy** / auto-rotate do not
  change a live terminal tab's bridge; each fresh terminal launch opens its own ephemeral bridge
  pinned to its dedicated proxy (round-robin, reusing a proxy when there are fewer ready proxies
  than tabs). Terminal launches only get a dedicated bridge while the worker is running.
- **Resume and restore** of an existing terminal reopen the saved session with its original
  environment (which contains its first tab-bridge URL, e.g. `http://127.0.0.1:54321`). If that
  ephemeral bridge is gone after a worker restart, the resumed session cannot reach the pool again;
  launch a fresh terminal through the hook instead. A resumed session also keeps the old proxy mode
  if Orca's global HTTP proxy URL was used instead of the Environment line.
- **Chat UI needs the Environment line (or global proxy URL)**. While **Use Environment line** is
  on, the plugin writes it into Orca automatically through the local runtime settings API
  (`agentDefaultEnv.opencode` and `agentDefaultEnv.opencode2`); turning the switch off restores the
  values that were present before. The plugin never removes keys the person added or edited outside
  the plugin. Auto-setup requires the local Orca runtime to be running and its metadata file to be
  readable; if Orca changes or refuses that local settings API, the panel shows the error and the
  copy-ready line remains available for manual setup. Orca's own `agent.launch.before` hook does
  not fire for ACP sessions, so without the Environment line or proxy URL, Chat UI traffic bypasses
  the bridge.
- The panel's Environment line targets OpenCode and OpenCode 2 only (`agentDefaultEnv['opencode']`
  and `agentDefaultEnv['opencode2']`). Other agents' environments are preserved untouched.
- **Auto-rotate per turn** depends on Orca delivering `agent.status.changed` `done` events for the
  tracked pane/terminal; terminal turns are only recognized when the event carries the recorded
  `terminalId`. Auto-rotate also stays idle when there has been no proxied bridge traffic since the
  last rotation or fewer than two ready proxies remain, and defers until a gap with no recent
  proxied request bytes or pending first response.
- **Gap detection is a timing heuristic over encrypted tunnels.** OpenCode's HTTPS traffic is an
  opaque CONNECT byte stream, so the bridge cannot parse individual HTTP requests or know which
  SSE stream is finished. A long streaming response that goes silent for longer than the 400 ms
  gap (after its first response bytes, or after the 5-minute pending window) can look like a
  request gap and be closed by an automatic rotation. Short pauses between requests are enough to
  rotate. Use **Rotate on a timer** off (or rotate manually) when you need a strict guarantee that
  no stream is ever interrupted.
- **Bypass checks the target host and its DNS answers** (CONNECT host or absolute-URL host). The
  bridge dials bypassed hosts locally from the plugin worker (using the resolved local/private
  address when a hostname resolves only to such addresses). Directly dialed hosts are not
  protected by a proxy. Requests to a bridge's own loopback port are blocked to prevent self-loops.
- The bridge only relays TCP over HTTP proxy semantics. If Orca's OpenCode integration ever
  requires direct WebSocket connections from the main process or a non-proxy-aware client, those
  connections will not use the pool.
- A proxy is chosen by list cursor and cooldown state, not by live reachability at launch time.
  Run **Scan TCP** or **Probe** to refresh reachability and quota state. Proxy-level bridge failures
  mark a proxy dead on the short cooldown and fail over within the same connection; target-specific
  CONNECT/handshake failures only fail over that connection and keep the sticky pin unless the proxy
  fails 3 distinct targets within 2 minutes. Terminal tab bridges start with the proxy pinned when
  the tab opened; if that proxy later dies, the tab fails over on its next failed connection.
- **Probe** performs real model requests through each proxy and consumes quota from limited
  proxies; it runs in the background and stops cleanly when the worker is deactivated. Background
  TCP scan opens plain TCP connections (no model request, no quota use).
- **Check exit IP** sends a plain HTTP request to `http://api.ipify.org/` through the main bridge
  (12-second timeout). The request is unencrypted on the final hop from proxy/worker to ipify; the
  returned IP is shown in the panel, logged, and attributed to the proxy that carried it (`direct`
  if the bridge connected directly). It checks the main Chat UI bridge only.
- Failover notifications are best effort: they require Orca's `notifications.show` host API and
  are throttled to at most one notification per proxy every 5 seconds, so repeated failures of
  the same proxy within that window are silent (status still updates and is logged). If Orca or the
  OS suppresses notifications, nothing pops up.
- Proxy URLs and raw proxy lines are never sent to the panel, status bar or plugin logs — only keys
  such as `203.0.113.10:8080`, targets and status/notes. Plain HTTP requests are not TLS-protected
  on the loopback hop, but they stay on `127.0.0.1`; HTTPS tunnels are forwarded as opaque bytes.
- Disabled proxies are kept in plain text in `<proxyFile>.off` next to `proxies.txt` (same
  credentials protection as `proxies.txt`; the plugin writes both with private permissions).
- Set `OCP_ORCA_CLI` to override which Orca CLI the worker runs. On Windows only `orca.exe` is
  auto-detected on `PATH`; a `.cmd` shim is not used.

## Proxy list format

`proxies.txt` accepts one proxy per line, ignoring empty lines and `#` comments:

```text
203.0.113.10:8080
http://user:pass@203.0.113.11:8080
user:pass:with:colons@203.0.113.12:8080
203.0.113.13:8080:user:pass
socks5://user:pass@[2001:db8::1]:1080
```

Supported schemes are `http`, `https`, `socks4`, `socks4a`, `socks5` and `socks5h` (default
`http`). Proxy files and state files are read from the configured oc-quota directory, respecting
`proxyFile` / `stateFile` overrides in `config.json`. Disabling a proxy in the panel moves its raw
line to `<proxyFile>.off` (for example `proxies.txt.off`); **Enable** moves it back, and
**Remove** deletes it from whichever file holds it. You can edit these files directly while Orca
runs; the worker reloads on change.

## Troubleshooting

- **"proxy file not found" / "proxy list is empty"** — check the **oc-quota config directory**
  setting or run `ocp init` / create `~/.config/ocp/proxies.txt` (or paste lines into **Add
  proxies** in the panel).
- **"No ready oc-quota proxy"** — every proxy is cooling, dead or the list is empty. Run **Probe**
  or **Scan TCP**, wait for cooldowns, or set **When no proxy is ready** to `direct`.
- **Chat says "Free usage limit reached" but the proxy stays ready** — normal OpenCode traffic is
  watched automatically from `~/.local/share/opencode/log/opencode.log`; check the worker log for
  `quota limit reached on … marked limited and rotated to …`. If the OpenCode log lives elsewhere,
  set `OCP_OPENCODE_LOG_FILE` for the Orca process and reload the plugin. Terminal tab traffic uses
  its own pinned proxy and is checked with **Probe**.
- **Chat rotates but does not resume by itself** — check that **Auto-continue chat after quota
  rotation** is on, that `orca agent send` is available to the worker (`OCP_ORCA_CLI`), and look
  for `auto-continue sent for chat …` / `could not auto-continue chat …` in the worker log. The
  plugin needs the chat's OpenCode session mapping; if Orca's data folder moved, set
  `OCP_ORCA_SESSION_DB` to its `agent-session-domain.db` and reload. After 4 auto-continues in
  10 minutes for one chat it stops resending until that window passes.
- **Bridge card shows `Error` / "bridge port 43128 is already in use"** — another process (or a
  second Orca window with this plugin) owns the port. Set a different **Local bridge port** in
  Settings; while **Use Environment line** is on, the plugin updates Orca's Environment line
  automatically. If auto-setup is off, paste the updated line into OpenCode's Environment.
- **Chat fails with "OpenCode stopped before it finished starting … Unexpected positional argument:
  \'acp\'"** — the **Command** override for OpenCode (or OpenCode 2) holds `opencode acp` /
  `opencode2 acp`. Orca appends the ACP argument itself, so the override must be cleared
  (**Reset** / empty) to use the stock command. The bridge settings belong in the **Environment**
  field further down the same expanded row, not in **Command** or **Arguments**.
- **Chat UI still bypasses the pool** — open **Settings → Agents**, expand **OpenCode** and make
  sure its **Environment** field contains the bridge line (or leave **Use Environment line** on and
  check the panel reports `Environment line auto-applied to Orca: opencode, opencode2`), or set
  Orca's global HTTP proxy URL to the bridge URL. Then start a new chat session so the ACP process
  is spawned with the new environment. In the panel, **Active tunnels** / **total** must rise when
  the chat makes a request; `total: 0` means its traffic never reached the bridge. Use **Check exit
  IP** to confirm the public IP and the proxy key serving the main bridge.
- **A telemetry/registry host bypasses the pool and uses no proxy** — expected for localhost/LAN
  and hosts matching `bypassHosts` (`*.posthog.com`, `models.dev`, `registry.npmjs.org`,
  `*.sentry.io` by default). Remove the pattern from **Direct bypass hosts** in Settings to send it
  through the pool, or add a pattern (e.g. `posthog.com` to include the apex, since
  `*.posthog.com` matches only subdomains). An empty `bypassHosts` still keeps localhost/LAN direct
  so the bridge remains reachable on loopback.
- **Auto-rotate never fires** — it is `off` by default; turn on **Rotate on a timer** in the panel
  (or set **Auto-rotate proxy** in Settings). It also requires proxied bridge traffic since the
  last rotation and at least two ready proxies. Check the line next to **Auto-rotate** in the panel
  for the last reason; `waiting for a gap in OpenCode requests` means a proxied request is active
  and rotation is intentionally deferred until the traffic goes quiet. Per-turn mode only reacts to
  OpenCode Chat UI sessions or terminals launched through the hook;
  manual **Rotate proxy** always works immediately while a second ready proxy exists. Auto-rotate
  only affects the main Chat UI bridge.
- **Rotate proxy says "no proxy ready to rotate to (all cooling)"** — no other proxy is ready;
  add proxies, reset one manually, or wait for a cooldown.
- **A proxy still appears in the list after I disabled/removed it** — disabling moves it to
  `<proxyFile>.off` and keeps showing it with a `disabled` badge until you **Enable** (moves back
  to `proxies.txt`) or **Remove** (deletes it permanently). Disabled proxies stay excluded from
  ready/total counts, scans, probes and launches. Edits made directly to the files are picked up
  by the watcher; press **Reload** if a file system event was missed.
- **Add proxies reports invalid lines or skips some** — invalid lines show only their line number
  and a generic format hint (never the line text, because it may contain credentials); fix the
  format to `host:port`, `user:pass@host:port` or `scheme://user:pass@host:port`. Skipped lines
  already exist in `proxies.txt` or `proxies.txt.off` (same proxy key).
- **Exit check failed** — the main bridge may not be listening, `api.ipify.org:80` may be
  unreachable through the current route, or the check timed out after 12 s. Check the worker logs
  for the request and tunnel counters in the panel. An `Exit IP … (direct)` result means the main
  bridge connected directly (for example `direct` mode with no ready proxy).
- **No desktop notification on failover** — make sure **Notify on proxy failover** is enabled and
  Orca's notifications are not muted; the plugin also throttles repeats for the same proxy to one
  per 5 seconds. Failover still happens, and when a failure retires a proxy it is marked `dead`
  with a `bridge: …` note; worker logs record `notification failed` if Orca rejected the call.
- **Background TCP scan runs on its own** — set **Background TCP scan (minutes)** to `0` to turn
  the scheduled scan off; **Scan TCP** still works manually. Scheduled ticks are skipped while a
  probe or scan is already running.
- **"The Orca CLI (\"orca\") was not found on PATH"** — the worker could not find `orca.exe` /
  `orca`; make sure Orca's `resources/bin` directory is on `PATH` or set `OCP_ORCA_CLI` to the
  executable.
- **Launch reports "Orca opened a terminal instead of Chat UI"** — Orca fell back to a terminal
  for that workspace/agent (see the receipt detail in the message); the plugin reports it as an
  error instead of counting it as a chat launch.
- **"opencode binary not found"** — set **OpenCode binary for probe** in Settings to the full path
  of the `opencode` executable.
- OS firewall prompts for Orca/Node listening on loopback ports: the main bridge uses
  `127.0.0.1:<bridgePort>` and each terminal tab bridge uses an ephemeral `127.0.0.1` port; both
  bind loopback only. If a firewall blocks them, terminals fall back to the main bridge URL where
  possible.
- Worker logs are available in Orca's plugin logs (`orca plugin logs`).

## Development

```sh
npm install                 # TypeScript dev dependency for npx tsc
orca plugin types .         # write .orca/types (also written by `orca plugin dev watch`)
npx tsc -p .                # type-check against .orca/types
orca plugin validate .      # strict manifest validation
orca plugin test .          # unit tests (src/**/*.test.ts(x)) in Node
orca plugin check .         # validate + render panel scenarios against the real worker
orca plugin dev watch .     # load the folder into Orca and stream logs/reloads
```

Source layout:

- `src/worker.ts` — worker activation, `agent.launch.before` hook (per-tab bridge + dedicated
  proxy), `agent.status.changed` turn-end trigger, panel RPC handlers (`pool.launch` opens Orca
  Chat UI, proxy add/remove/disable/enable, `pool.checkExit`), commands, Environment auto-setup
  sync, failover notifications, status bar.
- `src/orca-runtime.ts` — newline-delimited JSON client for Orca's local runtime settings API
  (`settings.get` / `settings.update`) using the local pipe/socket advertised in
  `orca-runtime.json`; never logs the auth token.
- `src/orca-environment.ts` — Environment line manager: applies the bridge line to
  `agentDefaultEnv.opencode`/`opencode2`, merges custom `NO_PROXY` entries, backs up previous
  values in plugin storage, restores only plugin-written keys, preserves unrelated keys and
  reports status/errors.
- `src/bridge.ts` — `PoolBridge`: loopback HTTP proxy (CONNECT and absolute-form plain HTTP),
  origin-form/self-loop rejection, DNS-aware local bypass, CONNECT/plain HTTP/HTTP(S)/SOCKS
  upstream dialing, failover, recent tunnel records, tunnel lifecycle.
- `src/pool-service.ts` — pool snapshot, synchronous sticky pick, per-tab bridges, cursor
  persistence, rotate, auto-rotate timers, OpenCode quota log watcher, chat auto-continue,
  background TCP scan timer, exit IP check, proxy file edits/watch, report, probe runner,
  lifecycle and cleanup.
- `src/bypass.ts` — always-direct host checks and `bypassHosts` pattern matcher.
- `src/proxy-files.ts` — reads/edits `proxies.txt` and `<proxyFile>.off` without exposing raw
  lines.
- `src/exit-check.ts` — requests the exit IP through the local bridge's CONNECT tunnel.
- `src/chat-launch.ts` — locates the Orca CLI, builds `agent launch --surface chat` arguments,
  parses/validates the JSON launch receipt (rejects terminal fallbacks), and runs
  `agent send` for post-quota chat continuation.
- `src/ocp/` — vendored/adapted oc-quota core (config, proxy parsing, state, lock, files, TCP,
  classification, process runner, OpenCode discovery, probe helpers) and its tests.
- `src/panel.tsx` — Orca declarative panel (`components` UI, no build step).
- `src/protocol.ts` / `src/types.ts` — typed panel ↔ worker contract and snapshot shape.
- `src/test-utils.ts` — fake HTTP/SOCKS5 upstream proxies, fake HTTP servers and tunnel client for
  tests.
- `src/panel.check.ts` and `src/fixtures/sample/` — `orca plugin check` scenarios for an empty
  pool and a loaded pool with one limited proxy.

## Credits and license

MIT. The plugin vendors and adapts oc-quota v1.1.0 (MIT, © 2026 oc-quota contributors); see
[`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
