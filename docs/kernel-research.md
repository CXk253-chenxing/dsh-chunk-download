# 下载内核研究与设计（Rust / Go）

> 目标：给 DSH 下载插件做一个**可长期自用、功能齐全**的传输内核，替代目前 1200 行的纯 Node 引擎。
> 本文基于真实源码阅读（aria2、gosh-dl、Gopeed、我们的 Node 引擎）与本机实测数据，不抄 README 宣传。

---

## 0. 先给结论

1. **形态：独立进程（sidecar）+ NDJSON 协议**（stdin/stdout 或 unix socket）。宿主插件保持纯 JS，内核可以是任何语言、任何平台二进制，崩溃互不影响，升级只换一个文件。
2. **语言：推荐 Go**。
   - 生态直接对应：`anacrolix/torrent`（6.1k★，MPL-2.0，活跃）覆盖 BT/magnet/DHT/PEX/WebSeed；`pkg/sftp`、`jlaffaye/ftp`、`grafov/m3u8` 覆盖 SFTP/FTP/HLS；`net/http` 自带 HTTP/2 与连接池。
   - Gopeed（30k★，GPL-3.0，Go）已经把这些协议在「完成度很高」的程度上实现了一遍，可以直接读/借鉴它的 Fetcher 接口与调度策略（不复制代码则可避开 GPL 传染）。
   - 纯 Go 静态交叉编译一条命令出 linux/arm64、linux/amd64、macOS、Windows、Android 产物，不需要 NDK/linker 配置。
   - 同语言里 `go-android` 也已经配好，真机原生二进制也可行。
   - 代价：二进制 ~10–15 MB、有 GC；对这台手机完全可接受。
3. **Rust 是合格的备选**（tokio + reqwest + rustls，体积 4–8 MB、无 GC、内存更稳）。如果后续对内存/体积有硬指标，或要把内核嵌进 Android App 的 .so，Rust + `gosh-dl`（MIT，可直接 fork）更顺手。**两者的 IPC 协议保持一致，可替换。**
   > 横向盘点（见 2.5）后这一条更明确：Go 侧有 grab / go-getter / go-retryablehttp / anacrolix-torrent / Surge / Gopeed 一整串可读可抄的成熟代码；Rust 侧能直接对标的只有 gosh-dl（37★，很年轻），其余多是 GUI 或停更项目。
4. **先补 Node 引擎的两个硬伤再换内核**（同一套对比基准）：
   - 我们 8 张 16 连接时用了 `chunkCount = max(bySize, connections*8) = 128`、每片 64 KiB —— **aria2 的最小分片默认 20 MiB、gosh-dl 的 `MIN_SEGMENT_SIZE=1 MiB`**。64 KiB 的片在高速链路上是纯开销（每片一次请求+头+调度）。
   - 没有「慢启动」与「窃取」：一开始就 16 条连接容易吃 429；末尾一根慢连接拖死整体。
   实测：aria2c 9–10.5 MB/s vs Node 5–6 MB/s（16 连接，8.5 MB 文件）。把分片改到 ≥1 MiB、片数≈连接数，Node 引擎预计能追回大部分差距 —— 这是换内核前应该做的对照实验。
5. **路线图**：M0 骨架+HTTP 内核 → M1 队列/持久化/限速/校验 → M2 镜像/Metalink/FTP/SFTP → M3 HLS/DASH → M4 BT → M5 插件接入完成（详见第 6 节）。

---

## 1. 功能清单（按优先级）

### P0 核心（不做就不算下载器）

| 能力 | 要点 |
|---|---|
| HTTP/HTTPS | 1.1 + HTTP/2（ALPN），重定向、超时、IPv4/IPv6 |
| 多连接分片 | 1–64 连接；**片 ≥ 1 MiB**；片数 ≈ 连接数（可多一档）；每主机连接上限 |
| 探测 | HEAD → 失败回退 `GET Range: bytes=0-0`；`Accept-Ranges`、`Content-Length`、`ETag`、`Last-Modified` |
| 断点续传 | `.part` + 状态文件；`If-Range`/ETag 校验；远端变了就重启；崩溃恢复（kill -9 后继续） |
| 队列 | 全局并发数、优先级、暂停/继续/取消/重试/删除（含文件） |
| 限速 | 全局 + 单任务令牌桶；平滑、可动态修改 |
| 校验 | MD5/SHA-1/SHA-256/CRC32；完成后流式校验；可选逐片校验、repair |
| 文件处理 | `Content-Disposition`（RFC 5987）、URL 回退名、重名策略(覆盖/跳过/重命名)、路径穿越防护、磁盘空间检查、预分配/稀疏、`.part` → 原子改名 |
| 事件与统计 | 进度节流(≤250ms)、速度/ETA、全局速率、结构化事件流 |
| 重试 | 错误分类；指数退避+抖动；`Retry-After`；连接/读取/空闲超时；卡死检测 |
| 代理与认证 | HTTP/SOCKS5 代理、Basic/Bearer/Cookie、自定义 headers/UA/Referer |
| 持久化 | 原子写；任务快照 + 协议私有状态；重启自动接续 |
| 安全 | 路径校验、header 注入（CR/LF）清洗、URL scheme 白名单、重定向协议限制、TLS 校验(默认开) |

### P1 完善度（"别人有我们也要有"）

| 能力 | 要点 |
|---|---|
| 多源镜像 | 同一文件多个 URL；主源带 `If-Range`，镜像按 `Content-Range` 总长校验；失败切换、健康度 |
| Metalink | RFC 5854 `.meta4`：镜像 + checksum + 分片 hash |
| FTP/FTPS | 带认证、被动模式、断点 `REST` |
| SFTP | 密钥/密码认证、并发、断点 |
| HLS | `.m3u8` 解析、AES-128 解密、分片并发、合并；`EXT-X-MAP` |
| DASH | `.mpd` 解析、Representation 选择、分片合并 |
| BitTorrent | `.torrent`/magnet、DHT、PEX、MSE/PE、WebSeed、选择性下载、做种策略/限速、强制加密 |
| 计划与带宽 | 定时任务、时间段限速、完成后 hook（改属性/移动/执行命令/通知） |
| 远程控制 | 本地 HTTP/Unix RPC（JSON-RPC 兼容 aria2 可选）、CLI、WebSocket 事件 |
| 诊断 | 结构化日志、下载详情（每连接速度/重试次数/字节数）、失败快照 |

### P2 锦上添花

- ED2K、HTTP/3（QUIC）、BT 做种/制种、局域网发现、剪贴板监听、浏览器扩展、多语言 Web 面板、`repair` 自动重下坏片、断点缓存（part 级持久哈希）、边下边播（streaming reader）。

---

## 2. 开源实现是怎么做的（源码证据）

### 2.1 aria2（C++，43.8k★）

- **Piece 与 Segment 分离**：`BitfieldMan` 记「哪些 piece 已完成」（持久化单元）；`Segment` 是「连接正在写的区间」（`PiecedSegment` 固定片 / `GrowSegment` 未知大小，可增长）。`SegmentMan::getSegment(cuid, minSplitSize)` → `PieceStorage::getMissingPiece(...)` → `StreamPieceSelector`：**当剩余空间超过 `minSplitSize` 时可以切一个已分段的 piece**，所以连接永远有活干。
  - 现实含义：**片大小可随连接数动态缩小**；`--min-split-size`（默认 20 MiB，最小 1 MiB）是防止切碎的闸。
- **关键默认值**：`--split=5`、`--max-connection-per-server=1`（要自己开到 16）、`--min-split-size=20M`、`--disk-cache=16M`（写缓存，避免 syscall 风暴）、`--file-allocation=none|prealloc|trunc|falloc`。
- **续传**：`.aria2` 控制文件存 bitfield/段进度；`--continue`；`--conditional-get` 用 `If-Modified-Since`；`--save-session` 保存会话。
- **RPC**：`--enable-rpc --rpc-listen-port --rpc-secret`，JSON-RPC 方法 `addUri/tellStatus/pause/unpause/remove/changeGlobalOption/getGlobalStat`（我们若做 RPC，方法名可兼容）。
- 我们的 Node 引擎把「进度」直接用区间写最终文件（无 part 文件），比 aria2 少一次合并；这是保留的优点。

### 2.2 gosh-dl（Rust，MIT，0.7.0）

`src/http/segment.rs`：

- 常量：`MIN_SEGMENT_SIZE = 1 MiB`、`DEFAULT_CONNECTIONS = 16`、`PERSISTENCE_INTERVAL = 5s`、`PROGRESS_INTERVAL = 250ms`。
- `calculate_segment_count(total, max_conn, min_seg) = min(max_conn, max(1, total/min_seg))` —— 片大小 ≈ `total/segments`，**片数不会超过连接数**。
- 并发：`Semaphore::new(max_connections)`；每个段一个 task；`CancellationToken` 子令牌：**某段致命错误立刻取消兄弟段**。
- 恢复：`If-Range`；`validate_ranged_response` 校验 206 的 `Content-Range` 与总长；漂移则 `should_restart_without_ranges` 重新从 0 下载；`ACCEPT_ENCODING_IDENTITY`。
- 镜像：`MirrorManager` 轮转分配；主源带 If-Range，镜像改用总长校验；失败换下一个。
- 持久化：Sqlite WAL 或 JSON sidecar；`verify()`/`repair()`；优先级队列（Critical/High/Normal/Low）；Metalink；BT 走 `mainline` DHT。
- 结构：`engine.rs`（184 KB 编排）、`scheduler.rs`、`limiter.rs`、`priority_queue.rs`、`storage/`、`protocol/`。

### 2.3 Gopeed（Go，30k★）

`internal/fetcher/fetcher.go` 的 `Fetcher` 接口：`Setup / Resolve / Start / Patch / Pause / Close / Stats / Meta / Progress / Wait` —— **每个协议一个 Fetcher，Downloader 只编排**。`Downloader` 负责：队列/分组、快照持久化（桶：task、task_group、protocol_state、protocol_jobs、task_stats…）、事件（Listener）、`ContinueOnStartup`。

`internal/protocol/http/fetcher.go`（2807 行）里几个值得学的设计：

- **chunk 可开放**：`chunk{Begin, End *int64, Downloaded}`；`End == nil` 表示「开放式 Range」——总长未定先下着，等 `Content-Range` 揭示总长再回填。
- **连接有角色**：`roleResolve`（探测+预取）/ `rolePrimary`（从 resolve 接管）/ `roleWorker`。`Resolve` 时就开始预取，等真正 `Start` 时如果已经把整个文件拿完就直接接管内容，避免「探测等半分钟」的空窗。
- **慢启动**：`slowStartController`，批次 1 → 2 → 4 → 16… 达到上限为止；收到 429 就 `paused` 不再扩连接。**解决 CDN 限流与握手风暴**。
- **工作窃取**：`stealThresholdSeconds = 3`、`stealMinChunkSize = 512 KiB`。连接完成自己那段后，找「剩余 > 3 秒」的**最慢连接**，把它剩下的一半抢过来。`speed` 每 200ms 统计。
- **校验**：`parseRangeResponse` / `validateRangeResponse`；`IntegrityError`、`terminalError`；`isTerminalRangeError`。**206 的 start/end 必须与请求一致**，否则立刻报错重来。
- **回退**：`fallbackToSequentialDownload`/`restartSequentialDownload`（服务器忽略 Range）；`resolveOpenEndedRange`；`If-Range`。
- **磁盘满**：`disk_full_linux.go`（`statfs` 检查）；下载前/写失败检测。
- 其他：`extension`（扩展）、`extract`（zip/7z/rar 解压入队）、`webhook`、category 分类。

### 2.4 我们现有 Node 引擎的对照

| 项 | 我们 | 参考实现 |
|---|---|---|
| 分片 | `planChunkCount`: `max(bySize, connections*8)`，最小 256 KB → 16 连接时 128 片 × 64 KB | aria2 最小 1–20 MiB；gosh-dl 1 MiB，片数=连接数；gopeed 慢启动+窃取 |
| 并发 | `Promise.all`，共享游标 | semaphore + per-chunk task；worker 窃取 |
| 断点 | chunksDone 位图 + `.part` | ✅ 同思路；aria2 控制文件/`If-Range` |
| 校验 | ✅ 单文件 sha256 | ✅ 逐片/整文件/repair |
| 限速 | 令牌桶 | ✅ 同 |
| 持久化 | ✅ JSON（原子替换） | ✅ 同 |
| 重试 | 指数退避 | ✅ + `Retry-After` + 错误分类 |
| 协议 | HTTP(S) only | HTTP/FTP/SFTP/BT/HLS/DASH/Metalink |
| 事件 | 轮询 1s | 推送（250ms 节流） |

**直接可做的 1 个对照实验**：把 `planChunkCount` 改成 `max(1, connections)` 且 `minChunk=1 MiB`，16 连接下应能看到 5–6 MB/s → 8–10 MB/s（接近 aria2）。若确认，先修 Node 引擎兜底，再换内核。

### 2.5 更广泛的横向盘点（2026-12 数据）

| 项目 | 语言/许可 | 星数 | 状态 | 与我们相关的东西 |
|---|---|---|---|---|
| [aria2](https://github.com/aria2/aria2) | C++ / GPL-2.0 | 43.8k | 活跃 | 分段模型、控制文件、JSON-RPC（见 2.1） |
| [wget2](https://github.com/rockdaboot/wget2) | C / GPL-3.0 | 818 | 活跃 | Metalink、HTTP/2 并行、递归；可作「协议行为」对照（`--no-clobber`、`--continue`） |
| [axel](https://github.com/axel-download-accelerator/axel) | C / GPL-2.0 | 3.4k | 2026 活跃 | 极简 N 段 + 轮转，思路最直白（先算 total/连接数，每连接一个 Range，进度按字节累加） |
| [saldl](https://github.com/saldl/saldl) | C / AGPL-3.0 | 261 | 2024 | 专注速度/稳定的 CLI；多连接 + 断点 |
| [hget](https://github.com/huydx/hget) | Go / MIT | 991 | 2022 停更 | Go 写的可中断续传加速器，代码小（可读性参考） |
| [snatch](https://github.com/derniercri/snatch) | Rust / MIT | 686 | 2017 停更 | 早期 Rust 分段下载器（设计参考） |
| [grab](https://github.com/cavaliergopher/grab) | Go / BSD-3 | 1.5k | 2026 | **Go 下载库**：断点续传、校验、进度回调、context；适合参考 API 形状（不推荐直接用：不走 HTTP/2 压测、无慢启动/窃取） |
| [go-getter](https://github.com/hashicorp/go-getter) | Go / MPL-2.0 | 1.8k | 2026 | 协议探测 + 自动解压 + 校验（http/s3/git/hg/gcs），可参考「URL 探测/元数据」层 |
| [go-retryablehttp](https://github.com/hashicorp/go-retryablehttp) | Go / MPL-2.0 | 2.4k | 2026 | 退避 + 分类重试策略的成熟实现 |
| [Surge](https://github.com/SurgeDM/Surge) | Go / MIT | 3.7k | 2026 活跃 | 现代 Go TUI 下载器，**自研内核**（不依赖 aria2）：`internal/orchestrator`、`cmd/fetch_*`、session 恢复、限速、远程控制；可看它怎么组织「单二进制 + 引擎 + TUI」 |
| [net-merge](https://github.com/net-merge/net-merge) | Go / MIT | 4.9k | 2026 | **多网络接口聚合**（WiFi+热点同时用）；不是下载内核，但思路可作 P2「多链路」 |
| [N_m3u8DL-RE](https://github.com/nilaoda/N_m3u8DL-RE) | C# / MIT | 9.2k | 2026 活跃 | **HLS/DASH 下载器参考**：分片线程池、AES-128/CENC 解密、直播流、合并（ffmpeg 或二进制 concat）；我们做 HLS/DASH 必读 |
| [N_m3u8DL-CLI](https://github.com/nilaoda/N_m3u8DL-CLI) | C# / MIT | 16.2k | 2023 | 旧版，思路同上 |
| [m3u8-downloader](https://github.com/HeiSir2014/M3U8-Downloader) | JS | 4.2k | 2025 | m3u8 + 多线程 + 断点缓存，前端实现参考 |
| [xdm](https://github.com/subhra74/xdm) | Kotlin / GPL-3.0 | 9.2k | 2026 | 浏览器集成 + 多段下载（Java 桌面） |
| [Motrix](https://github.com/agalwood/Motrix) | TS / MIT | 59.7k | 2026 | Electron 壳 + aria2，**不是内核**；可参考 UI 功能集（下载管理、完成后动作、托盘） |
| [prism-download-manager](https://github.com/FortoGraphy/prism-download-manager) | Rust / MIT | 5.3k | 2026 | 新 IDM 替代（GUI，桌面） |
| [rqbit](https://github.com/ikatson/librqbit) | Rust / ... | — | 活跃 | 纯 Rust BT 库（若走 Rust 路线做 BT） |
| [anacrolix/torrent](https://github.com/anacrolix/torrent) | Go / MPL-2.0 | 6.2k | 2026 | Go 的 BT 首选（DHT/PEX/uTP/WebSeed/加密） |

**从横向盘点得到的三条补充结论**

1. **「分段下载」这一层大家写得很小**：axel/hget/snatch 这类 500–2000 行；真正的复杂度都在**协议（BT/HLS/DASH）、恢复、限速、调度**上。所以 M0 的 HTTP 内核不会是大工程，别怕自研。
2. **Go 生态的成熟度明显更高**：grab、go-getter、go-retryablehttp、anacrolix/torrent、Surge（自研引擎）、gopeed —— 全是现成可读的 Go。Rust 侧 gosh-dl 是唯一「直接对标」的库，且很年轻（37★）；其它多是 GUI 或停更项目。
3. **HLS/DASH 要单列设计**：N_m3u8DL-RE 是这一块的事实标准，设计要点（分片线程池、AES-128-CBC/CENC、直播续播、merge 方式）可以直接对照着写，不要等 BT 做完了再补。

---

## 3. 设计提案

### 3.1 进程边界与协议

```
DSH host 插件 (JS)                        内核二进制 (Go)
  chunk_download ──写一行 JSON──▶  {op:"add", id, url, ...}
                    ◀──一行 JSON──  {ev:"progress", id, done, total, speed, ...}
  chunk_download_status  ◀───────  {ev:"state", id, status:"completed", file:...}
```

- **NDJSON over stdio**：一行一个 JSON，天然顺序，无端口冲突，无授权问题，Windows 也能用。stdout 只走协议，日志走 stderr。
- 可选 `--listen unix:///…` 或 `127.0.0.1:<port>` 用于多客户端（CLI/其它插件）。**默认只开 stdio**。
- 握手：`{op:"hello", proto:1}` → `{ok:true, version:"0.1.0", features:["http","ftp","hls","bt"]}`；宿主按 `features` 决定 UI 是否显示对应入口。
- 进程生命周期：宿主启动时探测（`DSH_DL_KERNEL` 环境变量 → 插件目录 `bin/<platform>` → `PATH` 里的 `dsh-dl`）；找不到就回退 Node 引擎。每 5s 心跳，异常退出自动重启并恢复任务（状态在内核自己手里）。

### 3.2 任务状态机

```
queued → resolving → downloading → verifying → completed
             ↘ failed（可 retry）     ↘ paused（可 resume）
canceled（终态，清理 .part/可选清文件）
```

持久化快照（每任务一个记录；JSON 或 SQLite WAL）：

```json
{
  "id": "dl_...", "url": "...", "mirrors": [], "dir": "...", "name": "...",
  "total": 123, "etag": "\"abc\"", "lastModified": "Wed, 21 Oct 2025 ...",
  "segments": [{"begin":0,"end":1048575,"done":1048576}],
  "status": "downloading", "error": null, "sha256": null,
  "createdAt": 0, "updatedAt": 0, "completedAt": null,
  "options": {"connections":16,"minSplitSize":1048576,"speedLimit":0,"proxy":null,"headers":{}}
}
```

- 状态写入：`temp + rename`（+ fsync 目录）；每 5s 节流；暂停/退出时强制写。
- 启动恢复：读状态 → 核对 `.part` 大小 → `If-Range` 探测；ETag 变了就清空 segments 重下。

### 3.3 分片调度（推荐算法）

1. 探测：HEAD → 失败 `GET Range: bytes=0-0` 得到 `total/supportsRange/etag/lastModified/filename`。
2. 初始：`segments = min(conn, max(1, total / minSplitSize))`，size = `total / segments`（最后一段取余）。**minSplitSize 默认 4 MiB**（手机/家用带宽用 4 MiB 足够，比 aria2 的 20 MiB 保守）。
3. 慢启动：批 1/2/4/… 直到 `connections` 或收到 429（暂停扩张 + 指数退避）。
4. 窃取：连接完成自己片段后，若存在「剩余/自速 > 3s」且剩余 ≥ 512 KiB 的连接，把其剩余的一半抢过来（`begin = victim.end - remain/2`，victim.end = begin-1）。
5. 每主机连接上限（默认 16/主机）、全局连接上限（默认 64）。
6. 读流用 64 KiB buffer；写用 `pwrite`（Rust `write_at` / Go `WriteAt`），仅该段当前位置写，天然可并发。
7. 完成：`ftruncate(total)`（未知大小时 `truncate` 到实际）、`fsync` 可选 → 校验（sha256 流式）→ 关闭 → 原子改名。

### 3.4 限速

- 令牌桶（全局 + 每任务）；`rate` 在运行时可变；桶容量 = 速率 × 0.25s（避免突发）。
- 每读一块就 `WaitN`；速率 0 = 不限。
- 全局限速同时约束所有任务；每个任务自身也有限速时取两者最小值。

### 3.5 续传与校验

- `If-Range: <ETag>`；若响应为 `200`（而不是 `206`），说明校验失败/服务器不支持 → 清空重下或单流。
- 校验 206：`Content-Range: bytes start-end/total` 必须与请求 `[start,end]` 及已知 total 一致（允许 end 被服务器截断但 start 必须对）。
- 完成后：sha256 全文件一次 `read()`；也可存每段 sha256 以支持 repair（P2）。
- `.part` 文件扩展名 + 完成改名，避免半成品被误用。

### 3.6 错误分类

| 类别 | 处理 |
|---|---|
| 网络错误/超时/连接重置 | 重试（退避 + 抖动） |
| 5xx / 408 | 重试 |
| 429 | 读 `Retry-After`，扩连接暂停，退避 |
| 4xx（除 408/429） | 不重试（除非 416 触发重新探测） |
| 206 校验失败 | 丢弃该段进度重下；多次失败 → 重启为单流/清空 |
| 200（忽略 Range） | 回退单流 |
| 磁盘满 `ENOSPC` | 致命；保留状态，提示用户 |
| 路径非法/无权限 | 致命 |
| TLS 失败 | 不重试（提示） |

### 3.7 日志与可观测

- stderr：`tracing`/`zap` 结构化；`DSH_DL_LOG=debug` 开关。
- 事件：`{ev:"progress", id, total, done, speed, eta, activeConnections, failedRetries}` 每 250ms 节流；`{ev:"state"}` 变更即推。
- 每连接统计（用于 UI 的「连接详情」面板）：速度、已下字节、重试次数。

### 3.8 安全

- 文件名：取 `Content-Disposition` → sanitize（去掉路径分隔符、`.`、控制字符）；解析 `..`；只允许目标目录内的相对路径。
- 输入：header 名/值拒绝 `\r\n`；URL 只允许 http/https/ftp/sftp；重定向跳转同规则（禁止 file://、data:）。
- TLS：默认系统根；可选 `insecure`（配置才开）。
- 代理：支持环境变量 `HTTP(S)_PROXY`/`ALL_PROXY`，可配置认证。
- 主机限制：每主机连接数上限（默认 16）。
- 限速：0 = 不限，负数非法。

---

## 4. Go vs Rust 对照

| 维度 | Go | Rust |
|---|---|---|
| HTTP/2/TLS | `net/http` 内置（`ForceAttemptHTTP2`），成熟 | `reqwest`/`hyper` + `rustls`：可控更强，配置略多 |
| 并发模型 | goroutine + channel，代码少 | tokio task + 所有权，编译期保证多 |
| BT | **anacrolix/torrent**（6.1k★，活跃，功能全） | `librqbit`（活跃，功能多）/ 自研更难 |
| FTP/SFTP | `jlaffaye/ftp`、`pkg/sftp`（均活跃） | `suppaftp`、`russh-sftp` |
| HLS/DASH | `grafov/m3u8` + 自写 DASH | `m3u8-rs` + `quick-xml` |
| 限速 | `golang.org/x/time/rate` | `governor` |
| 校验 | `crypto/*` | `sha2`/`sha1`/`md-5`/`crc32fast` |
| 持久化 | JSON/SQLite（`modernc.org/sqlite` 纯 Go） | `rusqlite`（bundled 需要 C 编译器）或 JSON/`redb` |
| 交叉编译 | `CGO_ENABLED=0 go build` 一条命令全平台；android 有 `go-android` | 每个 target 要 linker；我们已配好 android/linux，其余靠 CI |
| 二进制 | ~10–15 MB（静态） | ~4–8 MB（LTO 后可更小） |
| 内存 | GC，几十 MB 级，够用 | 更低更可预测 |
| 开发速度 | 快，样板少 | 中，错误处理/所有权心智负担 |
| 参考实现 | **Gopeed**（同样的目标，Go） | **gosh-dl**（MIT，可直接 fork） |
| 许可注意 | anacrolix MPL-2.0（文件级弱传染，可链接）；不要照抄 Gopeed GPL 代码 | gosh-dl MIT；但 gosh-dl 年轻（37★） |

**推荐 Go**：功能覆盖面（尤其 BT）与开发速度的决定性优势；二进制体积在手机上不是问题。**Rust 备选**在「嵌入 .so / 极致内存」时胜出。

---

## 5. 建议的阶段与验收

| 阶段 | 内容 | 验收 |
|---|---|---|
| **M0** | Go 骨架：NDJSON + 进程握手 + 单任务 HTTP 分片（继承 Node 的属性集：暂停/恢复/限速/校验/导出） | 同一 URL 16 连接 ≥ Node 引擎；`kill -9` 后重启续传成功 |
| **M1** | 队列/优先级/全局并发；慢启动+窃取；持久化(JSON/SQLite)；错误分类；每主机连接上限；代理 | 差分测试 vs aria2；429/断网/超时注入通过 |
| **M2** | 多源镜像、Metalink、FTP/FTPS、SFTP | 镜像失败切换；FTP `REST` 续传；Metalink 多校验 |
| **M3** | HLS / DASH（分段并发 + AES-128 + 合并） | 本地 m3u8 服务器（明文/AES）通过 |
| **M4** | BT（.torrent/magnet，DHT/PEX/WebSeed/限速/选择性下载） | 本地两个客户端互传 + 公共种子 smoke |
| **M5** | 插件接入：`engine: auto|builtin|go`；内核发现/回退/升级；面板加「内核」与「连接详情」 | 宿主机回退 Node 引擎仍可用 |

### 测试策略（M0 起就要建）

- 本地可控 HTTP 服务器（Go `httptest`），注入：不支持 Range、206 区间错误、ETag 变更中途、429+Retry-After、慢段、随机断连、连接数上限、gzip 编码、无 Content-Length、超长文件名、分片边界 1 字节错误。
- 崩溃注入：下载到 50% 时 `kill -9` 再启动（验证 `.part` 与状态一致）。
- 环形/弱网：用本地 proxy 限速+丢包（比手机流量省）。
- 差分对照：同 URL 同连接数跑 Node / Go / aria2，记录时间、吞吐、错误；固定种子文件（大小 8 MB / 260 MB）。
- 单元：分片计算、Range 解析校验、状态机、限速器、文件 I/O。

---

## 6. 参考

- aria2: <https://github.com/aria2/aria2>（`src/SegmentMan.cc`、`src/DefaultPieceStorage.cc`、`src/BitfieldMan.*`、`src/HttpResponse.*`；手册 <https://aria2.github.io/manual/en/html/aria2c.html>）
- gosh-dl: <https://github.com/goshitsarch-eng/gosh-dl>（`src/http/segment.rs`、`src/http/resume.rs`、`src/engine.rs`、`src/limiter.rs`）
- Gopeed: <https://github.com/GopeedLab/gopeed>（`internal/fetcher/fetcher.go`、`internal/protocol/http/fetcher.go`、`pkg/download/downloader.go`）
- anacrolix/torrent: <https://github.com/anacrolix/torrent>（MPL-2.0）
- tokio: <https://github.com/tokio-rs/tokio>；reqwest: <https://github.com/seanmonstar/reqwest>
- 我们的 Node 引擎：`lib/engine.js`；旧实测记录见 README 的「性能」一节
