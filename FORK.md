# leandrohmvieira/mcp-chrome

The maintained continuation of [hangwin/mcp-chrome](https://github.com/hangwin/mcp-chrome). Upstream has had no
commits since 2026-01-06, and npm `mcp-chrome-bridge@1.0.31` (2025-12-30) is its last release. Users install from this
repository's GitHub releases (see the README); nothing is published to npm, where the name belongs to upstream.

## Branches

- `main` is ours and the default branch. CI builds and install-tests every push.
- `master` mirrors upstream. Don't commit here. Sync it with `git fetch upstream && git merge --ff-only upstream/master`.

## What differs from upstream

| Change | Why |
|---|---|
| Releases + installers: `scripts/pack-release.mjs`, `scripts/install.ps1`, `scripts/install.sh`, `.github/workflows/release.yml` | Upstream's install was "download a zip, `npm i -g` from the registry, hope the ids match". Agents installing the fork fell back to upstream, and building from source on the target machine was the only way to get our code. |
| Fixed extension id `ifjjgkpcpjfkfomkpbnkhhblnfgejono`: the public key is committed in `app/chrome-extension/wxt.config.ts`; the bridge's `allowed_origins` lists it plus upstream's `hbdgbgagpkpjffpklnamcljpakneikee` (`native-server/src/scripts/constant.ts`) | Native messaging only talks to extension ids listed in the host manifest. Upstream pinned its id with a key nobody else had, so a clean build got a random id and "Service Not Started". |
| `better-sqlite3` ^12 as an optional dependency, loaded lazily in `agent/db/client.ts` | 11.10 has no Node 24 prebuild on Windows, so `npm i -g` needed Visual Studio Build Tools. Only the agent-chat storage uses it. |
| The release tarball bundles `chrome-mcp-shared` | Upstream fetched its own copy from npm. The bundled copy's `dependencies` are stripped: npm treats a bundled package's dependencies as part of the bundle and leaves the bridge's shared ones (the MCP SDK tree) as empty folders. `pack-release.mjs` refuses to pack if shared's dist ever gains a runtime require. |
| `native-server/src/mcp/mcp-server.ts` builds a new `Server` per connection | Upstream bug #321: the cached singleton throws "Already connected to a transport" for every client after the first, so one `claude mcp list` bricks the endpoint. Upstream PRs #301/#338/#354 were never merged. |
| `serverInfo.version` is the bridge's package version | Lets a client tell which build it reaches; upstream hardcoded `1.0.0`. |
| User-visible text in pt-BR: new `_locales/pt_BR`, `default_locale: 'pt_BR'`, translated hard-coded strings (popup, sidepanel, workflow builder, record-replay, inject scripts, native-server CLI) | Upstream defaulted to `zh_CN`, so any Chrome language without a locale (pt-BR included) showed Chinese. Code comments and the `*_zh.md` docs stay Chinese on purpose. Kept on purpose: Readability's ad/loading regexes (pt words appended) and the multilingual model-warmup texts. |
| The quick-panel and element-picker content scripts clean up on a non-persisted `pagehide` instead of `unload` | `unload` is deprecated and many sites block it via Permissions-Policy. That logged one "Permissions policy violation: unload is not allowed" error per tab in chrome://extensions, and the listener also kept pages out of the back/forward cache. |
| `GET /mcp` no longer pre-writes the SSE headers (`native-server/src/server/index.ts`) | Upstream set `Content-Type` and called `flushHeaders()` before handing the response to the transport, which writes its own headers. With the SDK's newer, hono-based transport that threw `ERR_HTTP_HEADERS_SENT` and printed a 9-line stack trace to stderr for every GET, and clients retry in a loop: on this machine that filled `%LOCALAPPDATA%\mcp-chrome-bridge\logs` with 10 GB in 3 months. The SSE stream never worked either (the standalone stream was closed at once). |
| `forceCloseConnections: true` on the Fastify server (`native-server/src/server/index.ts`) | Now that `GET /mcp` keeps a real SSE stream open, the default `close()` waits for that stream forever (still waiting after 8 s in a stub test, immediate with the option), so the host would stay alive after Chrome disconnects. |
| Log limits: `native-server/src/util/log-limits.ts`, and `run_host.bat` / `run_host.sh` export `MCP_CHROME_LOG_DIR` and `MCP_CHROME_STDERR_LOG` | The launchers write one `native_host_stderr_*.log` per start and nothing ever bounded or removed them. The host now caps what one process writes to stderr and prunes old logs at startup. `run_host.sh` no longer deletes everything past the newest 5 (that removed files a second running bridge still had open). Details below. |

## Extension id and keys

The manifest `key` is the extension's public key; Chrome derives the id from it. It is public by design and lives in
`wxt.config.ts`. The matching private key is only needed to pack a `.crx` or for a first Chrome Web Store upload; it
is kept outside the repo by the maintainer.

`CHROME_EXTENSION_KEY` (env, or `app/chrome-extension/.env.local`) overrides the key. Use it only to build with another
id, for example upstream's key to keep an existing install (and its settings) on `hbdgbgagpkpjffpklnamcljpakneikee`.
A release must never be built that way: `pack-release.mjs` fails when the manifest's id isn't the bridge's
`EXTENSION_ID`. To change the id, change the key in `wxt.config.ts` and `EXTENSION_ID` together, and move the old id
to `LEGACY_EXTENSION_IDS` so installed extensions keep connecting.

## Releasing

1. Bump `version` in `app/native-server/package.json`, `app/chrome-extension/package.json` and the root
   `package.json` (CI refuses a tag that doesn't match), and add a `## vX.Y.Z` section to `CHANGELOG.md`.
2. Commit, then `git tag vX.Y.Z && git push origin main vX.Y.Z`.
3. The workflow builds, runs the installers on clean Windows (PowerShell 5.1, Node 22/24), macOS and Linux
   (Node 20/24) runners, smoke-tests the installed host (`scripts/smoke-bridge.mjs`), and publishes the release with
   the tarball, the extension zip and `SHA256SUMS.txt`. The release notes are that version's CHANGELOG section.

The installers always take the latest release, so a release is live for new installs as soon as it is published.

## Building

```bash
npm i -g pnpm@8                       # the lockfile is v6
pnpm install --frozen-lockfile --ignore-scripts
pnpm run build:shared && pnpm run build:native
pnpm --filter chrome-mcp-server exec wxt prepare
NODE_ENV=production pnpm --filter chrome-mcp-server exec wxt build   # -> app/chrome-extension/.output/chrome-mv3
node scripts/pack-release.mjs         # -> release/ (the same files as a GitHub release)
```

`--ignore-scripts` skips compiling `better-sqlite3`, which the build doesn't need (pnpm 8's bundled node-gyp also
fails on it under Node 24 on Windows). If `.env.local` sets another `CHROME_EXTENSION_KEY`, run the extension build as
`CHROME_EXTENSION_KEY= ... wxt build` to get the fork's id. On Windows, a `store-dir=<path>` line in an untracked
`.npmrc` moves the pnpm store off the system drive.

To try a packed bridge without touching this machine's native-host registration, install it into a scratch prefix with
`npm i -g --prefix <dir> release/mcp-chrome-bridge-*.tgz --ignore-scripts` and start its `dist/index.js` yourself. The
full path (register, doctor, host launched the way Chrome does) is what CI's install-test job covers.

`vue-tsc --noEmit` reports 133 errors that come from upstream (mostly in `tests/`). Compare against that baseline
instead of expecting zero.

## Logs

The launchers log into `%LOCALAPPDATA%\mcp-chrome-bridge\logs` (Windows), `~/Library/Logs/mcp-chrome-bridge` (macOS)
or `$XDG_STATE_HOME/mcp-chrome-bridge/logs` (Linux, default `~/.local/state`), one `native_host_wrapper_*` and one
`native_host_stderr_*` file per start. Limits, all in `util/log-limits.ts` and tunable with environment variables
(`0` turns a limit off):

| Setting | Default | What it does |
|---|---|---|
| `MCP_CHROME_LOG_MAX_MB` | 20 | One process writes at most this much to stderr. After that it logs one notice and drops the rest of that process's output (restart the bridge to log again). |
| `MCP_CHROME_LOG_RETENTION_DAYS` | 14 | At startup, bridge log files older than this are deleted. |
| `MCP_CHROME_LOG_RETENTION_MB` | 200 | At startup, the oldest bridge log files are deleted until the folder is under this total. |
| `MCP_CHROME_LOG_VERBOSE` | off | `1` echoes the Claude / Codex child-process stderr line by line (it can contain prompts and page content). Real errors are logged either way. |

Pruning runs 3 s after startup, in the background, and any failure of it is ignored. It only matches the launchers' own
file names, directly inside the folder; links, junctions and everything else are left alone. It never touches a file
modified in the last 2 hours (24 hours if the launcher did not pass `MCP_CHROME_STDERR_LOG`), and each running host
refreshes its own file's modification time every 10 minutes, so the file of an idle bridge in the other Chrome profile
is not taken for a dead one. On Windows, a file another process still has open cannot be deleted and is skipped.
Nothing in the launchers, the limiter or the pruning writes to stdout (the native-messaging channel).
