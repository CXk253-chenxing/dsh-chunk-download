# v0.6.2 · dsh-chunk-download

**TTS Kernel（Go）+ Rust 工具驱动的 DSH 多协议下载插件**：HTTP/HTTPS（含 HTTP/3）、FTP/FTPS/FTPES、SFTP、Metalink、HLS（VOD + 直播）、DASH、BitTorrent、ED2K；分片并发、断点续传、多源镜像/条带化、限速与分时计划、校验、解析器、后处理、aria2 HTTP/WS/XML-RPC 兼容端点、MCP HTTP，以及工具栏/面板/通知/导出界面。

> 本文档是发布页正文，可直接用于 GitHub Release。构建与接手见 [BUILDING.md](BUILDING.md)。

## 安装

> 在 DSH 里安装（`<profile>` 换成你的 profile 名，例如 `web`、`tui`；也可以直接在 DSH Web 界面 **设置 → 插件 → 添加插件** 里粘贴包名或地址）。

**从 npm 安装（推荐）** — npm 包名为 `dsh-chunk-dl`（npm 注册表不允许包名包含 `download`），只发布无内核插件包；首次需要内核时自动从 GitHub Release 下载并校验 `SHA256SUMS`：

```bash
dsh plugin --profile <profile> add dsh-chunk-dl
# 或固定版本
dsh plugin --profile <profile> add dsh-chunk-dl@0.6.2
```

**从 GitHub 安装** — 直接装仓库源码（需要本机有 git / pnpm），或装 GitHub Release 上的离线包（三选一：无内核 / Linux arm64 内核 / Windows x86 内核）：

```bash
# 仓库源码
dsh plugin --profile <profile> add github:CXk253-chenxing/dsh-chunk-download
# GitHub Release 离线包（按需三选一）
dsh plugin --profile <profile> add https://github.com/CXk253-chenxing/dsh-chunk-download/releases/download/v0.6.2/dsh-chunk-download-0.6.2.tgz
dsh plugin --profile <profile> add https://github.com/CXk253-chenxing/dsh-chunk-download/releases/download/v0.6.2/dsh-chunk-download-0.6.2-linux-arm64-kernel.tar.gz
dsh plugin --profile <profile> add https://github.com/CXk253-chenxing/dsh-chunk-download/releases/download/v0.6.2/dsh-chunk-download-0.6.2-win32-x86-kernel.tar.gz
```

安装完成后在插件面板启用即可；更新时先卸载再重新安装（或安装新版本）。

## 本次更新（v0.6.2，2027-01-02）

- **HTTP/3（QUIC）**：`httpMode` 新增 `h3`（`auto` 仍只在 H1/H2 间测速）；`h3Connections`（默认自动 `min(4, connections)`；1=单连接；2..16 显式）、`h3CongestionControl`（`newreno`/`prague`，默认 NewReno）、`h3MaxStreamWindow`/`h3MaxConnWindow` 调优（默认关闭）；QUIC 失败自动回退 h1/h2；`httpMode` 快照优先展示内核 `appliedHttpMode`。
- **代理 / 登录态 / 压缩**：`proxy` 支持 `socks5://`/`socks5h://`；新增 `cookies`（Netscape/curl 文件，任务私有 jar）与 `saveCookies`（任务结束 0600 原子写回）；非 Range 清单/小文件自动协商解压 `gzip`/`br`/`zstd`。
- **TLS / 认证**：新增 `tlsCAFile`、`tlsClientCert`/`tlsClientKey`（mTLS）、`tlsInsecureSkipVerify`、`netrc`/`netrcFile`、`digestAuth`（401 Digest challenge 自动应答重试）、`ntlmAuth`（NTLMv2 握手，凭据来自 URL userinfo 或 netrc）。
- **镜像 / 媒体**：`stripeMirrors` 多源条带化（分片轮询 + EWMA 吞吐/失败降权 + ETag 不一致剔除）；`subtitles`（HLS/DASH 字幕 → `<name>.<lang>.vtt`）；`audioLang`（DASH 音轨语言）；HLS/DASH 拼接改为预分配输出 + 分片并发 pwrite。
- **定时 / 分时计划**：`startAt` 定时开始；插件配置 `scheduleWindows`（本地时间窗 `[{start,end,days,rate,pause}]`）→ 内核 `serve --schedule-windows`：窗口内限速或暂停（排队任务不启动、运行中任务暂停），窗口外恢复基础全局限速；跨午夜 `end<=start` 按开始日判断；手动暂停/取消不会被窗口结束自动恢复。
- **helper 管理**：`chunk_download_control` 新增 `helper-status`（yt-dlp / gallery-dl / ffmpeg 检测）与 `install-helper name=yt-dlp [version]`（GitHub Release + `SHA2-256SUMS` 校验 fail-closed + 公开镜像回退，装到 `<stateDir>/helpers/yt-dlp/`）；gallery-dl 仅 PyPI 包只检测不自动装；ffmpeg 自动安装未做。
- **插件配置同步**：`ntlmAuth`/`digestAuth` 参数透传；schema 测试覆盖新参数；新增 Digest 认证端到端测试与 `scheduleWindows` 持久化测试。
- **内核侧配套（v0.6.2）**：SOCKS5、Cookie、br/zstd、TLS/netrc/Digest/NTLM、条带化、字幕/音轨、aria2 会话/WebSocket/XML-RPC、`startAt`/`scheduleWindows`、MCP HTTP/SSE 与扩展管理、HTTP/3；FTP 多连接续传 `.part` 校验修复；NDJSON options 白名单补齐 `digestAuth`/`ntlmAuth`。
- **默认 pin**：插件默认内核版本升到 `v0.6.2`（`DEFAULT_KERNEL_VERSION`、`cordis.patch.yml` `kernelVersion`、README 安装命令同步）；NDJSON `api` 仍为 2，`minPlugin` 仍为 `0.6.0`。

## 功能

- **多协议**：HTTP/HTTPS（H1/H2 自动择优，可选 HTTP/3）、FTP/FTPS/FTPES、SFTP、Metalink（`.meta4`）、HLS（VOD + 直播、AES-128 分片流式解密、码率选择、字幕轨）、DASH（SegmentTemplate/List/Base、`$Time$`、音视频双轨并行、纯 Go/Rust 流式合并、ffmpeg 兜底、字幕、`audioLang`）、BitTorrent（`.torrent`/magnet、选文件、做种、tracker 订阅）、ED2K。
- **分片与续传**：默认 16 连接（1–64 可调）、工作窃取、断点续传、可选按段 SHA-256 校验（`verifyResume`）；FTP 多连接分段（REST 不支持时回退单连接）。
- **多源镜像**：`mirrors[]` 探测延迟排序 + 故障切换；`stripeMirrors` 条带化；`autoMirror` 按前缀生成；`githubMirror`/`githubMirrorAuto`；Metalink 首源失败回退。
- **限速与队列**：任务级 + 全局（HTTP 系 / HLS / DASH / BT），运行中可热改；`startAt`/`scheduleWindows` 调度；批量最多 50 条；优先级；超时/重试/失败清理。
- **解析器**：`resolver: auto|ytdlp|js|command|none`；支持视频页、播放列表、网盘分享、FTP 目录树、HTTP 同 host 递归；JS 解析脚本默认由内核内置 goja 沙箱执行，`jsRuntime: auto|goja|node` 可选。
- **下载后处理**：`autoExtract`（zip/7z/rar/tar*，防 Zip Slip/符号链接）、`extractDir`/`extractDelete`、`category`/`autoClassify`、`postScript`、`webhooks`。
- **BT 管理**：`trackers[]`、`trackerSubscriptions[]`、`autoSeed`、`seedOnly`、`btUpload`；`chunk_download_bt` 与状态查询的 peer/分片/流量统计。
- **界面**：工具栏进度条 + 完成提示、会话标题栏进度胶囊、侧边栏入口、任务面板（暂停/继续/重试/取消/导出/清理已完成/全局限速）；多任务总进度；`export` 可把文件送到手机 `Download/DeepSeekHarness`。
- **运行时开关**：`tts-kernel config` 与 MCP `config` 支持 `get/set/unset/toggle/reset`，覆盖 `allowPrivateNetwork`、`blockPrivateNetwork`、`allowHTML`、`maxConcurrent`、`globalRate`、`hostLimit`、`connections`、`minSegmentSize`、`httpMode`、`muxMode`、`proxy`、`autoProxy`、`resolver`、`jsRuntime`、`githubMirrorAuto`、`verifyResume`、`fsync`、`autoExtract`、`autoClassify`、`autoSeed`、`btUpload`、`ftpsInsecure`、`autoMirror`、`githubMirror`、`category`、`scheduleWindows`。

## 内核获取与发布包

- **三种 GitHub Release 包**（npm 包名固定为 `dsh-chunk-dl`，因为 npm 注册表不允许包名包含 `download`）：
  - `dsh-chunk-download-0.6.2.tgz`（与 npm 包 `dsh-chunk-dl` 内容相同）：不内置 Go 内核，只带 Rust 工具；首次需要内核时按需下载（默认推荐）。
  - `dsh-chunk-download-0.6.2-linux-arm64-kernel.tar.gz`：内置 Linux arm64 内核（v0.6.2），适合 Linux arm64 离线使用。
  - `dsh-chunk-download-0.6.2-win32-x86-kernel.tar.gz`：内置 Windows x86（32 位）内核（v0.6.2），适合 Windows x86 离线使用。
- 无内核包首次需要内核时先检查本地缓存（`<stateDir>/bin/<platform>/tts-kernel`）；缓存缺失或不兼容时按 `kernelVersion` 从 [TTS Kernel Releases](https://github.com/CXk253-chenxing/tts-kernel/releases) 下载、校验 `SHA256SUMS` 后缓存使用，并在下载完成后通过设备桥通知用户（`notifyOnKernelDownload`，默认开启）。
- 可用 `kernel` / `TTS_KERNEL` / `kernelDownloadBase` 覆盖；Linux arm64 / Windows x86 内核包直接使用包内 `bin/<platform>/tts-kernel[.exe]`，无需下载。

## 工具

| 工具 | 作用 |
| --- | --- |
| `chunk_download` | 创建下载任务（单 URL/批量、镜像、校验、解析器、递归、解压/分类/脚本/webhook、BT 做种、导出、HTTP/3、Digest/NTLM、条带化、字幕等） |
| `chunk_download_status` | 任务列表 / 单任务状态（含总进度） |
| `chunk_download_control` | 暂停/继续/重试/取消/移除/导出/限速/清理已完成/节点环境/helper-status/install-helper |
| `chunk_download_wait` | 等待任务终态 |
| `chunk_download_probe` | 协议/大小/Range/ETag 探测 |
| `chunk_download_verify` | 本地文件校验 |
| `chunk_download_resolve` | 只解析不下载 |
| `chunk_download_bt` | BT 统计/明细 |
| `chunk_download_rpc` | aria2 JSON-RPC 兼容端点启停/状态 |

## 验证

- 插件：`npm run check` 通过；`npm test` **61 tests：60 pass / 1 skip（未装 React）/ 0 fail**；安全攻击脚本 **27/27**；Rust `cargo test --release` 7/7、clippy 0 warning。
- 内核 v0.6.2：`go test -count=1 ./...` **239 个 Test 全绿**；formal `./formal/run-all.sh --strict` **11/11 PASS**；`gofmt`/`go vet`/`staticcheck`/`deadcode` 0 项。
- 发布包：三包生成并校验 `SHA256SUMS`；内核 Release 9 个平台资产 + `SHA256SUMS`。
