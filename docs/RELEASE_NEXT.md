# 下一版发布准备（待发布，未推送）

> 更新：2026-12-26  
> **当前状态：所有改动只在本地，未 push、未建 tag、未发 Release。**  
> 本文档提前写好「下一版发布时要用的文档与步骤」；分支合并/推送留到真正发布时再做。  
> 当前本地版本：内核 `0.6.0` / 插件 `0.6.0`。若发布时决定改成 `0.6.1` / `0.7.0`，把下文/CHANGELOG/package.json/main.go 的版本号统一替换即可。

## 0. 发布前必须先确认

- [ ] 版本号：`package.json`（插件）、`main.go` 的 `kernelVersion`（内核）、`CHANGELOG.md`（插件）三处一致
- [ ] 发布分支：当前本地 `main` 领先 `origin/main`；是否先建 release 分支、是否合并其它分支，留到发布时决定（**现在不 push / 不合并**）
- [ ] 内核先发：先 push 内核并发布 `v0.6.0`（含 `SHA256SUMS` 与平台资产），再 push/发布插件
- [ ] 重新构建随插件发布的内置二进制：
  - `bin/linux-arm64/tts-kernel`（`CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -trimpath -ldflags "-s -w"`）
  - `bin/android-arm64/tts-kernel`（内核 `scripts/build-android.sh --abi arm64-v8a`）
  - `bin/android-arm64/dsh-dl-rs`（`cargo build --release --target aarch64-linux-android`）
  - `bin/linux-arm64/dsh-dl-rs`（`cargo build --release`）
- [ ] 跑完验证（见第 4 节）
- [ ] 生成插件包：`npm run pack:plugin` → `dsh-chunk-download-0.6.0.tgz`
- [ ] 生成内核 `SHA256SUMS`（所有资产 + 插件包如需要），`SHA256SUMS` 随 Release 一起上传

## 1. 发布顺序

1. 内核仓库：本地验证 → commit/push main → 创建 tag/Release `v0.6.0` → 上传所有平台二进制 + `SHA256SUMS` → 验收
2. 插件仓库：本地验证 → commit/push main → 创建 tag/Release `v0.6.0` → 上传 `dsh-chunk-download-0.6.0.tgz` → 验收
3. 可选：npm 发布 / awesome-dsh-plugin 条目（见 `docs/publishing.md`）

> 旧 Release / 旧 tag 保留，不清理。

## 2. 内核 Release 说明草稿

```markdown
# v0.6.0 · TTS Kernel：Resolver / 后处理 / MCP / 安全加固

## 新增
- Resolver 解析层：`auto|ytdlp|js|command|none`，支持视频页/播放列表/网盘分享、FTP 目录树、HTTP 递归；
  只解析不下载的 `resolve` op；解析结果仅允许 http/https/ftp/ftps/sftp。
- 内置 goja JS 沙箱：默认不依赖 Node；只提供 console/process.argv/process.env.TTS_RESOLVER_URL/exit/stdout/stderr；
  独立子进程 + 超时/栈/输出/内存上限；需要 Node API 时返回 `NEED_NODE`。
- 扩展/功能注册通道：`extensions` / `register` / `unregister`、scheme resolver、`download.completed|failed` hooks、`--extension`/`TTS_EXTENSIONS`。
- 下载后处理：`autoExtract`（zip/7z/rar/tar*）、`extractDir`/`extractDelete`、`category`/`autoClassify`、`postScript`、`webhooks`。
- BT 增强：自定义 tracker、tracker 订阅、`autoSeed`/`seedOnly`、`btstats`。
- Rust 工具 `dsh-dl-rs` 提速：`opt-level=3` + aarch64（非 Windows）`sha2` asm（SHA-256 512MiB 172 → 1013 MB/s）+ AES 解密整块 ILP（32MiB 214 → 479 MB/s）。
- FTP 目录树 + FTPES；GitHub 镜像；DASH A/V muxer：`auto` 按输入大小自动选择（< 8MiB 纯 Go `mp4ff` 优先；≥ 8MiB Rust `dsh-dl-rs mux` 流式优先，只存 sample 元数据、峰值内存恒定约 3MB），失败回退另一条内置路径与 ffmpeg。
- HLS 分片内存/速度优化：分片流式落盘；AES-128 统一 Go 流式（ARMv8 硬件 AES，4–48MiB 分片 507–574 MB/s；Rust `decrypt` 优化后 230–479 MB/s 仍不及 Go，保留供显式/测试使用）；并发上限 16。
- 下载速度优化：HTTP 主源/镜像并发探测、client/Transport 跨任务复用、Transport 读缓冲 256KiB、默认 16 连接、默认分片 512KiB；DASH 分片流式 + 双轨并行；FTP 多连接分片（REST 不支持回退单连接）、FTP/SFTP 1MiB 缓冲 + SFTP 并发预读；BT/ED2K 连接/peer 池调优。
- CLI/MCP 运行时开关：`tts-kernel config` / MCP `config` 工具（持久化 `stateDir/settings.json`），可切换 allowPrivateNetwork/allowHTML/并发/限速/hostLimit/默认连接数/分片/httpMode/muxMode/proxy/autoProxy/resolver/jsRuntime/githubMirrorAuto/verifyResume/fsync/autoExtract/autoClassify/autoSeed/btUpload/ftpsInsecure/autoMirror/githubMirror/category；支持 get/set/unset/toggle/reset。
- **MCP stdio 服务**：`tts-kernel mcp`（JSON-RPC 2.0；`initialize`/`tools/list`/`tools/call`）；
  工具 `download/status/wait/control/probe/resolve/bt/verify/extensions/protocols`，并兼容 `chunk_download*` 别名。
- **NDJSON `version` op**：版本/协议 API 握手，供插件校验兼容性。
- **aria2 RPC 按需启停**：插件 `chunk_download_rpc {action: start|status|stop, listen?, secret?}`（内核 NDJSON `rpc-start`/`rpc-status`/`rpc-stop`）与内核 MCP `rpc` 工具（别名 `aria2`/`chunk_download_rpc`）可在运行中启动/停止 aria2 JSON-RPC 兼容端点（默认 `127.0.0.1:6800`，支持 `:0`）；非回环监听必须带 secret，回执不回显 secret；独立 `tts-kernel rpc` 子命令保留。

## 修复 / 安全
- **SSRF 防护**：默认拒绝私网、回环、链路本地、云元数据、CGNAT；覆盖重定向目标、HLS/DASH 分片、Metalink 镜像；
  拨号按解析 IP 防止 DNS 重绑定；`--allow-private` / `allowPrivateNetwork` 显式放行（回环源任务默认允许回环）。
- **分享页 HTML 防误下**：已知网盘/视频分享页未解析出直链且返回 HTML 时任务失败并提示需要 yt-dlp/解析脚本；
  支持 Range 206 / gzip HTML 识别；`allowHTML` 显式放行；`.html/.htm` 链接视为要网页。
- **Content-Disposition**：支持 `filename*=ISO-8859-1''...`（UTF-8/Latin-1/CP1252）与 MIME encoded-word。
- **单流 gzip**：`Content-Encoding: gzip` 自动解压；Range+gzip 强制单流。
- **白名单 fail-closed**：`--allow-dir` 全空/非法时启动失败；插件 `allowedDirRoots` 同步 fail-closed。
- **SFTP 默认校验主机密钥**（`~/.ssh/known_hosts`，缺失即拒绝；仅 `sshInsecureIgnoreHostKey` 跳过）。
- **解压安全**：拒绝覆盖已有文件、符号链接祖先、Zip Slip、绝对/越界链接；条目数上限 20000；tar 仅允许包内安全相对链接。
- 后处理 `postProcessing` 期间不算终态；`remove`/`saveState` 竞态、BT 完成落盘竞态、扩展清单原子加载、NDJSON 长操作并发上限、任务上限 20000。
- **Android**：CGO/bionic 二进制；沙箱 `RLIMIT_AS` 按当前 VmSize+1GiB（避免 4GiB 固定值导致 `cannot allocate memory`）。
- **aria2 RPC 加固**：回环 Origin、非回环 Host 需 `--rpc-secret`、JSONP 回调名校验。
- **goja 沙箱进程隔离** + `RLIMIT_AS`；ED2K/路径符号链接检查；敏感头关键词统一匹配 + 跨域/降级剥离。

## 附件
| 附件 | 内容 |
| --- | --- |
| `tts-kernel-linux-arm64` / `tts-kernel-linux-amd64` / `tts-kernel-linux-386` | Linux 静态二进制（`CGO_ENABLED=0`） |
| `tts-kernel-darwin-arm64` / `tts-kernel-darwin-amd64` | macOS 二进制 |
| `tts-kernel-windows-amd64.exe` / `tts-kernel-windows-386.exe` | Windows 二进制 |
| `tts-kernel-android-arm64` | Android arm64（CGO/bionic DNS；供非 DSH 生态） |
| `SHA256SUMS` | 所有资产 SHA-256（插件强制校验；缺失/不匹配默认拒绝） |

## 验证
- `go vet ./...`、`go test -count=1 ./...` 全绿（含 e2e 16/16、MCP 用例；`TestE2EED2K` 需 `DSH_E2E_ED2K_LINK`）
- 插件 `npm test` 53 项（52 pass / 1 可选跳过）
- 安全攻击 `node scripts/security-attack.mjs` 24/24
- Android 内置二进制实测可响应 `version` / MCP `initialize` / `tools/list`

## 升级注意
- 默认开启 SSRF/HTML 拦截：局域网/NAS HTTP 源需 `--allow-private` 或 `allowPrivateNetwork: true`；下载网页需 `allowHTML: true` 或 `.html/.htm` 链接。
- SFTP 默认要求 `known_hosts`；旧环境无该文件时会失败，需配置 `sshHostKey`/`sshKnownHosts` 或显式 `sshInsecureIgnoreHostKey`。
- 插件仍走 NDJSON；MCP 是独立入口，不影响插件。
```

## 3. 插件 Release 说明草稿

```markdown
# v0.6.0 · dsh-chunk-download：Resolver / 后处理 / 安全加固 / 内核 MCP

## 新增
- Resolver 工具 `chunk_download_resolve`（只解析不下载）；支持 yt-dlp / JS / 自定义命令 / 递归。
- JS resolver 默认内置 goja 沙箱（无需 Node）；首次使用提示下载 Node（`chunk_download_control {action:"node-status"|"install-node"}`）；
  只在显式 `jsRuntime=node/auto` 时回退 Node。
- 下载后处理：`autoExtract`、`extractDir`/`extractDelete`、`category`/`autoClassify`、`postScript`、`webhooks`。
- BT 管理：`trackers`、`trackerSubscriptions`、`autoSeed`、`seedOnly`、`chunk_download_bt`、`btstats`。
- FTP 目录树 + FTPES、GitHub 镜像、DASH Rust 流式 mux 优先（回退纯 Go/ffmpeg）、递归（HTTP/FTP）。
- **内核原生 MCP**：`tts-kernel mcp`（独立于插件 NDJSON；插件仍用 `serve`，访问方式不变）。
- **DASH 流式合并**：`muxMode=auto` 优先调用随包 `dsh-dl-rs mux`（峰值内存更低），回退纯 Go/ffmpeg。
- **HLS 分片内存优化**：VOD/直播分片改为流式落盘；AES-128 分片由 `dsh-dl-rs decrypt` 做分块流式解密（Go 流式解密兜底）。
- **Android 运行支持**：`platformKey()`/`kernelAssetName()` 识别 Android（Termux / DSH Android 容器 / `TTS_PLATFORM`）；
  随包 `bin/android-arm64/tts-kernel` 与 `dsh-dl-rs`；映射 Release 的 `tts-kernel-android-*` 资产。
- 新增 `allowPrivateNetwork` / `allowHTML` 配置与工具参数；`cordis.patch.yml` 已加默认值。

## 修复 / 安全
- **分享页/HTML 防误下**：网盘分享页未安装 yt-dlp 且返回 HTML 时任务失败并提示解析器；不再把网页当文件 completed。
- **SSRF 防护**：默认拒绝私网/回环/链路本地/云元数据/CGNAT（含重定向/子进程/镜像）；`allowPrivateNetwork` 显式放行。
- **白名单 fail-closed**：`allowedDirRoots` / `allowedLocalRoots` 含空项/非数组或全部失效时拒绝启动；`withinRoots` 空数组拒绝。
- **供应链**：内核下载 `SHA256SUMS` 强制校验（缺失/不匹配默认拒绝，`allowUnverifiedKernel` 放行；自定义 base 也校验）；
  内核需自报版本；缓存 `.sha256` 复核；Node 安装强制 `SHASUMS256.txt`（`allowUnverifiedNode` 放行）。
- **启动不阻塞**：版本探测异步；dispose 后禁止再启动内核；父进程退出兜底。
- **NDJSON 回执**：`rid` 精确匹配 + 一次一答 + 旧内核 FIFO 回退；`list` 超时返回 `null` 保留缓存。
- **版本兼容检查**：启动握手内核 `version`（API/版本），不兼容/旧内核告警。
- 解压安全、共享 `extractDir` 不误删、非回环 Web 来源拒绝、`ui-log` 单行化、Probe headers 走 stdin。

## 附件
- `dsh-chunk-download-0.6.0.tgz`（`npm run pack:plugin` 生成；包含 `bin/` 内置内核/Rust 工具与 `rust/` 源码）
- `dsh-chunk-download-0.6.0-full.tar.gz`（全平台离线包，本地 `dist/` 生成；含 linux-arm64/amd64/386、darwin-arm64/amd64、win32-x64/x86、android-arm64 内核，以及 linux-arm64/x64 与 android-arm64 的 Rust 工具）

## 验证
- `npm run check`；`npm test`（55 项：54 pass / 1 可选跳过）
- `node scripts/security-attack.mjs`（24 项全过）
- 安装后：插件加载 ≤ 秒级（异步内核启动）；`chunk_download_control {action:"node-status"}` 可查 Node 环境

## 升级注意
- 默认开启 SSRF/HTML 拦截：局域网 HTTP 源请在插件配置设 `allowPrivateNetwork: true`（或单任务传）；网页下载设 `allowHTML: true` 或用 `.html/.htm` 链接。
- 内核 pin `v0.6.0`：需先发布内核 `v0.6.0`（含 Android 资产与 SHA256SUMS），再发布插件。
- 插件仍通过 `tts-kernel serve` NDJSON 访问内核；MCP 不改变插件契约。
```

## 4. 发布前验证命令

```bash
# 内核
cd /root/tts-kernel
gofmt -l . && go vet ./...
go test -count=1 ./...
bash scripts/build-android.sh --abi arm64-v8a --out /tmp/tts-kernel-android-arm64
CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -trimpath -ldflags "-s -w" -o /tmp/tts-kernel-linux-arm64 .

# 插件
cd /root/dsh-chunk-download
npm run check
npm test
node scripts/security-attack.mjs
npm run pack:plugin
```

## 5. 发布后验收（留到发布时执行）

- [ ] 内核 Release `latest`：tag/body/assets 齐全；`tts-kernel-linux-arm64` 等下载 200；`SHA256SUMS` 可下载且与资产一致
- [ ] 插件 Release：附件可下载、解包后 `node --test` 可跑（需要 Node 环境）
- [ ] 插件从 Release 自动下载内核：能校验 `SHA256SUMS` 并启动 `serve`；`version` 握手正常
- [ ] Android 环境：`bin/android-arm64/tts-kernel` 可运行，`mcp` 可 `tools/list`
- [ ] 旧 Release/tag 仍保留；docs/README/CHANGELOG 与 release 说明一致
- [ ] 如发布 npm/目录：完成 `docs/publishing.md` 对应步骤

## 5.1 npm 发布准备（可选，当前不执行）

- 凭证在 `/root/.npmrc`（本地已有；**禁止回显 token/写入文档/argv**）。发布时先 `npm whoami` 确认身份；若过期再 `npm login`。
- 已修正 `package.json` 的 `files`，确保 npm 包包含运行时必需文件且不含 `rust/target`：
  - 包含：`index.js`、`client.js`、`lib/*.js`、`locale/*.json`、`icon.svg`、`cordis.patch.yml`、`README*.md`、`CHANGELOG.md`、`LICENSE`、`docs/*.md`、`docs/*.yml`、`assets/*.svg`、`bin`、`rust/src`、`rust/Cargo.toml`、`rust/Cargo.lock`
  - 排除：`rust/target`（否则包会多 180MB+）、`.git`、`node_modules`、`*.tgz`
- 当前本地 `npm pack --dry-run --json` 结果：32 files，包大小约 27.9MB，解包约 74.1MB（含 linux-arm64 + android-arm64 内核与 Rust 工具）。
- 全平台离线包（本地已生成）：`dist/dsh-chunk-download-0.6.0-full.tar.gz`，约 98MB；从常规 npm 包叠加 linux-x64/linux-x86/darwin-arm64/darwin-x64/win32-x64/win32-x86 内核与 linux-x64 Rust 工具生成。
- 不要用 `npm publish` 代替 GitHub Release：先发内核 GitHub Release（含 Android 资产与 `SHA256SUMS`），再发插件 npm/GitHub Release。
- 发布命令（届时才执行）：`npm pack --dry-run` → `npm publish`（`prepublishOnly` 会自动跑 `npm test`）→ `npm view dsh-chunk-download version` / `npm i -g dsh-chunk-download` 验证。
- 若 npm 用户名/组织与 GitHub 不同，仍需 `package.json` 的 repository/homepage 指向 `CXk253-chenxing/dsh-chunk-download`。

## 6. 发布时涉及的文件清单

- 内核：`main.go`（版本/usage）、`README.md`、`README.en.md`、`docs/mcp.md`、`docs/ndjson-protocol.md`、`CHANGELOG`（如有）、`SHA256SUMS`
- 插件：`package.json`（`files`/版本）、`CHANGELOG.md`、`README.md`、`README.en.md`、`docs/publishing.md`、`docs/catalog-entry.yml`、`docs/ARCHITECTURE.md`、`docs/RELEASE_NEXT.md`、`cordis.patch.yml`、`bin/*` 内置产物
