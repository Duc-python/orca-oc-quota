# oc-quota Pool for Orca

An Orca plugin that runs **OpenCode in Orca Chat UI (structured ACP)** and **fresh OpenCode
terminal launches** through the proxy pool of [oc-quota](https://github.com/Duc-python/oc-quota).
Both surfaces share one local loopback bridge, so the Chat UI actually uses the pool and
**Rotate proxy** switches subsequent traffic to the next ready proxy. The plugin contributes:

- a `trusted-worker` that reads the oc-quota pool and runs a local HTTP proxy **bridge** on
  `127.0.0.1` (default port `43128`) which forwards every new connection through the next ready
  upstream proxy (HTTP, HTTPS, SOCKS4/4a or SOCKS5/5h, with optional credentials);
- an **agent.launch.before** hook that points fresh OpenCode terminal launches at the bridge
  instead of a single fixed upstream proxy;
- an **oc-quota Pool** sidebar panel with the Chat UI bridge status and setup line, the next
  proxy, pool controls and per-proxy verdicts;
- a status bar item showing `ocp <ready>/<total>`;
- commands: **oc-quota: Probe proxies**, **oc-quota: Rotate proxy** and
  **oc-quota: Reload pool**.

The oc-quota core (proxy parsing, cooldowns, TCP checks, output classification and the OpenCode
probe request) is vendored under `src/ocp/` — no globally installed `ocp` CLI is required.
WARP integration is intentionally not included.

## Requirements

- Orca `>= 1.4.248` (plugin API version 1). Launching Chat UI needs Orca's CLI (`orca`) reachable
  from the plugin worker, i.e. Orca's `resources/bin` directory on `PATH` (Orca puts it there for
  plugin workers) or `OCP_ORCA_CLI` pointing at `orca` / `orca.exe`.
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

The manifest asks for `trusted-worker` execution and three capabilities: `settings:own`,
`agent:launch` and `workspace:read`. Orca prints the approval fingerprint on first install; re-run
with `--approve <fingerprint>` (or approve in the Plugins page) to load it.

For local development:

```sh
orca plugin dev watch .
```

## Chat UI setup (one-time)

Orca runs structured **Chat UI** agents over ACP, outside the `agent.launch.before` hook, and
the plugin API cannot write Orca's global settings or `agentDefaultEnv`. Choose one of:

1. Open the **oc-quota Pool** panel and copy the line in the **Chat UI bridge** card. In Orca open
   **Settings → Agents**, expand the **OpenCode** row and paste the line into its **Environment**
   field (space-separated `NAME=VALUE` tokens), then press **Enter** (or leave the field) so Orca
   saves it. The line sets `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY` (`localhost,127.0.0.1,::1`)
   for the OpenCode chat process — the trio OpenCode's `acp` server was verified to honor.
   Re-paste it if you change the **Local bridge port** setting.
2. Or set Orca's global **HTTP proxy URL** (`httpProxyUrl`) to the bridge URL shown in the card
   (`http://127.0.0.1:43128` by default).

Orca only reads this setting for chat processes started **after** it is saved: close an already
open chat tab and launch a new chat (or restart the Chat UI session) to pick up the bridge.

HTTPS and `wss://` connections are relayed as opaque `CONNECT` tunnels.

## Panel: oc-quota Pool

Open the **oc-quota Pool** panel from Orca's Plugins page. Every control is in English.

- **Chat UI bridge** shows whether the loopback bridge is `Listening` (with its URL), `Starting`
  or `Error`, the copy-ready Environment line for OpenCode (with a **Copy Environment line**
  button), and live counters: active tunnels,
  total tunnels and the last proxy → target pair. It never shows upstream proxy URLs or
  credentials.
- **Next proxy** shows the proxy key the next bridge connection will use — the sticky proxy
  currently serving open chats/terminals, or the next ready proxy before the first connection
  (never a URL or credentials).
- **Rotate proxy** advances the pointer from the sticky proxy to the next ready (not cooling)
  proxy, persists the cursor to `state.json` under the state lock, and **closes active bridge
  tunnels** so the next Chat UI or terminal request reconnects through the new proxy. It updates
  the Next proxy card and the status bar. A single chat tab normally uses only this one sticky
  proxy for all of its connections until you rotate, reload, or the proxy fails.
- **Launch OpenCode through proxy** opens OpenCode in **Orca Chat UI (structured chat)** in the
  focused workspace — not a terminal — and brings it to focus. The worker resolves the focused
  workspace with `workspace.readContext` and runs Orca's CLI
  `orca agent launch --agent opencode --worktree id:<workspaceId> --surface chat --focus --json`.
  If Orca reports that it fell back to a terminal (`outcome.kind !== "structured"`), the plugin
  surfaces an error instead of claiming a chat was opened. With `whenNoProxy` set to `block` the
  button first checks that a proxy is ready and the bridge is listening; `direct` lets the chat
  start anyway and the bridge connects directly when nothing is ready.
- **Probe** checks the first `probeCount` ready proxies; **Probe all** checks every ready proxy.
  Each probe runs `opencode run --standalone` through that proxy with an isolated temporary
  `OPENCODE_CONFIG_DIR` / `OPENCODE_DB` and classifies the result (ok, limited / rate limit, auth,
  proxy down, timeout, exit code). Results are written to `state.json` with cooldowns.
- **Scan TCP** tests TCP reachability of every proxy. Unreachable proxies are marked dead (`tcp`);
  TCP reachability never clears a quota (`limited`) cooldown.
- **Reload** re-reads the pool files from disk, discarding cached state.
- Each proxy card has **Mark limited** (quota cooldown), **Mark dead** (short cooldown) and
  **Reset** (clear cooldown / mark ok), with a note when present. Status bar updates, the proxy
  table and the **Recent OpenCode launches** list follow the worker in real time to within the
  panel post budget (bridge allocations emit at most one coalesced update per ~750 ms).

The status bar item shows `ocp <ready>/<total>` with a tone based on pool health. Clicking it runs
**oc-quota: Probe proxies**. The same actions are available from the command palette:

| Command | Action |
| --- | --- |
| `oc-quota: Probe proxies` | Probe ready proxies (starts a background probe) |
| `oc-quota: Rotate proxy` | Advance the next-proxy pointer and reset live bridge tunnels |
| `oc-quota: Reload pool` | Re-read `proxies.txt`, `state.json` and `config.json` |

## Settings

| Key | Type | Default | Meaning |
| --- | --- | --- | --- |
| `configDir` | string | `""` | Folder holding `config.json`, `proxies.txt` and `state.json`. Empty uses `~/.config/ocp`. |
| `opencodePath` | string | `""` | OpenCode executable used by Probe. Empty uses oc-quota's `config.json` `opencode` value or auto-detects. |
| `whenNoProxy` | `block` \| `direct` | `block` | What to do when no proxy is ready (all cooling or empty pool). `block` refuses launches (and bridge connections) without a ready proxy; `direct` lets OpenCode run and has the bridge connect directly without a proxy. |
| `probeCount` | integer 1–1000 | `10` | How many ready proxies Probe checks by default. |
| `bridgePort` | integer 1024–65535 | `43128` | Loopback port of the Chat UI bridge. Changing it restarts the bridge; update OpenCode's Environment line afterwards. |

## How traffic is routed

### Local bridge (`src/bridge.ts`)

The worker listens on `127.0.0.1:<bridgePort>` and accepts only loopback clients
(`127.0.0.1`, `::1`, `::ffff:127.0.0.1`). It speaks:

- HTTP `CONNECT host:port` (used by HTTPS/WSS-style TLS tunnels — the bytes stay end-to-end
  encrypted between OpenCode and the destination);
- plain HTTP proxying in absolute-form, forwarded to the origin as origin-form with
  `Proxy-Connection` and `Proxy-Authorization` stripped.

For a **new client connection** the bridge asks the pool which proxy to use. The first connection
after startup or a rotate picks the next ready proxy (round-robin over `proxies.txt`, skipping
cooling proxies) and the bridge **sticks to it**: every further connection from open chats or
terminals reuses that same proxy without moving the cursor. One Chat UI tab therefore consumes
one proxy (even though OpenCode opens several tunnels for the API, telemetry and package
checks), and several tabs share the current sticky proxy. The bridge dials the upstream through
HTTP, HTTPS, SOCKS4/4a or SOCKS5/5h (credentials included) and pipes bytes both ways.

If the upstream cannot be reached, the bridge reports that proxy as `dead` (`bridge: …` note,
short cooldown), clears the sticky choice and fails over to the following ready proxy within the
same connection (up to 3 attempts); the sticky pointer then stays on the proxy that worked. If
the pool is blocked (all cooling in `block` mode) the bridge answers `503 Service Unavailable`;
in `direct` mode it connects to the target directly. Bad requests get `400`/`431`; unreachable
origins through a proxy get `502`. The cursor sits on the sticky proxy and is persisted to
`state.json`, shared with terminals, the panel and the `ocp` CLI.

### Terminal launches

1. On a fresh OpenCode launch (`opencode` or `opencode2`), Orca fires the `agent.launch.before`
   hook before the process starts.
2. The hook checks pool readiness synchronously (no TCP probe or CLI call inside the hook, well
   within its 2-second deadline). If no proxy is ready it refuses the launch with an explanation
   in `block` mode, or passes the launch through untouched in `direct` mode. It also refuses when
   the bridge is not listening in `block` mode.
3. Otherwise it injects `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, their lowercase forms and
   `NO_PROXY` / `no_proxy` (`localhost,127.0.0.1,::1`) pointing at the **bridge URL** into the
   terminal environment. It never sets `OPENCODE_CONFIG_DIR`, `OPENCODE_DB` or `ORCA_*`
   variables and leaves other agents untouched.
4. The terminal's connections go through the bridge and reuse the current sticky proxy (see
   above). The launch itself only records which proxy was queued for it. Other agent launches
   pass through untouched.

### Chat UI (structured ACP) launches

Structured chat sessions cannot be started through the plugin host's `agent.launch` method (that
binding is terminal-only) and do not fire `agent.launch.before`. Instead:

1. **Launch** calls the Orca CLI `agent launch --surface chat`, as described above. The chat tab
   opens in the focused workspace and receives focus.
2. OpenCode's chat process picks up the bridge URL from **Settings → Agents → OpenCode →
   Environment** (or Orca's global HTTP proxy URL) — the one-time setup line shown in the panel.
3. Its connections arrive at the bridge and stick to its current ready proxy; failures fail
   over to the next ready proxy exactly like terminal traffic.

### Rotating proxies

**Rotate proxy** (panel button, command palette, or `pool.rotate`) advances the pointer from the
current sticky proxy to the following ready proxy, persists it as the new sticky proxy, and calls
`bridge.closeTunnels()`, which destroys the client and upstream sockets of every active tunnel.
The chat or terminal reconnects its next request through the new proxy; connections after that
stick to the new proxy too. Existing in-flight streams are interrupted by design — that is what
makes rotation affect an already-open Chat UI session. **Reload** clears the sticky choice and
re-reads the cursor from `state.json`.

### Limitations

- **Resume and restore** of an existing terminal reopen the saved session with its original
  environment (which contains the bridge URL from its first launch, so it still uses the pool
  while the bridge is running). A resumed session keeps the old proxy mode if Orca's global HTTP
  proxy was used instead of the Environment line.
- **Chat UI needs the one-time Environment line (or global proxy URL)**. The plugin cannot write
  Orca's global settings or `agentDefaultEnv`, and Orca's own `agent.launch.before` hook does not
  fire for ACP sessions. Without either setting, Chat UI traffic bypasses the bridge.
- The panel's Environment line targets OpenCode only (`agentDefaultEnv['opencode']`). A chat
  agent other than OpenCode keeps its own environment.
- The bridge only relays TCP over HTTP proxy semantics. If Orca's OpenCode integration ever
  requires direct WebSocket connections from the main process or a non-proxy-aware client, those
  connections will not use the pool.
- A proxy is chosen by list cursor and cooldown state, not by live reachability at launch time.
  Run **Scan TCP** or **Probe** to refresh reachability and quota state. Bridge failures mark a
  proxy dead on the short cooldown and fail over within the same connection.
- **Probe** performs real model requests through each proxy and consumes quota from limited
  proxies; it runs in the background and stops cleanly when the worker is deactivated.
- Proxy URLs are never sent to the panel, status bar or plugin logs — only keys such as
  `203.0.113.10:8080`, targets and status/notes. Plain HTTP requests are not TLS-protected on the
  loopback hop, but they stay on `127.0.0.1`; HTTPS tunnels are forwarded as opaque bytes.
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
`proxyFile` / `stateFile` overrides in `config.json`.

## Troubleshooting

- **"proxy file not found" / "proxy list is empty"** — check the **oc-quota config directory**
  setting or run `ocp init` / create `~/.config/ocp/proxies.txt`.
- **"No ready oc-quota proxy"** — every proxy is cooling, dead or the list is empty. Run **Probe**
  or **Scan TCP**, wait for cooldowns, or set **When no proxy is ready** to `direct`.
- **Bridge card shows `Error` / "bridge port 43128 is already in use"** — another process (or a
  second Orca window with this plugin) owns the port. Set a different **Local bridge port** in
  Settings and paste the updated Environment line into OpenCode's Environment.
- **Chat fails with "OpenCode stopped before it finished starting … Unexpected positional argument:
  \'acp\'"** — the **Command** override for OpenCode (or OpenCode 2) holds `opencode acp` /
  `opencode2 acp`. Orca appends the ACP argument itself, so the override must be cleared
  (**Reset** / empty) to use the stock command. The bridge settings belong in the **Environment**
  field further down the same expanded row, not in **Command** or **Arguments**.
- **Chat UI still bypasses the pool** — open **Settings → Agents**, expand **OpenCode** and make
  sure its **Environment** field contains the bridge line (press Enter to save), or set Orca's
  global HTTP proxy URL to the bridge URL. Then start a new chat session so the ACP process is
  spawned with the new environment. In the panel, **Active tunnels** / **total** must rise when
  the chat makes a request; `total: 0` means its traffic never reached the bridge.
- **"The Orca CLI (\"orca\") was not found on PATH"** — the worker could not find `orca.exe` /
  `orca`; make sure Orca's `resources/bin` directory is on `PATH` or set `OCP_ORCA_CLI` to the
  executable.
- **Launch reports "Orca opened a terminal instead of Chat UI"** — Orca fell back to a terminal
  for that workspace/agent (see the receipt detail in the message); the plugin reports it as an
  error instead of counting it as a chat launch.
- **"opencode binary not found"** — set **OpenCode binary for probe** in Settings to the full path
  of the `opencode` executable.
- **Rotate proxy says "no proxy ready to rotate to (all cooling)"** — no proxy is currently ready;
  add proxies, reset one manually, or wait for a cooldown.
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

- `src/worker.ts` — worker activation, `agent.launch.before` hook, panel RPC handlers (`pool.launch`
  opens Orca Chat UI), commands, status bar.
- `src/bridge.ts` — `PoolBridge`: loopback HTTP proxy, CONNECT/plain HTTP/HTTP(S)/SOCKS upstream
  dialing, failover, tunnel lifecycle.
- `src/chat-launch.ts` — locates the Orca CLI, builds `agent launch --surface chat` arguments and
  parses/validates the JSON launch receipt (rejects terminal fallbacks).
- `src/pool-service.ts` — pool snapshot, synchronous pick, cursor persistence, rotate, report,
  TCP scan, probe runner, bridge lifecycle and cleanup.
- `src/ocp/` — vendored/adapted oc-quota core (config, proxy parsing, state, lock, files, TCP,
  classification, process runner, OpenCode discovery, probe helpers) and its tests.
- `src/panel.tsx` — Orca declarative panel (`components` UI, no build step).
- `src/protocol.ts` / `src/types.ts` — typed panel ↔ worker contract and snapshot shape.
- `src/test-utils.ts` — fake HTTP/SOCKS5 upstream proxies and tunnel client for tests.
- `src/panel.check.ts` and `src/fixtures/sample/` — `orca plugin check` scenarios for an empty
  pool and a loaded pool with one limited proxy.

## Credits and license

MIT. The plugin vendors and adapts oc-quota v1.1.0 (MIT, © 2026 oc-quota contributors); see
[`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
