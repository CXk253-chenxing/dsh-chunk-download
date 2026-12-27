[简体中文](README.md) | English

<div align="center">

<img src="icon.svg" width="110" alt="dsh-chunk-download" />

# Chunked Downloader · dsh-chunk-download

**Multi-protocol downloader for DSH / DEEPSEEK_HARNESS — TTS Kernel (Go) + Rust tools**

![license](https://img.shields.io/badge/license-MIT-3DA639?style=flat-square)

</div>

***

> **0.5.0 is a big update**: the download kernel moved to Go (TTS Kernel / `tts-kernel`), protocol probing and checksum
> verification are Rust tools (`dsh-dl-rs`), and both the host and the UI were rewritten.
>
> **Dec 2026 rename**: the kernel was renamed from `dsh-dl` / `dsh-dl-kernel` to **TTS Kernel** (`tts-kernel`, repo `tts-kernel`); historical releases keep `dsh-dl-*` alias assets for older plugins.

## Features

- **Protocols**: HTTP/HTTPS (auto-picks HTTP/1.1 or HTTP/2 by small-sample speed test), FTP/FTPS, SFTP,
  Metalink (.meta4), HLS (VOD + live, AES-128 streamed download with Go streaming decrypt, quality cap), DASH (SegmentTemplate/List/Base, `$Time$`,
  audio+video merged by pure-Go for inputs < 8MiB and by the streaming Rust muxer for larger ones, ffmpeg as last fallback), BitTorrent (.torrent/magnet, file selection, seeding), ED2K (server.met + KAD)
- **Parallel ranges + resume**: 16 connections by default (1–64), resume across restarts, optional per-segment SHA-256 check
- **Mirrors**: `mirrors[]` sorted by measured latency with failover; `autoMirror` from configured prefixes; Metalink fallback
- **Rate limit**: per task and global (HTTP family / HLS / DASH / BT), adjustable at runtime
- **Checksums**: `sha256` / `checksum` (md5, sha1, sha256, sha512; hex, `algo:hex`, SRI) + Rust verify tool
- **Queue / batch / timeout / retries / cleanup on failure**: up to 50 URLs per batch, failures do not affect others
- **Proxy**: manual `proxy`; `autoProxy` routes overseas hosts via proxy, domestic direct
- **Notify / export**: phone notification on completion/failure; `export` drops the file into phone `Download/DeepSeekHarness`
- **UI**: toolbar progress bar + completion toast, session header chip, sidebar entry, task panel
  (pause / resume / retry / cancel / export / clear finished / global rate limit); with multiple tasks it shows
  **aggregate progress** (total downloaded / total size + total speed + ETA); `chunk_download_status` prints an overall line too
- **Agent tools**: `chunk_download`, `chunk_download_status`, `chunk_download_control`, `chunk_download_wait`,
  `chunk_download_probe` (Rust), `chunk_download_verify` (Rust), `chunk_download_resolve` (resolve only, no download),
  `chunk_download_bt` (BT tracker / peer / piece stats), `chunk_download_rpc` (start / inspect / stop an aria2 JSON-RPC endpoint)
- **New in 0.6.0**:
  - **Resolver**: `resolver: auto|ytdlp|js|command|none` plus `resolverScript` / `resolverCommand` / `resolverPath`;
    parses video pages, playlists (`playlist`) and netdisk shares (`netdisk`); resolved URLs are still downloaded by the kernel
  - **DASH A/V mux (picked by input size)**: `muxMode: auto|purego|ffmpeg|none`; `auto` picks pure Go for inputs
    below 8MiB (no process spawn; measured ~2x faster at 0.5MB) and the bundled `dsh-dl-rs mux` helper for 8MiB and
    above (keeps only sample metadata, peak memory stays ~3MB while pure Go adds ~70MB at 42MB input), falls back to
    the other built-in path, then ffmpeg, then keeps separate tracks; `purego` stays pure Go
  - **HLS segment memory/speed optimization**: HLS segments stream to disk instead of buffering up to 64MiB per segment;
    AES-128 segments always use Go streaming decryption (128KiB buffer; ARMv8 hardware AES measured 507-574 MB/s for
    4-48MiB segments); the bundled `dsh-dl-rs decrypt` helper reaches 230-479 MB/s after its ILP rewrite and is kept
    for explicit/test use, since Go stays faster and equally memory-bounded. HTTP still goes through Go's safe client;
    key/IV are passed via environment variables, never argv. Segment concurrency raised to 16.
  - **Download speed**: HTTP primary/mirror probes run concurrently, clients/transports are reused across tasks by
    security/routing key, transport read buffer is 256KiB, small-file H1/H2 sampling uses less traffic, and the default
    min segment size is 512KiB. DASH segments stream to disk and video/audio tracks download in parallel. FTP supports
    multi-connection range downloads with per-segment resume (fallback to a single connection when REST is unavailable);
    FTP/SFTP use a 1MiB buffer (SFTP uses `File.WriteTo` with concurrent reads). BT/ED2K peer and connection limits were raised.
  - **Runtime switches (CLI / MCP)**: `tts-kernel config` and the MCP `config` tool support get/set/unset/toggle/reset for
    `allowPrivateNetwork`, `allowHTML`, `maxConcurrent`, `globalRate`, `hostLimit`, `connections`, `minSegmentSize`,
    `httpMode`, `muxMode`, `proxy`, `autoProxy`, `resolver`, `jsRuntime`, `githubMirrorAuto`, `verifyResume`, `fsync`,
    `autoExtract`, `autoClassify`, `autoSeed`, `btUpload`, `ftpsInsecure`, `autoMirror`, `githubMirror`, `category`; values
    persist in `stateDir/settings.json` and apply to new tasks (rate/concurrency/hostLimit take effect immediately).
    BT also accepts `btUpload` per task (allow upload while downloading; default pure download).
  - **BT management**: custom `trackers[]`, `trackerSubscriptions[]` (text/JSON/bencode, fetched and merged), `autoSeed`
    (seeds in the background after completion), `seedOnly`; `chunk_download_bt` / status show peer, piece and traffic stats
  - **FTP / FTPES directory trees and recursive downloads**: `recursive`, `maxDepth`, `maxFiles`, `includePattern` /
    `excludePattern`; `ftps://` and `ftpes://` use explicit AUTH TLS + PROT P, `ftpsInsecure` for self-signed certs
  - **GitHub mirrors**: `githubMirror` prefix / `githubMirrorAuto` built-in candidates merged into `mirrors` failover
  - **Post-processing**: `autoExtract` (zip / 7z / rar / tar*, Zip-Slip and symlink safe), `extractDir`, `extractDelete`,
    `category` / `autoClassify`, `postScript` (file path as argv[1] + `TTS_*` env vars, no shell), `webhooks` completion callback
- **Share-page / HTML protection (new)**: when a known netdisk/video share page falls back to direct download (no yt-dlp/resolver)
  and the probe sees HTML, the task fails with a hint to install yt-dlp or use a resolver script instead of saving the page as
  `completed` (`allowHTML: true` or a `.html/.htm` URL opts in; Range 206 and gzip HTML are detected). `allowHTML` /
  `allowPrivateNetwork` are available as config and per-task options.
- **SSRF guard (new)**: private/loopback/link-local/cloud-metadata/CGNAT targets are rejected by default (including redirects,
  HLS/DASH segments and Metalink mirrors; dialing by resolved IP prevents DNS rebinding); loopback-origin tasks may use loopback;
  set `allowPrivateNetwork: true` / `--allow-private` for LAN/NAS sources.
- **Android support (new)**: `platformKey()`/`kernelAssetName()` detect Android (Termux, DSH Android container, `TTS_PLATFORM`),
  bundle `bin/android-arm64/tts-kernel` and `bin/android-arm64/dsh-dl-rs`, and map Release assets `tts-kernel-android-*`.
- **Kernel MCP (new)**: the kernel exposes `tts-kernel mcp` (MCP stdio server with `download/status/wait/control/probe/resolve/bt/verify/extensions/protocols/config/rpc`);
  the plugin keeps its NDJSON `serve` access unchanged.
- **aria2 JSON-RPC on demand (new)**: `chunk_download_rpc {action: start|status|stop, listen?, secret?}` starts the
  aria2-compatible endpoint inside the plugin's `serve` process (default `127.0.0.1:6800`; non-loopback listeners require a
  `secret`, which is never echoed). The standalone `tts-kernel rpc` subcommand remains available; the plugin does not start
  RPC implicitly.
- **Hardened startup / supply chain (new)**: `SHA256SUMS` verification for downloaded kernels is mandatory (fail-closed;
  `allowUnverifiedKernel` opts out; custom download bases are verified too); downloaded kernels must report their own version;
  Node installation verifies `SHASUMS256.txt` (`allowUnverifiedNode` opts out); version handshake warns on incompatible kernels.
- **Auto-provisioned Go kernel**: a `bin/<os>-<arch>/tts-kernel` is bundled (linux-arm64 and android-arm64 in this repo); on other
  platforms (or if missing) the plugin downloads the matching binary from
  [TTS Kernel releases](https://github.com/CXk253-chenxing/tts-kernel/releases) and caches it under
  `~/.dsh/chunk-download/bin/<platform>/`. Override with config `kernel`, env `TTS_KERNEL` (legacy `DSH_DL_KERNEL`) or `kernelDownloadBase`
- **Platforms**: `android-arm64` (bundled/Termux/DSH Android container), `linux-arm64 / linux-x64 / linux-x86 (386)`, `darwin-arm64 / darwin-x64`, `win32-x64 / win32-x86 (386)`
  (x86 uses the kernel release 386 assets; auto-selected since 0.5.4. Rust tools exist for linux-arm64/x64 only; on x86
  `probe` falls back to Go `detect`)
- **No Go / Rust / Cargo toolchain is needed at runtime**: the Go kernel and Rust tools are prebuilt binaries
  (linux-arm64 and android-arm64 are bundled; other platforms download and cache the kernel automatically). A Go environment is only
  needed to build the kernel from source; a stock Android device has no Go and still runs the prebuilt kernel.

## Speed (measured)

**Local loopback, 512 MB (2026-12-20 independent review, no public-network jitter):**

| Metric | Plugin group (DSH) | Kernel CLI |
| --- | --- | --- |
| 5-run average | **51.5 MB/s** | **64.9 MB/s** |
| 5 runs | 57.1 / 57.1 / 54.7 / 39.5 / 49.3 | 65.2 / 66.6 / 66.1 / 59.3 / 67.4 |
| Best of 3 extremes | 61.2 MB/s | 65.5 MB/s |

- 512 MB file, 16 connections, local Go file server (no NIC); the plugin is ~26% slower than the CLI (NDJSON progress overhead), gap narrows to ~7% on sustained transfers
- End-to-end average (size / wall time). **Instantaneous progress-bar samples are not throughput** (they can exceed 100 MB/s)

**Public network, 92 MB `node-v22.0.0.tar.gz`, 16 connections (auto HTTP/1.1 vs HTTP/2):**

| Mirror | **Go kernel** | aria2 (`-x16 -s16 -k1M`) |
| --- | --- | --- |
| Huawei Cloud | **18.6 MB/s** | 10.9 MB/s |
| npmmirror | **23.5 MB/s** | 9.7 MB/s |
| Tencent Cloud | **21.4 MB/s** | 9.6 MB/s |
| Aliyun | **10.6 MB/s** (auto HTTP/2) | fails |

## Security

- **File names**: plain file names only (no `/`, `\`, `..`); nothing is written outside the download directory
- **Directory allowlist**: `dir` must stay under `allowedDirRoots` (default: the configured `dir`; add more roots in config)
- **Verify paths**: `chunk_download_verify` `path` is restricted to `allowedDirRoots` too
- **Headers**: `Host` / `Content-Length` / `Transfer-Encoding` etc. cannot be overridden; CR/LF rejected
- **Web routes**: `/chunk-download/{tasks,control,ui-log}` enforce same-origin (loopback Host, same Origin, no `Sec-Fetch-Site: cross-site`); optional `webToken`
- **Kernel pin**: downloads `releases/download/<kernelVersion>/` (currently `v0.5.4`) and checks the reported version; set empty to follow `latest`

## References & thanks

- [TTS Kernel](https://github.com/CXk253-chenxing/tts-kernel) — the Go download kernel source (MIT; Tread The Sky)
- [YunX](https://github.com/CYQawa/YunX) — original inspiration (0.1–0.4 design)
- [Gopeed](https://github.com/GopeedLab/gopeed) / [goed2k](https://github.com/monkeyWie/goed2k) (MIT) — ED2K client
- [anacrolix/torrent](https://github.com/anacrolix/torrent) (MPL-2.0) — BitTorrent
- [jlaffaye/ftp](https://github.com/jlaffaye/ftp), [pkg/sftp](https://github.com/pkg/sftp) — FTP / SFTP
- [reqwest](https://github.com/seanmonstar/reqwest), RustCrypto (md-5 / sha1 / sha2) — Rust tools
- Competing plugins dsh-smart-dl / dlx-downloader / dsh-downloader — feature comparison & inspiration
- DEEPSEEK_HARNESS / DSH — plugin system, UI slots and theme

## License

**MIT**. The new implementation (Go kernel, Rust tools, host and UI) is rewritten from scratch and no longer
uses the old AGPL license; all dependencies are permissive (MIT / Apache-2.0 / BSD), except anacrolix/torrent
(MPL-2.0), used only as a library dependency.
