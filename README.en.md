[简体中文](README.md) | English

<div align="center">

<img src="icon.svg" width="110" alt="dsh-chunk-download" />

# Chunked Downloader · dsh-chunk-download

**Multi-protocol downloader for DSH / DEEPSEEK_HARNESS — TTS Kernel (Go) + Rust tools**

![license](https://img.shields.io/badge/license-MIT-3DA639?style=flat-square)
![go](https://img.shields.io/badge/kernel-Go-00ADD8?style=flat-square&logo=go&logoColor=white)
![rust](https://img.shields.io/badge/tools-Rust-DEA584?style=flat-square&logo=rust&logoColor=white)

</div>

***

> **Docs**: [Building & handover](docs/BUILDING.md) · [Release page](docs/RELEASE_PAGE.md) · [TTS Kernel](https://github.com/CXk253-chenxing/tts-kernel) ([kernel building](https://github.com/CXk253-chenxing/tts-kernel/blob/main/docs/BUILDING.md) · [kernel release page](https://github.com/CXk253-chenxing/tts-kernel/blob/main/docs/RELEASE_PAGE.md))

## Install

> Install into a DSH profile (`<profile>` is your profile name, e.g. `web` or `tui`; or use the DSH Web UI: **Settings → Plugins → Add plugin** and paste the package name or address).

**From npm (recommended)** — the npm package is `dsh-chunk-dl` (npm forbids `download` in package names); it ships the no-kernel package only and downloads + verifies the kernel from GitHub Releases on first use:

```bash
dsh plugin --profile <profile> add dsh-chunk-dl
# or pin a version
dsh plugin --profile <profile> add dsh-chunk-dl@0.6.1
```

**From GitHub** — install the repository directly (requires git / pnpm), or install one of the GitHub Release packages (no-kernel / Linux arm64 kernel / Windows x86 kernel):

```bash
# repository source
dsh plugin --profile <profile> add github:CXk253-chenxing/dsh-chunk-download
# GitHub Release packages (pick one)
dsh plugin --profile <profile> add https://github.com/CXk253-chenxing/dsh-chunk-download/releases/download/v0.6.1/dsh-chunk-download-0.6.1.tgz
dsh plugin --profile <profile> add https://github.com/CXk253-chenxing/dsh-chunk-download/releases/download/v0.6.1/dsh-chunk-download-0.6.1-linux-arm64-kernel.tar.gz
dsh plugin --profile <profile> add https://github.com/CXk253-chenxing/dsh-chunk-download/releases/download/v0.6.1/dsh-chunk-download-0.6.1-win32-x86-kernel.tar.gz
```

After installation, enable the plugin in the plugin panel; to update, uninstall and reinstall (or install the newer version).


## Features

- **Protocols**: HTTP/HTTPS (auto HTTP/1.1 vs HTTP/2 by small-sample speed test; optional HTTP/3/QUIC via `httpMode: "h3"` (HTTPS only, no proxy, preferred on weak networks with automatic h1/h2 fallback; defaults to `min(4, connections)` QUIC connections per host, `h3Connections:1` disables pooling; `h3CongestionControl`/`h3MaxStreamWindow`/`h3MaxConnWindow` are off by default; requires a kernel with h3 support)), FTP/FTPS/FTPES, SFTP, Metalink (`.meta4`), HLS (VOD + live, AES-128 streamed decrypt, quality cap), DASH (SegmentTemplate/List/Base, `$Time$`, parallel A/V tracks, size-based pure-Go/Rust streaming mux with ffmpeg fallback), BitTorrent (`.torrent`/magnet, file selection, seeding, tracker subscriptions), ED2K (server.met + KAD).
- **Ranges + resume**: 16 connections by default (1–64), work stealing, resume across restarts, optional per-segment SHA-256 check (`verifyResume`); FTP multi-connection ranges (single-connection fallback when REST is unavailable).
- **Mirrors**: `mirrors[]` sorted by probed latency with failover; `autoMirror` from prefixes; `githubMirror`/`githubMirrorAuto`; Metalink fallback; `stripeMirrors` stripes Range segments across mirrors (mirrors with a different ETag are dropped).
- **Rate limits & queue**: per task and global (HTTP family / HLS / DASH / BT), adjustable at runtime; batches up to 50 URLs; priority; timeout/retry/cleanup.
- **Resolver**: `resolver: auto|ytdlp|js|command|none`; video pages, playlists (`playlist`), netdisk shares (`netdisk`), FTP directory trees, same-host HTTP recursion; JS scripts run in the kernel's built-in **goja** sandbox by default (no Node.js needed), with `jsRuntime: auto|goja|node`; `chunk_download_resolve` parses without downloading.
- **Post-processing**: `autoExtract` (zip/7z/rar/tar*, Zip-Slip and symlink safe), `extractDir`/`extractDelete`, `category`/`autoClassify`, `postScript` (file path as argv[1] + `TTS_*` env vars, no shell), `webhooks`.
- **BT management**: `trackers[]`, `trackerSubscriptions[]` (text/JSON/bencode), `autoSeed`, `seedOnly`, peer/piece/traffic stats in `chunk_download_bt` and `chunk_download_status`.
- **UI**: toolbar progress bar + completion toast, session header chip, sidebar entry, task panel (pause/resume/retry/cancel/export/clear finished/global rate limit); aggregate progress for multiple tasks; `export` sends files to phone `Download/DeepSeekHarness`.
- **Helper management**: `chunk_download_control {action:"helper-status"}` reports whether yt-dlp / gallery-dl / ffmpeg are available; `{action:"install-helper", name:"yt-dlp", version?}` downloads yt-dlp from GitHub Release through the kernel with `SHA2-256SUMS` SHA-256 verification (fail-closed; installed to `<stateDir>/helpers/yt-dlp/`, default 2026.12.12; falls back to public GitHub mirrors when direct access fails). gallery-dl only ships a PyPI package (no binary assets), so it is detected but not auto-installed.
- **Scheduled start**: `startAt` (Unix ms; the task stays queued until then and starts automatically).
- **Time-window schedule**: plugin config `scheduleWindows` (array or JSON string, passed to the kernel as `--schedule-windows`): local-time windows `[{start,end,days,rate,pause}]` apply a global rate limit or pause downloads inside the window and restore the base global rate outside; overnight windows use `end <= start` with `days` referring to the start day; tasks paused/canceled manually are never auto-resumed.
- **DASH audio track**: `audioLang` (empty = highest bandwidth; e.g. zh/en); unknown languages fall back to the highest bandwidth.
- **TLS/auth**: `tlsCAFile` (custom CA PEM), `tlsClientCert`/`tlsClientKey` (mTLS), `tlsInsecureSkipVerify` (explicitly skip verification; dangerous, default false); `netrc`/`netrcFile` (Basic Auth from netrc when the request has no Authorization header); `digestAuth` (on 401 + Digest challenge, compute Digest Authorization per RFC 2617/7616 and retry once; MD5/MD5-sess/SHA-256/SHA-256-sess; credentials from URL userinfo or netrc; GET/HEAD only); `ntlmAuth` (complete NTLMv2 handshake when the server requests NTLM/Negotiate; credentials from URL userinfo or netrc; NTLMv2 only).
- **Runtime switches**: `tts-kernel config` and MCP `config` support `get/set/unset/toggle/reset` for `allowPrivateNetwork`, `blockPrivateNetwork`, `allowHTML`, `maxConcurrent`, `globalRate`, `hostLimit`, `connections`, `minSegmentSize`, `httpMode`, `muxMode`, `proxy`, `autoProxy`, `resolver`, `jsRuntime`, `githubMirrorAuto`, `verifyResume`, `fsync`, `autoExtract`, `autoClassify`, `autoSeed`, `btUpload`, `ftpsInsecure`, `autoMirror`, `githubMirror`, `category`.
- **Kernel entry points**: `tts-kernel serve` (NDJSON over stdio, used by the plugin) / `tts-kernel mcp` (MCP stdio) / `tts-kernel rpc` (standalone aria2 JSON-RPC); `chunk_download_rpc` can start/stop an aria2 endpoint inside the plugin's serve process (default `127.0.0.1:6800`; non-loopback listeners require a secret).

## Tools

| Tool | Purpose |
| --- | --- |
| `chunk_download` | Create download tasks (single/batch, mirrors, checksum, resolver, recursive, post-processing, BT seeding, export) |
| `chunk_download_status` | Task list / single task status (with aggregate progress) |
| `chunk_download_control` | Pause/resume/retry/cancel/remove/export/limit/clear finished/node environment |
| `chunk_download_wait` | Wait for a terminal state (including post-processing) |
| `chunk_download_probe` | Protocol/size/Range/ETag/filename/HTML probe (Rust) |
| `chunk_download_verify` | Verify a local file (md5/sha1/sha256/sha512; Rust) |
| `chunk_download_resolve` | Resolve only (yt-dlp/JS/command/recursive) |
| `chunk_download_bt` | BT tracker/peer/piece/traffic stats |
| `chunk_download_rpc` | Start/inspect/stop an aria2 JSON-RPC compatible endpoint |

## Interfaces

- **NDJSON `serve`**: `add`, `list`, `pause`, `resume`, `cancel`, `retry`, `remove`, `limit`, `resolve`, `version`, `btstats`, `extensions`, `register`, `unregister`, `rpc-start`, `rpc-status`, `rpc-stop`, `shutdown`; requests may carry `rid` and receipts echo it.
- **MCP**: `tts-kernel mcp` exposes MCP stdio (JSON-RPC 2.0) with tools `download`, `status`, `wait`, `control`, `probe`, `resolve`, `bt`, `verify`, `extensions`, `protocols`, `config`, `rpc`; `chunk_download*` aliases are accepted.
- **aria2 JSON-RPC**: `tts-kernel rpc` standalone, or start/stop at runtime via `chunk_download_rpc` / MCP `rpc` / NDJSON `rpc-start`; default `127.0.0.1:6800/jsonrpc`; supports `addUri`/`addTorrent`/`addMetalink`/`tellStatus`/`tellActive`/`tellWaiting`/`tellStopped`/`pause`/`unpause`/`remove`/`getGlobalStat`/`changeGlobalOption`/`system.multicall` etc.; non-loopback listeners require `secret` and receipts only return `secretSet`.
- **Web routes**: `/chunk-download/tasks`, `/chunk-download/control`, `/chunk-download/ui-log` (same-origin/loopback checks, optional `webToken`).
- **Platforms**: `linux-arm64 / linux-x64 / linux-x86(386)`, `darwin-arm64 / darwin-x64`, `win32-x64 / win32-x86(386)`, `android-arm64 / android-x64`; prebuilt Rust tools: `linux-arm64 / linux-x64 / android-arm64 / win32-x64 / win32-x86` (macOS has no prebuilt Rust tool; build it with `docs/BUILDING.md`. Without the Rust tool, `probe` falls back to Go `detect`, `verify` is unavailable, and DASH merging falls back to pure Go/ffmpeg).

## Install and run

- Runtime needs only Node.js >= 20; no Go/Rust/Cargo toolchain required.
- **Three release packages** (GitHub Release; npm package name `dsh-chunk-dl`):
  - `dsh-chunk-download-<version>.tgz` (same content as the npm package; npm name `dsh-chunk-dl`): **no Go kernel**, only Rust tools; the kernel is downloaded on first use (default and recommended for most platforms).
  - `dsh-chunk-download-<version>-linux-arm64-kernel.tar.gz`: bundles the **Linux arm64** kernel for offline use.
  - `dsh-chunk-download-<version>-win32-x86-kernel.tar.gz`: bundles the **Windows x86 (32-bit)** kernel for offline use.
  - Other platforms (Windows x64, Linux x64/386, macOS, Android) use the no-kernel package and download the matching kernel on first use; `kernel` / `TTS_KERNEL` can override it. The npm package name is fixed to `dsh-chunk-dl` (npm rejects package names containing `download`); npm publishes only the no-kernel plugin package, and kernel binaries come from GitHub Releases.
- For the no-kernel package, first use checks the local cache (`<stateDir>/bin/<platform>/tts-kernel`, default `~/.dsh/chunk-download/bin/<platform>/tts-kernel`); when missing or incompatible it downloads the matching binary for `kernelVersion` from [TTS Kernel Releases](https://github.com/CXk253-chenxing/tts-kernel/releases), verifies `SHA256SUMS`, caches it, and notifies the user through the device bridge once the download finishes (`notifyOnKernelDownload`, on by default). Override with `kernel` / `TTS_KERNEL` / `kernelDownloadBase`.
- Rust tools are bundled as `bin/<platform>/dsh-dl-rs` in all three packages (`linux-arm64` / `linux-x64` / `android-arm64` / `win32-x64` / `win32-x86`); the Linux arm64 kernel package adds `bin/linux-arm64/tts-kernel`, and the Windows x86 kernel package adds `bin/win32-x86/tts-kernel.exe`.

## Speed

```bash
node bench/speedup.mjs 4                         # throttled simulation: 256KB/s per connection, 1 vs 8 connections
node bench/real.mjs <url> --conn 1,4,8,16        # real network: compare connection counts
```

Reference output (`node bench/speedup.mjs 4`, 4MB file, aarch64 Linux; server simulates ~256KB/s per connection):

| Connections | Time | Average throughput | Segments |
| --- | --- | --- | --- |
| 1 | 16.26s | 0.25 MB/s | 1 |
| 8 | 2.20s | 1.82 MB/s | 8 |
| Speedup | — | **7.40×** | — |

Real-world speedup depends on whether the server throttles per connection; public-network results depend on egress bandwidth and CDN policy — use the current output of `bench/real.mjs`. Do not compare progress-bar instantaneous samples with end-to-end averages.

## Security

- **SSRF guard (off by default)**: private/loopback targets are allowed by default (LAN NAS, split-DNS domains, internal addresses returned by resolvers work normally); enable with `blockPrivateNetwork: true` / `--block-private` / `TTS_BLOCK_PRIVATE_NETWORK=1` to reject private/loopback/link-local/cloud-metadata/CGNAT targets, including redirects, HLS/DASH segments, Metalink mirrors, FTP/FTPS/SFTP targets, and Webhook callbacks (and their redirects); dialing uses the resolved IP against DNS rebinding; when enabled, `allowPrivateNetwork: true` / `--allow-private` opts back in (loopback-origin tasks may use loopback). With a proxy the final target is resolved by the proxy, so local checks cannot guarantee what the proxy resolves; only use trusted proxies in strict mode.
- **HTML/share-page protection**: when a known netdisk/video share page has no resolver and the probe sees HTML, the task fails with a hint instead of saving the page as completed; `allowHTML` opts in; `.html/.htm` URLs are treated as explicit web pages.
- **Filenames & paths**: `filename` accepts a plain filename only (rejects separators, `..`, control chars, Windows-invalid chars and reserved device names); `dir`, `verify path`, `export`, and `remove` paths are constrained by `allowedDirRoots` and realpath checks; symlinks are rejected before writing.
- **Fail-closed whitelists**: explicit `allowedDirRoots` / `allowedLocalRoots` with empty/invalid/all-invalid entries refuse to start; kernel `--allow-dir` behaves the same. The plugin passes `--dir <options.dir>` and `--allow-dir <allowedDirRoots>` to the kernel; `passAllowDir: false` disables the allow-dir flags for older kernels.
- **Headers**: `Host`/`Content-Length`/`Transfer-Encoding` and CR/LF are rejected; count/size limits apply; `probe` headers are validated too.
- **Web routes**: same-origin/loopback checks, `Sec-Fetch-Site: cross-site` rejected, `Origin` must match when present; optional `webToken`; `ui-log` is single-line and size-limited.
- **Supply chain**: `SHA256SUMS` for the kernel release is mandatory (missing/mismatch refused by default; `allowUnverifiedKernel` opts out; custom download bases are verified too); the kernel must report its own version; cached digests are checked strictly (a missing/malformed/mismatching `.sha256` discards the cache and re-downloads); downloads are hash- and version-verified in a temporary file before being published to the cache path under in-process and cross-process file locks, with a sidecar digest recorded even for `allowUnverifiedKernel` downloads so they are reused instead of re-downloaded; Node installation verifies `SHASUMS256.txt`.
- **Kernel side**: SFTP verifies `~/.ssh/known_hosts` by default (missing file refuses; only `sshInsecureIgnoreHostKey` skips); extraction rejects Zip Slip/symlinks/overwrites and caps entry count; cross-host subrequests drop sensitive headers; redirects are capped and stripped cross-origin; HLS/DASH segment count/size/concurrency are capped; ffmpeg uses a temp file + `-nostdin` + `-protocol_whitelist file,pipe`; aria2 RPC rejects cross-site Origin, non-loopback Host without a secret, and invalid JSONP.
- **Security regression**: `node scripts/security-attack.mjs` covers 24 attack cases (path traversal, symlinks, whitelists, headers, protocol hardening, etc.).

## Tests

```bash
npm run check                         # JS syntax check
npm test                              # plugin/kernel client/client logic/UI render
node scripts/security-attack.mjs      # 24 security regression cases
node bench/speedup.mjs 4              # local throttled benchmark

cd rust && cargo test --release && cargo clippy --release
cd tts-kernel && go vet ./... && go test -count=1 ./...
```

- `npm test` uses a loopback HTTP file server and does not access the internet; the UI render case is skipped when React is not installed.
- Kernel tests include protocol and NDJSON/aria2 e2e; the real-network ED2K case requires `DSH_E2E_ED2K_LINK` and is skipped otherwise.
- Test and benchmark numbers vary by environment; use the current repository output before a release.

**Release verification (2026-12-30, aarch64 Linux / Android proot)**: `npm test` **59** tests (**58** passed + 1 skipped without React), `npm run check` passed, security regression **27/27**, Rust **7/7** with clippy clean, kernel **171** tests green with all-protocol e2e **16/16**; local throttled benchmark **7.32×** (16.42s → 2.24s, measured under 0.6.0 in the same environment). Public 92.33MB file (retested before 0.6.0 release): Tuna 48 connections **17.24MB/s**, Aliyun 32 connections **9.65MB/s**; the 2026-12-28 peaks in the same environment were **45.73MB/s** / **31.72MB/s** (environment speed test 331.27Mbps; CDN/time-of-day variance is significant).

## Docs

- [Building & handover](docs/BUILDING.md) — layered build, interfaces, pitfalls, tests, handover checklist
- [Release page](docs/RELEASE_PAGE.md) — release notes for this version
- Kernel: [building](https://github.com/CXk253-chenxing/tts-kernel/blob/main/docs/BUILDING.md) · [release page](https://github.com/CXk253-chenxing/tts-kernel/blob/main/docs/RELEASE_PAGE.md) · [MCP](https://github.com/CXk253-chenxing/tts-kernel/blob/main/docs/mcp.md) · [aria2 RPC](https://github.com/CXk253-chenxing/tts-kernel/blob/main/docs/aria2-rpc.md) · [NDJSON](https://github.com/CXk253-chenxing/tts-kernel/blob/main/docs/ndjson-protocol.md)

## Acknowledgements

- [TTS Kernel](https://github.com/CXk253-chenxing/tts-kernel) — the Go download kernel (MIT)
- [YunX](https://github.com/CYQawa/YunX) — original inspiration
- [Gopeed](https://github.com/GopeedLab/gopeed) / [goed2k](https://github.com/monkeyWie/goed2k) (MIT) — ED2K client
- [anacrolix/torrent](https://github.com/anacrolix/torrent) (MPL-2.0) — BitTorrent
- [jlaffaye/ftp](https://github.com/jlaffaye/ftp), [pkg/sftp](https://github.com/pkg/sftp) — FTP / SFTP
- [reqwest](https://github.com/seanmonstar/reqwest), RustCrypto (md-5 / sha1 / sha2) — Rust tools
- DEEPSEEK_HARNESS / DSH — plugin mechanism, UI slots and theme

## License

**MIT**. The Go kernel, Rust tools, host, and UI are rewritten code; dependencies keep their own licenses (MIT / Apache-2.0 / BSD; `anacrolix/torrent` is MPL-2.0 as a library dependency).
