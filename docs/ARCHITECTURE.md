# TTS Download Stack 本地文档（内核 + 插件）

> 更新：2026-12-26（Asia/Shanghai）  
> 版本：`tts-kernel` 0.6.0 / `dsh-chunk-download` 0.6.0  
> 状态：**全部改动仅本地提交，未 push GitHub、未发新 Release**（远端仍是 0.5.x 线）  
> 代码位置：内核 `/root/tts-kernel`；插件 `/root/dsh-chunk-download`  
> 文档位置：`/root/dsh-chunk-download/docs/ARCHITECTURE.md`（`/root/TTS_STACK.md` 是指向同一文件的软链）

本文档把「最新进展」「SSRF 的实际影响」以及插件/内核各自的**构建方式、项目结构、启动契约、踩过的坑、分层拆解**集中在一处，便于后续接手和排查。

---

## 0. 最新进展（2026-12-24 ～ 2026-12-26）

### 0.1 功能

- **Resolver 解析层**：`resolver: auto|ytdlp|js|command|none`，支持视频页/播放列表/网盘分享（`playlist`/`netdisk`）、FTP 目录树、
  HTTP 同 host 递归；结果仍交给内核下载。`chunk_download_resolve` 可只解析。
- **JS resolver 沙箱**：默认内置 goja，仅 `console` / `process.argv` / `process.env.TTS_RESOLVER_URL` / `process.exit` / stdout/stderr；
  无 require/fs/fetch/定时器；超时、调用栈、输出/单参数大小限制；默认**不自动回退 Node**（`jsRuntime: auto` 需显式）。
  需要 Node API 时 `NEED_NODE` → 插件提示下载 Node（`chunk_download_control {action:"install-node"}`）。
- **扩展/功能注册通道**：`tts-kernel extensions/resolve --extension`、`TTS_EXTENSIONS`、NDJSON `register/unregister/extensions`；
  扩展可注册 scheme resolver 与 `download.completed|download.failed` hook；保留 scheme 不允许占用，清单原子加载。
- **下载后处理**：`autoExtract`（zip/7z/rar/tar*）、`extractDir`/`extractDelete`、`category`/`autoClassify`、`postScript`、`webhooks`；
  解压防 Zip Slip / 符号链接祖先 / 覆盖已有文件 / 条目数上限；`postProcessing` 未完成前不算终态。
- **BT 增强**：自定义 tracker、tracker 订阅、`autoSeed`/`seedOnly`、BT 统计 `btstats`/`chunk_download_bt`。
- **FTP/FTPS/FTPES**、**GitHub 镜像**、**DASH muxer**：Rust `dsh-dl-rs mux` 流式优先（只存 sample 元数据，逐 sample 读写），回退纯 Go `mp4ff` / ffmpeg。
- **HLS 分片**：流式落盘；AES-128 分片由 Rust `dsh-dl-rs decrypt` 分块流式解密（Go 流式兜底），不再整段读入内存。
- **MCP（新增）**：`tts-kernel mcp` 提供 MCP stdio 服务（`initialize/tools/list/tools/call`），工具
  `download/status/wait/control/probe/resolve/bt/verify/extensions/protocols`，并有 `chunk_download*` 别名。
  **插件仍走 NDJSON `serve`，行为不变**；MCP 与 NDJSON 完全独立。

### 0.2 安全 / 稳定性

- 安全审查修复：后处理竞态、解压覆盖/符号链接/条目上限、SFTP 默认校验 `~/.ssh/known_hosts`、敏感头关键词统一匹配、
  跨域/降级剥离、扩展 hook 并发/环境、NDJSON 长操作并发上限 8、任务上限 20000、ED2K 符号链接检查。
- SSRF 防护（默认拒绝私网/回环/链路本地/云元数据/CGNAT，覆盖重定向/子请求/镜像；拨号按解析 IP 防 DNS 重绑定）。
- 分享页/错误页 HTML 默认拒绝下载（`allowHTML` 显式放行；`.html/.htm` 链接视为要网页；支持 Range 的 HTML 与 gzip HTML 也能识别）。
- `Content-Disposition`：支持 `filename*=ISO-8859-1''...` / UTF-8 / CP1252 与 MIME encoded-word（`=?...?B?...?=`/`Q`）。
- 单流 `Content-Encoding: gzip` 自动解压（Range+gzip 强制单流）。
- `--allow-dir` / `allowedDirRoots` **fail-closed**：显式配置但全空/非法时启动失败，不退化为不限制。
- 内核下载供应链：`SHA256SUMS` 强制校验（缺失/不匹配默认拒绝，`allowUnverifiedKernel` 显式放行；自定义 base 也校验）；
  任何下载来源都要求内核能自报版本；Node 安装同样强制 `SHASUMS256.txt`（`allowUnverifiedNode` 显式放行）。
- 插件启动不再被 `spawnSync` 版本探测卡住（异步）；goja 沙箱改独立子进程（Android CGO 二进制按 VmSize 设 `RLIMIT_AS`）。
- Android：`platformKey()` / `kernelAssetName()` 识别 Android（Termux / DSH Android 容器 / `TTS_PLATFORM`），
  随包 `bin/android-arm64/tts-kernel`、`bin/android-arm64/dsh-dl-rs`，并映射 Release 的 `tts-kernel-android-*` 资产。
- BT 完成落盘竞态修复（等 `PieceState.Marking=false` 再关 client）；测试期 BT seeder 用临时端口，避免 42069 冲突。

### 0.3 验证与提交

- 内核：`go vet ./...` 干净；`go test -count=1 ./...` 全绿（含 e2e 16/16、MCP 用例；`TestE2EED2K` 需 `DSH_E2E_ED2K_LINK`）。
- 插件：`npm run check` 通过；`npm test` **53 项（52 pass / 1 可选跳过）**。
- 本地安全攻击：`node scripts/security-attack.mjs` **24/24 通过**。
- 本地提交（未 push）：
  - 内核：`d8a9ab9`（MCP）、`5722c6d`（SSRF/HTML/gzip/文件名/allow-dir/version/Android 沙箱）、`3d2a14d`、`1c29345`、`6be99a0`、`90cf5e6`、`278b41e` 等
  - 插件：`b2affbf`（MCP 文档/内置内核）、`6b66dc1`、`0d94d6a`（白名单/SSRF/Android/版本握手/攻击测试）、`7f1ddb7`、`fdf143a` 等
- **下一版发布准备（2026-12-26，仅文档）**：`docs/RELEASE_NEXT.md` 已提前写好内核/插件 Release 说明草稿、发布顺序、附件与验收清单；
  内核仓库另有 `docs/release-notes-next.md`；`docs/publishing.md` 已按当前双仓库/7 步流程重写，`docs/catalog-entry.yml` 与中英文 README 已同步。
  **当前不 push、不建 tag/Release；分支合并留到发布时再做**（本地 `main` 领先 `origin/main`）。

---

## 1. 默认 SSRF 策略对日常使用的影响

**结论：对“从公网下载文件”基本无影响；会影响局域网/NAS/内网 HTTP 源，需要显式允许。**

| 场景 | 默认行为 |
|---|---|
| 公网 HTTP/HTTPS 直链、GitHub、视频站直链、网盘解析后的公网 CDN 直链 | 不受影响 |
| 直接下载 `http://127.0.0.1:端口/file`（本地开发服务器、回环源） | **允许**（源任务 host 是回环） |
| 公网页面/ playlist / Metalink 重定向或引用 `127.0.0.1`、`10.x`、`172.16-31.x`、`192.168.x`、`169.254.x`（云元数据） | **拒绝**（下一步可能被利用时拦截） |
| 用户直接给 `http://192.168.1.10/...`、`http://10.x/...` 等内网地址 | **默认拒绝**；需要 `allowPrivateNetwork: true` / `--allow-private` |
| 局域网 HLS/DASH 分片、内网镜像 | 同上，默认拒绝 |
| 局域网 FTP/SFTP、ED2K、BT 的底层连接 | 不走这套 HTTP SSRF 检查（不受影响） |
| webhook、postScript、扩展命令 | 不走这套 HTTP SSRF 检查（它们是用户显式配置的本地/远程信任边界） |

开启方式：

- 插件配置：`allowPrivateNetwork: true`（`cordis.patch.yml` / 插件配置）；单任务也可传 `allowPrivateNetwork: true`。
- 内核 CLI：`tts-kernel fetch --allow-private ...`（`serve` / `mcp` / `rpc` 也有 `--allow-private`）。
- MCP：`tts-kernel mcp --allow-private` 或工具参数 `allowPrivateNetwork: true`。
- 测试环境变量：`TTS_ALLOW_PRIVATE_NETWORK=1`（本地测试用；生产不建议）。
- `allowPrivateNetwork` 会同时放行云元数据等所有内网地址，只在可信环境开启。

> 为什么默认这么严格：检查清单 P1 要求「内网及重定向目标检查」。回环源任务本身允许回环，是为了不破坏本地开发/测试；
> 公网源任务重定向/子请求到回环仍会拦截。

---

## 2. 分层拆解（总览）

```text
宿主 / UI（DSH Web、client.js 工具栏/面板）
        │ 工具调用 / Web 路由 / 事件
插件编排（index.js：参数校验、白名单、任务缓存、通知、导出、后处理展示）
        │ NDJSON over stdio（serve）                         ┌─ MCP stdio（独立客户端）
插件内核客户端（lib/kernel.js：查找/下载/校验内核、spawn、rid 匹配）          │
        ▼                                                    ▼
内核 CLI / 协议层（main.go：fetch/serve/rpc/mcp/resolve/detect/extensions）
        │
引擎任务层（internal/engine：任务状态机、队列、调度、限额、状态持久化、事件）
        │
协议下载器（http / hls / dash / ftp / sftp / bt / ed2k / metalink）
        │
共享安全/工具（SSRF、校验、路径、解压、postprocess、jsruntime、extensions）
        │
外部工具（Rust dsh-dl-rs、Node.js、ffmpeg、goja 子进程、BT 库）
```

| 层 | 位置 | 职责 | 不该做什么 |
|---|---|---|---|
| UI | 插件 `client.js` / `index.js` 的 web 路由 | 进度条、面板、任务操作、通知/导出触发 | 不直接读内核状态文件；不拼接下载 URL |
| 插件编排 | `index.js` | 参数校验、目录/文件名白名单、任务快照、`waitMs`、后处理、`remove` 文件清理、Node 提示 | 不实现下载协议；不保存磁盘任务真相（缓存只是视图） |
| 内核客户端 | `lib/kernel.js` | 找/下载/校验二进制、`KernelClient` 进程/请求匹配/超时/重启、版本兼容 | 不解析下载协议；不决定目录策略 |
| 内核协议层 | `main.go`、`mcp.go`、`internal/aria2` | 参数白名单、NDJSON/MCP/RPC 编解码、`rid`、`version`、扩展加载 | 不把协议细节塞进 engine |
| 引擎任务层 | `internal/engine/engine.go` | `Add`/`AddAuto`/`Wait`/`Pause`/`Cancel`/`Retry`/`Remove`、并发/限速/状态落盘 | 不依赖具体协议细节 |
| 协议下载器 | `http.go`、`hls.go`、`dash.go`、`ftp.go`、`sftp.go`、`bt*.go`、`ed2k.go`、`metalink.go` | 各协议发现/分片/拼接/续传/校验 | 不修改插件配置或 UI 状态 |
| 共享安全/工具 | `ssrf.go`、`paths.go`、`checksum.go`、`postprocess.go`、`jsruntime.go`、`extensions.go`、`resolver.go` | SSRF、路径清洗、校验、解压、JS 沙箱、扩展、解析器调度 | 不单协议特化 |
| 外部工具 | `rust/`、Node、ffmpeg、goja | 协议探测/校验、DASH 流式 mux、HLS 流式解密、JS 解析（Node 兜底）、JS 沙箱 | 不作为可信内核状态源 |

---

## 3. 插件：`dsh-chunk-download`

### 3.1 构建方式

- 运行环境：Node.js >= 20（当前环境 v24）；ESM（`"type":"module"`）。
- 语法检查：`cd /root/dsh-chunk-download && npm run check`
- 测试：`npm test`（`node --test test/plugin.test.mjs test/kernel.test.mjs test/client.test.mjs test/render.test.mjs`）
- 打包：`npm run pack:plugin` → `dsh-chunk-download-0.6.0.tgz`（排除 `.git`、`rust/target`、`node_modules`、`*.tgz`；包含 `bin`、`rust` 源码）
- npm 发布准备（可选，暂未发布）：`package.json` 的 `files` 已整理为 `index.js/client.js/lib/locale/icon.svg/cordis.patch.yml/README*/CHANGELOG.md/LICENSE/docs/assets/bin/rust/src/Cargo.toml/Cargo.lock`，
  不含 `rust/target`；`npm pack --dry-run` 当前 32 files、约 27.9MB tarball / 74.1MB 解包；凭证在本机 `/root/.npmrc`（不回显，发布时 `npm whoami` 验证）。
- Rust 工具：
  ```bash
  cd rust && cargo build --release                     # Linux host 原生
  cargo build --release --target aarch64-linux-android  # Android arm64
  ```
  然后放到 `bin/<platform>/dsh-dl-rs`（当前 `bin/linux-arm64`、`bin/android-arm64`）。
  工具包含 `probe/checksum/verify/mux/decrypt`（`mux` 使用 `mp4` + `bytes` crate 做 DASH 流式合并；`decrypt` 使用 `aes` crate 做 HLS AES-128-CBC 流式分块解密，密钥/IV 走 `TTS_HLS_KEY`/`TTS_HLS_IV` 环境变量；插件通过 `TTS_RUST_TOOL` 把路径传给内核子进程）。
- Android 内核二进制：在内核仓库用 `scripts/build-android.sh`（宿主交叉编译）后放到 `bin/android-arm64/tts-kernel`；
  Linux 内核用 `CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -trimpath -ldflags "-s -w" -o bin/linux-arm64/tts-kernel .`。
- 注意：`bin/*/tts-kernel` 是内置产物（会随插件包发布），修改内核后必须重建两个平台的二进制。
- `TTS_KERNEL`（旧 `DSH_DL_KERNEL`）可指向测试用内核；`DSH_DL_RUST_TOOL` 指向 Rust 工具。
- 本地安全攻击脚本：`node scripts/security-attack.mjs`（`TTS_KERNEL` 可覆盖内核，默认按 `platformKey()` 取 `bin/<platform>/tts-kernel`）。

### 3.2 项目结构

```text
/root/dsh-chunk-download
├── index.js                 # 插件入口：apply()、配置解析、工具注册、路由、通知/导出
├── client.js                # 浏览器 UI（工具栏/标题栏/面板/主题）
├── lib/
│   ├── kernel.js            # 内核查找/下载/校验、KernelClient（NDJSON 请求匹配）
│   └── format.js            # 文本格式化（progress/error/postProcessing 等）
├── bin/<platform>/          # 内置 tts-kernel 与 dsh-dl-rs（linux-arm64 / android-arm64）
├── rust/                    # dsh-dl-rs 源码（probe / checksum / verify / version）
├── test/                    # plugin.test.mjs / kernel.test.mjs / client.test.mjs / render.test.mjs
├── scripts/security-attack.mjs  # 本地安全攻击回归（24 项）
├── docs/                    # ROADMAP / publishing / catalog-entry
├── cordis.patch.yml         # DSH 插件默认配置（含 allowedDirRoots/allowPrivateNetwork/allowHTML…）
├── package.json             # 版本、脚本、exports、dsh bundle 配置
├── assets/ icon.svg locale/ # 外观与本地化
└── bench/speedup.mjs        # 与 aria2 对比基准
```

### 3.3 启动契约

1. **`apply(ctx, config)` 同步阶段**
   - `resolveOptions(config)`：配置校验；`allowedDirRoots` / `allowedLocalRoots` 若显式配置含空项、非数组或全失效 → **直接抛错拒绝启动**（fail-closed）。
   - 构造 `serveArgs`：`--max-concurrent`、`--host-limit`、`--global-rate`、`--resume`、`--mirror-prefix`、`--overseas-host`、`--extension`、`--allow-dir`（默认或配置的根）、`--allow-private`。
   - 注册进程退出兜底（`kernel.kill`）、`ctx.effect` 的 dispose（`disposed=true`、abort 内核下载、`kernel.stop()`）。
   - **不在 apply 阶段启动内核**；**UI 轮询（`/chunk-download/tasks`）也不启动内核**，未启动时读取 `stateDir/plugin/tasks-cache.json` 的落盘快照；只有首次工具调用或显式控制操作才调用 `initKernel()`。避免插件加载时 exec 36MB 内核拖慢其他插件。
2. **`initKernel()` 惰性异步阶段**
   - `ensureKernelBinary({config:{kernel,kernelDownloadBase,kernelVersion,allowUnverifiedKernel}, stateDir, fetchImpl})`：
     1) 显式 `kernel` / `TTS_KERNEL` / `DSH_DL_KERNEL` → 2) 插件内置 `bin/<platformKey()>/tts-kernel` → 3) `~/.dsh/chunk-download/bin/<plat>/tts-kernel` 缓存 → 4) 下载 Release。
   - 版本规则：同主版本；0.x 同次版本且不低于期望；下载后必须能执行 `version` 并自报版本。
   - 哈希规则：Release `SHA256SUMS` 强制校验（缺失/不匹配拒绝；`allowUnverifiedKernel` 显式放行）；缓存有 `.sha256` 边车则复核，不一致重下。
   - 创建 `KernelClient({binary,stateDir,args:serveArgs,...})` 并 `start()`：`spawn(binary, ['serve','--state',stateDir,...args])`，stdin/stdout 走 NDJSON。
   - 握手：`version`（`ev=version` + `api/minPlugin`，不兼容/旧内核只 warn）；`list` 探活（8s 超时 warn）。
3. **NDJSON 请求匹配**
   - 每个请求带 `rid`；内核回执回显 `rid`；插件按 `rid` 精确匹配，超时槽保留宽限；旧内核拒绝 `rid` 时回退 FIFO 并重发。
   - 一次请求只认一条回执；长操作（`add`/`resolve`）在途时，后续请求超时顺延（`LONG_OPS` + `STALE_REAP_MS`）。
4. **工具 / Web**
   - `ctx.tools.register`：`chunk_download`、`chunk_download_status`、`chunk_download_control`、`chunk_download_wait`、`chunk_download_probe`、`chunk_download_verify`、`chunk_download_resolve`、`chunk_download_bt`、`chunk_download_rpc`。
   - `webServer` 可选：`/chunk-download/tasks`、`/chunk-download/control`、`/chunk-download/ui-log`；同源/回环校验 + 可选 `webToken`。
   - `systemPrompt` 可选：注入“下载优先用插件”提示。
5. **状态与退出**
   - 任务真相在内核（状态文件 `<stateDir>/tasks/*.json`）；插件 `state.tasks` 是视图缓存；`list` 超时返回 `null` 并保留缓存，不能清空界面。
   - 插件状态文件：`<stateDir>/node.json`（Node 安装）、`node-prompt.json`、`ui.log` 等。
   - dispose 时 `disposed=true`，禁止再启动内核；`waitTask`/`refresh` 遵守 `postProcessing`（后处理期间不算终态）。
   - 内核 `serve` 在 Linux/Android 上设置 `PR_SET_PDEATHSIG(SIGKILL)`；父 Web 被强杀时子进程随之退出。

### 3.4 踩过的坑（插件侧）

- **启动卡顿**：旧 `spawnSync` 同步执行 `tts-kernel version`，在 Android/proot 下 exec 20MB 二进制偶尔慢，最长冻结 Node 事件循环 10s → 已改异步 `kernelVersionOf`；版本检查不能放在 apply 同步路径。
- **pnpm 安装慢**：`plugin_manager` 安装插件时整 profile 重新解析依赖 + 121MB OFM tarball，约 11 分钟；不是插件 bug，别去动 `dsh-our-free-model`。
- **`refresh` 布尔合并**：浅合并导致 `postProcessing`/`seeding` 从 true 变 false 后残留 true → 现在显式补齐 false 默认值。
- **列表超时**：旧 `list()` 超时返回 `[]`，refresh 清空任务 → 现在返回 `null`，保留缓存并设置 `listError`。
- **回执错配**：内核部分失败多回一行 / 超时后迟到回执，FIFO 会错配给后续 list → `rid` + 一次一答 + 旧内核回退。
- **白名单失效开放**：`allowedDirRoots` 过滤为空后回退默认根集（甚至放宽） → 显式配置含空/非法直接抛错；`withinRoots` 空数组返回 false；内核 `--allow-dir` 同样 fail-closed。
- **插件 ↔ 内核选项白名单**：`allowPrivateNetwork` / `allowHTML` 必须同时进 `engine.Options`、`main.go` 的 `optionsAllowedFields` 和插件 `buildOptions`；漏一处就被 NDJSON 拒。
- **内核缓存供应链**：先校验 SHA256 再 exec；SHA256SUMS 缺失默认拒绝；缓存 `.sha256` 边车复核；自定义 `kernelDownloadBase` 也要求摘要（用户自管源也要 hash）。
- **Node 安装校验**：`SHASUMS256.txt` 先取同镜像、再取官方 nodejs.org；都拿不到默认拒绝（`allowUnverifiedNode` 放行）；`node.json` 落盘用 `writeFileSync` 防异步竞态。
- **Rust probe 的 headers 曾进 argv**：`ps` 可见 Cookie/Authorization → 改 `--header-stdin`，插件把 headers 经 stdin 传入；`bin/linux-arm64/dsh-dl-rs` 需重建。
- **Android 平台识别**：DSH 的 Android 容器是 proot（`process.platform=linux` 但有 `ANDROID_ROOT`/`DSHA_ANDROID_RUNTIME=1`），
  不能只看 `ANDROID_ROOT`；Termux 有 `TERMUX_VERSION`/`PREFIX`，或 `TTS_PLATFORM` 强制。Android 用 `android-arm64` 资产（CGO），
  Linux 用 `linux-arm64`；`platformKey('linux','arm64')` 显式参数不能被环境误判成 android。
- **共享 extractDir**：`remove` 若发现其它任务共用同一解压目录，不能整目录删；只有 `extractedOwned`（本次新建）才删，且受白名单限制。
- **插件参数安全**：`filename` 拒绝路径分隔符/控制字符/Windows 保留名；headers 拒绝 `Host`/`Content-Length` 等危险头与 CR/LF；`proxy`/`localPath`/`verify path`/`export` 均在 `allowedDirRoots` 内。
- **测试环境**：插件测试用本地 `127.0.0.1` 文件服务器；默认 SSRF 允许回环源，因此不需要环境变量；若改严格回环策略需给测试开 `TTS_ALLOW_PRIVATE_NETWORK=1`。

### 3.5 分层拆解（插件）

- **参数/策略层**（`resolveOptions`、`buildOptions`）：配置校验、白名单、默认值、字段别名（`filename`→`name`），按工具 schema 拒绝非法值。
- **内核进程层**（`lib/kernel.js`）：二进制发现/下载/校验、`KernelClient` spawn/停止/重启、等待槽/超时/`rid`、版本兼容函数。
- **工具契约层**（`index.js` 的 8 个 tool）：把用户/LLM 参数转成 `Options`，处理 `waitMs`、批量、解析展开多任务、错误文本和 `needNode` 提示。
- **视图/事件层**（`state.tasks`、`refresh`、`snapshot`、`client.js`）：缓存视图、进度/完成通知、标题栏胶囊、侧边栏面板；不直接写状态文件。
- **后处理/文件层**（`removeFiles`、extractDir 所有权判断、导出）：只删本任务文件/自有解压目录，全部受白名单与 realpath 检查。
- **UI 安全层**：Web 路由同源/回环/`webToken`、`ui-log` 单行化、`sendJson` 异常不拖垮宿主。

---

## 4. 内核：`tts-kernel`

### 4.1 构建方式

- Go 1.27+（当前 1.27.5），module `tts-kernel`；`GOPROXY=https://goproxy.cn,direct`（本机）。
- 本机 Linux/arm64：
  ```bash
  cd /root/tts-kernel
  go build -trimpath -ldflags "-s -w" -o tts-kernel .
  go vet ./...
  go test -count=1 ./...       # 全协议 e2e 也在内
  ```
- 静态 Linux（发布常用）：`CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -trimpath -ldflags "-s -w" -o tts-kernel .`（按目标换 GOOS/GOARCH）。
- Android（必须 CGO/bionic DNS）：
  ```bash
  ./scripts/build-android.sh --abi arm64-v8a --out /tmp/tts-kernel-android-arm64
  # 或 arm64 / arm / amd64 / 386；需要 NDK（ANDROID_NDK_HOME 或 /opt/android-ndk）
  ```
  脚本设置 `GOOS=android GOARCH=... CGO_ENABLED=1`、`-checklinkname=0`（anacrolix/torrent 的 anet 使用 `//go:linkname`）、NDK clang。
- 产物命名（Release 资产）：`tts-kernel-linux-{arm64,amd64,386}`、`tts-kernel-darwin-{arm64,amd64}`、
  `tts-kernel-windows-{amd64,386}.exe`、`tts-kernel-android-arm64`（`build-android.sh` 也支持 arm/amd64/386 ABI）；插件 `kernelAssetName()` 映射。
- 测试环境：`DSH_E2E_ED2K_LINK` 提供真实 ED2K 链接时才跑 `TestE2EED2K`；否则 SKIP。测试依赖本机 `ffmpeg`（DASH mux 回退分支）可选。
- 测试注意：`go test ./...` 会并发跑多个本地服务；BT seeder 必须 `ListenPort=0`（默认 42069 易冲突），并等分片 `Marking=false` 再关 client。

### 4.2 项目结构

```text
/root/tts-kernel
├── main.go                  # CLI：fetch/serve/rpc/mcp/resolve/detect/extensions/protocols/version；NDJSON serve 与启动契约
├── mcp.go / mcp_test.go     # MCP stdio 服务（JSON-RPC 2.0；与 serve 独立）
├── rlimit_linux.go          # Linux 沙箱子进程 RLIMIT_AS 4GiB
├── rlimit_android.go        # Android CGO 二进制按当前 VmSize+1GiB 设 RLIMIT_AS（启动预留约 12GB 虚拟地址）
├── rlimit_other.go
├── parentdeath_linux.go     # serve 子进程 PR_SET_PDEATHSIG / ppid 检查
├── e2e_protocols_test.go    # 全协议 e2e（NDJSON + RPC）
├── internal/
│   ├── engine/              # 任务状态机与所有协议
│   │   ├── engine.go/types.go/paths.go      # 任务、调度、状态、路径
│   │   ├── http.go                          # HTTP/HTTPS：探测、分片、续传、校验、HTML/gzip/文件名
│   │   ├── ssrf.go                          # SSRF：URL/DNS/拨号/代理目标/回环规则
│   │   ├── hls.go/dash.go/mux.go/mux_rust.go # HLS/DASH、纯 Go muxer、Rust 流式 mux 调度
│   │   ├── ftp.go/sftp.go/bt.go/bt_manage.go/ed2k.go/metalink.go
│   │   ├── resolver.go/jsruntime.go/resolve_expand.go  # yt-dlp/JS/command、goja 沙箱、递归
│   │   ├── extensions.go                  # 扩展/功能注册、scheme resolver、hooks
│   │   ├── postprocess.go                  # 解压/分类/脚本/webhook
│   │   ├── checksum.go/security_test.go/interplay_test.go/features_test.go
│   └── aria2/               # aria2 JSON-RPC 兼容层（独立进程或由 MCP/NDJSON 按需启动）
├── docs/                     # ndjson-protocol.md / mcp.md / aria2-rpc.md
├── scripts/build-android.sh
└── README.md / README.en.md
```

### 4.3 启动契约

#### 4.3.1 插件使用的 `serve`（NDJSON over stdio）

- 启动：`tts-kernel serve --state <dir> [--max-concurrent N] [--global-rate BPS] [--host-limit N] [--resume] [--mirror-prefix P] [--overseas-host H] [--extension F] [--allow-dir D] [--allow-private]`
- 初始化：解析 flags → `loadExtensions` → 解析 `--allow-dir`（显式但全空/非法 → 退出 2）→ `engine.NewWithConfig`（加载状态文件）→ 可选 `ResumeAll` → 读 stdin。
- 帧格式：**一行一个 JSON 对象**；stdout 只写事件/回执（不含日志，日志走 stderr）。
- 请求字段白名单：`op/id/url/urls/rate/options/detail/rid/extension/feature/name`；`options` 仅接受 `engine.Options` 白名单字段（含 `allowPrivateNetwork`、`allowHTML`、`jsRuntime`、`nodePath`…）；拒绝内联二进制字段。
- 请求必须带关联 `rid`（可选）；回执原样回显 `rid`；**一次请求只回一行**（批量部分失败也把 failed/errors 并入 `added`）。
- `op`：
  - `add`（长操作，goroutine）：`AddAuto` 批量 URL（最多 50）；默认目录为第一个 `--allow-dir`；校验 `dir` 在白名单内；返回 `added{id,ids,failed,errors}`。
  - `resolve`（长操作）：`ResolveOnly`，返回 `resolved{url,count,items,sharePage}`。
  - `remove`（长操作）：`RemoveResult`（取消进行中/停做种/删记录，不删磁盘文件）。
  - `pause/resume/cancel/retry`：按 `id`；`limit`：设置全局速率；`list`：`ListViews()`；`btstats`：BT 统计；
    `extensions/register/unregister`；`version`：`{ev:version, version, api:2, protocol:"ndjson", minPlugin}`；`shutdown`：回执后退出。
- 并发：长操作信号量 8（超限回 busy）；任务上限 20000；`add`/`resolve` 不阻塞 `list/pause/cancel/remove`。
- 事件：`progress / state / log / done` 等；终端顺序 `saveState → emit → 扩展 hooks → close(doneCh)`；`PostProcessing` 期间 / `Wait` 不算终态。
- 进程生命周期：stdin EOF / `shutdown` 退出；Linux/Android 设置 `PDEATHSIG`（父退出即杀）；状态文件 0600。

#### 4.3.2 `mcp`（MCP stdio，独立）

- 启动：`tts-kernel mcp [--state D] [--dir D] [--allow-dir D] [--allow-private] [--allow-html] [--resume] [--max-concurrent N] ...`
- stdin/stdout 为行分隔 JSON-RPC 2.0；`initialize` 返回 `protocolVersion`、`capabilities`、`serverInfo{name:"tts-kernel",version}`；支持 `tools/list`、`tools/call`（结果 `content[]` + `structuredContent`，错误 `isError:true`）；`notifications/*` 不响应。
- 工具：`download/status/wait/control/probe/resolve/bt/verify/extensions/protocols` + `chunk_download*` 别名 + `list`。
- 与插件 NDJSON **互不共用协议/不替换**；建议不同 `--state`；MCP 不发主动通知（客户端用 status/wait 查询）。
- `tools/call download` 支持 `waitMs`；默认立即返回 id。`control remove` 只删记录不删文件；`verify` 在 `--allow-dir` 配置时限制路径。

#### 4.3.3 其它入口

- `fetch <url>`：一次性下载（`--dir`/`--name`/`--whitelist --allow-dir`/`--allow-private`/`--allow-html`...）。
- `rpc`：aria2 JSON-RPC 兼容层（独立 `127.0.0.1:6800/jsonrpc`；只允许回环 Origin、非回环 Host 需 secret、JSONP 校验）；插件默认不启用，但可通过 `chunk_download_rpc`（NDJSON `rpc-start`/`rpc-stop`）在 serve 进程内按需启停；MCP 提供 `rpc` 工具。
- `detect`：协议/大小/Range/ETag/文件名探测；`resolve`：只解析；`extensions/protocols/version`。

### 4.4 踩过的坑（内核侧）

- **`originHost` 在分段请求丢失**：`segmentOnce` 重新读 `task.Options` 导致跨域敏感头过滤失效 → `Add`/`download` 把 `originHost`/`originScheme` 持久化到任务 Options，补回归测试。
- **SSRF 与测试/局域网**：默认严格会拦 `192.168.x`；但回环源任务必须放行 `127.0.0.1`（否则本地测试全挂）。规则是 `allowLoopback = allowPrivate || originLoopback(originHost)`；公网源重定向到回环仍拦。`--allow-private`/`allowPrivateNetwork` 显式放行。
- **HTML 误判**：只按 Content-Type 会把 `escape.txt`（测试服务器把 .txt 标成 text/html）误杀；只按前缀又会漏掉 206 1 字节的分享页 → 结合 Content-Type + 前缀嗅探，Range 206 再发一次无 Range 请求；gzip 前缀先解压再嗅探。
- **DASH mux 内存峰值**：Go `mp4ff.DecodeFile` 会把两条输入轨整文件读入内存；`muxMode=auto` 先调用随包 Rust `dsh-dl-rs mux`（只存 sample 元数据、逐 sample 读写），失败再回退纯 Go/ffmpeg。Rust 工具由插件通过 `TTS_RUST_TOOL` 注入内核子进程环境；找不到时保持 Go 回退。
- **HTTP 分片读路径开销**：旧实现每 64KiB 做一次 throttle（两个互斥锁）、一次 ts.mu 进度更新和一次 WriteAt；高带宽/弱设备/proot 下开销明显。现在 256KiB 读缓冲、不限速时 Limiter 无锁快路径、进度按 1MiB/100ms 批量落账；完成标记与最后一批进度同锁提交，避免 ticker 存下「Complete=true 但 Done 偏小」；work-stealing 缩小 End 时进度按 SegmentTotal 截断。每连接多占 256KiB 缓冲。
- **Rust 工具提速 + 大小自动切换（2026-12-27）**：`dsh-dl-rs` 改 `opt-level=3`；aarch64（非 Windows）给 `sha2` 开 `asm` 特性（SHA-256 512MiB 172 → 1013 MB/s）；AES-128 解密改为整块 `decrypt_blocks`（ARMv8 按 8 块指令级并行）+ 整段 CBC 异或 + 1MiB IO 缓冲（32MiB 分片 214 → 479 MB/s）。HLS 解密实测 Go 仍全面更快（4–48MiB 分片 Go 507–574 MB/s vs Rust 230–479 MB/s，8 段并发 Go 2058–2648 MB/s vs Rust 776–1166 MB/s），因此保持统一 Go 流式；DASH `muxMode=auto` 改为按输入大小自动选择：< 8MiB 纯 Go 优先，≥ 8MiB Rust 优先（纯 Go 42MB 输入峰值多占约 70MB，Rust 恒定约 3MB）。
- **下载速度优化（2026-12-26 第二轮）**：HTTP 主源/镜像并发探测（8 并发）、client/Transport 跨任务缓存（键含 HTTP 模式/allowPrivate/allowLoopback/proxy/autoProxy/overseasHosts）、Transport 读缓冲 256KiB、H1/H2 采样按大小降到 32–128KiB、默认分片 512KiB；DASH 分片流式写盘 + 双轨并行（3:1 连接拆分）+ 并发 16；HLS 并发 16 + AES 统一 Go 流式（ARMv8 硬件 AES，4–48MiB 分片 507–574 MB/s；Rust `decrypt` 优化后 230–479 MB/s，保留但不再用于大分片）；FTP/SFTP 1MiB 缓冲，SFTP `File.WriteTo` 并发预读；BT 单种连接 80/半开 40/未验证 128MiB/拨号 50/s；ED2K 会话连接 50/peer 池 300/每秒连接 20。注意每连接多占 256KiB 读缓冲 + 256KiB Transport 读缓冲。
- **FTP 多连接分片**：`downloadFTP` 在支持 `REST` 且文件 ≥2×`minSegmentSize` 时走 `downloadFTPSegmented`：每个 worker 独立 FTP 控制连接，`REST` 偏移 + `RetrFrom` 只读本段长度，段进度写入 `task.Segments`（可持久化/续传）；`REST` 探测失败/`Connections=1`/续传是单连接任务时回退原单连接逻辑。主连接在进入多连接前关闭，避免占用额外连接配额。
- **CLI/MCP 运行时开关**：`tts-kernel config` 与 MCP `config` 工具（get/set/unset/toggle/reset）读写 `<stateDir>/settings.json`；键覆盖 allowPrivateNetwork/allowHTML/maxConcurrent/globalRate/hostLimit/connections/minSegmentSize/httpMode/muxMode/proxy/autoProxy/resolver/jsRuntime/githubMirrorAuto/verifyResume/fsync/autoExtract/autoClassify/autoSeed/btUpload/ftpsInsecure/autoMirror/githubMirror/category。引擎构造时加载；`Add`/`AddAuto`/`ExpandAdd`/`AddResolved` 把默认值填进新任务（任务显式值优先，布尔开关为 OR 语义）；并发/限速/hostLimit 立即生效。注意 CLI/MCP 要与目标内核实例使用相同 `--state`。
- **HLS 分片内存峰值**：旧实现 `hlsSegmentBytes` 把每个分片整段读入内存（上限 64MiB）再整段 AES 解密，最多 8 并发时峰值可能数百 MiB。现在 `hlsSegmentToFile` 流式写盘；AES-128 统一用 Go 的 `streamHLSAES128`（ARMv8 硬件 AES 实测 4–48MiB 分片 507–574 MB/s，128KiB 缓冲、内存有界）；`dsh-dl-rs decrypt`（stdin 密文，密钥/IV 走环境变量；整块 ILP 优化后 230–479 MB/s）保留供显式/测试使用，不再用于大分片；Go 网络客户端仍负责 SSRF 校验、Range、请求头与代理。
- **Range + gzip**：分段无法直接解压；probe 发现 gzip 强制 `SupportsRange=false` 走单流，`downloadSingle` 解压，`Total` 以解压后为准。
- **goja 默认与退出**：goja 没有 `setTimeout`，测试脚本不能用；`process.exit(0)` 要视为成功；默认 `jsRuntime` 只能用 goja，脚本 require 时抛 `NEED_NODE`（不得静默回退 node）；`auto` 才回退。
- **goja 内存炸弹**：goja 本身无内存上限 → `__js-sandbox` 独立子进程 + `RLIMIT_AS`；Linux 4GiB 够用，**Android CGO 二进制启动即占约 12GB 虚拟地址**，固定 4GiB 会在运行时分配阶段 `cannot allocate memory` → Android 按 `/proc/self/status` 的 `VmSize + 1GiB` 设置。
- **BT**：anacrolix `AutoSeed/SeedOnly` 只有 `cfg.Seed=true` 才上传；完成时 `BytesCompleted==total` 但 storage 仍 `Marking`，立即 Close 会 `error marking piece complete: closed`/文件未落盘 → 等所有分片 `Marking=false` 再关；测试 seeder 默认端口 42069 会冲突 → `ListenPort=0`。
- **解压**：Zip Slip、绝对路径、`..`、符号链接祖先、硬链接、特殊文件；`O_EXCL` 拒绝覆盖已有文件；失败清理只删本次新建；`extractDir` 祖先链每级检查；条目上限 20000；tar 只允许包内安全相对链接。
- **后处理/终态**：后处理仍在进行时任务已 completed，`Wait` 提前返回 → `PostProcessing` 标志；终态事件/状态保存/hook 顺序；`remove` 与 `saveState` 竞态（锁 + 存在性检查）。
- **SFTP**：以前默认不校验（兼容）导致 MITM；现在默认 `~/.ssh/known_hosts`，缺失即拒绝；显式 `sshHostKey`/`sshKnownHosts`/`sshInsecureIgnoreHostKey`；`sshInsecureIgnoreHostKey` 是唯一跳过方式。
- **NDJSON 并发/协议**：长操作阻塞所有请求 → goroutine + 信号量；部分失败多行回执会导致 FIFO 错配 → `rid` + 一次一答；旧内核不认识 `rid` → 客户端回退。
- **白名单**：`--allow-dir ""` 解析成空 roots 后 `withinAllowedDir` 返回 true（不限制） → 显式配置异常直接启动失败。
- **扩展**：清单加载一半失败会残留注册 → 两阶段校验+注册；scheme 冲突（含内置 HTTP）拒绝；hook 并发上限 4 且不继承完整宿主环境。
- **敏感头**：跨 host/降级要剥离；关键字规则覆盖 `auth/token/cookie/session/signature/api-key/key/x-goog-*/x-amz-*`；`Referer` 也按敏感处理。
- **测试环境**：`go vet` + `gofmt`；清缓存后首次 `go test` 会重新拉模块；`TestE2EED2K` 需外部链接；`e2e` 用本地进程，端口/临时目录要清理。
- **RPC**：`CORS: *` + JSONP 是历史兼容面；现在限制回环 Origin、非回环 Host 需 secret、JSONP 回调名检查；但 `rpc` 仍是额外攻击面，插件不启动它。

### 4.5 分层拆解（内核）

- **入口/协议层**（`main.go`、`mcp.go`、`internal/aria2`）：参数/字段白名单、NDJSON `rid`/一次一答、长操作信号量、MCP JSON-RPC、RPC 鉴权/CORS、扩展加载。
- **引擎任务层**（`engine.go`）：`Add`/`AddAuto`/`Wait`/`Pause`/`Resume`/`Cancel`/`Retry`/`RemoveResult`/`PurgeResults`、队列/并发/主机信号量/令牌桶、`saveState`、`doneCh`/事件、`PostProcessing`。
- **解析/展开层**（`resolver.go`、`jsruntime.go`、`resolve_expand.go`）：`ResolveOnly`/`AddResolved`/`ExpandAdd`；yt-dlp/JS/command/ext；goja 子进程；递归展开；sharePage 提示。
- **协议层**（`http.go`、`hls.go`、`dash.go`、`mux.go`、`mux_rust.go`、`ftp.go`、`sftp.go`、`bt.go`、`bt_manage.go`、`ed2k.go`、`metalink.go`）：探测、Range/分片/续传/拼接/校验/清单解析/BT 状态。
- **安全/工具层**（`ssrf.go`、`paths.go`、`checksum.go`、`postprocess.go`、`extensions.go`）：SSRF、路径/符号链接、校验、解压、扩展/hook、敏感头。
- **存储/进程层**（状态文件、`parentdeath_linux.go`、`rlimit_*.go`）：任务持久化、父进程退出保护、沙箱资源限制。
- **外部辅助**：Rust `dsh-dl-rs`（probe/checksum/verify/mux）、Node（JS auto 兜底）、ffmpeg（DASH mux 回退）、goja。

---

## 5. 跨组件契约 / 改动检查清单

改内核或插件时优先确认：

1. **选项字段三处同步**：`engine.Options` JSON tag ↔ `main.go optionsAllowedFields` ↔ 插件 `buildOptions`/tool schema；新增字段漏一处会被 NDJSON 拒绝。
2. **NDJSON 回执**：一次请求一行；错误也一行；`rid` 回显；长操作字段/批量 failed/errors 合并；不要破坏旧内核 FIFO 兼容。
3. **终态**：completed + `PostProcessing=false` 才是真终态；`saveState`/`remove` 竞态；`doneCh` 关闭顺序。
4. **目录/路径**：插件 `allowedDirRoots` 与内核 `--allow-dir` 双重校验；空/失效白名单 fail-closed；realpath + 符号链接链检查；`remove` 只删自有文件/自有解压目录。
5. **SSRF/HTML**：默认拒绝私网；回环源允许回环；`allowPrivateNetwork`/`allowHTML` 显式放行；重定向/子请求/镜像/分片/解析结果都过检查；HTML 需支持 Range 206 与 gzip 嗅探。
6. **供应链**：内核下载先校验 SHA256SUMS 再执行；缺摘要 fail-closed；版本自报；缓存 `.sha256` 复核；插件自定义 base 也校验；Node 同理。
7. **启动**：插件 apply 不允许同步 exec 内核；apply 不主动启动内核；UI 轮询只读任务缓存（`stateDir/plugin/tasks-cache.json`），不触发 `initKernel`；首次工具调用/显式控制操作才惰性 `initKernel`；异步、可中止、dispose 后不再 spawn；内核 `serve` 长操作不阻塞其它 op；父死子死。
8. **Android**：`platformKey()` 检测 Termux/DSH 容器/`TTS_PLATFORM`；显式 `platformKey('linux','arm64')` 必须仍是 linux；`bin/android-arm64` 与 linux 两套二进制都要重建；CGO 沙箱内存上限按 VmSize。
9. **MCP 与 NDJSON 隔离**：MCP 只改内核，不改 `serve` 字段/回执；MCP 工具参数/结果不依赖插件；两者同跑用不同 `--state`。
10. **测试**：`go test -count=1 ./...`、`npm run check && npm test`、`node scripts/security-attack.mjs`；改内核后重建 `bin/linux-arm64/tts-kernel` + `bin/android-arm64/tts-kernel`（以及 Android Rust 工具如适用）。

---

## 6. 命令速查

```bash
# 内核
cd /root/tts-kernel
gofmt -l . && go vet ./...
go test -count=1 ./...
go build -trimpath -ldflags "-s -w" -o /tmp/tts-kernel .
./scripts/build-android.sh --abi arm64-v8a --out /tmp/tts-kernel-android-arm64

# 插件
cd /root/dsh-chunk-download
npm run check
npm test
node scripts/security-attack.mjs
npm run pack:plugin

# 内核 MCP（stdio；客户端自行启动；手动调试）
./tts-kernel mcp --state ~/.dsh/tts-kernel

# 关键文档
# 内核：README.md、README.en.md、docs/ndjson-protocol.md、docs/mcp.md、docs/aria2-rpc.md、docs/release-notes-next.md
# 插件：README.md、README.en.md、docs/ROADMAP.md、docs/publishing.md、docs/RELEASE_NEXT.md、
#       CHANGELOG.md、docs/catalog-entry.yml
# 本文件：/root/dsh-chunk-download/docs/ARCHITECTURE.md（/root/TTS_STACK.md 为软链）
```
