# Changelog

版本号遵循 [SemVer](https://semver.org/lang/zh-CN/)；本项目处于 `0.x`，接口仍可能调整。

## [0.6.2] - 2027-01-02

- **HTTP/3（QUIC）支持**：插件 `httpMode` 枚举新增 `h3`（`auto` 仍只在 H1/H2 间测速选择，不会默认走 QUIC）。`h3` 仅对 HTTPS 且未配置代理的请求启用，服务端不支持/QUIC 握手失败时自动回退 HTTP/1.1（`http2: true` 时回退 HTTP/2）；任务快照 `httpMode` 优先展示内核 `appliedHttpMode`，可看出是否真的走成 `h3`。需要带 HTTP/3 支持的新内核版本（0.6.1 内核会把未知的 `h3` 当 h1 处理）。
- **HTTP/3 多连接与调优参数**：新增 `h3Connections`（默认自动 `min(4, connections)`；1=单连接；2..16 显式）、`h3CongestionControl`（`newreno`/`prague`，默认关闭=NewReno；quic-go 无 BBR）、`h3MaxStreamWindow`、`h3MaxConnWindow`（默认关闭=quic-go 6MiB/15MiB）。多连接用于弱网丢包隔离；CC/流控调优默认不设置，不改变现有行为。
- **SOCKS5 代理 / Cookie / 压缩**：`proxy` 支持 `socks5://` / `socks5h://`（含用户名密码认证；`socks5h` 由代理解析 DNS）；新增 `cookies`（Netscape/curl 格式文件，任务私有 cookie jar）与 `saveCookies`（任务结束原子写回，0600）；非 Range 清单/小文件请求自动协商解压 `gzip`/`br`/`zstd`（单流下载无视协商的压缩响应也会解压）。
- **DASH 音轨语言**：新增 `audioLang`（空=最高码率；如 zh/en；不存在语言回退最高码率）。
- **定时开始**：新增 `startAt`（Unix 毫秒）：到点前任务保持 queued，到点自动开始。
- **分时计划**：插件配置 `scheduleWindows`（本地时间窗 `[{start,end,days,rate,pause}]`）→ 内核 `serve --schedule-windows`：窗口内限速或暂停（排队任务不启动），窗口外恢复基础全局限速；跨午夜按开始日判断。
- **TLS/认证**：新增 `tlsCAFile`（自定义 CA PEM）、`tlsClientCert`/`tlsClientKey`（mTLS）、`tlsInsecureSkipVerify`（显式跳过校验）、`netrc`/`netrcFile`（Basic Auth，显式 Authorization 优先）、`digestAuth`（401 Digest challenge 自动应答重试，MD5/MD5-sess/SHA-256/SHA-256-sess）、`ntlmAuth`（NTLMv2 握手，凭据来自 URL userinfo 或 netrc；仅 NTLMv2）。
- **HLS/DASH 字幕**：新增 `subtitles` 参数（`all` 或逗号分隔语言码如 `zh,en`），下载字幕轨保存为 `<name>.<lang>.vtt`（合并 WebVTT 分片；失败记 `postStatus` 不中断主下载）。
- **多源镜像条带化**：新增 `stripeMirrors`（默认 false）：Range 分片轮流分给多个镜像源并行下载，失败/慢源降权；条带化时主源与镜像 ETag 不一致的镜像会被剔除。
- **helper 管理**：`chunk_download_control` 新增 `helper-status` / `install-helper`：查看 yt-dlp / gallery-dl / ffmpeg；`install-helper name=yt-dlp [version]` 从 GitHub Release 下载并校验 `SHA2-256SUMS`（fail-closed；直连不通走公开镜像前缀），装到 `<stateDir>/helpers/yt-dlp/`；gallery-dl 仅 PyPI 包，只检测不自动安装。
- **发布包与验证（2027-01-02）**：GitHub Release 发布三个包——无内核 `dsh-chunk-download-0.6.2.tgz`、Linux arm64 内核包 `dsh-chunk-download-0.6.2-linux-arm64-kernel.tar.gz`、Windows x86 内核包 `dsh-chunk-download-0.6.2-win32-x86-kernel.tar.gz`；npm 包 `dsh-chunk-dl` 只发布无内核插件包。插件默认 pin 内核 `v0.6.2`（`DEFAULT_KERNEL_VERSION` / `cordis.patch.yml` `kernelVersion` / README 安装命令同步）；内核 `v0.6.2` 发布 9 个 `tts-kernel-*` 资产与 `SHA256SUMS`。验证：插件 `npm test` **61** 项（**60** 通过 + 1 项未装 React 跳过）、安全回归 **27/27**、Rust **7/7**、内核 **239** 个测试全绿 + formal **11/11**。

## [0.6.1] - 2026-12-30

- **发布包与验证（2026-12-30）**：GitHub Release 发布三个包——无内核 `dsh-chunk-download-0.6.1.tgz`、Linux arm64 内核包 `dsh-chunk-download-0.6.1-linux-arm64-kernel.tar.gz`、Windows x86 内核包 `dsh-chunk-download-0.6.1-win32-x86-kernel.tar.gz`；npm 包名 `dsh-chunk-dl` 只发布无内核插件包。插件默认 pin 内核 `v0.6.1` 与 `cordis.patch.yml` 的 `kernelVersion` 同步；内核 `v0.6.1` 发布 9 个 `tts-kernel-*` 资产与 `SHA256SUMS`。验证：插件 `npm test` **59** 项（**58** 通过 + 1 项未装 React 跳过）、安全回归 **27/27**、Rust **7/7**、内核 **171** 个测试全绿 + e2e **16/16**。
- **联合回归审查追加修复（子代理 ×3 + 主会话交叉核查）**：
  - 缓存：跨进程 `.lock` + 同进程按路径串行锁，杜绝两进程同时改同一缓存时“读新二进制+旧 sidecar 误判篡改删对方文件”（实测两进程竞争复现已修复）；`allowUnverifiedKernel` 无 SHA256SUMS 放行时也写入自算 SHA256 sidecar，避免每次启动重下并反复发“内核下载完成”通知；临时文件名改用 `randomUUID`，sidecar 发布失败清理全部临时文件与不完整二进制，`downloadKernelTemp` 写失败自清；启动时清扫超过 1 小时的残留临时文件；Windows 下旧缓存被运行中进程占用（EPERM）导致覆盖失败时回落复用完整可用的旧缓存；`localResolver` 返回缓存路径时不再绕过 sidecar 校验。
  - 测速/计时：`Options.HTTPMode` 不再被自动测速结果持久化（自动选择写 `AppliedHTTPMode`，插件快照 `httpMode` 展示实际使用协议），Retry/Resume/重启后不会被固化绕过重选；测速两路全失败（`decided=false`）返回跳过而非把回退 H1 当结论固化；http→https 302 大文件按跟随重定向后的最终 HTTPS URL 测速；`h2Prefs` 容量严格封顶 256（超限时淘汰最旧项）；计时改为每次运行清零 + defer 兜底更新 `probeMs`，并由内核直接计时传输阶段 `DownloadMs`（不含探测、文件准备/续传校验、排队/暂停与后处理），插件快照 `downloadMs`/`probeMs` 做有限数值防护。
  - 安全（内核侧复核发现）：
    - RPC：未设 secret 的回环监听仍拒绝非回环 `Host` 与 `Sec-Fetch-Site: cross-site`（专门防浏览器 DNS rebinding 经无 `Origin` 的 GET/JSONP 执行并跨域读结果）；配置了 secret 时鉴权只认 token、与 `Host` 完全无关（伪造回环 Host 不能免 token）；`rpcListenIsLoopback` 统一大小写/zone/空值规范化。
    - allow-dir：`Options.RelDir` 外部输入绕过修复（`Add` 与 FTP 落盘都对 `RelDir` 拼出的子目录做 `SafeSubDir` + `CheckAllowedDir` + `checkNoSymlinkChain`，先检查再 `MkdirAll`）；`RealPath` 对 `ELOOP` 等非“不存在”错误 fail-closed。
    - `setdir`：先按白名单校验再做目录创建；空 `dir` 重置默认目录也受白名单约束（拒绝时不改 saved 配置与运行状态）。
    - SSRF：FTP 目录树与 HTTP 递归解析传入当前引擎的 SSRF 配置（修复 `serve --block-private` 下 `resolve` 阶段丢引擎级开关连内网 FTP/HTTP 的问题）；导出的 `RunPostProcess` 尊重 `task.Options.BlockPrivateNetwork`；webhook `allowLoopback` 收紧为仅在 `allowPrivate` 时放行，避免回环源任务拿任意本地端口当回调跳板；webhook Transport 改为克隆 `DefaultTransport`（保留环境代理、超时与 HTTP/2 默认值）并在结束后 `CloseIdleConnections`，消除连接/goroutine 泄漏。

- **下载速度**：H1/H2 小样本测速不再拖慢小文件下载——仅对 HTTPS 且 ≥32MiB 的文件测速，同一 host 的结论缓存 30 分钟复用，小文件直接跳过测速；关闭 SSRF 防护（默认）时不再为每个请求挂 Proxy 钩子与 DNS 预解析；探测耗时单独记入 `probeMs`，任务快照新增 `downloadMs`（总时间 - 探测时间，探测不计入下载时间）。
- **安全**：
  - aria2 RPC：独立 `tts-kernel rpc` 启动阶段拒绝“非回环监听 + 空 secret”（fail-closed）；不再用客户端可伪造的 Host 头判断远程访问，JSONP 只允许真实回环连接（`RemoteAddr`）；新增伪造回环 Host 与无 Host 的 HTTP/1.0 请求测试。
  - allow-dir 按真实路径校验（解析目标目录及所有已存在父目录的符号链接），白名单内指向外部的符号链接目录会被拒绝；内核引擎层在创建任务与下载写入前再次校验。
  - SSRF 防护覆盖 FTP/FTPS/SFTP 目标与 Webhook 回调（含重定向目标），与 HTTP 共用同一策略。
  - 内核缓存完整性：`.sha256` 缺失/格式错误/不匹配都视为不可信并丢弃缓存重新下载；下载先在临时文件完成哈希与版本校验，全部通过后才原子发布到正式缓存路径。
- **测试**：内核新增/更新 RPC、allow-dir 符号链接、FTP/SFTP/Webhook SSRF、H1/H2 测速跳过与 probeMs 回归用例，`go test -count=1 ./...` 171 个测试全绿；插件新增缓存摘要缺失/格式错误/篡改回归，`npm test` 59 项（58 通过 + 1 项未装 React 跳过）；安全回归脚本 27/27。

## [0.6.0] - 2026-12-29

跨度较大的一次更新（NDJSON 协议不变，插件仍走 NDJSON over stdio）：

- **发布包与验证（2026-12-29）**：GitHub Release 发布三个包——无内核 `dsh-chunk-download-0.6.0.tgz`、Linux arm64 内核包 `dsh-chunk-download-0.6.0-linux-arm64-kernel.tar.gz`、Windows x86 内核包 `dsh-chunk-download-0.6.0-win32-x86-kernel.tar.gz`；npm 包名为 `dsh-chunk-dl`（npm 注册表不允许包名包含 `download`），只发布无内核插件包。三种包都带 `linux-arm64` / `linux-x64` / `android-arm64` / `win32-x64` / `win32-x86` Rust 工具。验证：插件 `npm test` **56/56**、安全回归 **24/24**、Rust **7/7** + clippy 0、内核 **151** 个测试全绿 + e2e **16/16**、本地限速基准 **7.32×**；公网 92.33MB 文件 Tuna 48 连接 17.24MB/s、Aliyun 32 连接 9.65MB/s（2026-12-28 同环境峰值 45.73 / 31.72MB/s）。
- **文档（2026-12-29）**：README / README.en / 发布页补充一键安装命令——npm（`dsh plugin --profile <profile> add dsh-chunk-dl`）与 GitHub（`github:CXk253-chenxing/dsh-chunk-download` 或 GitHub Release 离线包 URL），并说明 DSH Web 的「设置 → 插件 → 添加插件」入口。
- **0.6.0 补强（2026-12-25，内核优先）**：
  - **启动优化（2026-12-26）**：插件 apply **不再主动启动内核**；**UI 轮询（`/chunk-download/tasks`）也绝不拉起内核**，未启动时读取 `stateDir/plugin/tasks-cache.json` 的落盘快照。只有首次工具调用或显式控制操作才启动内核；版本探测异步执行，不阻塞宿主事件循环。
  - **HTTP 分片读路径优化**：`readSegment` / `downloadSingle` 的读缓冲从 64KiB 提到 256KiB（每个连接常驻 256KiB，默认 16 连接约 4MiB），每次读块的 `read`/`WriteAt` 系统调用降到 1/4；不限速时令牌桶走无锁快路径（`Limiter.rateAtomic`），不再每块抢两次互斥锁；进度按 1MiB 或 100ms 批量落账，完成标记与最后一批进度同锁提交（work-stealing 缩小 End 时按新的 SegmentTotal 截断），避免高带宽/弱设备/proot 下的锁竞争与 syscall 开销。
  - **HLS 分片内存/速度优化（Go 流式解密优先）**：HLS 分片边下载边写入磁盘，不再把单段最多 64MiB 整段读入内存。AES-128 分片统一优先 Go 流式解密（128KiB 缓冲，ARMv8 硬件 AES 实测 32MiB 分片约 561MB/s）；Rust `dsh-dl-rs decrypt`（`aes_armv8`）实测约 170MB/s，因此不再按大小切到 Rust（Rust 解密保留供显式/测试使用）。网络请求仍走 Go 安全客户端（SSRF/Range/请求头/代理），密钥/IV 通过环境变量传递、不出现在 argv。HLS 并发上限 8→16；覆盖 VOD 与直播；新增跨块加密分片与 Rust 解密路径回归测试。
  - **下载速度优化（2026-12-26，第二轮）**：
    - **HTTP**：主源与所有镜像并发探测（最多 8 个并发，不再逐个累加 RTT，20 个 Metalink 镜像/3 个 GitHub 加速候选启动更快）；`http.Client`/`Transport` 按安全/路由键跨任务复用（连接池与 TLS session 复用）；Transport `ReadBufferSize` 4KiB→256KiB；H1/H2 测速采样按文件大小降到 32/64/128KiB（减少小文件额外流量）；默认 `minSegmentSize` 1MiB→512KiB（中等文件也能用满 16 连接）。
    - **DASH**：分片改为流式写盘（不再整段读入内存，并发上限 8→16）；视频/音频双轨**并行下载**（连接按 3:1 拆分，不再串行两遍）；去掉中间分片文件的 fsync。
    - **FTP/SFTP**：共享拷贝循环 1MiB 缓冲 + 批量进度；SFTP 改用 `File.WriteTo` 并发预读（最多 64 个在途请求），高延迟链路吞吐更好。
    - **FTP 多连接分片**：支持多连接并行下载 FTP/FTPS 大文件（每 worker 独立控制连接 + `REST` 偏移分段），段进度写入任务状态、中断后可续传；服务器不支持 `REST` 或 `Connections=1` 时回退单连接。新增 4 连接 4MiB 回归测试。
    - **BT / ED2K**：BT 单种连接 50→80、半开连接 25→40、未验证缓冲 64→128MiB、拨号速率 10→50/s；ED2K 会话连接 20→50、peer 池 100→300、每秒连接 10→20。
  - **CLI / MCP 运行时开关（`tts-kernel config` / MCP `config` 工具）**：可查看/切换/持久化 `allowPrivateNetwork`、`allowHTML`、`maxConcurrent`、`globalRate`、`hostLimit`、`connections`、`minSegmentSize`、`httpMode`、`muxMode`、`proxy`、`autoProxy`、`resolver`、`jsRuntime`、`githubMirrorAuto`、`verifyResume`；支持 get/set/unset/toggle/reset（`--state` 可写在动作/参数前后任意位置），写入 `stateDir/settings.json`，并对新建任务生效（运行时限速/并发/hostLimit 立即生效）。另新增 `fsync`（默认 true；false 省一次最终刷盘）、`autoExtract`/`autoClassify`/`autoSeed`/`btUpload`/`ftpsInsecure`/`autoMirror`/`githubMirror`/`category` 开关；BT 增加 `btUpload` 选项（下载期间允许上传，默认仍纯下载）。HLS 直播分片改为直接流式写入 `.part`（去掉临时分片二次复制）。新增 `bench/real.mjs` 真实网络基准脚本（手动运行）。MCP 额外提供 `settings`、`chunk_download_config` 别名。
  - **Rust 工具补 Windows 预编译（2026-12-27）**：随包新增 `bin/win32-x64/dsh-dl-rs.exe` 与 `bin/win32-x86/dsh-dl-rs.exe`（PE32+ x86-64 / PE32 i386），Windows 上 `chunk_download_probe` / `chunk_download_verify` 不再回退。macOS（`darwin-arm64` / `darwin-x64`）暂无预编译 Rust 工具，可按 `docs/BUILDING.md` 3.2 自建；无 Rust 工具时 `probe` 回退 Go `detect`、`verify` 不可用、DASH 合并回退纯 Go/ffmpeg。
  - **内核改为按需下载（2026-12-27）**：无内核插件包不再内置 `tts-kernel`（只保留 Rust 工具）；首次需要内核时先检查本地缓存（`<stateDir>/bin/<platform>/tts-kernel`），缓存缺失或不兼容时按 `kernelVersion` 从 GitHub Release 下载并校验 `SHA256SUMS`，缓存后使用；下载完成后通过设备桥通知用户（`notifyOnKernelDownload`，默认开）。**2026-12-29 发布包拆分**：GitHub 发布无内核包、Linux arm64 内核包、Windows x86 内核包；npm 只发布无内核包；其余平台按需下载。
  - **aria2 RPC 按需启停（2026-12-27）**：插件新增 `chunk_download_rpc {action: start|status|stop, listen?, secret?}`，通过 NDJSON `rpc-start`/`rpc-status`/`rpc-stop` 在 serve 进程内启动/停止 aria2 JSON-RPC 兼容端点（默认 `127.0.0.1:6800`，`listen` 支持 `:0`）；内核 MCP 同步新增 `rpc` 工具（别名 `aria2`/`chunk_download_rpc`）。非回环监听强制要求 `secret`（fail-closed），回执只回 `secretSet` 不回显 secret；端点与插件下载共用同一引擎与任务。独立 `tts-kernel rpc` 子命令保留。
  - **DASH 流式合并（按大小自动选择，2026-12-27）**：`muxMode=auto` 按输入大小切换：< 8MiB 优先纯 Go `mp4ff`（省掉 spawn 进程开销，实测 0.5MB 输入快约 2×）；≥ 8MiB 优先 `dsh-dl-rs mux`（`mp4` crate；只保存 sample 元数据，峰值内存恒定约 3MB，纯 Go 在 42MB 输入实测多占约 70MB）；选定路径失败回退另一条内置路径，再回退 ffmpeg。插件通过 `TTS_RUST_TOOL` 把 Rust 工具路径传给内核。Rust 工具新增 `mux` 子命令（H.264 + AAC），Android/Linux 二进制已重建。
  - **Rust 工具 `dsh-dl-rs` 提速（2026-12-27）**：`opt-level` 由 `z` 改 3；aarch64（非 Windows）给 `sha2` 开 `asm` 特性（512MiB SHA-256：172 → 1013 MB/s）；AES-128 解密改为整块 `decrypt_blocks`（ARMv8 按 8 块指令级并行）+ 整段 CBC 异或 + 1MiB IO 缓冲（32MiB 分片 214 → 479 MB/s）。HLS 解密实测 Go 仍全面更快（4–48MiB 分片 Go 507–574 MB/s vs Rust 230–479 MB/s），因此保持统一 Go 流式。`asm` 只在 aarch64 且非 Windows 启用（`sha2-asm` 对 Windows / 32 位 ARM 是 `compile_error!`）。
  - **网盘分享页不再静默下载 HTML**：`looksLikeSharePage` 命中（百度/夸克/123pan/阿里/蓝奏等）且没装 yt-dlp 时，不再把分享页当文件下；
    内核探测到 HTML 分享页/错误页时任务明确失败并提示「需要 yt-dlp 或解析脚本」（`allowHTML` 显式放行；`.html/.htm` 链接视为用户明确要网页）。
  - **Content-Disposition 文件名解码**：支持 `filename*=ISO-8859-1''...`（UTF-8/Latin-1/CP1252）与 MIME encoded-word（`=?UTF-8?B?...?=` / `Q`）。
  - **单流 gzip 解压**：服务器无视 `Accept-Encoding: identity` 返回 `Content-Encoding: gzip` 时正确解压（进度/总大小按解压后）。
  - **SSRF 防护（默认关闭，可按需启用）**：默认允许访问内网/回环；`blockPrivateNetwork`（设置 / 选项 / `--block-private` / `TTS_BLOCK_PRIVATE_NETWORK=1`）启用后拒绝私网/回环/链路本地/云元数据/CGNAT（含重定向目标、HLS/DASH 分片、Metalink 镜像；DNS 重绑定通过安全拨号检查）；启用后 `allowPrivateNetwork` / `--allow-private` 显式放行（回环源任务自身默认允许回环）；`TTS_ALLOW_PRIVATE_NETWORK=1` 供测试。
  - **白名单 fail-closed**：`allowedDirRoots`/`allowedLocalRoots` 显式配置含空项或非数组时直接拒绝启动；内核 `--allow-dir` 全空/非法也启动失败。
  - **版本兼容检查**：内核新增 NDJSON `version` op（`version/api/minPlugin`），插件启动时握手并告警不兼容/旧内核；
    下载内核要求任何来源都必须能自报版本，配合 `SHA256SUMS` fail-closed（自定义 `kernelDownloadBase` 也校验）。
  - **Android 运行支持**：`platformKey()` / `kernelAssetName()` 识别 Android（Termux/DSH Android 容器/`TTS_PLATFORM`），映射 `android-arm64` 等资产；
    随包新增 `bin/android-arm64/tts-kernel` 与 `bin/android-arm64/dsh-dl-rs`；Android CGO 二进制沙箱按当前 VmSize 设 `RLIMIT_AS`（固定 4GiB 会 OOM）。
  - **内核新增 MCP stdio 服务**（`tts-kernel mcp`）：供 MCP 客户端直接调用下载内核（`download/status/wait/control/probe/resolve/bt/verify/extensions/protocols`，兼容 `chunk_download*` 别名）；插件仍使用原 NDJSON `serve` 访问，行为不变，两者独立运行（建议不同 `--state`）。
  - 安全攻击测试扩展到 24 项（全部通过）；插件 `npm test` 53 项（52 pass / 1 可选跳过）。

- **0.6.0 新增能力（2026-12-24，内核 + 插件同步）**：
  - **Resolver 解析接口**：`resolver`（`auto`/`ytdlp`/`js`/`command`/`none`）+ `resolverPath`/`resolverScript`/`resolverCommand`/`resolverArgs`，
    支持视频页、播放列表（`playlist`）、网盘分享（`netdisk`）解析；解析结果（直链/标题/请求头/镜像）仍交给现有内核下载；
    子任务自动置 `resolver=none` 防二次解析；子进程禁 stdin、超时、输出上限，仅允许 http/https/ftp/ftps/sftp 结果。
    插件新增 `chunk_download_resolve` 工具（只解析不下载）与内核 `resolve` NDJSON op / `tts-kernel resolve` 子命令。
  - **内置纯 Go DASH 音视频合并**：`muxMode`（`auto`/`purego`/`ffmpeg`/`none`），基于 `mp4ff` 把分离的 video/audio fMP4 重组为单文件，
    默认 `auto` 先纯 Go、失败回退外部 ffmpeg、再保留分离轨；不再强制依赖外部 ffmpeg。
  - **BT 管理增强**：`trackers[]` 自定义 tracker、`trackerSubscriptions[]`（文本/JSON/bencode 订阅，并发拉取合并）、
    `autoSeed`（下载完成转后台做种，任务本身正常 completed）、`seedOnly`；`BTTaskInfo` 统计（tracker/peer/分片/流量/分享率/做种状态），
    内核新增 `btstats` NDJSON op，插件新增 `chunk_download_bt` 工具，`chunk_download_status` 对 BT 任务附带统计；
    任务快照新增 `seeding`/`seedingDone`。
  - **FTP 目录树 + FTPES**：`recursive`/`maxDepth`/`maxFiles`/`includePattern`/`excludePattern`；FTP 目录树下载保留相对子目录；
    `ftps://`、`ftpes://` 走显式 AUTH TLS + PROT P（控制与数据通道加密），`ftpsInsecure` 支持自签证书。
  - **HTTP 递归下载**：`recursive` 展开同 host 网页链接（限 4MB 页面、深度/文件数上限、通配过滤）。
  - **GitHub 镜像**：`githubMirror` 前缀 / `githubMirrorAuto` 内置候选，自动并入 `mirrors` 故障切换。
  - **下载后处理**：`autoExtract`（zip/7z/rar/tar/tar.gz/tgz/tar.bz2/tar.xz/gz，Zip Slip、符号链接、大小上限防护）、
    `extractDir`/`extractDelete`、`category`/`autoClassify` 分类目录、`postScript`（`.sh`/`.py`/可执行文件，文件路径作 argv[1]，
    注入 `TTS_*` 环境变量，不经 shell）、`webhooks[]`（完成后 POST JSON）。任务快照新增 `postStatus`/`extractedDir`。
  - 插件 `cordis.patch.yml` 新增上述配置项；`chunk_download` 工具 schema 新增对应参数；README / 内核 `docs/ndjson-protocol.md` 同步。
  - 测试：内核 `go test ./...` 全绿；插件 `npm test` 31 通过（新增 resolver/autoExtract/postScript+webhook/bt 空结果 4 个用例）。
  - **错误处理可观测性（代码质量扫描修复）**：清理 `client.js` / `index.js` / `lib/kernel.js` 中全部空 `catch {}` 与 `.catch(() => {})`（GitHub 代码质量扫描的 medium 告警）——
    store 监听器异常上报 `uiLog`、`uiLog` 失败回退 `console.warn`、设备桥/通知/hidden.json/realpath/ui.log 写入失败按 ENOENT 等预期错误区分后记 `log('warn')`、
    内核/Rust 子进程结束失败按 ESRCH 区分、`createPortal`/样式注入失败记录后降级；行为保持尽力而为，不再静默吞错。
  - **插件 ↔ 内核交互加固（自查发现并修复）**：
    - **回执匹配**（最严重项）：内核 `add` 批量部分失败时会多回一行 `error`、插件请求超时后迟到回执仍会到达，
      两者都会按 FIFO 错配给后续请求（`list` 收到 `error`/`added` → `refresh()` 把界面任务全部清空）。
      现在协议加请求关联 id `rid`（内核回执原样回显，插件按 rid 精确匹配；旧内核拒绝 `rid` 时自动回退为顺序匹配并重发），
      内核保证一次请求只回一行（`added` 回执内带 `failed`/`errors`），插件超时槽按 rid 吃掉自己的迟到回执；
      `list()` 拿不到列表时返回 `null`、`refresh()` 保留缓存（不再把「没拿到」当成「任务为空」）；
      长操作（`add`/`resolve`）在途时后续请求的等待时间顺延，避免无谓超时。
    - **停止后台做种**：内核 `serve` 新增 `remove` op（`RemoveResult`：取消 + 清状态 + 停后台做种并关闭 torrent client）；
      插件 `remove` / `clear` 现在都会调它 —— 之前插件只发 `cancel`（对已完成任务无效），
      自动做种任务被「移除/清理」后仍在后台做种最长 24h，且插件删文件时做种仍在跑。
      `remove` 删除文件时一并清理解压目录 `extractedDir`。
    - **部分失败如实上报**：`chunk_download` 批量/解析展开时，失败地址通过 `failed` / `errors` 与文本告知（之前只报成功数）；
      内核 `add` 改为每 URL 独立 90s 预算、总 100s，预算耗尽未尝试的 URL 计入失败；展开中途出错时已创建的子任务 id 保留。
    - **`chunk_download_resolve` 补齐递归**：内核 `ResolveOnly` 现在支持 `recursive`（FTP 目录树 / HTTP 递归）并返回 `relDir`，
      与 `ExpandAdd` 规则一致（之前只解析永远返回 0 条）；工具结果里对 Cookie/Authorization 等敏感请求头值脱敏（下载时内核会重新解析带上真实头）。
    - **内核小修**：`seedName` 真正生效（之前是死参数）；`category` 支持多级相对目录（如 `Videos/4K`，之前被静默拍平成最后一段）；
      文件名 255 字节上限（URL/解析器给出的超长名不再 ENAMETOOLONG，重名追加 ` (n)` 也留足空间）；内核重启后复位 `seeding`（不再永远显示「后台自动做种中」）。
    - 测试：内核新增 `interplay_test.go`（递归 resolve / 嵌套分类 / 名称上限 / 重启复位做种）；
      插件新增 KernelClient 回执匹配 5 个用例（rid / 旧内核 FIFO / list 返回 null / 长操作顺延 / rid 回退）与 resolve 脱敏、remove/clear 清内核记录、批量部分失败 3 个用例。
  - **功能组合自查（第二轮，插件与内核各自内部的功能相互影响）**：
    - **AutoSeed / SeedOnly 之前其实不会上传**：anacrolix 的 `seeding()` 要求 `cfg.Seed=true`，之前只设了 `NoUpload=false` 而 `Seed` 仅跟随 `btSeed`，
      所以「后台做种」一个字节都传不出去。现在 `btSeed || autoSeed || seedOnly` 都会真正做种（新增内核测试：另一个内核实例直接从 AutoSeed 做种方下载成功）。
    - **后处理失败不再把下载标成 failed**：脚本/webhook 失败时只记录在 `postStatus`，任务保持 `completed`；
      之前会标 failed，导致 wait/status 报失败，`retry` 还会把已下好的文件重下一次（改名成 `name (1)`）。
    - **`remove` 与任务收尾竞态**：`saveState` 与 `RemoveResult` 现在用同一把锁串行化，已移除任务的状态文件不会再被写回（否则内核重启后任务复活），也不再广播已移除任务的终态事件。
    - **分类目录与重名预留**：`category`/`autoClassify` 在下载开始时还不知道目标目录，之前换目录后不重新预留名字，
      同名任务会覆盖已在分类目录里的文件；现在换目录后在目标目录重新预留（`same.mkv` → `same (1).mkv`）。
    - **`extractDelete` + `postScript` 顺序**：脚本现在在删除原压缩包**之前**执行，`TTS_FILE` 仍存在、`TTS_EXTRACTED_DIR` 指向解压目录；
      之前 `extractDelete` 先删了压缩包，脚本拿到的是不存在的路径。
    - **删除任务文件不再误删预存在目录**：内核新增 `extractedOwned`（解压目录是否本次新建）；插件 `remove` 只整目录删除 owned 的解压目录，
      `extractDir` 指向已有文件夹时（如 `shared/`）只删压缩包、保留用户原有文件；`remove` 先校验目录白名单再让内核删记录，避免半完成状态。
    - **BT 做种细节**：`seedOnly` 进度直接 100%（`done=total`）；前台做种（`btSeed`）也会标记 `seeding`，到期/停止后置 `seedingDone`；
      做种中被暂停后恢复不再重新下载整个种子（校验已有数据后继续做种，新增 `seeded` 标记）。
    - **其它**：BT 任务名以 `.zip` 结尾但实际是目录时不再当压缩包解（后处理跳过）；Webhook payload 增加 `files`（DASH 分离轨）并对目录型任务按目录内文件总和计 size；
      解析出的 GitHub 下载链接也会套用 `githubMirror` 镜像；`playlist`/`netdisk` 显式要求解析但未装 yt-dlp 时报清晰错误（不再静默下载页面 HTML）；
      tracker 订阅后台拉取在任务已被移除时不再操作已关闭的 torrent；`chunk_download_status` / 任务块对 DASH 分离轨列出全部 `files`。
    - **终态事件顺序**：`run()` 之前先 `close(doneCh)` 再 `saveState` + 广播终态事件，`Wait` 返回后调用方可能立刻退出，
      CLI `--json` 会丢掉 `state` 事件、消费方也会在 done 之后才看到 state；现在顺序改为「落盘 → 广播终态 → 再 close(doneCh)」。
    - **`serve` 长操作不再阻塞其它 op**：`add`/`resolve`/`remove` 改为 goroutine 并发处理（回执用 per-request `rid` 闭包，不再用全局变量），
      长操作在途时 `list`/`pause`/`cancel`/`remove`/`limit`/`btstats` 仍立即回执 —— 之前一个慢 resolver/目录树展开会让 UI 轮询卡住、暂停/取消点不动。
      注意：并发后回执顺序 ≠ 请求顺序，插件已按 `rid` 匹配；不带 `rid` 的旧客户端不要在长操作在途时并发请求。
    - **单 URL 展开出多任务**：`chunk_download` 对「一个 URL 解析/递归出多个任务」现在按批量返回全部任务（之前只等/只报第一个任务，`waitMs` 也只听第一个）；`waitMs` 仅单任务生效。
    - 测试：内核 `go test ./...` 全绿（新增 13 个组合用例）；插件 `npm test` **41 通过 / 1 跳过**（新增 extractedOwned、单 URL 多任务用例）。
  - **安全审查修复（2026-12-25，子代理只读审计后）**：
    - **后处理竞态（High）**：任务新增 `postProcessing` 标记；解压/脚本/webhook 完成前 `Wait` 与插件 `waitTask` 不再把任务当终态，
      `waitMs` 返回时 `postStatus`/`extractedDir` 已就绪；插件 `refresh` 合并时显式覆盖布尔字段（修复 `postProcessing`/`seeding` 从 true 变 false 时残留 true 的问题）。
    - **解压路径逃逸（High/Medium）**：`extractDir` 路径上的符号链接祖先、`category`/`autoClassify` 目录、解压目标内部的符号链接目录全部拒绝；
      解压**拒绝覆盖**已存在的普通文件（`O_EXCL`）；解压失败清理只删本次新建的文件；解压条目数上限 20000（防 inode/CPU DoS）；
      tar 允许包内安全的相对符号链接（Node 发行包 `bin/npm` 这类），绝对/逃逸链接仍拒绝。
    - **JS 沙箱默认不回退 Node（High）**：`jsRuntime` 默认（空）只走内置 goja 沙箱，脚本 `require` 等不能自行触发回退到完整 Node；
      只有显式 `jsRuntime=auto`（或插件已配置/安装 Node 时）才允许回退；`console` 单参数过大（>1MB）直接中断。
    - **供应链**：内核下载改为「先校验 SHA256SUMS 再执行」，缺失 SHA256SUMS 默认 fail-closed（`allowUnverifiedKernel`/`TTS_ALLOW_UNVERIFIED_KERNEL=1` 显式放行）；
      校验通过后写 `.sha256` 边车，缓存复用时复核；Node 下载尝试从同镜像拉 `SHASUMS256.txt` 交给内核校验（缺失时 warn）。
    - **SFTP 默认校验主机密钥**：未配置 `sshHostKey`/`sshKnownHosts` 时默认使用 `~/.ssh/known_hosts`，文件不存在即拒绝并提示；
      仅显式 `sshInsecureIgnoreHostKey=true` 才跳过。
    - **其它**：Web 路由增加 `remoteAddress` 回环校验（非回环且无 `webToken` 拒绝，防 Host 伪造）；
      `remove` 不再整目录删除被其它任务共享的 `extractDir`；内核敏感头规则改为关键词统一匹配（含 `x-goog-*`/`x-amz-*`/`*token*`/`*secret*` 等）并补 https→http 降级剥离；
      插件 `chunk_download_resolve` 脱敏正则同步扩展；ED2K 增加符号链接/路径链检查；扩展 hook 限制并发（4）且不继承完整宿主环境变量；
      NDJSON 长操作并发上限 8、任务总数上限 20000；yt-dlp/扩展解析拒绝以 `-` 开头的 URL（防选项注入）并给 yt-dlp 加 `--`；
      `ui-log` 单行化防日志注入；扩展保留 scheme 补 `ftpes`；扩展清单读取前先检查大小。
  - **安全审查修复·续（2026-12-25）**：
    - **goja 沙箱进程隔离 + 内存上限**：`resolver:"js"` 的 goja 执行改为内核隐藏子命令 `tts-kernel __js-sandbox`（独立进程，Linux/Android 设 `RLIMIT_AS` 4GiB——Go 运行时启动即预留约 1.3GiB 虚拟地址空间；超时/超限即被杀，父进程存活）；
      内存炸弹/崩溃只影响子进程，内核主进程存活并返回错误（测试二进制内联执行）。
    - **探针请求头不再进 argv**：Rust 探针新增 `--header-stdin`，插件把 Cookie/Authorization 等通过 stdin 传入，不再出现在 `ps`/`/proc/<pid>/cmdline`；`bin/linux-arm64/dsh-dl-rs` 已重建。
    - **aria2 RPC 加固**：只允许回环 `Origin`（跨站浏览器请求 403）、非回环 `Host` 且无 `--rpc-secret` 时 403、JSONP 回调名校验且仅回环、CORS 不再 `*`。
    - **内核目录白名单**：`serve`/`fetch` 新增 `--allow-dir`（可重复），`add`/`fetch` 拒绝白名单外目录；插件把 `allowedDirRoots` 传给内核（纵深防御）。
    - **供应链 fail-closed 扩展**：自定义 `kernelDownloadBase` 也要求 `SHA256SUMS`（缺失/不匹配默认拒绝，`allowUnverifiedKernel` 显式放行）；
      Node.js 安装先取同镜像 `SHASUMS256.txt`、失败回退官方 `nodejs.org/dist`，仍拿不到则拒绝（`allowUnverifiedNode` 显式放行）。
    - **扩展清单原子加载**：先校验全部扩展/功能（含 scheme 冲突），全部通过才注册，避免「注册了一半」。
    - **BT 完成落盘竞态**：下载完成时等待所有分片 `PieceState.Marking=false` 再关闭 torrent client，修复 `TestTorrentDownloadFromLocalSeeder` 偶发「文件未落盘 / error marking piece complete: closed」。
    - **安全攻击测试**：19 项全部通过（脚本：`scripts/security-attack.mjs`，`TTS_KERNEL=... node scripts/security-attack.mjs`）（路径遍历、`...zip` 解压逃逸、extractDir/category 符号链接、覆盖已有文件、共享 extractDir 删除、Host 伪造、默认 JS 回退 Node、goja 环境泄露、内存炸弹隔离、敏感头脱敏/镜像泄露、扩展 scheme 劫持、yt-dlp 选项注入、NDJSON 内联二进制、allow-dir、RPC 跨站、内核下载 fail-closed、ui-log 注入）。
  - **JS resolver 内置 goja 沙箱（2026-12-24）**：
    - `resolver: "js"` 默认不再依赖外部 Node.js：内核内置 **goja** 沙箱直接执行脚本（只注入 `console.log/info/warn/error` 与极简 `process.argv` / `process.env.TTS_RESOLVER_URL` / `process.exit`；
      不提供 `require`/`module`/`exports`/`fs`/网络/定时器/子进程，不暴露宿主环境变量；有 30s 超时、1024 栈深、8MB 输出上限，脚本上限 2MB）。
    - `jsRuntime` 选项：`auto`（默认，goja 优先；脚本用到 Node API 时若环境中有 node 则回退 node）/ `goja`（仅内置沙箱）/ `node`（仅外部 node）；`nodePath` 可指定 node 可执行文件。
    - **首次使用提示**：`resolver: "js"` 且当前没有 Node.js 时，首次调用会返回 `needNode: true` 提示是否下载 Node.js 环境（状态落盘 `node-prompt.json`，只提示一次）；
      用户确认后调用 `chunk_download_control {action:"install-node"}` 下载 Node.js（走内核下载 + 自动解压 tar.xz/tar.gz/zip 到 `~/.dsh/chunk-download/node/`，约 30MB；默认 `nodeDownloadBase` 可换镜像）；
      `chunk_download_control {action:"node-status"}` 查看 Node.js 是否可用。
    - 脚本确实需要 Node API 且没有 node 时，内核返回 `NEED_NODE:` 错误，插件转成可读提示（不再静默失败）；带 `jsRuntime:"goja"` 可直接使用内置沙箱不再提示。
  - **启动路径加固（2026-12-24 第三轮自查：插件启动慢 / 无原因卡住）**：
    - **去掉启动路径上的同步阻塞**：`kernelVersionOf()` 由 `spawnSync` 改为异步 `spawn`（5s 超时）。
      以前它在 `apply → initKernel → ensureKernelBinary` 里同步执行，Android/proot 下 exec 20MB Go 二进制偶尔很慢时会冻结整个 Node 事件循环（最多 10s），
      表现为「DSH 启动/插件加载无缘无故卡住、没有报错」。回归测试：慢内核探测期间事件循环必须保持运转。
    - **自带内核缺可执行位不再掉进网络下载**：解压/拷贝常丢 exec 位；现在先尝试 `chmod 755` 再探测版本，避免无谓地请求不存在的 `v0.6.0` Release 而长时间等待/失败。
    - **启动阶段耗时日志与内核探活**：记录「内核准备完成（来源/版本/耗时）」「插件已加载（启动耗时）」；内核拉起后 8s 内没有响应 `list` 会记 warn，
      让「启动卡住」有原因可查（不再静默）。
    - **内核防孤儿**：`armParentDeathSignal` 补上 `getppid()` 前后对比（fork 后父进程已死 → 立即退出），并用 `runtime.LockOSThread`
      把主 goroutine 钉在设置 PDEATHSIG 的线程上（PDEATHSIG 是线程级属性，Go 调度器迁移/回收线程会让保护失效），
      避免旧 Web 被强杀时内核子进程成为孤儿、拖住 Web 重启/容器退出。
- **UI 交互优化（2026-12-23）**：任务面板新增「全部 / 进行中 / 已结束」筛选（带数量）；
  所有控制操作（含批量）有执行中状态、防重复提交，失败在面板顶部显示原因（不再静默吞错）；
  操作成功后立即合并返回的任务状态；单条任务可「取消 / 重试 / 导出 / 移除记录（保留文件）」，
  取消与移除有内联二次确认（5 秒无操作自动收回）；批量按钮只在有对应任务时出现，「清理已完成」改为「清理已结束」；
  失败原因完整展示、状态文本常显、未知总大小时进度条改为不定长动画；
  面板补 `aria-modal` / 焦点高亮 / Esc 关闭 / 打开时锁定背景滚动，移动端换行布局与更大触摸目标，尊重 `prefers-reduced-motion`。

- **退出/更新稳定性修复（自检发现）**：插件加载时会启动内核子进程；此前如果插件在 `ensureKernelBinary` 仍等待（下载/版本校验）时被卸载/更新，dispose 之后仍可能创建并启动内核子进程，残留子进程会拖住旧 Web / 容器退出（表现为「无法确认旧 Web 已退出」）。
  现在 dispose 会标记已销毁、中止进行中的下载/校验请求，并等待内核子进程退出（SIGTERM → 500ms 后 SIGKILL 兜底）；同时注册进程 exit 钩子兜底结束子进程。
  内核 `serve` 在 Linux/Android 上还通过 `PR_SET_PDEATHSIG(SIGKILL)` 保证父 Web 被强杀时子进程随之退出。
- **内核更名**：下载内核由 `dsh-dl` / `dsh-dl-kernel` 更名为 **TTS Kernel**（`tts-kernel`，Tread The Sky）；
  插件检索的仓库、资产名、缓存/自带二进制路径同步改为 `tts-kernel*`，并支持环境变量 `TTS_KERNEL`（旧 `DSH_DL_KERNEL` 兼容）；
  历史内核 Release 保留 `dsh-dl-*` 别名资产，旧插件仍可下载。

- **总进度显示**：`summaryOf` 增加 `activeTasks/activeTotal/activeDone/activeProgress/activeEta/unknownTotal`；
  工具栏进度条、标题栏胶囊、侧边栏、任务面板在多个任务时显示聚合总进度（已下载/总大小 + 总速度 + 剩余），
  `chunk_download_status` 列表也输出「总进度」行（大小未知的任务单独计数）。
- **内核 aria2 JSON-RPC 兼容层（内核 0.6.0）**：`dsh-dl rpc` 独立子命令（HTTP `/jsonrpc`，默认 127.0.0.1:6800），
  实现 addUri/addTorrent/addMetalink/tellStatus/tellActive/tellWaiting/tellStopped/pause/unpause/remove/
  getGlobalStat/changeGlobalOption/system.multicall 等；**走与 NDJSON 相同的引擎分发，支持全部协议**
  （HTTP/HTTPS、FTP/FTPS、SFTP、Metalink、HLS、DASH、BT/magnet、ED2K）；**插件不启用它**（`serve` 不启动任何 HTTP 服务），两者互不干扰。
- **NDJSON 协议防呆（内核 0.6.0）**：`serve` 拒绝内联二进制（`data`/`content`/`bytes`/`torrent`/`torrentBase64`/`sha256Bytes`），
  提示用文件路径/共享内存/fd；本地 `.torrent`/`.meta4` 支持直接传路径（绝对路径或 `file://`）。协议文档：内核仓库 `docs/ndjson-protocol.md`。
- **内核版本兼容性**：`isKernelVersionCompatible` / `parseKernelVersion`——同主版本（0.x 同次版本）即兼容，
  非破坏性更新直接复用（期望 0.6.0 接受 0.6.x，拒绝 0.5.x / 0.7.x）；不兼容才重新获取。pin 默认 `v0.6.0`。
- 自带 linux-arm64 内核更新到 **0.6.0**；`kernelVersion` 配置默认 `v0.6.0`。
- **安全加固（子代理审查后补）**：
  - 目录/校验路径用 realpath 判定（符号链接指向白名单外一律拒绝）；`export`/`remove` 同样校验；`remove` 拒绝删除白名单外文件
  - 文件名校验补充 Windows 规则（非法字符 `<>:"|?*`、控制字符、尾随点/空格、保留设备名 CON/PRN/AUX/NUL/COM1-9/LPT1-9、长度 255）
  - web 同源校验修正：回环判断用精确 IPv4 `127.0.0.0/8` / `::1`（不再接受 `127.0.0.1.evil.com`）；带 `Origin` 时必须同源（后续按「功能优先」放宽：POST 可省略 Origin）
  - `probe` 的 headers/UA 走同一套校验；`ui-log` 32KB 上限 + 256KB 轮转
  - 本地 `.torrent`/`.meta4` 源路径限制在 `allowedLocalRoots`（默认同 `allowedDirRoots`）
  - 内核版本兼容：同系列且**不低于**期望版本（旧 patch 拒绝）；读不到版本视为不可用；下载后校验 `SHA256SUMS`（Release 提供时）
  - 连接数上限 64（插件 + 内核）；`nameFromURL` 解码后取末段并清洗
  - 新增 `sshHostKey` / `sshKnownHosts` / `sshInsecureIgnoreHostKey` 工具参数（SFTP 主机密钥校验）
- **界面：对话栏缩为小窗口**：只显示百分比 + 细进度条（`cdl-tbar--mini`，约 80px），不再挤占其他工具条入口；注册前检查 `slots.entries()`，若槽位已有其他插件注册则**不强行注册**（也不重试）；已注册则跳过
- **速度显示平滑**：内核进度事件用 ~2s 滑动窗口算速度，避免单个 250ms tick 没有新字节时速度突然清零
- **功能优先的默认值**：`allowedDirRoots` 默认允许常见目录（下载目录 / 用户目录 / 临时目录 / 手机存储；`/etc` 等仍拒绝）；SFTP 未显式配置 `sshHostKey`/`sshKnownHosts` 时默认兼容旧行为（不校验主机密钥）；web POST 不再强制 Origin（有 Origin 时仍校验同源）；`/control` 等仍可配 `webToken`
- **Magnet 修复**：手动 `btPeers` 在等待 metadata 之前加入（之前 magnet 没 peer 永远拿不到 metadata）；aria2 RPC 也支持 `bt-peers` 选项
- **全协议 e2e**：内核新增 `TestE2EAllProtocolsBothProtocols`（HTTP / Metalink / HLS / DASH / FTP / SFTP / BT / Magnet 分别走 NDJSON serve 与 aria2 RPC，16/16 通过）；ED2K 真实网络测试见 `TestE2EED2K`（需设 `DSH_E2E_ED2K_LINK`）
- **运行时无需 Go 工具链**：插件运行时只调用预编译的 Go 内核与 Rust 工具（linux-arm64 自带；其他平台自动下载内核），
  不会调用 `go` / `cargo`；已用移除 Go/Cargo 的 PATH 跑通全部插件测试。Go 环境仅在从源码构建内核时需要。
- **完成提示恢复（像旧版一样）**：完成/失败 toast 改由常驻的标题栏胶囊组件托管（portal 到 body，8 秒自动收起），
  不再依赖对话栏槽位是否被占用；调用工具/新增任务时不弹，**下载完成或失败时才弹**「下载完成/失败 · 文件名」。
  首次加载不补弹历史完成任务；工具调用期间就下完的新任务也会补一条完成提示；重试后再次完成会再次提示。
- **取消/重试修复（全量测试发现）**：插件 `cancel` 默认会删 `.part`，但内核 `retry` 仍沿用旧分片进度，导致重试后文件前段为全零/损坏。
  现在内核在恢复前检查 `.part` 是否存在且未被截断，缺失/截断就整体重下；插件 `cancel` 的 `deleteFile=false` 也会保留 `.part`（此前无条件删除）。
- 测试：插件 22 个用例（21 通过 / 1 跳过；新增取消/重试回归 1 个、完成提示逻辑/标题栏托管/槽位占用 3 个）；内核 43 + 4（aria2）个用例（新增取消删 `.part` 后重试回归 1 个）。

## [0.5.6] - 2026-12-21

安全加固 + 文档测试数据更新（依据 2026-12-20 第三方复核报告）：

- **CI（2026-12-23 内容更新，版本仍为 0.5.6）**：GitHub 托管 macOS runner 近期容量受限，macOS 作业排队约 15 分钟未分配到机器会被平台直接取消（不执行任何步骤，注释为 "The job was not acquired by Runner of type hosted"），导致 main 长期显示红灯。现 push/PR 的 CI 只跑 Ubuntu×3 与 Windows，macOS 作业保留在 `ci.yml` 中，改为 `workflow_dispatch` 手动触发并勾选 `macos` 才运行；等 GitHub 容量恢复后再并回默认矩阵。
- **二次审查修复（2026-12-23 内容更新，版本仍为 0.5.6）**：默认内核下载源改为 `tts-kernel` 新仓库（不再依赖旧名 301 跳转）；`withinRoots` 统一按 **realpath**（目标不存在时解析父目录）与白名单 realpath 比较（堵住白名单内符号链接指向外部的绕过，同时不误伤 macOS `/var` 等系统目录链接）；插件启动 `serve` 时显式传 `--dir` 和 `--allow-dir`（传入 `allowedDirRoots`），使内核 `setdir` / DefaultDir / 未指定 `dir` 的任务也受目录白名单约束（可用 `passAllowDir: false` 兼容不支持该参数的外部旧内核）；内置内核同步支持 `--allow-dir`、PDEATHSIG 微窗口检查与 Windows 保留名清洗。
- **退出/更新稳定性修复（2026-12-22 内容更新，版本仍为 0.5.6）**：插件卸载/更新时如果内核仍在下载/校验，dispose 之后仍可能启动内核子进程，残留子进程会拖住旧 Web/容器退出。现在 dispose 会中止进行中的请求、不再启动内核，并等待内核子进程退出（SIGTERM → SIGKILL 兜底）；另加进程 exit 钩子；自带内核升级为带 `PR_SET_PDEATHSIG` 的 0.5.5 构建（父进程被强杀时内核随之退出）。

- **S1 文件名路径遍历**：`filename`/`name` 只接受纯文件名，拒绝 `/`、`\`、`..`（内核 `Add` 同样校验，`reserveName`/BT/Metalink 名称统一清洗）。
- **S1b 目录白名单**：新增 `allowedDirRoots` 配置（默认只允许 `dir`）；`dir` 不在范围内直接拒绝并提示如何配置。
- **S2 verify 任意文件**：`chunk_download_verify` 的 `path` 限制在 `allowedDirRoots` 内。
- **S2b probe file://**：Rust `probe` 对未实现协议返回非 0，工具 `ok=false`（不再误导）。
- **S4 web 路由无鉴权**：`/chunk-download/{tasks,control,ui-log}` 加同源校验（Host 必须回环、Origin 同源、拒绝 `Sec-Fetch-Site: cross-site`），可选 `webToken`。
- **S5 headers 注入**：拒绝 `Host`/`Content-Length`/`Transfer-Encoding`/`Connection` 等危险头名与 CR/LF 值。
- **P1 内核版本 pin**：新增 `kernelVersion`（默认 `v0.5.5`，置空跟 latest）；按 `releases/download/<tag>/` 下载，并在下载后校验二进制 `version`。
- **P2 ED2K detect 文案**：内核 `detect` 对 `ed2k://`、`.meta4` 不再报 "not implemented yet"（内核 0.5.5）。
- **Metalink**：支持 RFC 5854 `<files><file/></files>` 包裹（内核 0.5.5）。
- 自带 linux-arm64 内核更新到 **0.5.5**。
- 文档：README 速度数据换成 2026-12-20 复核结果（回环 512MB：插件 51.5 / 内核 64.9 MB/s；公网 92MB 10.6–23.5 MB/s；瞬时峰值 ≠ 平均），新增「安全」章节。
- 测试：插件 16 个用例（新增安全用例 + 内核 pin URL 用例）；内核 42 个（新增 4 个）。

## [0.5.5] - 2026-12-19

- **内核版本对齐**：自带 `bin/linux-arm64/dsh-dl` 更新为 **0.5.4** 构建（与内核仓库 Release `v0.5.4` 一致）；离线全平台包同步换用 0.5.4 的 7 平台内核。
- 内核仓库发布 `v0.5.4`（7 平台静态二进制 + 发布说明）；插件自动下载（`releases/latest/download/...`）现在会拿到 0.5.4。
- 测试：14 个用例（13 通过 / 1 跳过）。

## [0.5.4] - 2026-12-19

- **支持 32 位 x86（ia32 / 386）平台**：`platformKey()` 之前把所有非 arm64 架构都当成 x64（x86 会上去找 `bin/linux-x64`、缓存目录也写错）。
  现在 `ia32 → x86`：插件平台键记为 `linux-x86` / `win32-x86`，自带目录查找 `bin/<platform>/` 与缓存 `<stateDir>/bin/<platform>/` 都正确；
  自动下载资产名 `kernelAssetName()` 走 `dsh-dl-linux-386` / `dsh-dl-windows-386.exe`（内核 Release 已提供）。
- `resolveKernelBinary()` / `resolveRustTool()` 统一复用 `platformKey()`（原来各自内联计算，同样把 ia32 误判为 x64）。
- 离线全平台包新增 `bin/linux-x86/dsh-dl`、`bin/win32-x86/dsh-dl.exe`。
- 测试：14 个用例（新增 x86 平台键与 386 资产名映射测试）。
- 说明：Rust 工具仅 linux-arm64/x64；x86 上 `chunk_download_probe` 回退 Go `detect`，`chunk_download_verify` 不可用。

## [0.5.3] - 2026-12-19

- **修复（验证时发现）**：自动下载 Go 内核时用的资产名与内核 Release 不一致——x64 平台会请求
  `dsh-dl-linux-x64` / `dsh-dl-darwin-x64` / `dsh-dl-windows-x64.exe`（404），而内核 Release 实际资产名是
  `dsh-dl-linux-amd64` / `dsh-dl-darwin-amd64` / `dsh-dl-windows-amd64.exe`（arm64 平台恰好一致，所以此前没暴露）。
  新增 `kernelAssetName()` 做平台键 → 资产名映射（linux/darwin/windows + amd64/arm64/386），缓存目录与自带 `bin/<platform>` 仍用 `platformKey()`。
- 测试：13 个用例（新增资产名映射 1 个；5 个平台映射后的 `latest/download` URL 均验证 200）。

## [0.5.2] - 2026-12-19

- **修复（由 GLM-5.4 云端评审发现）**：`resolveRustTool()` 的插件根目录算错——`path.dirname(new URL(import.meta.url).pathname)` 多退了一级目录，
  且 `URL.pathname` 在 Windows 上带前导斜杠 → 自带的 `bin/<os>-<arch>/dsh-dl-rs` 永远加载不到，
  `chunk_download_probe` 静默回退 Go `detect`、`chunk_download_verify` 直接报「找不到 Rust 工具」。
  现在改用 `fileURLToPath(import.meta.url)` 取插件根，并增加 `rust/target/release/dsh-dl-rs` 候选。测试已验证：移走 `rust/target` 后 Rust 工具用例仍通过。
- **离线全平台包**：Release 新增 `dsh-chunk-download-0.5.2-full.tar.gz`（内置 linux-arm64/x64、darwin-arm64/x64、win32-x64 内核 + linux-arm64/x64 Rust 工具，无需联网下载内核）。
- 内核侧同步合入 GLM 的测试竞态修复（`TestPauseCancelTerminalValidation` Retry 后取消并等待 goroutine 退出），并新增 linux-386 / windows-386 内核附件。
- 测试：12 个用例（11 通过 / 1 跳过），与 0.5.1 相同。

## [0.5.1] - 2026-12-19

- **自动获取 Go 内核**：插件自带或缓存中找不到 `dsh-dl` 时，自动从 [dsh-dl-kernel](https://github.com/CXk253-chenxing/dsh-dl-kernel)
  的 GitHub Release（`releases/latest/download/dsh-dl-<os>-<arch>`）下载当前平台二进制，校验大小、加可执行位后缓存到
  `~/.dsh/chunk-download/bin/<platform>/dsh-dl`，之后直接复用；优先顺序：config `kernel` → `DSH_DL_KERNEL` → 插件自带
  `bin/<os>-<arch>/` → 缓存 → 自动下载。支持 `linux-arm64` / `linux-amd64` / `darwin-arm64` / `darwin-amd64` / `windows-amd64`；
  可用 `kernelDownloadBase` 换下载源。
- 插件加载不再阻塞在内核解析上（懒初始化；`/tasks` 等轮询在初始化未完成时先返回缓存）；下载失败时工具报错会带原因与解决方法。
- 自带 linux-arm64 内核换成 `CGO_ENABLED=0` 静态构建（17.6MB，原 28.7MB），内核版本 `0.5.0`。
- 内核仓库发布 `v0.5.0`：`dsh-dl-linux-arm64`、`dsh-dl-linux-amd64`、`dsh-dl-darwin-arm64`、`dsh-dl-darwin-amd64`、`dsh-dl-windows-amd64.exe`。
- 「清理已完成 / 移除」的任务 id 落盘 `hidden.json`，插件重载后不会再把历史任务显示出来。
- 测试：12 个用例（新增内核自动获取/缓存复用/失败回退 3 个）。

## [0.5.0] - 2026-12-19

### 内核切换（Go + Rust）

- **下载内核换成 Go 版 `dsh-dl`**（[dsh-dl-kernel](https://github.com/CXk253-chenxing/dsh-dl-kernel)，`dsh-dl serve` NDJSON）：删除旧的 `lib/engine.js` Node 引擎。
  新增协议：FTP/FTPS、SFTP、Metalink、HLS（VOD + 直播 + AES-128）、DASH（SegmentTemplate/List/Base、`$Time$`、
  A/V 双轨 + ffmpeg 合并）、BitTorrent（.torrent/magnet、`btFiles` 选择、做种）、ED2K（server.met + KAD）；
  HTTP 默认自动在 HTTP/1.1 与 HTTP/2 间测速选优；多源镜像按延迟排序 + 故障切换 + autoMirror；
  `timeoutMs` / `retries` / `cleanupOnFailure` / 续传按段校验（`verifyResume`）；默认 16 连接、hostLimit 32。
- **Rust 工具 `dsh-dl-rs`**（`rust/`，二进制 `bin/<os>-<arch>/dsh-dl-rs`）：
  - `probe <url>`：协议识别 + HTTP(S) Range 探测（大小/Range/ETag/Last-Modified/文件名）→ `chunk_download_probe`（Rust，失败回退 Go `detect`）
  - `checksum/verify`：md5/sha1/sha256/sha512 + 裸 hex / `algo:hex` / SRI base64 → `chunk_download_verify` 工具
- **工具**：`chunk_download`（新参数：`checksum` `mirrors` `autoMirror` `proxy` `autoProxy` `userAgent` `priority`
  `verifyResume` `retries` `minSegmentSize` `timeoutMs` `cleanupOnFailure` `btFiles` `btSeed*` `ed2kServers`
  `maxBandwidth` `httpMode` `export` `waitMs`；批量上限 50）；`chunk_download_control` 新增 `limit`（全局限速）；
  新增 `chunk_download_probe` / `chunk_download_verify`；`chunk_download_wait` 保留。
- **移除**：`ifExists` / `force` / 同链接复用 / `deleteOnMismatch`（内核同名自动改名，不覆盖）。
- **通知/导出**：改用设备桥（凭据头文件通过 `bridgeHeadersFile` 配置）；完成/失败通知手机通知栏、`export` 落 `Download/DeepSeekHarness`。
- **浏览器半身 `client.js` 重写**（只保留旧插件的样子，不引入花哨 UI）：
  工具栏进度条（动态进度 + 完成/失败通知）、会话标题栏胶囊、侧边栏「下载」入口、任务面板
  （暂停/继续/重试/取消/导出/清理已完成/全部暂停/全部恢复）。路由 `/chunk-download/tasks`、`/chunk-download/control` 不变。
- **测试**：`node --test test/*.test.mjs`（8 个用例：插件注册/schema、端到端下载、批量、HTTP 路由、暂停续传、Rust probe/verify、
  客户端半身、render）；Rust `cargo test`（5 个）；Go 内核 38 个。
- **文档**：README 精简重写（功能 / 速度 / 参考与致谢）；文档记录暂缓项。
- **许可证**：`AGPL-3.0-or-later` → **MIT**（新实现为从零重写，依赖均为宽松许可或 MPL 库依赖）。

## [0.4.1] - 2026-12-17

### 修复

- 补上 `index.js` 少了 `import fsp from 'node:fs/promises'`：`/chunk-download/ui-log` 每写必抛
  ReferenceError 且被 `catch {}` 吞掉 → `ui.log` 永远不出现、"客户端没加载"的假象。
  现在补上 import，写失败会 `log('warn', …)` 而不是静默。
- （0.4.0 已让工具栏进度条真正挂载：`conversation.input.left` 里可见 `chunk-download` 占位）

## [0.4.0] - 2026-12-17

### 界面

- **下载条挪到工具栏**（`conversation.input.left`，输入框左侧工具行，和 peak-badge 一排）；
  不再占用输入框上方的 dock 槽位。
- **动态进度条**：填充宽度带过渡动画；下载中叠加流动高光（`prefers-reduced-motion` 下自动关闭）；
  带 `role="progressbar"` 与 `aria-valuenow`；显示文件名 / 百分比 / 实时速度（窄屏自动省略文件名与速度）。
- **下载完成 / 失败提示**：轮询检测任务状态跃迁（downloading → completed / failed），
  在顶部弹出「下载完成 · 文件名」/「下载失败 · 文件名」toast（portal 到 body，8 秒后自动消失，`aria-live`）。
  成功/失败用状态色区分，只有状态真的变化才提示（首屏不会把历史任务当新完成）。

## [0.3.2] - 2026-12-17

### 修复

- **客户端终于会注册了**：浏览器半身没有导出 `inject = ['slots']`，apply 跑在 slots 服务就绪之前，
  `ctx.get('slots')` 拿到 undefined 就直接 return（0.3.1 的逐个容错日志也因此一行都没写出来）。
  现在导出 `inject: ['slots']`、apply 开头先写 ui.log，再取服务。
- **面板改用 portal 挂到 `document.body`**：0.2.2 起 dock 槽位在 composer 内部，`position: fixed` 会被裁切/错位。
- 客户端 `report()` 增加 `apply: start (has ctx.slots=…, get=…)`，下次有问题能直接看出是"没加载"还是"没服务"。

### 新增

- **分片永久失败时清除该分片数据**：重试用尽后把该区间清零（不删整个 `.part`，其它分片仍可续传），
  记入 `failedChunks`（`chunk_download_status` 与 `/tasks` 快照可见）；恢复后重下该片，成功后从列表移除。
- 一个分片失败会立刻叫停同任务其它 worker 并等它们退出，避免把"被关闭句柄打断"的 worker 也误记为失败分片。

## [0.3.1] - 2026-10-25

### 修复

- **某个槽位不存在不再拖垮整个客户端**：`slots.inject` 在缺少该槽位的布局（如手机端的
  `sidebar.footer.action`）会抛错，之前一个失败就中断 apply，导致三个入口全部注册不上。
  现在逐个 `mount()` 并各自 try/catch，互不影响。
- 新增 `/chunk-download/ui-log` 路由：客户端把 apply / 注册 / 错误写回
  `~/.dsh/chunk-download/ui.log`，没有控制台也能排查。

## [0.3.0] - 2026-10-25

### 界面

- **新增输入框上方的整条下载进度**（`conversation.input.dock`）：手机端原先看不到侧边栏，现在任务一开始
  就能在输入框上方看到文件名 / 进度条 / 百分比 / 速度，并可直接暂停或取消；点开是完整面板。
- **桌面端面板改到右下角浮动卡**（400px），不再贴着侧边栏；手机端仍是底部抽屉。
- 面板新增「导出到手机」按钮（已完成但未导出的任务）。
- 三个入口（标题栏胶囊 / 输入框下载条 / 侧边栏行）共用同一份数据与同一个面板，互不重复渲染。

## [0.2.3] - 2026-10-25

### 变更

- **许可证由 MIT 改为 AGPL-3.0-or-later**：本项目的分片规划、校验、回退、限速与测速思路参考自
  [YunX（云析）](https://github.com/CYQawa/YunX)（AGPL-3.0），按上游协议要求同样以 AGPL-3.0 开源；
  二次分发或以其提供网络服务时需一并开源。
- README（中/英）新增「许可与致谢」段，LICENSE 换成 AGPL-3.0 全文。

## [0.2.2] - 2026-10-25

### 修复

- 面板改为挂在「标题栏胶囊 / 侧边栏行」自己的子树里（`position: fixed`），不再占用全局悬浮槽位。

## [0.2.1] - 2026-10-25

分发与文档版本，无代码改动。

### 变更

- README 改为「手机端下载助手」开场，新增**适合谁**、**同类项目**、**界面示意**
- 新增 [assets/ui-mock.svg](assets/ui-mock.svg)（界面示意，非截图）
- 新增发布与分发说明：npm 发布、awesome-dsh-plugin 目录 PR、GitHub Release 流程
- 新增 [docs/catalog-entry.yml](docs/catalog-entry.yml)：可直接提交的目录条目
- 基准数据保持 2026-10-25 实测，不再复测（作者处于限速网络）

## [0.2.0] - 2026-10-25

### 新增

- **图形界面（浏览器半身）**
  - 会话标题栏进度胶囊（手机 / 桌面通用）：环形进度 + 百分比 + 实时速度
  - 桌面侧边栏底部任务摘要 + 迷你进度条
  - 浮动面板 / 手机底部抽屉：任务列表、暂停/继续/取消、全部暂停、清理已完成
  - 宿主新增只读接口 `GET /chunk-download/tasks` 与控制接口 `POST /chunk-download/control`
- **SHA-256 校验**：`sha256` 参数，下完逐字节核对；不匹配置为失败，`deleteOnMismatch` 可删坏文件
- **同名文件策略**：`ifExists: overwrite | skip | rename`
- **磁盘预检**：远端给出大小且可用空间不足时，开下前直接拒绝
- **批量下载**：`urls[]` 一次提交最多 20 条，逐条返回结果
- **完成通知**：手机端经 3090 设备桥发通知栏消息（`notifyOnComplete`）
- **批量控制**：`pauseAll` / `resumeAll` / `clear`（工具与面板都能用）
- 测试：23 个用例（引擎 15 + 插件层 5 + 客户端半身 2 + 辅助），三平台 CI

## [0.1.0] - 2026-10-24

首个公开版本：把 Range 分片下载做成 DeepSeek Harness 的 Agent 工具。

### 新增

- `chunk_download` 新建任务（可阻塞等待）：Range 分片并发、同链接去重、单任务限速、可指定保存目录/文件名/请求头
- `chunk_download_status` 查看进度、速度、ETA、分片完成数、队列汇总
- `chunk_download_control` 暂停 / 恢复 / 重试 / 取消 / 删除 / 导出到手机
- `chunk_download_wait` 阻塞等待任务进入终态
- 下载内核：
  - `Range: bytes=0-0` 探测总长，`Content-Range` 严格校验
  - 分片数 = `max(大小档位, 连接数×8)`，单片 ≥256KB，总数 ≤512
  - 盈余片 + 工作窃取，避免尾部塌缩
  - 分片级重试（指数退避）与停滞看门狗（30s 无数据即掐断）
  - 断点续传：分片位图 + 计划签名落盘，计划变化自动作废重下
  - 服务端忽略 Range 或响应被压缩时自动回退单流
  - 令牌桶限速（全局 + 单任务）、5 秒滑动窗口测速
  - 任务队列（并发上限、FIFO）
  - 完成后通过 DSH 设备桥导出到手机 `Download/DeepSeekHarness`
- 系统提示词注入：让 Agent 默认优先用本插件而不是 `curl`
- 跨平台：Linux / macOS / Windows（Node ≥20）；Windows 覆盖同名目标文件前先删除
- 桌面端无设备桥时自动跳过导出，不影响下载
- 测试：16 个用例（引擎 13 + 插件层 3），全部使用本地回环 HTTP 服务器
- 基准脚本 `bench/speedup.mjs`：模拟单连接限速 CDN 量测加速比
