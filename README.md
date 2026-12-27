[English](README.en.md) | 简体中文

<div align="center">

<img src="icon.svg" width="110" alt="dsh-chunk-download" />

# 分片高速下载 · dsh-chunk-download

**TTS Kernel（Go 内核）+ Rust 工具的多协议下载插件**（DSH / DEEPSEEK_HARNESS）

![license](https://img.shields.io/badge/license-MIT-3DA639?style=flat-square)
![go](https://img.shields.io/badge/kernel-Go-00ADD8?style=flat-square&logo=go&logoColor=white)
![rust](https://img.shields.io/badge/tools-Rust-DEA584?style=flat-square&logo=rust&logoColor=white)

</div>

***

> **0.5.0 是一次大更新**：下载内核换成 Go（TTS Kernel / `tts-kernel`），协议探测与校验拆成 Rust 工具（`dsh-dl-rs`），宿主与界面全部重写。
>
> **2026-12 更名**：内核由 `dsh-dl` / `dsh-dl-kernel` 更名为 **TTS Kernel**（`tts-kernel`，仓库 `tts-kernel`）；历史 Release 保留 `dsh-dl-*` 别名资产兼容旧插件。

## 功能

- **多协议**：HTTP/HTTPS（HTTP/1.1 与 HTTP/2 自动测速择优）、FTP/FTPS、SFTP、Metalink(.meta4)、
  HLS（VOD + 直播、AES-128 分片流式解密：Go 硬件 AES 优先，Rust `decrypt` 保留、选码率）、DASH（SegmentTemplate/List/Base、`$Time$`、音视频双轨并行下载；Rust 流式 mux 优先，回退纯 Go/ffmpeg）、
  BitTorrent（.torrent / magnet、选择文件、做种）、ED2K（server.met + KAD）
- **分片并发 + 断点续传**：默认 16 连接（1~64 可调），断点续传，可选按段 SHA-256 校验（`verifyResume`）
- **多源镜像**：`mirrors[]` 按实测延迟排序 + 故障切换；`autoMirror` 按前缀自动生成；Metalink 首源失效自动回退
- **限速**：任务级 + 全局（HTTP 系 / HLS / DASH / BT 均生效），运行中可热改
- **校验**：`sha256` / `checksum`（md5 / sha1 / sha256 / sha512，hex、`algo:hex`、SRI）；Rust 工具可校验任意本地文件
- **队列 / 批量 / 超时 / 重试 / 失败清理**：批量最多 50 条，单条失败不影响其余
- **代理**：手动 `proxy`；`autoProxy` 境外走代理、境内直连
- **通知 / 导出**：完成或失败时发送手机通知栏；`export` 将文件保存到手机 `Download/DeepSeekHarness`
- **界面**：工具栏小窗口（只显示百分比 + 细进度条；槽位已有其他注册时不强行占用）、完成提示、会话标题栏进度胶囊、侧边栏入口、任务面板（暂停 / 继续 / 重试 / 取消 / 导出 / 清理已完成 / 全局限速）；
  多任务时显示**总进度**（聚合已下载 / 总大小 + 总速度 + 剩余时间），`chunk_download_status` 也输出总进度行
- **工具（agent）**：`chunk_download` · `chunk_download_status` · `chunk_download_control` · `chunk_download_wait` ·
  `chunk_download_probe`（Rust） · `chunk_download_verify`（Rust） · `chunk_download_resolve`（只解析不下载） · `chunk_download_bt`（BT tracker/peer/分片统计） ·
  `chunk_download_rpc`（启动/查看/停止 aria2 JSON-RPC 兼容端点）
- **0.6.0 新增**：
  - **解析器（resolver）**：`resolver: auto|ytdlp|js|command|none` + `resolverScript` / `resolverCommand` / `resolverPath`；支持视频页、播放列表（`playlist`）、网盘分享（`netdisk`）解析，解析结果仍交给内核下载（`chunk_download_resolve` 可只解析）；
  - **分享页/HTML 防误下**：已知网盘分享页没装 yt-dlp/解析脚本时，探测到 HTML 会明确失败并提示需要解析器，不再把网页当文件显示 completed（`allowHTML` 可显式放行；`.html/.htm` 链接除外）；
  - **SSRF 防护**：默认拒绝内网/回环/链路本地/云元数据及重定向/子请求目标，局域网下载可设 `allowPrivateNetwork: true`；
  - **Android 支持**：识别 Android（Termux / DSH Android 容器 / `TTS_PLATFORM`），使用随包的 `bin/android-arm64/tts-kernel` 与 `dsh-dl-rs`，并映射内核 Release 的 `tts-kernel-android-*` 资产；
  - **内核原生 MCP**：`tts-kernel mcp` 提供 MCP stdio 服务（工具 `download/status/wait/control/probe/resolve/bt/verify/extensions/protocols`）；插件仍走原 NDJSON `serve`，访问方式不变；
    JS 脚本默认用内核内置 **goja 沙箱**执行（不需要 Node.js），`jsRuntime: auto|goja|node` 可选；没有 Node.js 时首次使用会提示是否下载（`chunk_download_control {action:"install-node"}`）
  - **DASH 音视频合并（按大小自动选择）**：`muxMode: auto|purego|ffmpeg|none`；`auto` 按输入大小切换：< 8MiB 优先纯 Go（省掉 spawn 进程开销，实测 0.5MB 输入快约 2×），≥ 8MiB 优先随包 `dsh-dl-rs mux`（只保存 sample 元数据，峰值内存恒定约 3MB；纯 Go 在 42MB 输入实测多占约 70MB），选定路径失败回退另一条内置路径、最后 ffmpeg；`purego` 只用纯 Go；默认不再依赖外部 `ffmpeg`
  - **HLS 分片内存/速度优化**：HLS 分片边下载边写入磁盘，不再把单段最多 64MiB 整段读入内存；AES-128 分片统一用 Go 流式解密（128KiB 缓冲，ARMv8 硬件 AES 实测 4–48MiB 分片 507–574 MB/s）；Rust `dsh-dl-rs decrypt` 经整块 ILP 优化后 230–479 MB/s 仍不及 Go，保留供显式/测试使用。网络请求仍由 Go 安全客户端完成（SSRF/Range/请求头/代理），密钥/IV 通过环境变量传入，不出现在 argv；并发上限 16。
  - **下载速度优化**：HTTP 主源/镜像并发探测、client/Transport 跨任务复用、Transport 读缓冲 256KiB、H1/H2 小文件测速采样更省流量、默认分片 512KiB；DASH 分片流式写盘且视频/音频双轨并行；FTP 多连接分片下载（REST 不支持时回退单连接）、FTP/SFTP 1MiB 缓冲 + SFTP 并发预读；BT/ED2K 连接与 peer 池调优。
  - **运行时开关（CLI / MCP）**：`tts-kernel config` 与 MCP `config` 工具支持 get/set/unset/toggle/reset，覆盖 `allowPrivateNetwork`、`allowHTML`、`maxConcurrent`、`globalRate`、`hostLimit`、`connections`、`minSegmentSize`、`httpMode`、`muxMode`、`proxy`、`autoProxy`、`resolver`、`jsRuntime`、`githubMirrorAuto`、`verifyResume`、`fsync`、`autoExtract`、`autoClassify`、`autoSeed`、`btUpload`、`ftpsInsecure`、`autoMirror`、`githubMirror`、`category`；持久化到 `stateDir/settings.json`，新建任务自动采用（部分开关立即生效）。
  - **BT 管理增强**：`trackers[]` 自定义 tracker、`trackerSubscriptions[]` 订阅（文本/JSON/bencode 自动拉取合并）、`autoSeed` 下载完成后转后台做种、`seedOnly`；`chunk_download_bt` 与 `chunk_download_status` 可看 peer / 分片 / 流量统计
  - **FTP / FTPES 目录树 + 递归下载**：`recursive`、`maxDepth`、`maxFiles`、`includePattern` / `excludePattern`；`ftps://`、`ftpes://` 走显式 AUTH TLS + PROT P，自签证书可 `ftpsInsecure`
  - **GitHub 镜像**：`githubMirror` 前缀 / `githubMirrorAuto` 内置镜像候选，自动并入 `mirrors` 故障切换
  - **下载后处理**：`autoExtract`（zip / 7z / rar / tar*，防 Zip Slip 与符号链接）、`extractDir`、`extractDelete`、`category` / `autoClassify` 自动分类、`postScript` 下载后脚本（文件路径作 argv[1] + `TTS_*` 环境变量，不经 shell）、`webhooks` 完成回调
- **内核侧**：`tts-kernel serve`（NDJSON over stdio，插件用）/ `tts-kernel mcp`（MCP stdio）/ `tts-kernel rpc`（aria2 JSON-RPC 兼容，独立进程）；插件也可用 `chunk_download_rpc` 让 serve 进程内按需启动 aria2 端点（默认 `127.0.0.1:6800`，非回环监听必须带 secret）；协议文档见内核仓库 `docs/`
- **开发/架构文档**：[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)（插件 + 内核的构建方式、项目结构、启动契约、踩过的坑、分层拆解与最新进展）
- **下一版发布准备**：[docs/RELEASE_NEXT.md](docs/RELEASE_NEXT.md)（Release 说明草稿/附件/验收清单；发布流程见 [docs/publishing.md](docs/publishing.md)）；当前未推送，分支合并留到发布时
- **自动获取 Go 内核**：插件自带 `bin/<os>-<arch>/tts-kernel`（本项目含 linux-arm64 与 android-arm64）；其它平台或缺失时自动从
  [TTS Kernel Releases](https://github.com/CXk253-chenxing/tts-kernel/releases) 下载当前平台二进制并缓存到
  `~/.dsh/chunk-download/bin/<platform>/`；也可用配置 `kernel` / 环境变量 `TTS_KERNEL`（旧 `DSH_DL_KERNEL` 仍兼容）指定，`kernelDownloadBase` 换下载源
- **平台**：`linux-arm64 / linux-x64 / linux-x86(386)`、`darwin-arm64 / darwin-x64`、`win32-x64 / win32-x86(386)`（x86 需内核 Release 的 386 资产，插件 0.5.4 起自动选择；Rust 工具只有 linux-arm64/x64，x86 上 `probe` 回退 Go `detect`）
- **运行时不需要 Go / Rust / Cargo 工具链**：Go 内核和 Rust 工具都是预编译二进制（linux-arm64 自带；其它平台自动下载内核并缓存）。
  Go 环境只在**从源码构建内核**时需要；普通 Android 也没有 Go 环境，这不影响使用预编译内核。

## 速度（实测）

### 本地回环 512MB（2026-12-20 第三方复核，排除公网波动）

| 指标 | 插件组（DSH 条件） | 内核 CLI 直连 |
| --- | --- | --- |
| 5 轮平均 | **51.5 MB/s** | **64.9 MB/s** |
| 5 轮明细 | 57.1 / 57.1 / 54.7 / 39.5 / 49.3 | 65.2 / 66.6 / 66.1 / 59.3 / 67.4 |
| 三次极限最大 | 61.2 MB/s | 65.5 MB/s |

- 512MB 文件、16 连接、本地 Go 文件服务器（不走网卡）；插件组比内核直连慢约 26%（NDJSON 进度上报开销），大文件持续传输时差距缩小到约 7%
- 端到端平均口径（文件大小 ÷ 总耗时）。**瞬时峰值 ≠ 平均吞吐**：进度条某秒采样可能到 100+ MB/s，不能与平均速度横向比较

### 公网 92MB `node-v22.0.0.tar.gz`（16 连接，自动选 HTTP 协议）

| 源站 | **Go 内核** | aria2（`-x16 -s16 -k1M`） |
| --- | --- | --- |
| 华为云 | **18.6 MB/s** | 10.9 MB/s |
| npmmirror | **23.5 MB/s** | 9.7 MB/s |
| 腾讯云 | **21.4 MB/s** | 9.6 MB/s |
| 阿里云 | **10.6 MB/s**（自动选 HTTP/2） | 失败 |

- 单连接基线 1.5–5 MB/s；**旧 0.4.x Node 引擎 5–6 MB/s → 现在 10.6–23.5 MB/s**；另一轮公网 92MB 全程平均约 31 MB/s
- 不同 CDN 的限速策略相反：Aliyun 把 HTTP/1.1 限到约 75 KB/s（HTTP/2 才有 5.7 MB/s），
  npmmirror 反过来把 HTTP/2 限到约 2 MB/s（HTTP/1.1 有 15–23 MB/s）→ 内核下载前用对端小样本测速，自动选更快的协议
- 默认 16 连接 / hostLimit 32；起步直接开满连接

## 安全

- **文件名**：只能是纯文件名（拒绝 `/`、`\`、`..`、控制字符、Windows 非法字符 `<>:"|?*`、尾随点/空格、Windows 保留设备名 CON/PRN/AUX/NUL/COM1-9/LPT1-9），不会写到下载目录之外
- **目录白名单**：`dir` 必须落在 `allowedDirRoots` 内（默认允许下载目录 / 用户目录 / 临时目录 / 手机存储；`/etc` 等仍拒绝；可用 `allowedDirRoots` 覆盖）；校验用 realpath（符号链接指向白名单外会被拒绝）
- **校验路径 / 导出 / 删除**：`chunk_download_verify` 的 `path`、`export`、`remove` 删除的文件都限制在 `allowedDirRoots` 内
- **本地源路径**：`.torrent`/`.meta4` 的本地路径限制在 `allowedLocalRoots`（默认同 `allowedDirRoots`）
- **请求头**：禁止自定义 `Host` / `Content-Length` / `Transfer-Encoding` 等危险头，拒绝 CR/LF；上限 64 个 / 8KB；`probe` 的 headers 同样校验
- **web 路由**：`/chunk-download/{tasks,control,ui-log}` 做同源校验（Host 必须回环或 webServer origin、`Sec-Fetch-Site: cross-site` 拒绝；带 `Origin` 时必须同源；可配 `webToken` 用 `x-chunk-download-token`）；`ui-log` 限 32KB 并 256KB 轮转
- **内核版本 pin + 兼容性**：默认按 `kernelVersion`（当前 `v0.6.0`）从 `releases/download/<tag>/` 下载；
  版本校验按兼容规则（同主版本；0.x 需同次版本且不低于期望），并校验二进制自报版本；Release 的 `SHA256SUMS` 为**强制**校验（缺失/不匹配默认拒绝，`allowUnverifiedKernel: true` 才显式放行；自定义 `kernelDownloadBase` 也校验）；置空才跟 `latest`
- **NDJSON 协议防呆**：`serve` 只传控制信息，字段白名单（`op/id/url/urls/rate/options`，options 也有白名单），拒绝内联二进制；本地 `.torrent`/`.meta4` 用文件路径传入；大块数据走文件/共享内存/fd
- **内核侧协议安全（0.6.0）**：SFTP 主机密钥校验（配置 `sshHostKey` / `sshKnownHosts` 时严格校验；未配置时兼容旧行为）；ED2K/FTP/SFTP/HLS/DASH 派生名统一清洗；写入前拒绝符号链接（.part/final）；跨主机子请求不发送敏感头（Cookie/Authorization/X-SSH-Key 等）+ 重定向最多 10 跳；HLS/DASH 分片数/大小上限与并发上限（防 OOM）；ffmpeg 用临时文件 + 协议白名单 + `-nostdin`；状态文件 0600
- **aria2 JSON-RPC 兼容层**：内核另有独立子命令 `tts-kernel rpc`（默认 `127.0.0.1:6800/jsonrpc`，兼容 AriaNg 等客户端）；插件默认不启用 RPC，需要时用 `chunk_download_rpc {action:"start", listen?, secret?}` 在 serve 进程内按需启停（非回环监听必须带 secret，回执不回显 secret），两者共用同一引擎与任务
- 已知取舍：`probe` 的 `file://` 返回 `ok=false`；`headers` 允许自定义 Cookie/UA 等常规头（SSRF 风险由调用方约束）

## 参考与致谢

- [TTS Kernel](https://github.com/CXk253-chenxing/tts-kernel) — 本项目的 Go 下载内核源码（MIT；Tread The Sky）
- [YunX（云析）](https://github.com/CYQawa/YunX) — 最初的灵感来源（0.1–0.4 的实现思路）
- [Gopeed](https://github.com/GopeedLab/gopeed) / [goed2k](https://github.com/monkeyWie/goed2k)（MIT）— ED2K 客户端
- [anacrolix/torrent](https://github.com/anacrolix/torrent)（MPL-2.0）— BitTorrent
- [jlaffaye/ftp](https://github.com/jlaffaye/ftp)、[pkg/sftp](https://github.com/pkg/sftp) — FTP / SFTP
- [reqwest](https://github.com/seanmonstar/reqwest)、RustCrypto（md-5 / sha1 / sha2）— Rust 工具
- 竞品插件 dsh-smart-dl / dlx-downloader / dsh-downloader — 功能对照与灵感
- DEEPSEEK_HARNESS / DSH — 插件机制、UI 槽位与主题

## 许可

**MIT**。新实现（Go 内核、Rust 工具、宿主与界面）均为重写代码，不再沿用旧版的 AGPL；
依赖库均为宽松许可（MIT / Apache-2.0 / BSD），其中 anacrolix/torrent 为 MPL-2.0（仅作为库依赖使用）。
