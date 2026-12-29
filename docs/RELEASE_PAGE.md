# v0.6.1 · dsh-chunk-download

**TTS Kernel（Go）+ Rust 工具驱动的 DSH 多协议下载插件**：HTTP/HTTPS、FTP/FTPS/FTPES、SFTP、Metalink、HLS（VOD + 直播）、DASH、BitTorrent、ED2K；分片并发、断点续传、多源镜像、限速、校验、解析器、后处理、aria2 JSON-RPC 兼容端点，以及工具栏/面板/通知/导出界面。

> 本文档是发布页正文，可直接用于 GitHub Release。构建与接手见 [BUILDING.md](BUILDING.md)。

## 安装

> 在 DSH 里安装（`<profile>` 换成你的 profile 名，例如 `web`、`tui`；也可以直接在 DSH Web 界面 **设置 → 插件 → 添加插件** 里粘贴包名或地址）。

**从 npm 安装（推荐）** — npm 包名为 `dsh-chunk-dl`（npm 注册表不允许包名包含 `download`），只发布无内核插件包；首次需要内核时自动从 GitHub Release 下载并校验 `SHA256SUMS`：

```bash
dsh plugin --profile <profile> add dsh-chunk-dl
# 或固定版本
dsh plugin --profile <profile> add dsh-chunk-dl@0.6.1
```

**从 GitHub 安装** — 直接装仓库源码（需要本机有 git / pnpm），或装 GitHub Release 上的离线包（三选一：无内核 / Linux arm64 内核 / Windows x86 内核）：

```bash
# 仓库源码
dsh plugin --profile <profile> add github:CXk253-chenxing/dsh-chunk-download
# GitHub Release 离线包（按需三选一）
dsh plugin --profile <profile> add https://github.com/CXk253-chenxing/dsh-chunk-download/releases/download/v0.6.1/dsh-chunk-download-0.6.1.tgz
dsh plugin --profile <profile> add https://github.com/CXk253-chenxing/dsh-chunk-download/releases/download/v0.6.1/dsh-chunk-download-0.6.1-linux-arm64-kernel.tar.gz
dsh plugin --profile <profile> add https://github.com/CXk253-chenxing/dsh-chunk-download/releases/download/v0.6.1/dsh-chunk-download-0.6.1-win32-x86-kernel.tar.gz
```

安装完成后在插件面板启用即可；更新时先卸载再重新安装（或安装新版本）。


## 功能

- **多协议**：HTTP/HTTPS（HTTP/1.1 与 HTTP/2 小样本测速自动择优）、FTP/FTPS/FTPES、SFTP、Metalink（`.meta4`）、HLS（VOD + 直播、AES-128 分片流式解密、码率选择）、DASH（SegmentTemplate/List/Base、`$Time$`、音视频双轨并行、按大小自动选择纯 Go/Rust 流式合并、ffmpeg 兜底）、BitTorrent（`.torrent`/magnet、选文件、做种、tracker 订阅）、ED2K（server.met + KAD）。
- **分片与续传**：默认 16 连接（1–64 可调）、工作窃取、断点续传、可选按段 SHA-256 校验（`verifyResume`）；FTP 多连接分段（REST 不支持时回退单连接）。
- **多源镜像**：`mirrors[]` 探测延迟排序 + 故障切换；`autoMirror` 按前缀生成；`githubMirror`/`githubMirrorAuto`；Metalink 首源失败回退。
- **限速与队列**：任务级 + 全局（HTTP 系 / HLS / DASH / BT），运行中可热改；批量最多 50 条；优先级；超时/重试/失败清理。
- **解析器**：`resolver: auto|ytdlp|js|command|none`；支持视频页、播放列表（`playlist`）、网盘分享（`netdisk`）、FTP 目录树、HTTP 同 host 递归；JS 解析脚本默认由内核内置 **goja** 沙箱执行（不需要 Node.js），`jsRuntime: auto|goja|node` 可选；`chunk_download_resolve` 可只解析不下载。
- **下载后处理**：`autoExtract`（zip/7z/rar/tar*，防 Zip Slip/符号链接）、`extractDir`/`extractDelete`、`category`/`autoClassify`、`postScript`（文件路径作 argv[1] + `TTS_*` 环境变量，不经 shell）、`webhooks`。
- **BT 管理**：`trackers[]`、`trackerSubscriptions[]`（文本/JSON/bencode 自动拉取合并）、`autoSeed`、`seedOnly`、`chunk_download_bt` 与 `chunk_download_status` 的 peer/分片/流量统计。
- **界面**：工具栏进度条 + 完成提示、会话标题栏进度胶囊、侧边栏入口、任务面板（暂停/继续/重试/取消/导出/清理已完成/全局限速）；多任务显示总进度；`export` 可把文件送到手机 `Download/DeepSeekHarness`。
- **运行时开关**：`tts-kernel config` 与 MCP `config` 支持 `get/set/unset/toggle/reset`，覆盖 `allowPrivateNetwork`、`blockPrivateNetwork`、`allowHTML`、`maxConcurrent`、`globalRate`、`hostLimit`、`connections`、`minSegmentSize`、`httpMode`、`muxMode`、`proxy`、`autoProxy`、`resolver`、`jsRuntime`、`githubMirrorAuto`、`verifyResume`、`fsync`、`autoExtract`、`autoClassify`、`autoSeed`、`btUpload`、`ftpsInsecure`、`autoMirror`、`githubMirror`、`category`。

## 内核获取与发布包

- **三种 GitHub Release 包**（npm 包名固定为 `dsh-chunk-dl`，因为 npm 注册表不允许包名包含 `download`）：
  - `dsh-chunk-download-<version>.tgz`（与 npm 包 `dsh-chunk-dl` 内容相同）：不内置 Go 内核，只带 Rust 工具；首次需要内核时按需下载（默认推荐）。
  - `dsh-chunk-download-<version>-linux-arm64-kernel.tar.gz`：内置 Linux arm64 内核，适合 Linux arm64 离线使用。
  - `dsh-chunk-download-<version>-win32-x86-kernel.tar.gz`：内置 Windows x86（32 位）内核，适合 Windows x86 离线使用。
- 无内核包首次需要内核时先检查本地缓存（`<stateDir>/bin/<platform>/tts-kernel`，默认 `~/.dsh/chunk-download/bin/<platform>/tts-kernel`）；缓存缺失或不兼容时按 `kernelVersion` 从 [TTS Kernel Releases](https://github.com/CXk253-chenxing/tts-kernel/releases) 下载、校验 `SHA256SUMS` 后缓存使用，并在下载完成后通过设备桥通知用户（`notifyOnKernelDownload`，默认开启）。
- 可用 `kernel` / `TTS_KERNEL` / `kernelDownloadBase` 覆盖；Linux arm64 / Windows x86 内核包直接使用包内 `bin/<platform>/tts-kernel[.exe]`，无需下载。npm 包名固定为 `dsh-chunk-dl`，只发布无内核插件包；内核二进制只从 GitHub Release 获取。

## 工具

| 工具 | 作用 |
| --- | --- |
| `chunk_download` | 创建下载任务（单 URL/批量、镜像、校验、解析器、递归、解压/分类/脚本/webhook、BT 做种、导出） |
| `chunk_download_status` | 任务列表 / 单任务状态（含总进度） |
| `chunk_download_control` | 暂停/继续/重试/取消/移除/导出/限速/清理已完成/节点环境 |
| `chunk_download_wait` | 等待任务终态（含后处理） |
| `chunk_download_probe` | 协议/大小/Range/ETag/文件名/HTML 探测（Rust） |
| `chunk_download_verify` | 本地文件校验（md5/sha1/sha256/sha512；Rust） |
| `chunk_download_resolve` | 只解析不下载（yt-dlp/JS/命令/递归） |
| `chunk_download_bt` | BT tracker/peer/分片/流量统计 |
| `chunk_download_rpc` | 启动/查看/停止 aria2 JSON-RPC 兼容端点 |

## 接口

- **NDJSON `serve`**（插件与内核之间）：`add`、`list`、`pause`、`resume`、`cancel`、`retry`、`remove`、`limit`、`resolve`、`getdir`、`setdir`、`version`、`btstats`、`extensions`、`register`、`unregister`、`rpc-start`、`rpc-status`、`rpc-stop`、`shutdown`；请求可带 `rid`，回执原样回显。
- **MCP**：内核 `tts-kernel mcp` 提供 MCP stdio（JSON-RPC 2.0），工具 `download`、`status`、`wait`、`control`、`probe`、`resolve`、`bt`、`verify`、`extensions`、`protocols`、`config`、`rpc`；兼容 `chunk_download*` 别名。
- **aria2 JSON-RPC**：`tts-kernel rpc` 独立进程，或通过 `chunk_download_rpc` / MCP `rpc` / NDJSON `rpc-start` 在运行中启停；默认 `127.0.0.1:6800/jsonrpc`，支持 `addUri`/`addTorrent`/`addMetalink`/`tellStatus`/`tellActive`/`tellWaiting`/`tellStopped`/`pause`/`unpause`/`remove`/`getGlobalStat`/`changeGlobalOption`/`system.multicall` 等；非回环监听强制要求 `secret`，回执只回 `secretSet`。
- **Web 路由**：`/chunk-download/tasks`、`/chunk-download/control`、`/chunk-download/ui-log`（同源/回环校验，可选 `webToken`）。
- **CLI（内核）**：`fetch | serve | rpc | mcp | detect | resolve | protocols | extensions | config | dir | version`。
- **平台**：`linux-arm64 / linux-x64 / linux-x86(386)`、`darwin-arm64 / darwin-x64`、`win32-x64 / win32-x86(386)`、`android-arm64 / android-x64`；Rust 工具预编译：`linux-arm64 / linux-x64 / android-arm64 / win32-x64 / win32-x86`（macOS 暂无预编译，可按 `docs/BUILDING.md` 自建；无 Rust 工具时 `probe` 回退 Go `detect`、`verify` 不可用、DASH 合并回退纯 Go/ffmpeg）。

## 测速

仓库提供两个可复现脚本：

```bash
node bench/speedup.mjs 4                         # 限速模拟：单连接 256KB/s，对比 1 与 8 连接
node bench/real.mjs <url> --conn 1,4,8,16        # 真实网络：对比不同连接数
```

参考输出（`node bench/speedup.mjs 4`，4MB 文件，aarch64 Linux；服务端模拟单连接限速约 256KB/s）：

| 连接数 | 耗时 | 平均吞吐 | 分片 |
| --- | --- | --- | --- |
| 1 | 16.42s | 0.24 MB/s | 1 |
| 8 | 2.24s | 1.78 MB/s | 8 |
| 加速比 | — | **7.32×** | — |

公网实测（2026-12-29 发布前复测，aarch64 Android proot，家庭宽带；测速图下行 331.27Mbps / 41.4MB/s，92.33MB `node-v22.0.0.tar.gz`）：

| 源 | 连接数 | 本次结果 | 2026-12-28 同环境峰值 |
| --- | --- | --- | --- |
| Tuna | 48 | 17.24MB/s（5.36s，51 分片） | 45.73MB/s（重复 16.28–28.31MB/s） |
| Aliyun | 32 | 9.65MB/s（9.57s，32 分片） | 31.72MB/s |

说明：真实加速比取决于服务端是否对单连接限速；单连接已跑满带宽时并行不会更快。公网结果受出口带宽、CDN 策略与时段影响，波动明显；以 `bench/real.mjs` 当前环境输出为准，不要用进度条的瞬时采样值代替端到端平均吞吐。

## 安全

- **SSRF 防护（默认关闭）**：默认允许访问内网/回环；`blockPrivateNetwork: true` / `--block-private` / `TTS_BLOCK_PRIVATE_NETWORK=1` 启用后拒绝私网/回环/链路本地/云元数据/CGNAT 目标，覆盖重定向、HLS/DASH 分片、Metalink 镜像、FTP/FTPS/SFTP 目标与 Webhook 回调（含重定向）；拨号按解析 IP 防 DNS 重绑定；启用后可用 `allowPrivateNetwork: true` / `--allow-private` 显式放行（回环源任务默认允许回环）。使用代理时最终目标由代理解析，本地检查不能保证代理侧解析结果，严格模式请只使用可信代理。
- **Webhook 与解析**：Webhook Transport 复用默认 Transport 配置并在结束后关闭空闲连接（不泄漏连接/goroutine）；`allowLoopback` 仅在 `allowPrivate` 时放行；`serve --block-private` 下 `resolve` 的 FTP 目录树 / HTTP 递归也继承引擎级 SSRF 开关；导出的 `RunPostProcess` 尊重任务 `blockPrivateNetwork`。
- **HTML/分享页防误下**：已知网盘/视频分享页未安装解析器且探测到 HTML 时任务明确失败并提示需要解析器；`allowHTML` 显式放行；`.html/.htm` 链接视为用户明确要网页。
- **文件名与路径**：`filename` 只接受纯文件名（拒绝路径分隔符、`..`、控制字符、Windows 非法字符与保留设备名）；`dir`、`verify path`、`export`、`remove` 删除路径都受 `allowedDirRoots` 约束，realpath 校验；写入前拒绝符号链接；`relDir` 拼出的子目录在创建前做 `SafeSubDir` + `CheckAllowedDir` + 符号链接链校验（不再能绕过 `--allow-dir`）；`setdir` 先校验真实路径白名单再创建目录，拒绝时不影响已保存配置；`RealPath` 对符号链接环等错误 fail-closed。
- **白名单 fail-closed**：`allowedDirRoots` / `allowedLocalRoots` 显式配置含空项/非合法值/全部失效时拒绝启动；内核 `--allow-dir` 同样 fail-closed，并按**真实路径**校验（解析目标目录及所有已存在父目录的符号链接，白名单内指向外部的符号链接目录会被拒绝）。
- **请求头**：拒绝 `Host`/`Content-Length`/`Transfer-Encoding` 等危险头与 CR/LF；数量/大小上限；`probe` 的 headers 同样校验。
- **Web 路由**：同源/回环校验，`Sec-Fetch-Site: cross-site` 拒绝；带 `Origin` 时必须同源；可选 `webToken`；`ui-log` 单行化并限大小。
- **供应链**：内核 Release 的 `SHA256SUMS` 强制校验（缺失/不匹配默认拒绝，`allowUnverifiedKernel` 显式放行；自定义下载源也校验）；内核必须自报版本；缓存摘要严格校验（`.sha256` 缺失/格式错误/不匹配都丢弃缓存重新下载）；下载先在临时文件完成哈希与版本校验，通过后才原子发布到缓存路径；Node 安装校验 `SHASUMS256.txt`。
- **内核侧**：SFTP 默认校验 `~/.ssh/known_hosts`（缺失即拒绝，仅 `sshInsecureIgnoreHostKey` 跳过）；解压防 Zip Slip/符号链接/覆盖已有文件/条目数上限；跨主机子请求不发送敏感头，重定向上限并跨域剥离；HLS/DASH 分片数/大小/并发上限；ffmpeg 使用临时文件 + `-nostdin` + `-protocol_whitelist file,pipe`；aria2 RPC 拒绝跨站 Origin 与非法 JSONP；未设 secret 的回环监听拒绝非回环 `Host` 与 `Sec-Fetch-Site: cross-site`（防浏览器 DNS rebinding），配置 secret 时鉴权只认 token；非回环监听必须配置 secret（启动阶段 fail-closed）。
- **安全回归**：`node scripts/security-attack.mjs` 覆盖 27 项攻击场景（路径遍历、符号链接、白名单、请求头、协议防呆等）。

## 本次更新（v0.6.1，2026-12-30）

- **内核 v0.6.1**：HTTP/1.1 与 HTTP/2 自动测速只对 HTTPS 且 ≥32MiB 的冷缓存文件执行（同一 host 结论缓存 30 分钟），小文件不再被测速拖慢；自动测速结果只写入展示字段 `appliedHttpMode`，不再持久化 `httpMode`；两路测速都失败时不固化结论；http→https 重定向后按最终 URL 测速；任务快照新增 `probeMs`、`downloadMs`（内核计时纯传输阶段，不含探测/准备/排队/后处理）、`appliedHttpMode`。安全：`relDir` 白名单绕过修复、解析阶段继承引擎级 SSRF 开关、Webhook Transport 复用与回环收口、aria2 RPC DNS rebinding 防护、`setdir` 先校验后创建、`RealPath` 符号链接环 fail-closed、`h2Prefs` 容量严格封顶 256。
- **插件 v0.6.1**：默认 pin 内核 `v0.6.1`（`DEFAULT_KERNEL_VERSION` / `cordis.patch.yml` `kernelVersion` / README 安装命令同步）；测试适配新默认版本；缓存完整性、安全回归用例沿用并扩充。
- **发布包**：GitHub Release 三包与 npm `dsh-chunk-dl@0.6.1`（只发布无内核包）；内核 Release 发布 9 个 `tts-kernel-*` 资产与 `SHA256SUMS`。

## 验证结果（2026-12-30）

```bash
npm run check                         # JS 语法检查
npm test                              # 插件/内核客户端/客户端逻辑/UI 渲染
node scripts/security-attack.mjs      # 27 项安全回归
node bench/speedup.mjs 4              # 限速加速基准
node bench/real.mjs <url> --conn 1,4,8,16

cd rust && cargo test --release && cargo clippy --release
cd tts-kernel && go vet ./... && go test -count=1 ./...
```

| 项目 | 结果 |
| --- | --- |
| 插件 `npm test` | **59** 项（**58** 通过 + 1 项未装 React 跳过；`npm run check` 通过） |
| 安全回归 `security-attack.mjs` | **27/27** |
| Rust 工具 | **7/7**；`cargo clippy --release` 0 warning |
| 内核 `go test -count=1 ./...` | **171** 个测试全绿；全协议 e2e **16/16**（NDJSON + aria2 RPC） |
| 内核资产 | 9 个 `tts-kernel-*` 构建成功，`version` = 0.6.1（可运行平台实测），`SHA256SUMS` 9/9 |
| 本地限速基准 | **7.32×**（16.42s → 2.24s；0.6.0 同环境测得，下载热路径未改） |
| 公网实测 | 见上表；Tuna 48 连接 17.24MB/s、Aliyun 32 连接 9.65MB/s（0.6.0 发布前 2026-12-29 复测） |

- `npm test` 使用回环 HTTP 文件服务器，不访问外网；未安装 React 时 UI 渲染用例跳过。
- 内核测试包含各协议与 NDJSON/aria2 e2e；ED2K 真实网络用例需 `DSH_E2E_ED2K_LINK`，未设置时跳过。
- 测试结果与基准数据随环境变化；发布前以当前仓库输出为准。
- 内核 v0.6.1 发布资产：`tts-kernel-linux-{arm64,amd64,386}`、`tts-kernel-darwin-{arm64,amd64}`、`tts-kernel-windows-{amd64,386}.exe`、`tts-kernel-android-{arm64,amd64}` + `SHA256SUMS`，见 [tts-kernel v0.6.1](https://github.com/CXk253-chenxing/tts-kernel/releases/tag/v0.6.1)。

## 参考与致谢

- [TTS Kernel](https://github.com/CXk253-chenxing/tts-kernel) — 本项目的 Go 下载内核（MIT）
- [YunX（云析）](https://github.com/CYQawa/YunX) — 最初的灵感来源
- [Gopeed](https://github.com/GopeedLab/gopeed) / [goed2k](https://github.com/monkeyWie/goed2k)（MIT）— ED2K 客户端
- [anacrolix/torrent](https://github.com/anacrolix/torrent)（MPL-2.0）— BitTorrent
- [jlaffaye/ftp](https://github.com/jlaffaye/ftp)、[pkg/sftp](https://github.com/pkg/sftp) — FTP / SFTP
- [reqwest](https://github.com/seanmonstar/reqwest)、RustCrypto（md-5 / sha1 / sha2）— Rust 工具
- DEEPSEEK_HARNESS / DSH — 插件机制、UI 槽位与主题

## 附件

- `dsh-chunk-download-0.6.1.tgz` — 无内核包（与 npm 包 `dsh-chunk-dl@0.6.1` 内容相同；内置 `linux-arm64` / `linux-x64` / `android-arm64` / `win32-x64` / `win32-x86` Rust 工具；首次需要内核时按需下载）
- `dsh-chunk-download-0.6.1-linux-arm64-kernel.tar.gz` — Linux arm64 内核包（无内核包 + `bin/linux-arm64/tts-kernel`）
- `dsh-chunk-download-0.6.1-win32-x86-kernel.tar.gz` — Windows x86 内核包（无内核包 + `bin/win32-x86/tts-kernel.exe`）
- `SHA256SUMS` — 上述附件的 SHA-256

## 许可

**MIT**。Go 内核、Rust 工具、宿主与界面均为重写代码；依赖库保持各自许可（MIT / Apache-2.0 / BSD，`anacrolix/torrent` 为 MPL-2.0 库依赖）。
