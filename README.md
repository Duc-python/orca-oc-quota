# oc-quota Pool for Orca

An Orca plugin that runs **fresh OpenCode terminal launches** through a proxy picked from your
[oc-quota](https://github.com/Duc-python/oc-quota) proxy pool. It contributes:

- a `trusted-worker` that reads the oc-quota pool and injects `HTTP_PROXY` / `HTTPS_PROXY` /
  `ALL_PROXY` (and their lowercase forms) into OpenCode launches;
- an **oc-quota Pool** sidebar panel with the next proxy, pool controls and per-proxy verdicts;
- a status bar item showing `ocp <ready>/<total>`;
- three commands: **oc-quota: Probe proxies**, **oc-quota: Rotate proxy** and
  **oc-quota: Reload pool**.

The oc-quota core (proxy parsing, cooldowns, TCP checks, output classification and the OpenCode
probe request) is vendored under `src/ocp/` — no globally installed `ocp` CLI is required.
WARP integration is intentionally not included.

## Requirements

- Orca `>= 1.4.248` (plugin API version 1).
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

## Panel: oc-quota Pool

Open the **oc-quota Pool** panel from Orca's Plugins page. Every control is in English.

- **Next proxy** shows the proxy key the next OpenCode launch will use (never a URL or credentials).
- **Rotate proxy** advances the next-proxy pointer to the next ready (not cooling) proxy, persists
  the cursor to `state.json` under the state lock, and updates the Next proxy card and the status
  bar. Use it when you want the next launch to start from the following proxy in the list.
- **Launch OpenCode through proxy** launches `opencode` (or `opencode2` via the worker request) in
  the focused workspace through the next ready proxy. The panel button uses the `agent:launch` and
  `workspace:read` capabilities and requires a focused workspace.
- **Probe** checks the first `probeCount` ready proxies; **Probe all** checks every ready proxy.
  Each probe runs `opencode run --standalone` through that proxy with an isolated temporary
  `OPENCODE_CONFIG_DIR` / `OPENCODE_DB` and classifies the result (ok, limited / rate limit, auth,
  proxy down, timeout, exit code). Results are written to `state.json` with cooldowns.
- **Scan TCP** tests TCP reachability of every proxy. Unreachable proxies are marked dead (`tcp`);
  TCP reachability never clears a quota (`limited`) cooldown.
- **Reload** re-reads the pool files from disk, discarding cached state.
- Each proxy card has **Mark limited** (quota cooldown), **Mark dead** (short cooldown) and
  **Reset** (clear cooldown / mark ok), with a note when present. Status bar updates, the proxy
  table and the **Recent OpenCode launches** list follow the worker in real time.

The status bar item shows `ocp <ready>/<total>` with a tone based on pool health. Clicking it runs
**oc-quota: Probe proxies**. The same actions are available from the command palette:

| Command | Action |
| --- | --- |
| `oc-quota: Probe proxies` | Probe ready proxies (starts a background probe) |
| `oc-quota: Rotate proxy` | Advance the next-proxy pointer to the next ready proxy |
| `oc-quota: Reload pool` | Re-read `proxies.txt`, `state.json` and `config.json` |

## Settings

| Key | Type | Default | Meaning |
| --- | --- | --- | --- |
| `configDir` | string | `""` | Folder holding `config.json`, `proxies.txt` and `state.json`. Empty uses `~/.config/ocp`. |
| `opencodePath` | string | `""` | OpenCode executable used by Probe. Empty uses oc-quota's `config.json` `opencode` value or auto-detects. |
| `whenNoProxy` | `block` \| `direct` | `block` | What to do when no raw proxy is ready (all cooling or empty pool). `block` refuses the launch; `direct` launches OpenCode without proxy environment variables. |
| `probeCount` | integer 1–1000 | `10` | How many ready proxies Probe checks by default. |

## How launches are routed

1. On a fresh OpenCode launch (`opencode` or `opencode2`), Orca fires the `agent.launch.before`
   hook before the process starts.
2. The plugin picks the next ready proxy from the cached `proxies.txt` + `state.json` synchronously
   (round-robin order, skipping cooling proxies) within the hook's 2-second deadline, records the
   assignment and advances the cursor. No TCP probe or CLI call runs in the hook; the cursor is
   persisted asynchronously under the state lock.
3. The hook injects `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `http_proxy`, `https_proxy`,
   `all_proxy`, and sets `NO_PROXY` / `no_proxy` to `localhost,127.0.0.1,::1`. It never sets
   `OPENCODE_CONFIG_DIR`, `OPENCODE_DB` or `ORCA_*` variables and leaves other agent launches
   untouched.
4. If no proxy is ready, the hook refuses the launch (`onError: "deny"`) with an explanation when
   `whenNoProxy` is `block`, or lets it run directly when set to `direct`.

### Limitations

- **Resume and restore** of an existing terminal, and **structured Chat (ACP)** sessions, do not go
  through `agent.launch.before`, so they keep whatever proxy configuration Orca/OpenCode already
  uses. If Orca's static **HTTP proxy URL** application setting is configured, Orca applies it to
  launches and it can override the environment injected by this plugin.
- A proxy is chosen by list cursor and cooldown state, not by live reachability at launch time.
  Run **Scan TCP** or **Probe** to refresh reachability and quota state; the panel skips proxies
  that are cooling.
- **Probe** performs real model requests through each proxy and consumes quota from limited
  proxies; it runs in the background and stops cleanly when the worker is deactivated.
- Proxy URLs are never sent to the panel, status bar or plugin logs — only keys such as
  `203.0.113.10:8080` and status/notes.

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

- `src/worker.ts` — worker activation, `agent.launch.before` hook, panel RPC handlers, commands.
- `src/pool-service.ts` — pool snapshot, synchronous pick, cursor persistence, rotate, report,
  TCP scan, probe runner and cleanup.
- `src/ocp/` — vendored/adapted oc-quota core (config, proxy parsing, state, lock, files, TCP,
  classification, process runner, OpenCode discovery, probe helpers) and its tests.
- `src/panel.tsx` — Orca declarative panel (`components` UI, no build step).
- `src/protocol.ts` — typed panel ↔ worker contract.
- `src/panel.check.ts` and `src/fixtures/sample/` — `orca plugin check` scenarios for an empty
  pool and a loaded pool with one limited proxy.

## Credits and license

MIT. The plugin vendors and adapts oc-quota v1.1.0 (MIT, © 2026 oc-quota contributors); see
[`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
