# 发布与分发

> 当前本地版本：插件 `0.6.0` / 内核 `0.6.0`。**日常开发默认不推送、不发 Release**；只有用户明确要求发版时，按下面 7 步一次做完。
> 下一版发布草稿与详细清单见 [`docs/RELEASE_NEXT.md`](RELEASE_NEXT.md)（现在先准备文档；分支合并/推送留到发布时）。

## 0. 发布前检查

```bash
# 内核（在 /root/tts-kernel）
gofmt -l . && go vet ./...
go test -count=1 ./...

# 插件（在 /root/dsh-chunk-download）
npm run check
npm test                 # 渲染测试没装 react 会 skip，正常
node scripts/security-attack.mjs
```

版本号是唯一真源：

- 插件：`package.json` 的 `version` + `CHANGELOG.md` 的新小节
- 内核：`main.go` 的 `kernelVersion`（与 `tts-kernel version` 输出一致）
- 插件默认 pin：`lib/kernel.js` 的 `DEFAULT_KERNEL_VERSION`（与内核同版本）
- 文档：`README.md` / `README.en.md` / `docs/ARCHITECTURE.md` / `docs/RELEASE_NEXT.md` 中的版本描述

发布分支策略：本地 `main` 可领先 `origin/main`；**是否先建 release 分支、是否合并其它分支，留到真正发布时决定**，平时不要顺手 push/merge。

## 1. 版本号 + CHANGELOG

- 插件：在 `CHANGELOG.md` 顶部加 `## [X.Y.Z] - YYYY-MM-DD`（新增/修复/变更 + 测试结果）。
- 内核：目前没有独立 CHANGELOG，Release 说明即发布记录；`docs/RELEASE_NEXT.md` 里有发布说明草稿。
- 插件 `README` / `README.en` / `docs/ARCHITECTURE.md` 如有版本号/功能描述需要同步。

## 2. 本地验证全绿

按第 0 节；此外：

- 改过内核要重建内置产物：`bin/linux-arm64/tts-kernel`、`bin/android-arm64/tts-kernel`（以及 Android 的 `dsh-dl-rs`）。
- 跑一次 `tts-kernel mcp` 冒烟（`initialize` / `tools/list`），确认内置二进制带 MCP。
- 插件 `npm run pack:plugin` 解包能通过基本检查。

## 3. 打包产物

```bash
# 内核（按平台交叉编译；Android 用脚本）
cd /root/tts-kernel
CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -trimpath -ldflags "-s -w" -o /tmp/tts-kernel-linux-arm64 .
./scripts/build-android.sh --abi arm64-v8a --out /tmp/tts-kernel-android-arm64
# 资产命名：tts-kernel-linux-{arm64,amd64,386}、tts-kernel-darwin-{arm64,amd64}、
#           tts-kernel-windows-{amd64,386}.exe、tts-kernel-android-arm64

# 生成 SHA256SUMS（所有内核资产；插件强制校验，必须上传）
cd /tmp && sha256sum tts-kernel-* > SHA256SUMS

# 插件
cd /root/dsh-chunk-download
npm run pack:plugin      # -> dsh-chunk-download-<version>.tgz
```

### 全平台离线包（可选，发布时上传为 `-full.tar.gz`）

```bash
# 1) 内核全平台资产（linux arm64/amd64/386、darwin arm64/amd64、windows amd64/386、android arm64）
cd /root/tts-kernel && rm -rf dist && mkdir dist
for pair in linux/arm64 linux/amd64 linux/386 darwin/arm64 darwin/amd64 windows/amd64 windows/386; do
  os=${pair%/*}; arch=${pair#*/}; out="dist/tts-kernel-$os-$arch"; [ "$os" = windows ] && out="$out.exe"
  CGO_ENABLED=0 GOOS=$os GOARCH=$arch go build -trimpath -ldflags "-s -w" -o "$out" .
done
./scripts/build-android.sh --abi arm64-v8a --out dist/tts-kernel-android-arm64
(cd dist && sha256sum tts-kernel-* > SHA256SUMS)

# 2) Rust 工具（linux-arm64/x64、android-arm64；x64 需要 x86_64-linux-gnu-gcc 与 rustup target）
cd /root/dsh-chunk-download/rust
cargo build --release
CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER=x86_64-linux-gnu-gcc CC_x86_64_unknown_linux_gnu=x86_64-linux-gnu-gcc \
  cargo build --release --target x86_64-unknown-linux-gnu
cargo build --release --target aarch64-linux-android

# 3) 以常规 npm 包为底，叠加各平台 bin/ 后打成 full 包
cd /root/dsh-chunk-download
mkdir -p /tmp/tts-full && npm pack --pack-destination /tmp/tts-full
tar xzf /tmp/tts-full/dsh-chunk-download-<version>.tgz -C /tmp/tts-full
# 把内核/ Rust 产物复制到 /tmp/tts-full/package/bin/<platform>/ 后：
tar czf dist/dsh-chunk-download-<version>-full.tar.gz -C /tmp/tts-full package
```

> `bin/` 目录名用插件 `platformKey()`（`linux-x64`/`linux-x86`/`darwin-x64`/`win32-x64`/`win32-x86`/`android-arm64`），
> 内核 Release 资产名用 `kernelAssetName()`（`linux-amd64`/`linux-386`/`darwin-amd64`/`windows-amd64.exe` 等）。

产物不进 git（`*.tgz`、`*.tar.gz` 已忽略）；核对大小/内容/sha256。

## 4. push + 创建 Release + 上传附件 + 写说明

发布顺序：**内核先发，插件后发**。

1. **push**：`git add -A && git commit -m "release: X.Y.Z — 主题"` → `git push origin main`（token 用 `GIT_ASKPASS` 注入，不放 argv/URL；本机规则见 `/root/.dsh/AGENTS.md`）。
2. **创建 Release**（curl API；不要只打 tag）：
   ```
   POST https://api.github.com/repos/<owner>/<repo>/releases
   {"tag_name":"vX.Y.Z","target_commitish":"main","name":"vX.Y.Z · 主题","draft":false,"prerelease":false,"body":"<markdown>"}
   ```
   - 内核：`CXk253-chenxing/tts-kernel`
   - 插件：`CXk253-chenxing/dsh-chunk-download`
   - body 用 `docs/RELEASE_NEXT.md` 的草稿（发布时把版本/日期改好），或从 `CHANGELOG.md` 复制。
3. **上传附件**：
   - 内核：全部平台二进制 + **`SHA256SUMS`**（插件会强制校验；缺失/不匹配默认拒绝）
     `POST https://uploads.github.com/repos/<owner>/<repo>/releases/<id>/assets?name=<asset>`
     带 `-H @/root/.dsh/github-api-headers`、`--data-binary @file`、`-m 900`
   - 插件：`dsh-chunk-download-X.Y.Z.tgz`
4. **附件命名稳定**：不要改名/删旧 Release；历史 `dsh-dl-*`/旧 tag 保留，兼容旧插件。

## 5. 验收

- [ ] 内核 `GET /repos/<owner>/<repo>/releases/latest`：tag/body/assets 齐全，`SHA256SUMS` 可下载
- [ ] 附件 URL `curl -sIL .../releases/download/<tag>/<asset>` 200；大小与本地一致
- [ ] 插件：Release 附件可下载、解包后 `node --test`（在 Node ≥20 环境）可跑
- [ ] 插件自动获取内核：下载 → 校验 `SHA256SUMS` → 自报版本兼容 → `serve` 启动正常
- [ ] Android 二进制：`tts-kernel version` / `mcp` 可运行
- [ ] `tts-kernel release` 说明中「升级注意」包含 SSRF/HTML/SFTP 默认变化
- [ ] 旧 Release/tag 仍在；本地 `git status` 干净且与远端一致
- [ ] 有 CI 时等最新 run 全绿（Actions 权限见 AGENTS）

## 6. npm / awesome-dsh-plugin（可选）

- **npm**：包名 `dsh-chunk-download`；凭证在 `/root/.npmrc`（**不要回显 token/写入文档/argv**）。
  发布前：`npm whoami` → `npm pack --dry-run --json` 检查包内容（应包含 `cordis.patch.yml`、`CHANGELOG.md`、`bin/`、`rust/src`；
  **不应包含** `rust/target`）→ `npm publish`（`prepublishOnly` 会自动 `npm test`）。
  验证：`npm view dsh-chunk-download version`、`npm i -g dsh-chunk-download`。
  当前 `package.json` 的 `files` 已整理：32 files / 包约 27.9MB / 解包约 74.1MB（含 linux-arm64+android-arm64 内核与 Rust 工具）。
  发布顺序仍是内核 GitHub Release 先、插件 npm/GitHub Release 后。
- **awesome-dsh-plugin**：条目用 [`docs/catalog-entry.yml`](catalog-entry.yml)（已更新到 0.6.0 描述），提到 `awesome-dsh-plugin/awesome-dsh-plugin` 的 `data/plugins/CXk253-chenxing__dsh-chunk-download.yml` 并开 PR。

## 7. 回滚 / 注意事项

- 发布失败只改本地分支，不 force-push 覆盖已发布历史；Release 附件可删除重传（保留旧 tag）。
- 旧 Release/tag 默认保留，只有用户明确要求才删。
- 需要改已有 Release 说明用 `PATCH /repos/<owner>/<repo>/releases/<id>`。
- 版本/默认行为变化（SSRF 默认拦截、HTML 默认拒绝、SFTP 严格主机密钥、MCP）务必写进 `## 升级注意`。
