# 下载速度优化计划（进行中）

> 目标：在不牺牲安全边界（SSRF、白名单、符号链接、校验、限速语义）的前提下，提高各协议的平均/峰值吞吐。
> 每次只做一组可独立测试、可回退的改动；本地验证通过后再进下一组。

## 已完成（2026-12-26）

| 项 | 改动 | 验证 |
| --- | --- | --- |
| HTTP 分片读路径 | 64KiB→256KiB 读缓冲；不限速令牌桶无锁快路径；进度按 1MiB/100ms 批量落账；完成标记与最后进度同锁提交；work-stealing 缩小 End 时按 SegmentTotal 截断 | `go test ./...`；128MB 回环基准提升约 10–20%（本机噪声较大） |
| HTTP 启动/连接 | 主源与镜像并发探测（最多 8 个）；`http.Client`/`Transport` 按安全键跨任务复用；Transport 读缓冲 256KiB；H1/H2 采样 32/64/128KiB；默认 `minSegmentSize` 512KiB | 并发探测回归测试、client 缓存键测试、全部现有用例 |
| DASH | 分片流式写盘（并发上限 16）；视频/音频双轨并行（3:1 连接拆分）；去掉中间文件 fsync | DASH 用例 + 双轨并行屏障测试 |
| HLS | 分片流式落盘；并发 8→16；AES-128 统一 Go 流式（ARMv8 硬件 AES，4–48MiB 分片 507–574 MB/s；Rust `decrypt` 优化后 230–479 MB/s 仍不及 Go，保留供显式/测试） | HLS VOD/直播/AES/大分片/Rust 路径测试 |
| DASH mux | `muxMode=auto` **按输入大小自动选择**：< 8MiB 纯 Go 优先（省 spawn 开销，0.5MB 快约 2×）；≥ 8MiB Rust 流式优先（峰值内存恒定约 3MB vs 纯 Go 42MB 输入多占约 70MB）；失败回退另一条内置路径 | `TestMuxAutoOrder` + 既有 mux/ffmpeg 解码测试 |
| Rust 工具 | `opt-level=3`；aarch64（非 Windows）`sha2` 开 `asm`（SHA-256 512MiB 172 → 1013 MB/s）；AES 解密整块 ILP + 1MiB IO 缓冲（32MiB 214 → 479 MB/s） | `cargo test --release` 7/7、clippy 0 warning |
| FTP/SFTP | FTP 多连接分片下载（独立控制连接 + REST，段状态持久化/续传；不支持 REST 回退单连接）；**2× 连接数的分片队列**（worker 下完一段继续领取下一段，慢连接不拖累整体）；共享拷贝 1MiB 缓冲 + 批量进度；SFTP 用 `File.WriteTo` 并发预读（最多 64 个在途请求） | FTP 多连接 4MiB/4 连接用例（8 段队列）+ FTP/SFTP 下载、续传、主机密钥、目录树用例 |
| 校验 | `hashFileAlgo` 1MiB 读缓冲（大文件校验减少 read 系统调用）；Rust `checksum`/`verify` 工具 | 校验用例 + 256MiB 实测 832.6MB/s |
| BT/ED2K | BT 单种连接 80、半开 40、未验证缓冲 128MiB、拨号 50/s，新增 `btUpload`（下载期间允许上传，默认 false）；ED2K 会话连接 50、peer 池 300、每秒连接 20 | BT/ED2K 现有用例（ED2K 真实网络测试按需） |
| HLS 直播直写 | 直播分片直接流式写入 `.part` 当前偏移（Go 流式 AES，128KiB 缓冲），去掉临时分片文件与二次复制；重试时 Truncate 回滚 | `TestHLSLiveStream`、`TestHLSLiveAES128` |
| 落盘开关 | 新增 `fsync` 配置开关（默认 true；false 省一次最终文件全量刷盘，断电风险用户承担） | Settings 测试、配置持久化 |

实测参考（本机 aarch64，proot；非真实网络）：

- HTTP 128MB 回环：4 连接约 600→630MB/s；单连接约 420→480MB/s（波动较大，主要收益是 syscall/锁减少）。
- Rust `decrypt`：开启 `aes_armv8` 后 48MB 从约 **11MB/s → 120MB/s**；再经 `opt-level=3` + 整块 ILP 优化到 **230–479MB/s**（分片 4–48MiB）；Go 流式 AES 约 **507–574MB/s**。
- HLS 30×1MiB 段：Rust 每段 spawn 约 41MB/s，Go 约 89MB/s → 小/中分片改走 Go。
- 2026-12-27 复测（32MiB 单分片，旧 Rust）：Go 流式 **561.6MB/s**，Rust `decrypt` **169.8MB/s**。
- 2026-12-27 Rust 优化后复测（真实写盘，5 轮中位数；分片 4/8/16/24/32/48MiB）：Go **507/545/552/574/515/545 MB/s** vs Rust **230/321/401/415/479/442 MB/s**（Rust/Go = 0.45–0.93×）；8 段并发聚合 Go **2058–2648 MB/s** vs Rust **776–1166 MB/s** → HLS 解密保持统一 Go 流式。
- 2026-12-27 DASH mux 复测（2 轮取最小值；Rust 峰值 RSS 恒定约 2.9MB）：0.5MB 输入 纯 Go 0.009s / Rust 0.018s；3.0MB 0.020s / 0.026s；12.1MB 0.058s / 0.063s；8.4MB 0.048s / 0.078s（纯 Go +20MB 内存）；42.2MB 0.165s / 0.168s（纯 Go +70MB 内存）→ 阈值定 8MiB。
- 2026-12-27 校验复测（512MiB SHA-256）：Go 963 MB/s vs Rust 1013 MB/s（单进程）；4 并发聚合 4116 MB/s vs 3924 MB/s → 基本持平，内核仍用进程内 Go 校验。
- 2026-12-27 复测：Go SHA-256（1MiB 缓冲，256MiB 文件，page cache）**832.6MB/s**；`io.Copy(file→file)` 拼接 1GiB **1006.2MB/s**（`copy_file_range`），说明 HLS/DASH 拼接不是当前瓶颈。
- 2026-12-27 本地限速基准（`node bench/speedup.mjs 4`）：单连接 16.26s / 0.25MB/s，8 连接 2.20s / 1.82MB/s，**7.40×**。

## 下一批（按收益/风险排序）

1. ~~**FTP 多连接分片下载**~~（已完成 2026-12-27：独立控制连接 + REST 分段，段状态持久化，REST 不支持回退单连接；未做 work-stealing）。
2. **HLS/DASH 拼接流水线（已评估，暂缓）**：当前 `io.Copy(file→file)` 在 Linux 走 `copy_file_range`（内核态拷贝，无用户态内存复制）；要真正只写一次，需要先知道各分片长度/顺序（AES 填充长度只有解密后才知道），否则要牺牲并行度或增加 HEAD 探测。等真实网络/磁盘 profile 显示拼接是瓶颈再做。
3. ~~**HLS 直播直写**~~（已完成 2026-12-27：直播分片直接流式写入 `.part`，重试回滚；AES 直播用例通过）。
4. ~~**持久化 Rust 解密进程/批量解密（已评估，不需要）**~~：Rust 解密经 ILP 优化到 230–479MB/s 后，Go 流式仍全面更快（507–574MB/s，并发 8 段快约 2.3×），HLS 保持统一走 Go，Rust 解密只保留显式/测试用途，无需常驻进程。
5. **校验流式化/并行化（暂缓）**：`sha256` 是顺序算法，无法像 CRC 那样分段合并；多分片乱序完成也使「边下边算」需要顺序协调。当前完成后一次顺序读取通常命中 page cache，等 profile 证明是瓶颈再做。
6. ~~**fsync 可配置**~~（已完成：`fsync` 开关，默认 true）。
7. ~~**BT 上传互惠**~~（已完成：`btUpload` 选项/开关，默认 false 纯下载）。
8. **真实网络基准（脚本已验证，待有足够带宽的环境复测）**：`bench/real.mjs <url> [--conn 1,4,8,16] [--timeout 180]` 对同一 URL 用不同连接数实测并打印耗时/吞吐；不预置 URL，需在有网络时手动运行。现有 `bench/speedup.mjs` 仍用于本地限速服务器对照。
   - 2026-12-27 首次联网运行（Cloudflare 32MiB 测试文件，conn=1/4/8/16）：各连接数均约 0.75–0.79MB/s，原因是本机出口带宽本身被限到约 0.9MB/s（Hetzner/OVH 探测同样约 0.9MB/s），无法体现多连接增益；脚本端到端流程（建任务→轮询→汇总→清理）工作正常。多连接收益仍需在带宽充足的环境复测。

## 已完成补充（2026-12-27）

- FTP 多连接分片下载（4 连接 4MiB 回归测试通过）。
- CLI/MCP 运行时开关（`tts-kernel config` / MCP `config` 工具），详见 `CHANGELOG.md`。

## 新增工具

- `bench/real.mjs`：真实网络下载基准（手动运行，消耗真实流量），支持多连接数对比与超时/输出目录参数。

## 约束

- 不改变现有安全默认值：SSRF 拦截、`--allow-dir` fail-closed、符号链接检查、敏感头过滤、校验与续传语义。
- 不改变限速语义：限速时仍按令牌桶节奏；无锁快路径只在 rate=0 生效。
- 大内存/多连接改动必须给内存上限与回退路径；Rust 工具缺失时保持 Go 回退。
- 每次改动跑：`go test -count=1 ./...`、`npm run check && npm test`、`node scripts/security-attack.mjs`；改内核后重建 Linux/Android 二进制。
