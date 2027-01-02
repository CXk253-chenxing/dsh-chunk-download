# 构建与接手说明（插件 + Rust 工具 + 内核）

> **入口**：本文档是构建、验证和接手的入口。先读 [0. 速查](#0-速查)，再按 [1](#1-分层总览) → [6](#6-第-4-层插件本体与打包) 逐层构建；接口在 [7](#7-接口层)，踩过的坑在 [8](#8-踩过的坑)。
> 配套文档：[发布页](RELEASE_PAGE.md) · 内核仓库 `docs/BUILDING.md`、`docs/RELEASE_PAGE.md`、`docs/mcp.md`、`docs/aria2-rpc.md`、`docs/ndjson-protocol.md`。
> 当前版本：`dsh-chunk-download` 0.6.2 / `tts-kernel` 0.6.2 / `dsh-dl-rs` 0.1.0。

## 0. 速查

**运行时**只需要 Node.js >= 20；普通使用不需要 Go / Rust / Cargo 工具链（内核与 Rust 工具都是预编译二进制，缺失时按平台获取内核）。

**从源码构建**需要：

| 工具 | 用途 |
| --- | --- |
| Node.js >= 20 | 插件本体、测试、打包 |
| Go >= 1.26.12（go.mod） | 构建 `tts-kernel` |
| Rust stable + Cargo | 构建 `dsh-dl-rs` |
| Android NDK | 仅 Android 版内核（CGO / bionic DNS） |
| `x86_64-linux-gnu-gcc` + `libc6-dev-amd64-cross` | 仅在 arm64 主机上交叉构建 linux-x64 Rust 工具时需要 |

常用命令（在插件仓库根目录执行，除非另有说明）：

| 目标 | 命令 |
| --- | --- |
| 语法检查 | `npm run check` |
| 插件测试 | `npm test` |
| 安全回归 | `node scripts/security-attack.mjs` |
| 本地加速基准 | `node bench/speedup.mjs 4` |
| 真实网络基准 | `node bench/real.mjs <url> --conn 1,4,8,16` |
| 常规打包 | `npm run pack:plugin` |
| Rust 测试 / 构建 | `cd rust && cargo test --release && cargo build --release` |
| 内核测试 / 构建 | `cd tts-kernel && go test -count=1 ./... && go build -o tts-kernel .` |

**先读哪些文件**：`index.js`（工具/路由/配置）→ `lib/kernel.js`（内核进程与请求匹配）→ `rust/src/`（Rust 工具）→ 内核 `main.go` / `mcp.go` / `internal/aria2/` / `internal/engine/`。

## 1. 分层总览

```text
宿主 / UI（DSH Web、client.js 工具栏 / 面板）
        │ 工具调用 / Web 路由 / 事件
插件编排（index.js：参数校验、白名单、任务缓存、通知、导出、后处理展示）
        │ NDJSON over stdio（serve）                         ┌─ MCP stdio（独立客户端）
内核客户端（lib/kernel.js：查找 / 下载 / 校验内核、spawn、rid 匹配）          │
        ▼                                                    ▼
内核协议层（main.go：fetch / serve / rpc / mcp / resolve / detect / extensions / config）
        │
引擎任务层（internal/engine：任务状态机、队列、调度、限额、状态持久化、事件）
        │
协议下载器（http / hls / dash / ftp / sftp / bt / ed2k / metalink）
        │
共享安全 / 工具（SSRF、校验、路径、解压、postprocess、jsruntime、extensions）
        │
外部工具（Rust dsh-dl-rs、Node.js、ffmpeg、goja 子进程、BT 库）
```

| 层 | 位置 | 职责 | 不该做什么 |
| --- | --- | --- | --- |
| UI | `client.js`、`index.js` 的 Web 路由 | 进度条、面板、任务操作、通知/导出触发 | 不直接读内核状态文件；不拼接下载 URL |
| 插件编排 | `index.js` | 参数校验、目录/文件名白名单、任务快照、`waitMs`、后处理展示、`remove` 文件清理、Node 提示 | 不实现下载协议；不把缓存当任务真相 |
| 内核客户端 | `lib/kernel.js` | 找/下载/校验二进制、`KernelClient` 进程/请求匹配/超时/重启、版本兼容 | 不解析下载协议；不决定目录策略 |
| 内核协议层 | 内核 `main.go`、`mcp.go`、`internal/aria2` | 参数白名单、NDJSON/MCP/RPC 编解码、`rid`、`version`、扩展加载 | 不把协议细节塞进 engine |
| 引擎任务层 | 内核 `internal/engine/engine.go` | `Add` / `Wait` / `Pause` / `Cancel` / `Retry` / `Remove`、并发/限速/状态落盘 | 不依赖具体协议细节 |
| 协议下载器 | 内核 `internal/engine/*.go` | 各协议发现/分片/拼接/续传/校验 | 不修改插件配置或 UI 状态 |
| 共享安全 / 工具 | 内核 `ssrf.go`、`paths.go`、`checksum.go`、`postprocess.go`、`jsruntime.go`、`extensions.go`、`resolver.go` | SSRF、路径清洗、校验、解压、JS 沙箱、扩展、解析器调度 | 不单协议特化 |
| 外部工具 | `rust/`、Node、ffmpeg、goja | 协议探测/校验、DASH 流式 mux、HLS 流式解密、JS 解析兜底 | 不作为可信内核状态源 |

## 2. 第 0 层：版本与仓库

版本号有三处，发布前必须一致：

- 插件 `package.json` 的 `version`；
- `lib/kernel.js` 的 `DEFAULT_KERNEL_VERSION`（默认 pin 的内核 Release tag）；
- 内核 `main.go` 的 `kernelVersion`（`tts-kernel version` 输出）。

平台键与内核资产名不是同一套命名，改平台映射时两边都要看：

| 插件目录（`platformKey()`） | 内核资产（`kernelAssetName()`） |
| --- | --- |
| `linux-arm64` | `tts-kernel-linux-arm64` |
| `linux-x64` | `tts-kernel-linux-amd64` |
| `linux-x86` | `tts-kernel-linux-386` |
| `darwin-arm64` / `darwin-x64` | `tts-kernel-darwin-arm64` / `tts-kernel-darwin-amd64` |
| `win32-x64` / `win32-x86` | `tts-kernel-windows-amd64.exe` / `tts-kernel-windows-386.exe` |
| `android-arm64` | `tts-kernel-android-arm64` |
| `android-x64` | `tts-kernel-android-amd64` |

三种发布包：**无内核包** `bin/` 里只有 Rust 工具 `bin/<platform>/dsh-dl-rs`（`linux-arm64`、`linux-x64`、`android-arm64`、`win32-x64`、`win32-x86`；`darwin-arm64` / `darwin-x64` 暂无预编译，留给社区按 [3.2](#32-macos-交叉编译darwin-arm64--darwin-x64) 自建）；**Linux arm64 内核包**额外带 `bin/linux-arm64/tts-kernel`；**Windows x86 内核包**额外带 `bin/win32-x86/tts-kernel.exe`。内核来源顺序：`kernel` / `TTS_KERNEL` → 内核包内置 `bin/<platform>/tts-kernel` → 缓存 `<stateDir>/bin/<platform>/tts-kernel` → 从 GitHub Release 下载（校验 `SHA256SUMS`）并缓存；下载完成后由插件通过设备桥通知（`notifyOnKernelDownload`）。npm 包名固定为 `dsh-chunk-dl`（npm 注册表不允许包名包含 `download`），只发布无内核包。

## 3. 第 1 层：Rust 工具（`dsh-dl-rs`）

源码在 `rust/`，子命令：`probe`、`checksum`、`verify`、`mux`、`decrypt`、`version`。

```bash
cd rust
cargo test --release
cargo clippy --release
cargo build --release                         # 宿主机原生（linux-arm64 / linux-x64 / macOS / Windows 各自平台）
```

Android（需要 Android NDK，target 与 linker 配置见 `rust/.cargo/config.toml`）：

```bash
rustup target add aarch64-linux-android
cargo build --release --target aarch64-linux-android
# 产物：rust/target/aarch64-linux-android/release/dsh-dl-rs
```

linux-x64 交叉构建（在 arm64 主机上）：

```bash
rustup target add x86_64-unknown-linux-gnu
# 需要目标 libc 头文件与链接器，例如 Debian/Ubuntu：gcc-x86-64-linux-gnu + libc6-dev-amd64-cross
CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER=x86_64-linux-gnu-gcc \
CC_x86_64_unknown_linux_gnu=x86_64-linux-gnu-gcc \
cargo build --release --target x86_64-unknown-linux-gnu
# 产物：rust/target/x86_64-unknown-linux-gnu/release/dsh-dl-rs
```

### 3.1 工具链与平台要求

| 目标 | 平台键 / 输出 | Rust target | 需要的 C 工具链 |
| --- | --- | --- | --- |
| macOS arm64 | `bin/darwin-arm64/dsh-dl-rs` | `aarch64-apple-darwin` | Xcode Command Line Tools（macOS 主机）或 osxcross（Linux 交叉） |
| macOS x86_64 | `bin/darwin-x64/dsh-dl-rs` | `x86_64-apple-darwin` | 同上 |
| Windows x64 | `bin/win32-x64/dsh-dl-rs.exe` | `x86_64-pc-windows-gnu`（或 `-msvc`） | `x86_64-w64-mingw32-gcc`（GNU）或 MSVC Build Tools（仅 Windows 主机） |
| Windows x86 | `bin/win32-x86/dsh-dl-rs.exe` | `i686-pc-windows-gnu`（或 `-msvc`） | `i686-w64-mingw32-gcc`（GNU）或 MSVC Build Tools |
| Linux arm64 | `bin/linux-arm64/dsh-dl-rs` | `aarch64-unknown-linux-gnu` | 原生 gcc/clang |
| Linux x64 | `bin/linux-x64/dsh-dl-rs` | `x86_64-unknown-linux-gnu` | `x86_64-linux-gnu-gcc`（arm64 主机交叉时需要） |
| Android arm64 | `bin/android-arm64/dsh-dl-rs` | `aarch64-linux-android` | Android NDK clang（API 24） |

> 已预编译：`linux-arm64`、`linux-x64`、`android-arm64`、`win32-x64`、`win32-x86`。macOS（`darwin-arm64` / `darwin-x64`）**暂无预编译**，按 [3.2](#32-macos-交叉编译darwin-arm64--darwin-x64) 自建即可。缺少 Rust 工具时插件仍可用：`probe` 回退 Go `detect`、`verify` 不可用、DASH 合并回退纯 Go/ffmpeg、HLS 解密仍用 Go。

- Rust：stable 工具链（edition 2021）；先 `rustup target add <target>`。
- `reqwest` 使用 `rustls`，**不需要系统 OpenSSL / pkg-config**；但 `rustls` 的 `ring` 含 C 代码，交叉编译必须有目标 C 编译器。
- `sha2-asm` 只在 `cfg(all(target_arch = "aarch64", not(target_os = "windows")))` 启用（Windows / 32 位 ARM 是 `compile_error!`）；x86_64 用 `sha2` 自带 SHA-NI 运行时检测。
- `rust/.cargo/config.toml` 为 `aarch64-unknown-linux-gnu` / `aarch64-linux-android` / `aarch64-apple-darwin` 设置 `--cfg aes_armv8`；其他目标不要照搬。
- 设置 `RUSTFLAGS` 会覆盖 `.cargo/config.toml` 的 `rustflags`，注意别把 `--cfg aes_armv8` 弄丢。

### 3.2 macOS 交叉编译（`darwin-arm64` / `darwin-x64`，暂无预编译）

在 macOS 主机上（最简单，两个 target 互跨均可）：

```bash
rustup target add aarch64-apple-darwin x86_64-apple-darwin
cd rust
cargo build --release --target aarch64-apple-darwin
cargo build --release --target x86_64-apple-darwin
mkdir -p ../bin/darwin-arm64 ../bin/darwin-x64
cp target/aarch64-apple-darwin/release/dsh-dl-rs ../bin/darwin-arm64/dsh-dl-rs
cp target/x86_64-apple-darwin/release/dsh-dl-rs ../bin/darwin-x64/dsh-dl-rs
file ../bin/darwin-arm64/dsh-dl-rs ../bin/darwin-x64/dsh-dl-rs   # 应为 Mach-O arm64 / x86_64
```

在 Linux 主机上用 osxcross（需要自备 macOS SDK，受 Apple 许可约束）：

```bash
rustup target add aarch64-apple-darwin x86_64-apple-darwin
# 假设 osxcross 的 clang 包装器在 PATH：o64-clang（x86_64）/ oa64-clang（arm64）
CARGO_TARGET_X86_64_APPLE_DARWIN_LINKER=o64-clang \
CC_x86_64_apple_darwin=o64-clang \
AR_x86_64_apple_darwin=ar \
cargo build --release --target x86_64-apple-darwin
CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER=oa64-clang \
CC_aarch64_apple_darwin=oa64-clang \
AR_aarch64_apple_darwin=ar \
cargo build --release --target aarch64-apple-darwin
```

### 3.3 Windows 交叉编译（`win32-x64` / `win32-x86`）

在 Linux 主机上用 mingw-w64（GNU 目标，推荐）：

```bash
# Debian/Ubuntu：gcc-mingw-w64-x86-64 gcc-mingw-w64-i686（或 mingw-w64）
rustup target add x86_64-pc-windows-gnu i686-pc-windows-gnu
CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER=x86_64-w64-mingw32-gcc \
CC_x86_64_pc_windows_gnu=x86_64-w64-mingw32-gcc \
AR_x86_64_pc_windows_gnu=x86_64-w64-mingw32-ar \
cargo build --release --target x86_64-pc-windows-gnu
CARGO_TARGET_I686_PC_WINDOWS_GNU_LINKER=i686-w64-mingw32-gcc \
CC_i686_pc_windows_gnu=i686-w64-mingw32-gcc \
AR_i686_pc_windows_gnu=i686-w64-mingw32-ar \
cargo build --release --target i686-pc-windows-gnu
mkdir -p ../bin/win32-x64 ../bin/win32-x86
cp target/x86_64-pc-windows-gnu/release/dsh-dl-rs.exe ../bin/win32-x64/dsh-dl-rs.exe
cp target/i686-pc-windows-gnu/release/dsh-dl-rs.exe ../bin/win32-x86/dsh-dl-rs.exe
file ../bin/win32-x64/dsh-dl-rs.exe ../bin/win32-x86/dsh-dl-rs.exe   # 应为 PE32+ / PE32
```

在 Windows 主机上（MSVC 目标，需要 VS Build Tools）：

```bash
rustup target add x86_64-pc-windows-msvc i686-pc-windows-msvc
cargo build --release --target x86_64-pc-windows-msvc
cargo build --release --target i686-pc-windows-msvc
```

构建要点：

- `Cargo.toml` 的 `opt-level = 3`、`lto = true`、`strip = true`。
- `probe` 的请求头通过 stdin（`--header-stdin`）传入，避免 Cookie / Authorization 出现在进程 argv。
- `decrypt` 的密钥/IV 通过 `TTS_HLS_KEY` / `TTS_HLS_IV` 环境变量传入；输入 `-` 表示 stdin。
- `mux` 使用 `mp4` / `bytes` crate 做 DASH fMP4 流式合并；`decrypt` 使用 `aes` crate 做 HLS AES-128-CBC 流式分块解密。
- `rust/target/` 是构建缓存，不提交、不进 npm 包；交叉构建可加 `--target-dir` 指到仓库外。
- `probe` 的请求头通过 stdin（`--header-stdin`）传入，避免 Cookie / Authorization 出现在进程 argv。
- `decrypt` 的密钥/IV 通过 `TTS_HLS_KEY` / `TTS_HLS_IV` 环境变量传入；输入 `-` 表示 stdin。
- `mux` 使用 `mp4` / `bytes` crate 做 DASH fMP4 流式合并；`decrypt` 使用 `aes` crate 做 HLS AES-128-CBC 流式分块解密。
- `rust/target/` 是构建缓存，不提交、不进 npm 包；交叉构建可加 `--target-dir` 指到仓库外。

把产物放到插件对应平台目录（例如 `bin/linux-arm64/dsh-dl-rs`、`bin/android-arm64/dsh-dl-rs`、`bin/linux-x64/dsh-dl-rs`）。插件查找顺序：显式 `rustTool` → `DSH_DL_RUST_TOOL` → `bin/<platform>/dsh-dl-rs` → `rust/target/release/dsh-dl-rs`。

## 4. 第 2 层：Go 内核（`tts-kernel`）

内核是独立仓库（模块名 `tts-kernel`），插件只通过子进程调用它。内核完整说明见其仓库 `docs/BUILDING.md`。

```bash
cd tts-kernel
go vet ./...
go test -count=1 ./...        # 全协议 e2e 也在内
go build -trimpath -ldflags "-s -w" -o tts-kernel .
./tts-kernel version
```

发布用静态二进制（非 Android 为 `CGO_ENABLED=0`）：

```bash
for pair in linux/arm64 linux/amd64 linux/386 darwin/arm64 darwin/amd64 windows/amd64 windows/386; do
  os=${pair%/*}; arch=${pair#*/}; out="tts-kernel-$os-$arch"; [ "$os" = windows ] && out="$out.exe"
  CGO_ENABLED=0 GOOS=$os GOARCH=$arch go build -trimpath -ldflags "-s -w" -o "$out" .
done
```

Android（必须 CGO / bionic DNS；需要 Android NDK）：

```bash
./scripts/build-android.sh --abi arm64-v8a --out tts-kernel-android-arm64
# 也支持 armeabi-v7a / x86_64 / x86；NDK 路径用 ANDROID_NDK_HOME 指定，API 用 GO_ANDROID_API 指定
```

内核资产名见 [2. 第 0 层](#2-第-0-层版本与仓库)。复制到插件内置目录后，插件才会在对应平台使用新内核。

## 5. 第 3 层：插件内置二进制

- 三种包都带 Rust 工具：`bin/linux-arm64/dsh-dl-rs`、`bin/linux-x64/dsh-dl-rs`、`bin/android-arm64/dsh-dl-rs`、`bin/win32-x64/dsh-dl-rs.exe`、`bin/win32-x86/dsh-dl-rs.exe`。
- 无内核包不内置 Go 内核；Linux arm64 内核包（`-linux-arm64-kernel.tar.gz`）补 `bin/linux-arm64/tts-kernel`；Windows x86 内核包（`-win32-x86-kernel.tar.gz`）补 `bin/win32-x86/tts-kernel.exe`（见 [6](#6-第-4-层插件本体与打包)）。
- **改了 Rust 源码，必须重建对应平台二进制**；只改 JS 不需要重建二进制。
- 内核不随无内核包 / npm 发布：改了内核要按 [4](#4-第-2-层go-内核tts-kernel) 重建并发布到内核 Release（含 `SHA256SUMS`），无内核包首次需要时会自动下载。
- 建议从干净提交构建发布用二进制，避免构建元数据带 `vcs.modified=true`；发布前核对 `tts-kernel version` 与 `DEFAULT_KERNEL_VERSION`。
- 插件运行时内核查找顺序：`kernel` / `TTS_KERNEL` → 离线包 `bin/<platform>/tts-kernel` → 缓存 → Release 下载；Rust 工具没有自动下载，需要随包或显式 `DSH_DL_RUST_TOOL`。

## 6. 第 4 层：插件本体与打包

```bash
npm run check          # node --check index.js client.js lib/kernel.js lib/format.js
npm test               # node --test test/plugin.test.mjs test/kernel.test.mjs test/client.test.mjs test/render.test.mjs
npm run pack:plugin    # 只生成无内核包 dsh-chunk-download-<version>.tgz
npm run pack:all       # 生成三种发布包到 dist/（需先构建内核 dist）
```

无内核包由 `package.json` 的 `files` 白名单控制（`index.js`、`client.js`、`lib/*.js`、`locale`、`icon.svg`、`cordis.patch.yml`、`README*`、`CHANGELOG.md`、`LICENSE`、`docs/*.md`、`docs/*.yml`、`assets/*.svg`、`bin`、`rust/src`、`rust/Cargo.toml`、`rust/Cargo.lock`、`rust/.cargo/config.toml`）。无内核包里的 `bin/` 只含 Rust 工具，不含内核。`rust/target`、`node_modules`、`dist/`、`docs/local/`、`*.tgz` 不应进包。

三种发布包（`npm run pack:all`）：

1. 按 [3](#3-第-1-层rust-工具dsh-dl-rs) / [4](#4-第-2-层go-内核tts-kernel) 构建各平台内核与 Rust 工具；
2. `npm pack` 生成无内核包并解压到临时目录；
3. 分别复制内核到 `package/bin/linux-arm64/tts-kernel` 与 `package/bin/win32-x86/tts-kernel.exe`；
4. 重新 `tar czf` 生成 `dsh-chunk-download-<version>-linux-arm64-kernel.tar.gz` 与 `dsh-chunk-download-<version>-win32-x86-kernel.tar.gz`，连同无内核包写 `dist/SHA256SUMS`；
5. 核对三个包的 `package/bin` 清单与 `npm pack --dry-run`。脚本默认从 `../tts-kernel/dist` 取内核，可用 `TTS_KERNEL_DIST` 指定。

## 7. 接口层

### 7.1 Agent 工具（插件注册，9 个）

| 工具 | 作用 | 关键参数 |
| --- | --- | --- |
| `chunk_download` | 创建下载任务 | `url`/`urls[]`、`dir`、`filename`、`connections`、`mirrors`、`checksum`、`resolver`、`recursive`、`export`、`waitMs` 等 |
| `chunk_download_status` | 任务列表 / 单任务 | `id?` |
| `chunk_download_control` | 暂停/继续/重试/取消/移除/导出/限速/清理 | `action`、`id?`、`rate?`、`deleteFile?` |
| `chunk_download_wait` | 等待任务终态（含后处理） | `id`、`timeoutMs?` |
| `chunk_download_probe` | 协议/大小/Range/ETag/HTML 探测（Rust） | `url`、`headers?`、`userAgent?` |
| `chunk_download_verify` | 本地文件校验（Rust） | `path`、`checksum?`、`algo?` |
| `chunk_download_resolve` | 只解析不下载 | `url`、`resolver?`、`playlist?`、`netdisk?`、`recursive?` |
| `chunk_download_bt` | BT tracker / peer / 分片 / 流量统计 | `id?`、`detail?` |
| `chunk_download_rpc` | 启动/查看/停止 aria2 JSON-RPC 端点 | `action`、`listen?`、`secret?` |

工具参数校验在 `index.js` 的 schema 与 `buildOptions()`；传给内核的字段还要在内核 `main.go` 的 `optionsAllowedFields` 白名单里。

### 7.2 Web 路由

`/chunk-download/tasks`、`/chunk-download/control`、`/chunk-download/ui-log`：同源/回环校验，可选 `webToken`（`x-chunk-download-token`）；`ui-log` 单行化并限大小。

### 7.3 NDJSON `serve`（插件与内核之间的协议）

一行一条 JSON，stdin 命令 / stdout 事件；`rid` 原样回显。主要 op：`add`、`list`、`pause`、`resume`、`cancel`、`retry`、`remove`、`limit`、`resolve`、`version`、`btstats`、`extensions`、`register`、`unregister`、`rpc-start`、`rpc-status`、`rpc-stop`、`shutdown`。字段白名单与 options 白名单在 `main.go` / `docs/ndjson-protocol.md`。

### 7.4 MCP（内核独立入口）

`tts-kernel mcp`：JSON-RPC 2.0 over stdio；`initialize` / `tools/list` / `tools/call`。工具：`download`、`status`、`wait`、`control`、`probe`、`resolve`、`bt`、`verify`、`extensions`、`protocols`、`config`、`rpc`；兼容 `chunk_download*` 别名，以及 `list`、`settings`、`aria2`。插件不通过 MCP 访问内核，仍走 `serve`。

### 7.5 aria2 JSON-RPC 兼容层

三种启动方式：`tts-kernel rpc` 独立进程；`serve` 的 `rpc-start/rpc-status/rpc-stop`；MCP 的 `rpc` 工具。默认 `127.0.0.1:6800/jsonrpc`；MCP/NDJSON 入口对非回环监听强制要求 `secret`（fail-closed），回执只回 `secretSet`。实现 `addUri`/`addTorrent`/`addMetalink`/`tellStatus`/`tellActive`/`tellWaiting`/`tellStopped`/`pause`/`unpause`/`remove`/`getGlobalStat`/`changeGlobalOption`/`system.multicall` 等。

### 7.6 CLI（内核）

`fetch | serve | rpc | mcp | detect | resolve | protocols | extensions | config | version`；`config` 支持 `get/set/unset/toggle/reset`，持久化到 `stateDir/settings.json`。

## 8. 踩过的坑

以下每条都是实际踩过或修复过的问题，接手时优先检查同类点。

1. **启动卡顿 / 后台拉起内核**：旧实现在 `apply` 或 UI 轮询里同步执行 `tts-kernel version` / `list`，会拖住 Node 事件循环。现在 `apply` 不启动内核，UI 轮询只读落盘快照；版本探测异步；只有首次工具调用或显式控制才 `initKernel()`。
2. **`list` 超时清空界面**：旧 `list()` 超时返回 `[]`，`refresh()` 会清空任务。现在超时返回 `null`，保留缓存并记录 `listError`。
3. **回执错配**：内核部分失败多回一行或超时后迟到回执，FIFO 会错配给后续请求。现在请求带 `rid`，内核回显，客户端按 `rid` 精确匹配；旧内核拒绝 `rid` 时回退 FIFO 并重发。
4. **长操作阻塞**：`add`/`resolve` 在途时后续请求会排队；`LONG_OPS` 会顺延超时，避免无谓失败。内核侧 `add`/`resolve`/`remove` 用 goroutine 并发处理。
5. **白名单失效开放**：`allowedDirRoots` / `allowedLocalRoots` 过滤为空后回退默认根集是危险的；现在显式配置含空项/非数组/全部失效直接抛错，`withinRoots` 空数组返回 false；内核 `--allow-dir` 同样 fail-closed。
6. **选项白名单漏一处**：`blockPrivateNetwork` / `allowPrivateNetwork` / `allowHTML` 必须同时出现在 `engine.Options`、内核 `main.go` 的 `optionsAllowedFields`、插件 `buildOptions`；漏一处会被 NDJSON 拒绝。
7. **内核供应链**：下载内核必须先校验 `SHA256SUMS` 再执行；摘要缺失/不匹配默认拒绝（`allowUnverifiedKernel` 显式放行）；缓存目录的 `.sha256` 边车要复核；自定义 `kernelDownloadBase` 也要校验。下载后必须能执行 `version` 并自报版本。
8. **Node 安装校验**：`SHASUMS256.txt` 先取同镜像、再取官方源；都拿不到默认拒绝（`allowUnverifiedNode` 放行）；`node.json` 同步落盘避免异步竞态。
9. **Rust probe 请求头进 argv**：`ps` 可见 Cookie / Authorization；改 `--header-stdin`，由插件通过 stdin 传入。`decrypt` 的密钥/IV 同样只走环境变量。
10. **Android 平台识别**：DSH Android 容器可能是 proot（`process.platform=linux` 但有 `ANDROID_ROOT` / `DSHA_ANDROID_RUNTIME`），Termux 有 `TERMUX_VERSION` / `PREFIX`，可用 `TTS_PLATFORM` 强制；`platformKey('linux','arm64')` 显式参数不能被环境误判成 android。
11. **共享 `extractDir` 误删**：`remove` 发现其它任务共用同一解压目录时不能整目录删；只有本次新建（`extractedOwned`）才删，且受白名单限制。
12. **路径与符号链接**：`filename` 只接受纯文件名；`dir`、`verify path`、`export`、`remove` 删除路径都要 realpath 校验在 `allowedDirRoots` 内；写入前拒绝符号链接（`.part` / final / 分类目录祖先）。
13. **HLS 解密不要盲目用 Rust**：当前实现统一走 Go 流式（内核测试同时覆盖 Go 与 Rust 两条解密路径），Rust `decrypt` 保留显式/测试；换平台或换实现后先对比再调整。
14. **DASH mux 按大小选择**：`auto` 下小文件纯 Go 更快（省进程启动），大文件 Rust 流式峰值内存更低（只保存 sample 元数据）；阈值见内核 `internal/engine/dash.go` 的 `muxRustMinBytes`。失败回退另一条内置路径，再回退 ffmpeg。`muxMode=ffmpeg` 不能误走内置合并（`muxAutoOrder` 对非 auto/purego 返回 nil）。
15. **`sha2` asm 的平台限制**：`sha2-asm` 对 Windows / 32 位 ARM 是 `compile_error!`；`Cargo.toml` 只给 aarch64 且非 Windows 启用 `asm`。x86_64 用内置 SHA-NI 检测。
16. **Android 内核必须 CGO**：Android 没有 `/etc/resolv.conf`，纯 Go 解析器无法解析域名；CGO 使用 bionic `getaddrinfo`。构建脚本会加 `-checklinkname=0`（`anacrolix/torrent` 的 `anet` 使用 `//go:linkname`）。
17. **BT 测试 seeder**：测试用 seeder 必须 `ListenPort=0`（默认 42069 易冲突），并等分片 `Marking=false` 再关 client，否则落盘竞态。
18. **Windows 路径**：`new URL(import.meta.url).pathname` 在 Windows 上带前导斜杠，用 `fileURLToPath(import.meta.url)`。
19. **三种发布包**：无内核包只带 Rust 工具；Linux arm64 内核包补 `bin/linux-arm64/tts-kernel`；Windows x86 内核包补 `bin/win32-x86/tts-kernel.exe`。不要为了“全平台”把 `bin/` 塞满；`dist/`、`rust/target`、`docs/local/` 不进包。
20. **x64 Rust 交叉构建**：需要目标 libc 头文件和链接器（如 `gcc-x86-64-linux-gnu` + `libc6-dev-amd64-cross`）；在 x86_64 主机上原生构建最简单。
21. **内核按需下载与通知**：常规包没有内核时，首次需要内核会先查缓存（`<stateDir>/bin/<platform>/tts-kernel`），没有才从 Release 下载并校验 `SHA256SUMS`；下载完成后通过设备桥 `/app/notify` 通知（`notifyOnKernelDownload`，默认开）。`source` 为 `download` 才通知，缓存/离线包/显式路径不通知。
22. **测试需要内核**：常规包不再内置内核，`npm test` / `security-attack.mjs` 需要 `TTS_KERNEL=/path/to/tts-kernel`（或已有内核缓存 / 可访问对应 Release）；CI 已下载内核并导出 `TTS_KERNEL`。`test/plugin.test.mjs` 的「内核按需下载」用例会临时清空 `TTS_KERNEL`/`DSH_DL_KERNEL` 并恢复。

## 9. 测试与验收

```bash
# 插件（需要内核二进制：TTS_KERNEL 指向 tts-kernel，或已有内核缓存）
npm run check
TTS_KERNEL=/path/to/tts-kernel npm test
TTS_KERNEL=/path/to/tts-kernel node scripts/security-attack.mjs
TTS_KERNEL=/path/to/tts-kernel node bench/speedup.mjs 4

# Rust
cd rust && cargo test --release && cargo clippy --release

# 内核
cd tts-kernel && gofmt -l . && go vet ./... && go test -count=1 ./...
```

- `npm test` 覆盖插件工具、内核客户端、客户端逻辑与 UI 渲染；未安装 React 时 UI 渲染用例会跳过。
- 无内核包不内置内核（Linux arm64 / Windows x86 内核包分别内置对应内核）；测试和脚本需要可用的内核：`TTS_KERNEL` 环境变量、已缓存的内核或能下载到的 Release 均可。
- `security-attack.mjs` 是安全回归脚本，覆盖路径/符号链接/白名单/请求头/协议防呆等 24 项。
- 内核测试包含各协议与 NDJSON/aria2 e2e；ED2K 真实网络用例需要 `DSH_E2E_ED2K_LINK`，未设置时跳过。
- 基准脚本结果取决于服务端限速与网络；瞬时进度条数值不能当吞吐，使用脚本的端到端耗时口径。
- 本次发布验证（2026-12-30）：插件 `npm test` 59 项（58 通过 + 1 跳过）、安全 27/27、Rust 7/7 + clippy 0、内核 171 个测试 + e2e 16/16、限速基准 7.32×（0.6.0 同环境）；公网实测见 `RELEASE_PAGE.md`。

## 10. 接手清单

- 先读 `README.md` → 本文档 → `RELEASE_PAGE.md` → 内核仓库文档。
- 改内核或 Rust 源码后，重建对应平台二进制并更新 `bin/<platform>/`；发布用二进制从干净提交构建。
- 新增/修改选项时同步三处：`engine.Options`、内核 `optionsAllowedFields`、插件 `buildOptions`；新增工具时同步 schema、`index.js`、测试与 `systemPrompt`。
- 保持 NDJSON 协议兼容：字段白名单、`rid`、一次一答、`version` 握手；MCP 与 NDJSON 相互独立。
- 不要提交 `dist/`、`rust/target/`、`node_modules/`、`docs/local/`；三种发布包（无内核 / Linux arm64 内核 / Windows x86 内核）按第 6 节分别构建。
- 发布前跑完第 9 节命令，核对版本号、`package.json` `files`、`npm pack --dry-run`、三种包的 `bin/` 清单与 `SHA256SUMS`。
