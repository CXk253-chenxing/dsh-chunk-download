# 下载速度优化计划（进行中）

> 目标：在不牺牲安全边界（SSRF、白名单、符号链接、校验、限速语义）的前提下，提高各协议的平均/峰值吞吐。
> 每次只做一组可独立测试、可回退的改动；本地验证通过后再进下一组。

## 已完成（2026-12-26）

| 项 | 改动 | 验证 |
| --- | --- | --- |
| HTTP 分片读路径 | 64KiB→256KiB 读缓冲；不限速令牌桶无锁快路径；进度按 1MiB/100ms 批量落账；完成标记与最后进度同锁提交；work-stealing 缩小 End 时按 SegmentTotal 截断 | `go test ./...`；128MB 回环基准提升约 10–20%（本机噪声较大） |
| HTTP 启动/连接 | 主源与镜像并发探测（最多 8 个）；`http.Client`/`Transport` 按安全键跨任务复用；Transport 读缓冲 256KiB；H1/H2 采样 32/64/128KiB；默认 `minSegmentSize` 512KiB | 并发探测回归测试、client 缓存键测试、全部现有用例 |
| DASH | 分片流式写盘（并发上限 16）；视频/音频双轨并行（3:1 连接拆分）；去掉中间文件 fsync | DASH 用例 + 双轨并行屏障测试 |
| HLS | 分片流式落盘；并发 8→16；AES-128 自适应：<4MiB Go 流式、≥4MiB Rust 流式（`aes_armv8` 硬件加速，缺失回退 Go） | HLS VOD/直播/AES/大分片/Rust 路径测试 |
| FTP/SFTP | FTP 多连接分片下载（独立控制连接 + REST，段状态持久化/续传；不支持 REST 回退单连接）；共享拷贝 1MiB 缓冲 + 批量进度；SFTP 用 `File.WriteTo` 并发预读（最多 64 个在途请求） | FTP 多连接 4MiB/4 连接用例 + FTP/SFTP 下载、续传、主机密钥、目录树用例 |
| BT/ED2K | BT 单种连接 80、半开 40、未验证缓冲 128MiB、拨号 50/s，新增 `btUpload`（下载期间允许上传，默认 false）；ED2K 会话连接 50、peer 池 300、每秒连接 20 | BT/ED2K 现有用例（ED2K 真实网络测试按需） |
| HLS 直播直写 | 直播分片直接流式写入 `.part` 当前偏移（Go 流式 AES，128KiB 缓冲），去掉临时分片文件与二次复制；重试时 Truncate 回滚 | `TestHLSLiveStream`、`TestHLSLiveAES128` |
| 落盘开关 | 新增 `fsync` 配置开关（默认 true；false 省一次最终文件全量刷盘，断电风险用户承担） | Settings 测试、配置持久化 |

实测参考（本机 aarch64，proot；非真实网络）：

- HTTP 128MB 回环：4 连接约 600→630MB/s；单连接约 420→480MB/s（波动较大，主要收益是 syscall/锁减少）。
- Rust `decrypt`：开启 `aes_armv8` 后 48MB 从约 **11MB/s → 120MB/s**；Go 流式 AES 约 **620MB/s**。
- HLS 30×1MiB 段：Rust 每段 spawn 约 41MB/s，Go 约 89MB/s → 小/中分片改走 Go，≥4MiB 才走 Rust。

## 下一批（按收益/风险排序）

1. ~~**FTP 多连接分片下载**~~（已完成 2026-12-27：独立控制连接 + REST 分段，段状态持久化，REST 不支持回退单连接；未做 work-stealing）。
2. **HLS/DASH 拼接流水线（已评估，暂缓）**：当前 `io.Copy(file→file)` 在 Linux 走 `copy_file_range`（内核态拷贝，无用户态内存复制）；要真正只写一次，需要先知道各分片长度/顺序（AES 填充长度只有解密后才知道），否则要牺牲并行度或增加 HEAD 探测。等真实网络/磁盘 profile 显示拼接是瓶颈再做。
3. ~~**HLS 直播直写**~~（已完成 2026-12-27：直播分片直接流式写入 `.part`，重试回滚；AES 直播用例通过）。
4. **持久化 Rust 解密进程/批量解密（暂缓）**：AES 自适应后 <4MiB 用 Go（约 620MB/s），只有 ≥4MiB 才 spawn Rust；大分片数量少，spawn 开销可忽略；若以后调低阈值再考虑常驻进程。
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
