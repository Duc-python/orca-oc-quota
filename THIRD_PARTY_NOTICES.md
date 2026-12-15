# Third-party notices

This plugin vendors and adapts source code from **oc-quota** (<https://github.com/Duc-python/oc-quota>), version 1.1.0, licensed under the MIT License:

> MIT License
>
> Copyright (c) 2026 oc-quota contributors
>
> Permission is hereby granted, free of charge, to any person obtaining a copy
> of this software and associated documentation files (the "Software"), to deal
> in the Software without restriction, including without limitation the rights
> to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
> copies of the Software, and to permit persons to whom the Software is
> furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all
> copies or substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
> IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
> FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
> AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
> LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
> OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
> SOFTWARE.

Vendored modules live under `src/ocp/`: proxy parsing, state and lock handling, TCP checks, output classification, process spawning, OpenCode binary discovery and the probe request format are ports of oc-quota's `src/proxies.mjs`, `src/state.mjs`, `src/lock.mjs`, `src/files.mjs`, `src/net.mjs`, `src/classify.mjs`, `src/process.mjs`, `src/opencode.mjs`, `src/config.mjs` and the probe helpers in `src/commands.mjs`.

oc-quota's `WARP` integration (`warp-cli` system proxy changes) is intentionally not included in this plugin.
