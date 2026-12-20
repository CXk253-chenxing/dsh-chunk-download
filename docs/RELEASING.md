# GitHub 发版指南（推送新版本 + 编写 Release）

> **适用所有仓库**（不只本插件/内核）：每次要给 GitHub 仓库发新版本时，按这份清单把
> **版本号 / CHANGELOG → 测试 → 提交并推送 main → 创建 tag/Release 并写说明 → 上传附件 → 验证** 一次做完。
> 本机环境（token、header 文件、push 方式）见 §1；具体仓库的差异写在 §7（示例）。

## 0. 一条命令都不用记错的核心原则

1. **版本号只有一处真源**：`package.json` / `pyproject.toml` / `Cargo.toml` / `go` 版本常量…… 文件名与 tag 都从它来（`vX.Y.Z` 对应 `X.Y.Z`）。
2. **没写 Release 说明 = 没发版**：标题不能只是 `vX.Y.Z`，要 `vX.Y.Z · <一句话主题>`；正文写清 **新增 / 修复 / 附件 / 验证**。
3. **tag 由创建 Release 自动生成**（`tag_name: vX.Y.Z` + `target_commitish: main`）；不要手动 `git tag` 再 `git push tag`。
4. **附件一定上传**（构建产物存在时）：本地文件名与 `?name=` 一致，上传后核对 size；`latest/download/<asset>` 依赖附件名稳定。
5. **不删旧 Release**（下载链接、自动更新、归档都靠它）；要修说明就 PATCH 它，要发新版就新建。
6. **push 前先本地验证**；push 后盯 CI 到全绿；**token 永远不进命令行参数 / URL / 日志**。

## 1. 本机环境（一次性，所有仓库通用）

| 项 | 位置 / 说明 |
|---|---|
| GitHub token（fine-grained PAT） | `/root/.dsh/github-mcp-token`（600）。**不要回显**。 |
| curl 用的 header 文件 | `/root/.dsh/github-api-headers`（`Authorization: Bearer …`，600）；`curl -H @/root/.dsh/github-api-headers` |
| git push | 用 `GIT_ASKPASS` 注入 token，**token 不进 argv/URL** |
| GitHub MCP（官方） | 已接入 `dsh-mcp-client`，工具名 `mcp__github__*`（读文件、提交、PR、issue、列/看 Release 等；**没有**创建 Release/上传附件工具 → 用 curl API） |
| 审批 | 走 DSH 自己的权限/Auto review，没有自定义审批弹窗 |

**token 权限**（fine-grained PAT，Settings → Developer settings → Fine-grained tokens）：

| 权限 | 用途 |
|---|---|
| `Contents: Read and write` | push、创建 Release、上传附件 |
| `Workflows: Read and write` | push 改动 `.github/workflows/*` 文件（否则被 GitHub 拒绝） |
| `Actions: Read and write`（可选） | 取消/重跑 CI |
| `Metadata: Read`（自动） | 列表、读仓库 |

```bash
# /tmp/askpass.sh（用完删掉；内容见下）
#!/bin/sh
case "$1" in *sername*) printf %s x-access-token ;; *) cat /root/.dsh/github-mcp-token ;; esac

# push 通用写法
GIT_ASKPASS=/tmp/askpass.sh GIT_TERMINAL_PROMPT=0 \
  git push https://github.com/<owner>/<repo>.git main
```

> 若 `push` 报 `refusing to allow a Personal Access Token to create or update workflow ... without workflow scope`：token 缺 `Workflows` 权限，去补。若 Release API 返回 403：缺 `Contents: Read and write`。

## 2. 标准发版流程（7 步）

以 `<owner>`、`<repo>`、`<VER>`（如 `1.4.0`）、`<TAG>`（如 `v1.4.0`）为占位符。

### 2.1 改版本号 + 写 CHANGELOG + 同步文档

- 版本清单：`package.json` → `"version": "<VER>"`、CHANGELOG 顶部 `## [<VER>] - YYYY-MM-DD`、README 里若写明的版本/新功能、配置示例、内置二进制等
- CHANGELOG 小节格式：
  ```markdown
  ## [<VER>] - YYYY-MM-DD
  - 新增 / 修复 / 变更（写清现象、根因、现在的做法）
  - 测试：N 个用例（通过 / 跳过）
  ```

### 2.2 本地验证（必须全绿）

```bash
npm run check / npm test          # Node 项目
go test -count=1 ./...            # Go 项目
cargo test --release              # Rust 项目
python -m pytest                  # Python 项目
```
（按项目实际命令；bench / 端到端能跑就跑一遍）

### 2.3 打发布产物（有二进制/打包产物时）

- 文件名带版本号，例如 `dsh-chunk-download-<VER>.tgz`、`<repo>-<VER>-full.tar.gz`；
- 核对内容：`tar tzf <file> | head`、二进制 `file`/`sha256sum`；产物进了 `.gitignore`，不提交进仓库。

### 2.4 提交并推送 main

```bash
git add -A
git commit -m "release: <VER> — <一句话主题>"
GIT_ASKPASS=/tmp/askpass.sh GIT_TERMINAL_PROMPT=0 \
  git push https://github.com/<owner>/<repo>.git main
```
- 推送前先 `git status` 确认没有漏提交/多余文件；push 后 `git rev-parse HEAD` 与远端一致。
- 有 CI 的仓库：push 后看最新 run，等**全部 job 绿**再继续：
  ```bash
  curl -s -H @/root/.dsh/github-api-headers \
    "https://api.github.com/repos/<owner>/<repo>/actions/runs?per_page=3&branch=main"
  # jobs 状态：.../actions/runs/<id>/jobs
  ```

### 2.5 创建 Release（**必须写说明**）

```bash
python3 - <<'PY' > /tmp/rel.json
import json
body = """# <TAG> · <一句话主题>

## 新增 / 修复 / 变更
- ……

## 附件
| 附件 | 内容 |
| --- | --- |
| `<artifact-1>` | …… |
| `<artifact-2>` | …… |

验证：<本地测试/CI 结果>
"""
print(json.dumps({
  "tag_name": "<TAG>", "target_commitish": "main",
  "name": "<TAG> · <一句话主题>",
  "draft": False, "prerelease": False,
  "body": body,
}, ensure_ascii=False))
PY

curl -s -X POST "https://api.github.com/repos/<owner>/<repo>/releases" \
  -H @/root/.dsh/github-api-headers \
  -H "Content-Type: application/json" -H "Accept: application/vnd.github+json" \
  --data-binary @/tmp/rel.json > /tmp/rel-resp.json
RID=$(python3 -c "import json;print(json.load(open('/tmp/rel-resp.json'))['id'])")
```

> `tag_name` 不存在时自动按 `target_commitish` 建 tag（推荐 `main` 最新提交）。
> 改已有 Release 说明：`PATCH .../repos/<owner>/<repo>/releases/<id>`（body 传新内容）。

### 2.6 上传附件

```bash
for f in <artifact-1> <artifact-2>; do
  curl -s -X POST "https://uploads.github.com/repos/<owner>/<repo>/releases/$RID/assets?name=$f" \
    -H @/root/.dsh/github-api-headers \
    -H "Content-Type: application/octet-stream" -H "Accept: application/vnd.github+json" \
    --data-binary @"$f" | python3 -c "import json,sys;d=json.load(sys.stdin);print(d.get('name'),d.get('size') or d.get('message'))"
done
```
- 大文件上传时间较长（GitHub CDN 上传 1MB/s 左右），`curl -m` 给足 900s；
- `.tar.gz/.tgz` 可用 `application/gzip`，其它用 `application/octet-stream`。

### 2.7 验收（缺一不可）

- [ ] `https://api.github.com/repos/<owner>/<repo>/releases/latest` → `tag_name == <TAG>`，`body` 非空
- [ ] `assets` 里附件齐全，size 与本地 `ls -l` 一致
- [ ] 附件 URL 可下载（`curl -sIL .../releases/download/<TAG>/<asset>` → 200 + content-length）
- [ ] 最新 CI run = success（或该项目无 CI；那就只认本地测试结果）
- [ ] 摘要回复用户：link 到 Release + 变更点 + 验证结果

## 3. Release 说明模板（直接抄）

```markdown
# vX.Y.Z · <一句话主题>

## 新增
- ……

## 修复
- **现象/根因**：……
- **现在**：……

## 升级注意 / 破坏性变更（有则写）
- ……

## 附件
| 附件 | 内容 |
| --- | --- |
| `<repo>-X.Y.Z.tgz` | 常规包 …… |
| `<repo>-X.Y.Z-full.tar.gz` | 完整包 …… |

## 验证
- 本地：`npm test` / `go test` 结果
- CI：<run 链接>（全绿）
- 手工：……
```

## 4. 通用坑（按出现频率）

| 现象 | 原因 / 处理 |
|---|---|
| push 被拒：`refusing to allow a Personal Access Token to create or update workflow ... without workflow scope` | token 缺 `Workflows: Read and write` |
| Release 创建/上传 403 | token 缺 `Contents: Read and write` |
| 取消/重跑 CI 403 | token 缺 `Actions: Read and write`（可选权限） |
| 「Release 没写」被吐槽 | 只 push 了 main / 只看 tag，没建 Release 或正文空 → 用 §2.5 模板，标题带主题 + 正文写变更/附件/验证 |
| 「更新没推」被吐槽 | 只改了文档/README/版本没 commit+push，或只更新了旧 Release 说明却没 bump 版本发新 Release → 按 §2 全部做完 |
| 附件 404 / 自动下载失败 | 附件名与代码约定不一致；或依赖 `latest/download/<asset>` 的资产名改了 → 保持资产名稳定，插件侧做平台映射（如 `x64 ↔ amd64`） |
| CI 挂了才看 | 本地先跑测试；CI 日志：`.../actions/jobs/<jobId>/logs`（curl -L 带 header） |
| token 泄漏 | 不要 `echo` token、不要写进 URL/argv/提交/截图；只用文件 + header / GIT_ASKPASS |

## 5. 附：涉及多个仓库时的顺序（如「库 + 插件」）

1. 底层库/内核先发（新 Release + 资产）
2. 上层项目再发（版本对齐；必要时把内置二进制换新 / README 版本号同步）
3. `releases/latest` 自动指向新版本；依赖「latest」的自动下载无需改代码
4. 每个仓库各自：push + Release + 附件 + 验收（不要只做一半）

## 6. 用 GitHub MCP 做只读核对（可选）

`mcp__github__get_release_by_tag` / `list_releases` / `list_commits` / `get_file_contents` 可以快速核对远端状态（**官方 MCP 没有创建 Release/上传附件工具**，那两步仍用 curl API）。

## 7. 本机仓库示例（细节）

### 7.1 `dsh-chunk-download`（插件）

- 版本：`package.json` 的 `version`；tag `vX.Y.Z`
- 测试：`npm run check`、`npm test`（4 个测试文件，13 过 / 1 跳过）、`node bench/speedup.mjs 2`
- 产物：`dsh-chunk-download-<VER>.tgz`（`npm run pack:plugin`）+ 全平台离线包 `dsh-chunk-download-<VER>-full.tar.gz`（7 平台内核 + linux-arm64/x64 Rust 工具；组装见 README/历史提交）
- CI：push 到 main 自动跑 5 个 job（ubuntu node 20/22/24、macOS 22、Windows 22）：构建 Rust 工具 → 下载内核 → 测试 + bench
- 内核自动下载：`releases/latest/download/dsh-dl-<os>-<arch>`；**插件平台键**（`linux-x64`/`linux-x86`/`win32-x64`/`win32-x86`）与**资产名**（`amd64`/`386`）不同，由 `kernelAssetName()` 映射

### 7.2 `dsh-dl-kernel`（Go 内核）

- 版本：`main.go` 里 `dsh-dl version` 的版本号；tag `vX.Y.Z`（与插件号段对齐）
- 构建 7 平台（`CGO_ENABLED=0`、`-trimpath -ldflags "-s -w"`）：
  `dsh-dl-linux-arm64` / `linux-amd64` / `linux-386` / `darwin-arm64` / `darwin-amd64` / `windows-amd64.exe` / `windows-386.exe`，`sha256sum` 写进 Release 说明
- Release 说明要写：本次更新、平台表（含 SHA-256）、测试、许可
- 插件内置的 `bin/linux-arm64/dsh-dl` 若要对齐：换新 + bump 插件版本 + 插件侧按 §2 再发一版
