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
| FTP/SFTP | 共享拷贝 1MiB 缓冲 + 批量进度；SFTP 用 `File.WriteTo` 并发预读（最多 64 个在途请求） | FTP/SFTP 下载、续传、主机密钥、目录树用例 |
| BT/ED2K | BT 单种连接 80、半开 40、未验证缓冲 128MiB、拨号 50/s；ED2K 会话连接 50、peer 池 300、每秒连接 20 | BT/ED2K 现有用例（ED2K 真实网络测试按需） |

实测参考（本机 aarch64，proot；非真实网络）：

- HTTP 128MB 回环：4 连接约 600→630MB/s；单连接约 420→480MB/s（波动较大，主要收益是 syscall/锁减少）。
- Rust `decrypt`：开启 `aes_armv8` 后 48MB 从约 **11MB/s → 120MB/s**；Go 流式 AES 约 **620MB/s**。
- HLS 30×1MiB 段：Rust 每段 spawn 约 41MB/s，Go 约 89MB/s → 小/中分片改走 Go，≥4MiB 才走 Rust。

## 下一批（按收益/风险排序）

1. **FTP 多连接分片下载**：复用 `PlanSegments` / `claimSegment` / `stealSegment`；每个 worker 一条 FTP 控制连接，`REST` + `RetrFrom` 从段偏移读取；`REST` 不支持时回退单连接；进度/续传沿用 Segments 状态。收益：FTP 大文件可近似线性提速；风险：FTP 服务器并发/连接数限制、回退逻辑。
2. **HLS/DASH 拼接流水线**：下载完成的分片按序直接写入最终 `.part`，省掉「先写临时分片、再整文件顺序复制」的第二遍磁盘 I/O；同时降低临时目录占用。风险：乱序完成的内存/顺序控制。
3. **HLS 直播直写**：直播分片流式解密后直接写到 `.part` 当前偏移（带节流 writer），去掉临时文件二次复制。
4. **持久化 Rust 解密进程/批量解密**：若后续把 HLS 大分片阈值调低，可为每个任务维护一个常驻 Rust 解密进程，消除每段 spawn 开销；需要简单的帧协议与超时/退出管理。
5. **校验并行化/流式化**：`sha256` 在分段下载完成后再整文件读一遍；可评估分段哈希 + 合并或后台异步校验（注意校验失败时文件状态语义）。
6. **fsync 可配置**：`finalizeFile` 对超大文件 `Sync()` 可能耗时数秒；可评估增加 `sync=false` 选项（默认保持安全），并文档说明断电风险。
7. **BT 上传互惠**：当前 `NoUpload=true`（纯下载）可能被部分 peer 限速；可增加显式 `btUpload` 选项后再启用少量上传，避免默认改变用户上行流量。
8. **真实网络基准**：增加可重复的 `bench/` 脚本（多协议、多镜像、限速/不限速），用真实 CDN 采样验证收益，避免只看回环。

## 约束

- 不改变现有安全默认值：SSRF 拦截、`--allow-dir` fail-closed、符号链接检查、敏感头过滤、校验与续传语义。
- 不改变限速语义：限速时仍按令牌桶节奏；无锁快路径只在 rate=0 生效。
- 大内存/多连接改动必须给内存上限与回退路径；Rust 工具缺失时保持 Go 回退。
- 每次改动跑：`go test -count=1 ./...`、`npm run check && npm test`、`node scripts/security-attack.mjs`；改内核后重建 Linux/Android 二进制。
