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
> **2026-12 更名**：内核仓库由 `dsh-dl-kernel` 更名为 **TTS Kernel**（`tts-kernel`，Tread The Sky）。本版本（0.5.6）仍使用 `dsh-dl` 可执行/资产名；历史 Release 保留 `dsh-dl-*` 别名，0.6.0 起切换为 `tts-kernel-*`。

## 功能

- **多协议**：HTTP/HTTPS（HTTP/1.1 与 HTTP/2 自动测速择优）、FTP/FTPS、SFTP、Metalink(.meta4)、
  HLS（VOD + 直播、AES-128、选码率）、DASH（SegmentTemplate/List/Base、`$Time$`、音视频双轨 + ffmpeg 合并）、
  BitTorrent（.torrent / magnet、选择文件、做种）、ED2K（server.met + KAD）
- **分片并发 + 断点续传**：默认 16 连接（1~64 可调），断点续传，可选按段 SHA-256 校验（`verifyResume`）
- **多源镜像**：`mirrors[]` 按实测延迟排序 + 故障切换；`autoMirror` 按前缀自动生成；Metalink 首源失效自动回退
- **限速**：任务级 + 全局（HTTP 系 / HLS / DASH / BT 均生效），运行中可热改
- **校验**：`sha256` / `checksum`（md5 / sha1 / sha256 / sha512，hex、`algo:hex`、SRI）；Rust 工具可校验任意本地文件
- **队列 / 批量 / 超时 / 重试 / 失败清理**：批量最多 50 条，单条失败不影响其余
- **代理**：手动 `proxy`；`autoProxy` 境外走代理、境内直连
- **通知 / 导出**：完成或失败时发送手机通知栏；`export` 将文件保存到手机 `Download/DeepSeekHarness`
- **界面**：工具栏进度条 + 完成提示、会话标题栏进度胶囊、侧边栏入口、任务面板（暂停 / 继续 / 重试 / 取消 / 导出 / 清理已完成 / 全局限速）
- **工具（agent）**：`chunk_download` · `chunk_download_status` · `chunk_download_control` · `chunk_download_wait` ·
  `chunk_download_probe`（Rust） · `chunk_download_verify`（Rust）
- **自动获取 Go 内核**：插件自带 `bin/<os>-<arch>/dsh-dl`（本项目含 linux-arm64）；其它平台或缺失时自动从
  [TTS Kernel Releases](https://github.com/CXk253-chenxing/tts-kernel/releases) 下载当前平台二进制并缓存到
  `~/.dsh/chunk-download/bin/<platform>/`；也可用配置 `kernel` / 环境变量 `DSH_DL_KERNEL` 指定，`kernelDownloadBase` 换下载源
- **平台**：`linux-arm64 / linux-x64 / linux-x86(386)`、`darwin-arm64 / darwin-x64`、`win32-x64 / win32-x86(386)`（x86 需内核 Release 的 386 资产，插件 0.5.4 起自动选择；Rust 工具只有 linux-arm64/x64，x86 上 `probe` 回退 Go `detect`）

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

- **文件名**：只能是纯文件名（拒绝 `/`、`\`、`..`），不会写到下载目录之外
- **目录白名单**：`dir` 必须落在 `allowedDirRoots` 内（默认只允许配置的 `dir`，可在插件配置里加更多目录）
- **校验路径**：`chunk_download_verify` 的 `path` 同样限制在 `allowedDirRoots` 内
- **请求头**：禁止自定义 `Host` / `Content-Length` / `Transfer-Encoding` 等危险头，拒绝 CR/LF 注入
- **web 路由**：`/chunk-download/{tasks,control,ui-log}` 做同源校验（Host 必须本机回环、Origin 同源、拒绝 `Sec-Fetch-Site: cross-site`），可配 `webToken` 再加 token
- **内核版本 pin**：默认按 `kernelVersion`（当前 `v0.5.5`）从 `releases/download/<tag>/` 下载并校验自报版本；置空才跟 `latest`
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
