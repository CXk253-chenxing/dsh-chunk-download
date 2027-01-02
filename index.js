/**
 * SPDX-License-Identifier: MIT
 * chunk-download —— DEEPSEEK_HARNESS 下载插件（宿主侧）。
 *
 * 0.5.0 起下载内核换成 Go 版 TTS Kernel（`tts-kernel`，多协议：
 * HTTP/HTTPS、FTP/FTPS、SFTP、Metalink、HLS、DASH、BitTorrent、ED2K），
 * 通过 NDJSON（`tts-kernel serve`）驱动。浏览器半身 client.js 未变：
 * 工具栏进度条、会话标题栏胶囊、侧边栏入口、浮动面板。
 *
 * 注册的工具：
 *   chunk_download          新建任务（单个或批量，可阻塞等待完成）
 *   chunk_download_status   查进度 / 看队列
 *   chunk_download_control  暂停 / 恢复 / 取消 / 重试 / 删除 / 导出 / 全部暂停 / 全部恢复 / 清理 / 全局限速
 *   chunk_download_wait     阻塞等某个任务结束
 *   chunk_download_probe    协议探测（协议 / 大小 / Range / ETag / 文件名）
 *   chunk_download_verify   多算法校验（Rust 工具）
 *   chunk_download_resolve  只解析链接（yt-dlp / JS 脚本 / 自定义命令 / FTP 目录树 / 网页递归）
 *   chunk_download_bt       BT 任务的 tracker / peer / 分片统计
 *   chunk_download_rpc      启动/查看/停止 aria2 JSON-RPC 兼容端点
 *
 * 注册的 HTTP 路由（供 client.js 轮询）：
 *   GET  /chunk-download/tasks     任务列表 + 汇总
 *   POST /chunk-download/control   与 control 工具等价的操作
 *   POST /chunk-download/ui-log    客户端自检日志
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fsp from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { KernelClient, ensureKernelBinary, platformKey, DEFAULT_KERNEL_VERSION, isKernelVersionCompatible, KERNEL_NDJSON_API } from './lib/kernel.js'
import { formatTaskBlock, formatTaskList, formatSpeed } from './lib/format.js'

export const name = 'chunk-download'

/** 下载工具依赖工具注册表；webServer / systemPrompt 是可选依赖（缺了就少一块能力）。 */
export const inject = ['tools']

const PROMPT_TEXT = [
  '## 下载文件：优先用 chunk_download（Go 下载内核）',
  '需要把 http(s)/ftp/sftp 直链、Metalink(.meta4)、HLS(.m3u8)、DASH(.mpd)、BitTorrent(.torrent/magnet)、ED2K 链接下到本地时，优先调用 `chunk_download`：',
  '它用 Go 内核做多连接分片、断点续传、多源镜像、限速、校验、超时重试与协议解析，比 bash 里的 curl/wget 单连接快得多；',
  '不要用 curl 硬下大文件，`web_fetch` 只用于读网页/API 文本，不能下二进制。',
  '- 新建：`chunk_download {url | urls[], dir?, filename?, connections?, speedLimit?, checksum?, sha256?, mirrors?, autoMirror?, timeoutMs?, cleanupOnFailure?, btFiles?, btSeed?, maxBandwidth?, export?, waitMs?}`',
  '- 视频页 / 播放列表 / 网盘分享：`chunk_download {url, resolver: "auto"|"ytdlp"|"js"|"command", playlist?, netdisk?, resolverScript?, resolverCommand?}`（解析后仍交给内核下载）；只解析不下载用 `chunk_download_resolve {url, ...}`',
  '- JS 解析脚本默认由内核内置 goja 沙箱执行（不需要 Node.js；只提供 console.log 与 process.argv / process.env.TTS_RESOLVER_URL）；脚本需要 Node API（require/fetch 等）时用 `jsRuntime: "node"`，没有 Node.js 时按提示调用 `chunk_download_control {action:"install-node"}` 下载；`chunk_download_control {action:"node-status"}` 可查状态',
  '- FTP 目录树 / 网页递归：`chunk_download {url, recursive: true, maxDepth?, maxFiles?, includePattern?, excludePattern?}`；FTPES 自签证书加 `ftpsInsecure: true`',
  '- BT 管理：`trackers?`（自定义 tracker）、`trackerSubscriptions?`（订阅地址）、`autoSeed?`（下完转后台做种）；统计用 `chunk_download_bt {id?, detail?}`',
  '- 下载后处理：`autoExtract?`（zip/7z/rar/tar*）、`extractDir?`、`extractDelete?`、`category?` / `autoClassify?`、`postScript?`（本地脚本，文件路径作 argv[1]）、`webhooks?`（POST JSON）',
  '- GitHub 加速：`githubMirror?`（镜像前缀）、`githubMirrorAuto?`；DASH 音视频合并默认 Rust 流式 muxer 优先（`muxMode?: auto|purego|ffmpeg|none`），回退纯 Go/ffmpeg，无外部 ffmpeg 依赖',
  '- 跟进：`chunk_download_status {id?}`；`chunk_download_wait {id, timeoutMs?}`；`chunk_download_probe {url}`（协议探测，Rust 工具）；`chunk_download_verify {path, checksum?}`（多算法校验，Rust 工具）',
  '- 干预：`chunk_download_control {id?, action: pause|resume|cancel|retry|remove|export|clear|pauseAll|resumeAll|limit, rate?, deleteFile?}`',
  '- aria2 协议：`chunk_download_rpc {action: start|status|stop, listen?, secret?}` 可按需启动 aria2 JSON-RPC 兼容端点（默认 127.0.0.1:6800，非回环监听必须提供 secret），供 AriaNg 等客户端连接；与下载共用同一个内核与任务',
  '- 桌面侧边栏 / 会话标题栏 / 输入框工具栏会实时显示进度；完成后可 `export: true` 或 `control {action:"export"}` 送进手机 Download/DeepSeekHarness',
].join('\n')

const OUTPUT = {
  schema: { type: 'object', additionalProperties: true },
  render(_args, value) {
    const text = value?.text
    if (typeof text === 'string' && text.length > 0) return [{ type: 'text', text }]
    return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
  },
}

const TERMINAL = new Set(['completed', 'failed', 'canceled'])

function resolveOptions(config = {}) {
  const str = (key, fallback) => (typeof config[key] === 'string' && config[key].trim() ? config[key].trim() : fallback)
  const num = (key, fallback) => (Number.isFinite(Number(config[key])) ? Number(config[key]) : fallback)
  const list = (key) => (Array.isArray(config[key]) ? config[key].filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()) : [])
  // 白名单 fail-closed：显式配置了 allowedDirRoots / allowedLocalRoots 但包含空项或全为空时禁止启动，避免退化
  // 成「无限制」。未配置（undefined/null）或显式空数组 [] 才使用默认目录。
  const validateRootList = (key) => {
    const raw = config[key]
    if (raw === undefined || raw === null) return
    if (!Array.isArray(raw)) throw new Error(`${key} 配置必须是字符串数组（拒绝失效开放）`)
    if (raw.length === 0) return
    for (const item of raw) {
      if (typeof item !== 'string' || !item.trim()) throw new Error(`${key} 配置包含空/非法项，拒绝启动（禁止白名单失效开放）`)
    }
  }
  validateRootList('allowedDirRoots')
  validateRootList('allowedLocalRoots')
  return {
    kernel: str('kernel', ''),
    kernelDownloadBase: str('kernelDownloadBase', ''),
    // 内核版本 pin（默认固定到当前适配版本；置空字符串则跟 latest）
    kernelVersion: typeof config.kernelVersion === 'string' ? config.kernelVersion.trim() : DEFAULT_KERNEL_VERSION,
    rustTool: str('rustTool', ''),
    fetchImpl: typeof config.fetchImpl === 'function' ? config.fetchImpl : undefined,
    stateDir: str('stateDir', path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'chunk-download')),
    dir: str('dir', path.join(os.homedir(), 'Downloads')),
    connections: Math.max(1, Math.trunc(num('connections', 16))),
    minSegmentSize: Math.max(1, Math.trunc(num('minSegmentSize', 524288))),
    // 兼容旧配置名：maxConcurrentTasks / speedLimit / autoResume
    maxConcurrentTasks: Math.max(0, Math.trunc(num('maxConcurrentTasks', num('maxConcurrent', 2)))),
    speedLimit: Math.max(0, Math.trunc(num('speedLimit', num('globalRate', 0)))),
    hostLimit: Math.max(0, Math.trunc(num('hostLimit', 32))),
    retries: Math.max(0, Math.trunc(num('retries', 4))),
    mirrorPrefixes: list('mirrorPrefixes'),
    overseasHosts: list('overseasHosts'),
    exportToPhone: config.exportToPhone === true,
    autoResume: config.autoResume !== false && config.resume !== false,
    notifyOnComplete: config.notifyOnComplete !== false,
    // 首次需要内核时若从 GitHub 下载，下载完成后发设备通知（默认开）
    notifyOnKernelDownload: config.notifyOnKernelDownload !== false,
    promptSection: config.promptSection !== false,
    bridgeUrl: str('bridgeUrl', 'http://127.0.0.1:3091'),
    bridgeHeadersFile: str('bridgeHeadersFile', '/root/.dsh/.bridge_headers'),
    // 安全：允许写入/校验的目录根（留空 = 只允许默认下载目录 dir）
    allowedDirRoots: list('allowedDirRoots'),
    // 安全：允许作为本地 .torrent/.meta4 源路径的目录根（留空 = 同 allowedDirRoots）
    allowedLocalRoots: list('allowedLocalRoots'),
    // 安全：SSRF 防护默认关闭（默认允许访问内网/回环）；blockPrivateNetwork=true 时启用防护
    blockPrivateNetwork: config.blockPrivateNetwork === true,
    // 安全：启用 SSRF 防护时显式允许访问内网/回环/链路本地地址
    allowPrivateNetwork: config.allowPrivateNetwork === true,
    // 安全：允许下载 HTML 页面（默认 false，避免把分享页/错误页当文件）
    allowHTML: config.allowHTML === true,
    // 安全：web 路由同源校验（默认开）；webToken 非空时还要求 x-chunk-download-token 头
    webAuth: config.webAuth !== false,
    webToken: str('webToken', ''),
    // ---- 0.6.0 新增能力的全局默认（任务级参数可覆盖）----
    resolver: str('resolver', ''), // auto | ytdlp | js | command | none
    resolverPath: str('resolverPath', ''),
    resolverScript: str('resolverScript', ''),
    resolverCommand: str('resolverCommand', ''),
    muxMode: str('muxMode', ''), // auto | purego | ffmpeg | none
    githubMirror: str('githubMirror', ''),
    githubMirrorAuto: config.githubMirrorAuto === true,
    trackerSubscriptions: list('trackerSubscriptions'),
    ftpsInsecure: config.ftpsInsecure === true,
    autoClassify: config.autoClassify === true,
    autoExtract: config.autoExtract === true,
    category: str('category', ''),
    postScript: str('postScript', ''),
    webhooks: list('webhooks'),
    // JS resolver：默认内置 goja 沙箱（不依赖 node）；auto=goja 优先、node 兜底；goja/node 强制
    jsRuntime: str('jsRuntime', ''),
    nodePath: str('nodePath', ''),
    nodeVersion: str('nodeVersion', 'v22.14.0'),
    nodeDownloadBase: str('nodeDownloadBase', 'https://nodejs.org/dist'),
    allowUnverifiedNode: config.allowUnverifiedNode === true,
    allowUnverifiedKernel: config.allowUnverifiedKernel === true,
    // 生态扩展清单（内核 --extension）：JSON 文件路径列表
    extensions: list('extensions'),
    // 分时计划（本地时间窗）：数组或 JSON 字符串，启动内核时作为 --schedule-windows 传入
    scheduleWindows: (() => {
      const v = config.scheduleWindows
      if (v == null || v === '') return ''
      if (typeof v === 'string') return v.trim()
      try { return JSON.stringify(v) } catch { return '' }
    })(),
  }
}

function sendJson(res, status, value) {
  try {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify(value))
  } catch (error) {
    // 响应可能已断开/已结束：记录但不抛出，避免拖垮调用方
    console.warn(`[chunk-download] 写响应失败：${error?.message ?? error}`)
  }
}

async function readBody(req, limit = 64 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** 找 Rust 工具二进制：config.rustTool → DSH_DL_RUST_TOOL → bin/<os>-<arch>/dsh-dl-rs → rust/target/release */
function resolveRustTool(explicit) {
  const plat = platformKey()
  // index.js 在插件根目录；用 fileURLToPath 而不是 URL.pathname（后者在 Windows 上带前导斜杠）
  const pluginRoot = path.dirname(fileURLToPath(import.meta.url))
  const file = process.platform === 'win32' ? 'dsh-dl-rs.exe' : 'dsh-dl-rs'
  const candidates = [
    explicit,
    process.env.DSH_DL_RUST_TOOL,
    path.join(pluginRoot, 'bin', plat, file),
    path.join(pluginRoot, 'rust', 'target', 'release', file),
    '/root/dsh-chunk-download/rust/target/release/dsh-dl-rs',
  ].filter((p) => typeof p === 'string' && p.trim())
  for (const p of candidates) {
    try {
      fs.accessSync(p, fs.constants.X_OK)
      return p
    } catch {
      // 该候选不存在/不可执行，试下一个
      continue
    }
  }
  return ''
}

/** 跑 Rust 工具子进程（异步，不阻塞宿主事件循环）。 */
function runRust(binary, args, timeoutMs = 60000, input = null) {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let done = false
    const finish = (code) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() })
    }
    const child = spawn(binary, args, { stdio: [input != null ? 'pipe' : 'ignore', 'pipe', 'pipe'] })
    if (input != null) {
      try {
        child.stdin.end(input)
      } catch (error) {
        if (error?.code !== 'EPIPE') console.warn(`[chunk-download] 写 Rust 工具 stdin 失败：${error?.message ?? error}`)
      }
    }
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch (error) {
        if (error?.code !== 'ESRCH') console.warn(`[chunk-download] 结束 Rust 工具失败：${error?.message ?? error}`)
      }
      finish(-1)
    }, timeoutMs)
    timer.unref?.()
    child.stdout.on('data', (d) => { stdout += d })
    child.stderr.on('data', (d) => { stderr += d })
    child.on('error', (e) => { stderr = e?.message ?? String(e); finish(-1) })
    child.on('close', (code) => finish(code ?? -1))
  })
}

function parseJsonLoose(text) {
  try { return JSON.parse(text) } catch { return null }
}

function nameFromURL(raw) {
  try {
    const u = new URL(raw)
    const rawSeg = u.pathname.split('/').filter(Boolean).pop() || ''
    let seg = rawSeg
    try {
      seg = decodeURIComponent(rawSeg)
    } catch {
      // 非法百分号转义：保留原始段名
      seg = rawSeg
    }
    // 解码后可能含 / 或 \：只取最后一段；. / .. / NUL / 盘符冒号一律回退
    seg = seg.split(/[\\/]/).pop() || ''
    if (!seg || seg === '.' || seg === '..' || /[\0:]/.test(seg)) return 'download.bin'
    return seg
  } catch {
    return 'download.bin'
  }
}

function fmtMB(n) {
  const mb = (Number(n) || 0) / 1048576
  return mb > 0 ? `${mb.toFixed(1)} MB` : '0 MB'
}

export function apply(ctx, config = {}) {
  const options = resolveOptions(config)
  const log = (level, message) => {
    try {
      const fn = ctx.logger?.[level] || ctx.logger?.info
      if (typeof fn === 'function') fn.call(ctx.logger, `chunk-download: ${message}`)
    } catch (error) {
      // 宿主 logger 自身异常时退回 console，保证日志不丢
      console.warn(`[chunk-download] logger 调用失败（${message}）：${error?.message ?? error}`)
    }
  }

  const rustTool = resolveRustTool(options.rustTool)
  const serveArgs = ['--dir', path.resolve(options.dir)]
  if (options.maxConcurrentTasks > 0) serveArgs.push('--max-concurrent', String(options.maxConcurrentTasks))
  if (options.hostLimit > 0) serveArgs.push('--host-limit', String(options.hostLimit))
  if (options.speedLimit > 0) serveArgs.push('--global-rate', String(options.speedLimit))
  if (options.autoResume) serveArgs.push('--resume')
  for (const prefix of options.mirrorPrefixes) serveArgs.push('--mirror-prefix', prefix)
  for (const host of options.overseasHosts) serveArgs.push('--overseas-host', host)
  for (const ext of options.extensions) serveArgs.push('--extension', ext)
  if (options.allowPrivateNetwork) serveArgs.push('--allow-private')
  if (options.blockPrivateNetwork) serveArgs.push('--block-private')
  if (options.scheduleWindows) serveArgs.push('--schedule-windows', options.scheduleWindows)

  /** 运行期状态（内核事件/列表的缓存 + 插件级隐藏/导出记录）。 */
  const state = {
    tasks: new Map(),
    hidden: new Set(),
    exportIds: new Set(),
    exported: new Map(),
    exportErrors: new Map(),
    globalRate: options.speedLimit,
    listError: '',
    nodePath: '',
    helpers: {}, // name -> { path, version, at }
    nodePrompted: false,
  }
  const terminalTimers = new Map()

  // 任务列表缓存：UI 轮询在未启动内核时直接读这份快照，避免插件加载/页面刷新时被动拉起内核。
  // 只有工具调用或控制操作才启动内核；内核在线后每次成功 list 都会刷新缓存。
  const taskCacheFile = path.join(options.stateDir, 'plugin', 'tasks-cache.json')
  let taskCacheLoad = null
  let taskCacheJson = ''
  function ensureTaskCacheLoaded() {
    if (!taskCacheLoad) taskCacheLoad = (async () => {
      try {
        const raw = await fsp.readFile(taskCacheFile, 'utf8')
        const saved = JSON.parse(raw)
        if (Array.isArray(saved)) {
          for (const t of saved) {
            if (t && typeof t.id === 'string' && !state.tasks.has(t.id)) state.tasks.set(t.id, t)
          }
          taskCacheJson = raw
        }
      } catch (error) {
        if (error?.code !== 'ENOENT') log('warn', `读取任务缓存失败（忽略）：${error?.message ?? error}`)
      }
    })()
    return taskCacheLoad
  }
  async function persistTaskCache() {
    try {
      const raw = JSON.stringify([...state.tasks.values()])
      if (raw === taskCacheJson) return
      await fsp.mkdir(path.dirname(taskCacheFile), { recursive: true })
      await fsp.writeFile(taskCacheFile, raw)
      taskCacheJson = raw
    } catch (error) {
      log('warn', `写入任务缓存失败（忽略）：${error?.message ?? error}`)
    }
  }

  // 「清理已完成 / 移除」的隐藏列表要落盘：内核状态文件里仍保留历史任务，重启/重载插件后不该再冒出来
  const hiddenFile = path.join(options.stateDir, 'hidden.json')
  try {
    const saved = JSON.parse(fs.readFileSync(hiddenFile, 'utf8'))
    if (Array.isArray(saved)) for (const id of saved) if (typeof id === 'string') state.hidden.add(id)
  } catch (error) {
    if (error?.code !== 'ENOENT') log('warn', `读取 hidden.json 失败（忽略）：${error?.message ?? error}`)
  }
  function persistHidden() {
    try {
      fs.mkdirSync(options.stateDir, { recursive: true })
      const ids = [...state.hidden].slice(-500)
      fsp.writeFile(hiddenFile, JSON.stringify(ids)).catch((error) => log('warn', `写入 hidden.json 失败：${error?.message ?? error}`))
    } catch (error) {
      log('warn', `保存 hidden.json 失败：${error?.message ?? error}`)
    }
  }

  // ---------------- Node.js 环境（JS resolver 的可选完整运行时） ----------------
  const nodeStateFile = path.join(options.stateDir, 'node.json')
  const nodePromptFile = path.join(options.stateDir, 'node-prompt.json')
  try {
    const saved = JSON.parse(fs.readFileSync(nodeStateFile, 'utf8'))
    if (saved && typeof saved.path === 'string' && saved.path.trim()) state.nodePath = saved.path.trim()
  } catch (error) {
    if (error?.code !== 'ENOENT') log('warn', `读取 node.json 失败（忽略）：${error?.message ?? error}`)
  }
  try {
    const saved = JSON.parse(fs.readFileSync(nodePromptFile, 'utf8'))
    if (saved && saved.prompted === true) state.nodePrompted = true
  } catch (error) {
    if (error?.code !== 'ENOENT') log('warn', `读取 node-prompt.json 失败（忽略）：${error?.message ?? error}`)
  }
  function persistNodePrompt() {
    try {
      // 同步写：只提示一次且文件很小；保证提示状态在返回前已落盘（避免并发/立即读取时还没写完）
      fs.mkdirSync(options.stateDir, { recursive: true })
      fs.writeFileSync(nodePromptFile, JSON.stringify({ prompted: true, at: new Date().toISOString() }))
    } catch (error) {
      log('warn', `保存 node-prompt.json 失败：${error?.message ?? error}`)
    }
  }
  /** 找可用的 Node.js 可执行文件：配置 nodePath → 环境变量 TTS_NODE → 已下载的 node → PATH。 */
  function resolveNodeBinary() {
    const exe = process.platform === 'win32' ? 'node.exe' : 'node'
    const candidates = [options.nodePath, process.env.TTS_NODE, state.nodePath].filter((p) => typeof p === 'string' && p.trim())
    for (const c of candidates) {
      try {
        fs.accessSync(c, fs.constants.X_OK)
        return c
      } catch (error) {
        if (error?.code !== 'ENOENT') log('warn', `node 候选不可用（${c}）：${error?.message ?? error}`)
      }
    }
    for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
      if (!dir) continue
      const p = path.join(dir, exe)
      try {
        fs.accessSync(p, fs.constants.X_OK)
        return p
      } catch { /* 该 PATH 目录没有 node，继续找 */ }
    }
    return ''
  }
  const helperStateFile = path.join(options.stateDir, 'helpers.json')
  try {
    if (fs.existsSync(helperStateFile)) {
      const saved = JSON.parse(fs.readFileSync(helperStateFile, 'utf8'))
      if (saved && typeof saved === 'object') {
        for (const [name, rec] of Object.entries(saved)) {
          if (rec && typeof rec.path === 'string' && rec.path.trim()) state.helpers[name] = { path: rec.path.trim(), version: rec.version || '', at: rec.at || '' }
        }
      }
    }
  } catch (error) {
    log('warn', `读取 helpers.json 失败：${error?.message ?? error}`)
  }

  /** 支持自动安装的 helper 清单：yt-dlp 提供单文件发行包（linux/macos/windows）。
   * gallery-dl 只发布 PyPI 包（GitHub Release 无二进制资产），不自动安装，只做状态检测。 */
  const HELPER_SPECS = {
    'yt-dlp': {
      linux: { url: (v) => `https://github.com/yt-dlp/yt-dlp/releases/download/${v}/yt-dlp_linux`, suffix: 'yt-dlp_linux' },
      darwin: { url: (v) => `https://github.com/yt-dlp/yt-dlp/releases/download/${v}/yt-dlp_macos`, suffix: 'yt-dlp_macos' },
      win32: { url: (v) => `https://github.com/yt-dlp/yt-dlp/releases/download/${v}/yt-dlp.exe`, suffix: 'yt-dlp.exe' },
    },
  }

  function helperBinaryDir(name) {
    return path.join(options.stateDir, 'helpers', name)
  }

  /** 找 helper 可执行文件：显式 resolverPath（仅 yt-dlp）→ 已安装 → PATH。 */
  function resolveHelperBinary(name) {
    const exe = name === 'yt-dlp' && process.platform === 'win32' ? 'yt-dlp.exe' : name
    const spec = HELPER_SPECS[name]
    const suffix = spec?.[process.platform]?.suffix || name
    const candidates = []
    if (name === 'yt-dlp') candidates.push(String(options.resolverPath || '').trim())
    const installed = state.helpers[name]?.path
    if (installed) candidates.push(installed)
    const dir = helperBinaryDir(name)
    candidates.push(path.join(dir, suffix))
    candidates.push(path.join(dir, name))
    for (const c of candidates) {
      if (!c) continue
      try {
        fs.accessSync(c, fs.constants.X_OK)
        return c
      } catch (error) {
        if (error?.code !== 'ENOENT') log('warn', `helper 候选不可用（${c}）：${error?.message ?? error}`)
      }
    }
    for (const d of String(process.env.PATH || '').split(path.delimiter)) {
      if (!d) continue
      const p = path.join(d, exe)
      try {
        fs.accessSync(p, fs.constants.X_OK)
        return p
      } catch { /* 该 PATH 目录没有，继续找 */ }
    }
    return ''
  }

  /** 取 helper 版本号（异步，拿不到返回 ''）。 */
  function helperVersionOf(bin, name) {
    return new Promise((resolve) => {
      if (!bin) { resolve(''); return }
      const args = name === 'ffmpeg' ? ['-version'] : ['--version']
      let out = ''
      let done = false
      let child = null
      let timer = null
      const finish = (v) => {
        if (done) return
        done = true
        if (timer) clearTimeout(timer)
        resolve(v)
      }
      timer = setTimeout(() => {
        try { child?.kill('SIGKILL') } catch (error) { if (error?.code !== 'ESRCH') log('warn', `结束 ${name} 探测失败：${error?.message ?? error}`) }
        finish('')
      }, 5000)
      timer.unref?.()
      try {
        child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] })
        child.stdout.on('data', (d) => { out += String(d) })
        child.on('error', () => finish(''))
        child.on('close', () => {
          const m = String(out).match(/(\d+\.\d+(\.\d+)?[a-z0-9._-]*)/i)
          finish(m ? m[1] : String(out).split(/\r?\n/)[0].trim().slice(0, 40))
        })
      } catch { finish('') }
    })
  }

  /** 下载并安装 helper（yt-dlp / gallery-dl）：内核下载 + SHA-256 校验 + 可执行位。 */
  async function installHelper(name, versionOpt) {
    const spec = HELPER_SPECS[name]
    if (!spec) throw new Error(`不支持自动安装的 helper：${name}（可用：${Object.keys(HELPER_SPECS).join(', ')}；gallery-dl 仅提供 PyPI 包，请用 pip 安装）`)
    const existing = resolveHelperBinary(name)
    if (existing && !versionOpt) {
      const ver = await helperVersionOf(existing, name)
      return { ok: true, helper: name, path: existing, version: ver || null, text: `${name} 已可用：${existing}${ver ? '（' + ver + '）' : ''}` }
    }
    const version = String(versionOpt || options.helperVersions?.[name] || (name === 'yt-dlp' ? '2026.12.12' : 'v1.32.23')).trim()
    const platSpec = spec[process.platform]
    if (!platSpec) throw new Error(`${name} 暂不支持 ${process.platform} 自动安装（请手动安装或用 resolverPath 指定路径）`)
    const assetURL = platSpec.url(version)
    const dir = helperBinaryDir(name)
    await fsp.mkdir(dir, { recursive: true })
    const k = await getKernel()
    // GitHub 直连在部分网络会超时/被阻断：资产下载交给内核的 GitHub 镜像候选（githubMirrorAuto），
    // 校验和文件也按同样顺序尝试直连 + 公开镜像前缀。
    const addOptions = { dir, name: platSpec.suffix, resolver: 'none', connections: 4, autoExtract: false, githubMirrorAuto: true }
    // SHA-256 校验：yt-dlp 发布 SHA2-256SUMS（SHASUMS256.txt 兼容旧版命名），gallery-dl 发布 SHASUMS256.txt；
    // 多个候选文件名 × 直连/镜像前缀逐个尝试，拿不到默认 fail-closed
    let checksum = ''
    const repo = name === 'yt-dlp' ? 'yt-dlp/yt-dlp' : 'mikf/gallery-dl'
    const sumNames = name === 'yt-dlp' ? ['SHA2-256SUMS', 'SHASUMS256.txt'] : ['SHASUMS256.txt', 'SHA2-256SUMS']
    const mirrorPrefixes = ['https://gh-proxy.com/', 'https://ghfast.top/']
    for (const sumName of sumNames) {
      const direct = `https://github.com/${repo}/releases/download/${version}/${sumName}`
      const candidates = [direct, ...mirrorPrefixes.map((p) => p + direct)]
      for (const sumURL of candidates) {
        try {
          const sumRes = await fetch(sumURL, { signal: AbortSignal.timeout(20000) })
          if (!sumRes.ok) continue
          const text = await sumRes.text()
          const line = String(text).split(/\r?\n/).map((l) => l.trim()).find((l) => l.endsWith(` ${platSpec.suffix}`) || l.endsWith(`*${platSpec.suffix}`))
          if (line) {
            const hex = line.split(/\s+/)[0].toLowerCase()
            if (/^[a-f0-9]{64}$/.test(hex)) { checksum = `sha256:${hex}`; break }
          }
        } catch (error) {
          log('warn', `获取 ${name} ${sumName} 失败（${sumURL}）：${error?.message ?? error}`)
        }
      }
      if (checksum) break
    }
    if (!checksum && options.allowUnverifiedHelpers !== true) {
      throw new Error(`未找到 ${name} ${version} 发行包 ${platSpec.suffix} 的 SHA-256 校验值，拒绝安装未校验的二进制（可设置 allowUnverifiedHelpers=true 显式放行）`)
    }
    if (checksum) addOptions.checksum = checksum
    const res = await k.request({ op: 'add', urls: [assetURL], options: addOptions }, 120000)
    if (res.ev !== 'added') throw new Error(res.message || '创建下载任务失败')
    const id = Array.isArray(res.ids) && res.ids.length ? res.ids[0] : res.id
    state.hidden.add(id)
    await refresh()
    const result = await waitTask(id, 300000)
    if (result.timedOut) {
      await k.request({ op: 'remove', id }, 15000).catch(() => null)
      throw new Error(`下载 ${name} 超时（300s）`)
    }
    if (result.task.status !== 'completed') {
      await k.request({ op: 'remove', id }, 15000).catch(() => null)
      throw new Error(result.task.error || `任务状态 ${result.task.status}`)
    }
    await k.request({ op: 'remove', id }, 15000).catch(() => null)
    const bin = path.join(dir, platSpec.suffix)
    try {
      await fsp.access(bin)
    } catch {
      throw new Error(`下载完成但未找到 ${bin}`)
    }
    await fsp.chmod(bin, 0o755).catch((error) => log('warn', `设置 ${name} 可执行权限失败：${error?.message ?? error}`))
    const ver = await helperVersionOf(bin, name)
    state.helpers[name] = { path: bin, version: ver, at: new Date().toISOString() }
    await fsp.writeFile(helperStateFile, JSON.stringify(state.helpers, null, 2), 'utf8').catch((error) => log('warn', `写入 helpers.json 失败：${error?.message ?? error}`))
    return { ok: true, helper: name, path: bin, version: ver || version, text: `${name} 已安装：${bin}${ver ? '（' + ver + '）' : ''}` }
  }

  /** helper-status / install-helper 控制动作。 */
  async function helperStatusAction() {
    const lines = []
    for (const name of ['yt-dlp', 'gallery-dl']) {
      const bin = resolveHelperBinary(name)
      const ver = bin ? await helperVersionOf(bin, name) : ''
      lines.push(`${name}: ${bin || '未找到'}${ver ? '（' + ver + '）' : ''}${name === 'gallery-dl' && !bin ? '（仅 PyPI 包，请用 pip install gallery-dl）' : ''}`)
    }
    const ffmpeg = await new Promise((resolve) => {
      try {
        const child = spawn('ffmpeg', ['-version'], { stdio: ['ignore', 'pipe', 'pipe'] })
        let out = ''
        child.stdout.on('data', (d) => { out += String(d) })
        child.on('error', () => resolve('未找到'))
        child.on('close', () => resolve(out.split(/\r?\n/)[0]?.trim() || '已找到'))
      } catch { resolve('未找到') }
    })
    lines.push(`ffmpeg: ${ffmpeg}`)
    return { ok: true, text: lines.join('\n') }
  }

  /** 取 node 版本号（异步，拿不到返回 ''）。 */
  function nodeVersionOf(bin) {
    return new Promise((resolve) => {
      if (!bin) { resolve(''); return }
      let out = ''
      let done = false
      let child = null
      let timer = null
      const finish = (v) => {
        if (done) return
        done = true
        if (timer) clearTimeout(timer)
        resolve(v)
      }
      timer = setTimeout(() => {
        try { child?.kill('SIGKILL') } catch (error) { if (error?.code !== 'ESRCH') log('warn', `结束 node 探测失败：${error?.message ?? error}`) }
        finish('')
      }, 5000)
      timer.unref?.()
      try {
        child = spawn(bin, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'] })
      } catch {
        finish('')
        return
      }
      child.stdout.on('data', (d) => { out += d })
      child.stderr.on('data', (d) => { out += d })
      child.on('error', () => finish(''))
      child.on('close', (code) => finish(code === 0 ? String(out).trim() : ''))
    })
  }
  /** 首次使用 JS resolver 且没有 Node.js 时提示用户是否下载（只提示一次，落盘记录）。 */
  function jsNodeGate(input = {}) {
    const resolver = String(input.resolver ?? options.resolver ?? '').toLowerCase()
    if (resolver !== 'js') return ''
    const rt = String(input.jsRuntime ?? options.jsRuntime ?? 'auto').toLowerCase()
    if (rt === 'goja') return ''
    if (resolveNodeBinary()) return ''
    if (state.nodePrompted) return ''
    state.nodePrompted = true
    persistNodePrompt()
    return [
      '当前环境未检测到 Node.js。',
      'JS 解析脚本默认用内核内置的 goja 沙箱运行（严格沙箱：无网络/文件系统，只提供 console.log 与 process.argv / process.env.TTS_RESOLVER_URL）。',
      '如果脚本需要 Node API（require / fetch / setTimeout / fs 等），需要 Node.js 环境。是否下载 Node.js 环境？',
      '  · 需要：调用 chunk_download_control {action:"install-node"}（下载到 ~/.dsh/chunk-download/node/，约 30MB）',
      '  · 不需要：带 jsRuntime:"goja" 重新调用（直接用内置沙箱，不再提示）',
    ].join('\n')
  }
  /** 内核返回 NEED_NODE 时的统一提示。 */
  function needNodeText(detail = '') {
    return [
      'JS 解析脚本使用了内置 goja 沙箱不支持的 Node API，且当前环境未检测到 Node.js。',
      detail ? `原因：${String(detail).slice(0, 400)}` : '',
      '可以下载 Node.js 环境：调用 chunk_download_control {action:"install-node"}（约 30MB），或改写脚本只用 console.log / process.argv / process.env.TTS_RESOLVER_URL。',
    ].filter(Boolean).join('\n')
  }

  // 内核客户端：懒初始化。找不到内置/配置的内核时，会从 tts-kernel 的 GitHub Release 自动下载并缓存。
  let kernel = null
  let kernelBinary = ''
  let kernelSource = ''
  let kernelError = ''
  let kernelInit = null
  let disposed = false
  const kernelAbort = new AbortController()

  /** 解析/自动获取内核二进制并启动内核进程（只执行一次，不阻塞插件加载）。 */
  function initKernel() {
    if (!kernelInit) kernelInit = (async () => {
      const initStarted = Date.now()
      try {
        const baseFetch = options.fetchImpl || fetch
        // 插件被卸载/Web 退出时中止仍在进行的下载/校验请求，避免旧 Web 进程被未完成的 fetch 拖住。
        const fetchImpl = (url, init = {}) => {
          let signal = kernelAbort.signal
          if (init.signal && typeof AbortSignal.any === 'function') signal = AbortSignal.any([init.signal, kernelAbort.signal])
          else if (init.signal) signal = kernelAbort.signal
          return baseFetch(url, { ...init, signal })
        }
        const ensured = await ensureKernelBinary({
          config: { kernel: options.kernel, kernelDownloadBase: options.kernelDownloadBase, kernelVersion: options.kernelVersion, allowUnverifiedKernel: options.allowUnverifiedKernel },
          stateDir: options.stateDir,
          log: (level, message) => { if (!disposed) log(level, message) },
          fetchImpl,
        })
        kernelBinary = ensured.binary
        kernelSource = ensured.source
        kernelError = ensured.error || ''
        log('info', `内核准备完成：来源 ${kernelSource || '未知'}${ensured.version ? ' v' + ensured.version : ''}，耗时 ${Date.now() - initStarted}ms${kernelError ? '（' + kernelError + '）' : ''}`)
        // 首次需要内核时从 GitHub 下载：下载并缓存完成后通知用户
        if (!disposed && kernelSource === 'download' && kernelBinary) {
          let bytes = 0
          try { bytes = (await fsp.stat(kernelBinary)).size } catch { /* 大小只用于通知文案 */ }
          await notifyKernelDownload(ensured.version, bytes)
        }
      } catch (error) {
        if (!disposed) kernelError = String(error?.message ?? error)
        log('warn', `内核准备失败（耗时 ${Date.now() - initStarted}ms）：${kernelError}`)
      }
      // dispose 可能发生在 ensureKernelBinary 等待期间：此时绝不能再创建/启动内核子进程，
      // 否则子进程句柄会让旧的 Web 进程无法退出。
      if (disposed) return null
      if (!kernelBinary) {
        log('warn', `找不到 Go 内核（${kernelError || '未知原因'}）：可设置配置 kernel / 环境变量 TTS_KERNEL（旧 DSH_DL_KERNEL），或联网等待插件自动下载`)
        return null
      }
      kernel = new KernelClient({
        binary: kernelBinary,
        stateDir: options.stateDir,
        args: serveArgs,
        // 让内核找到插件侧的 Rust 工具（DASH 流式 mux 等）；没有工具时内核自动回退 Go/ffmpeg
        env: rustTool ? { TTS_RUST_TOOL: rustTool } : null,
        log: (level, message) => log(level, message),
        onEvent: (ev) => handleKernelEvent(ev),
      })
      kernel.start()
      log('info', `插件已加载（Go 内核 ${kernelBinary}，来源 ${kernelSource || '未知'}，启动耗时 ${Date.now() - initStarted}ms）：默认 ${options.connections} 连接，下载目录 ${options.dir}，同时 ${options.maxConcurrentTasks || '不限'} 个任务，限速 ${options.speedLimit ? formatSpeed(options.speedLimit) : '不限'}`)
      // 版本兼容性检查：内核启动后握手 version；不兼容（或旧内核没有 version op）只告警，不阻塞插件加载。
      kernel.request({ op: 'version' }, 5000).then((res) => {
        if (res?.ev === 'version') {
          const want = options.kernelVersion || DEFAULT_KERNEL_VERSION
          if (!isKernelVersionCompatible(res.version, want)) {
            log('warn', `内核版本 ${res.version || '未知'} 与插件期望 ${want} 不兼容（同系列且不低于期望）；请更新插件或内核`)
          }
          if (Number.isFinite(Number(res.api)) && Number(res.api) > KERNEL_NDJSON_API) {
            log('warn', `内核 NDJSON API ${res.api} 高于插件支持的 ${KERNEL_NDJSON_API}：请更新插件以匹配内核`)
          }
        } else if (res?.ev === 'error' && /unknown op|未知|unknown/i.test(String(res.message || ''))) {
          log('warn', '内核不支持 version 握手（旧内核），版本兼容性未验证；建议更新内核')
        }
      }).catch(() => {})
      // 启动探活：内核拉起后应很快能回应 list；超时只告警（不阻塞插件加载），
      // 避免出现「插件像是卡住了但没有任何原因」的情况。
      kernel.request({ op: 'list' }, 8000).then((res) => {
        if (res?.ev === 'timeout') log('warn', `内核已拉起但 8s 内没有响应（${kernelBinary}）；下载相关操作可能较慢或不可用`)
      }).catch(() => {})
      return kernel
    })()
    return kernelInit
  }

  /** 取内核客户端；没有内核时抛出带解决方法的错误。 */
  async function getKernel() {
    const k = await initKernel()
    if (!k) throw new Error(`找不到 Go 内核二进制（tts-kernel）。可设置配置 kernel / 环境变量 TTS_KERNEL（旧 DSH_DL_KERNEL），或让插件联网自动下载（${kernelError || '下载失败'}）`)
    return k
  }

  // ---------------- 设备桥（手机通知 / 导出） ----------------
  function bridgeHeaders() {
    const headers = {}
    try {
      const raw = fs.readFileSync(options.bridgeHeadersFile, 'utf8')
      for (const line of raw.split(/\r?\n/)) {
        const i = line.indexOf(':')
        if (i > 0) headers[line.slice(0, i).trim()] = line.slice(i + 1).trim()
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') log('warn', `读取设备桥头文件失败：${error?.message ?? error}`)
    }
    return headers
  }
  async function bridgeCall(pathname, timeoutMs = 8000) {
    try {
      const res = await fetch(options.bridgeUrl + pathname, { headers: bridgeHeaders(), signal: AbortSignal.timeout(timeoutMs) })
      const text = (await res.text()).slice(0, 500)
      return { ok: res.ok, text }
    } catch (error) {
      return { ok: false, error: error?.message ?? String(error) }
    }
  }

  async function notifyKernelDownload(version, bytes) {
    if (options.notifyOnKernelDownload === false) return
    try {
      const text = `TTS Kernel${version ? ' v' + version : ''} 已下载并缓存${bytes ? ' · ' + fmtMB(bytes) : ''}，后续下载将直接使用`
      await bridgeCall(`/app/notify?title=${encodeURIComponent('内核下载完成')}&text=${encodeURIComponent(text)}`)
    } catch (error) {
      log('warn', `发送内核下载通知失败：${error?.message ?? error}`)
    }
  }

  async function notifyTask(task) {
    if (!options.notifyOnComplete) return
    try {
      const title = task.status === 'completed' ? '下载完成' : '下载失败'
      const text = task.status === 'completed'
        ? `${task.filename || task.url} · ${fmtMB(task.total || task.downloaded)}`
        : `${task.filename || task.url}${task.error ? '：' + String(task.error).slice(0, 80) : ''}`
      await bridgeCall(`/app/notify?title=${encodeURIComponent(title)}&text=${encodeURIComponent(text)}`)
    } catch (error) {
      log('warn', `发送完成通知失败：${error?.message ?? error}`)
    }
  }

  async function exportTask(id) {
    const raw = state.tasks.get(id) || (await refresh().then((list) => list.find((t) => t.id === id)))
    if (!raw) throw new Error(`没有这个任务：${id}`)
    const name = raw.name || nameFromURL(raw.url)
    const dir = raw.dir || options.dir
    const paths = Array.isArray(raw.files) && raw.files.length ? raw.files : [path.join(dir, name)]
    for (const p of paths) {
      if (!withinRoots(p)) throw new Error(`路径不在允许范围（allowedDirRoots）：${p}`)
    }
    const results = []
    for (const p of paths) {
      const r = await bridgeCall(`/app/export?path=${encodeURIComponent(p)}`, 60000)
      results.push({ path: p, ok: !!r.ok, text: r.text || '', error: r.error || '' })
    }
    const ok = results.every((r) => r.ok)
    if (ok) {
      state.exported.set(id, results[0]?.text || results[0]?.path || 'OK')
      state.exportErrors.delete(id)
    } else {
      let err = results.filter((r) => !r.ok).map((r) => r.error || r.text || '导出失败').join('; ')
      // 常见原因：autoExtract + extractDelete 在导出前已删掉压缩包——给出明确提示而不是笼统的「文件不存在」
      if (raw.extractedDir) {
        err += `（该任务已自动解压到 ${raw.extractedDir}；若开了 extractDelete，原压缩包已被删除，可改为导出解压后的文件）`
      }
      state.exportErrors.set(id, err)
      throw new Error(err || '导出失败（没有设备桥或文件不存在）')
    }
    return snapshot(raw)
  }

  // ---------------- 任务快照（对齐旧 client.js / format.js 的字段） ----------------
  function snapshot(t) {
    const total = Number(t.total) || 0
    const downloaded = Number(t.done ?? t.downloaded ?? 0) || 0
    const speed = Number(t.speed) || 0
    const status = t.status || 'queued'
    const name = t.name || nameFromURL(t.url || '')
    const dir = t.dir || options.dir
    const segments = Array.isArray(t.segments) ? t.segments : []
    const completedChunks = segments.filter((s) => s.complete).length
    const progress = total > 0 ? Math.min(1, downloaded / total) : (status === 'completed' ? 1 : 0)
    const etaSeconds = total > 0 && speed > 0 ? Math.max(0, (total - downloaded) / speed) : null
    const mode = segments.length > 0 || t.supportsRange ? 'chunked' : 'single'
    return {
      id: t.id,
      url: t.url,
      dir,
      path: path.join(dir, name),
      filename: name,
      status,
      total,
      downloaded,
      speed,
      etaSeconds,
      progress,
      mode,
      connections: t.options?.connections ?? options.connections,
      chunkCount: segments.length,
      completedChunks,
      error: t.error || null,
      verification: t.verified === true
        ? { ok: true }
        : (t.verified === false ? { ok: false, reason: t.error || '校验失败' } : null),
      exportedPath: state.exported.get(t.id) || null,
      exportError: state.exportErrors.get(t.id) || null,
      protocol: t.protocol || '',
      mirrors: Array.isArray(t.mirrors) ? t.mirrors : [],
      files: Array.isArray(t.files) ? t.files : [],
      createdAt: t.createdAt || null,
      startedAt: t.startedAt || null,
      completedAt: t.completedAt || null,
      // 最近一次运行 HTTP 探测耗时（毫秒），不含在 downloadMs 内（非有限数值一律归零）
      probeMs: Number.isFinite(Number(t.probeMs)) ? Math.max(0, Number(t.probeMs)) : 0,
      // 本次运行的数据传输阶段耗时（毫秒），由内核直接计时：不含探测、文件准备、排队/暂停与后处理
      downloadMs: Number.isFinite(Number(t.downloadMs)) && Number(t.downloadMs) > 0 ? Number(t.downloadMs) : null,
      speedLimit: t.options?.speedLimit ?? 0,
      checksum: t.options?.checksum || t.options?.sha256 || '',
      // 展示本次实际使用的协议（auto 测速结果、h3 回退结果都写在 appliedHttpMode，不污染 options.httpMode）
      httpMode: t.appliedHttpMode || t.options?.httpMode || '',
      // 0.6.0 新增：后处理结果 / 自动做种状态
      postStatus: t.postStatus || null,
      extractedDir: t.extractedDir || null,
      extractedOwned: t.extractedOwned === true,
      postProcessing: t.postProcessing === true,
      seeding: t.seeding === true,
      seedingDone: t.seedingDone === true,
    }
  }

  function summaryOf(list) {
    const summary = {
      total: list.length, queued: 0, downloading: 0, paused: 0, completed: 0, failed: 0, canceled: 0,
      activeSpeed: 0,
      // 总进度（所有未结束任务聚合）：activeDone / activeTotal；unknownTotal 为总大小未知的任务数
      activeTasks: 0, activeTotal: 0, activeDone: 0, activeProgress: 0, activeEta: null, unknownTotal: 0,
    }
    for (const t of list) {
      if (summary[t.status] !== undefined) summary[t.status] += 1
      const active = t.status === 'downloading' || t.status === 'queued' || t.status === 'paused'
      if (t.status === 'downloading') summary.activeSpeed += Number(t.speed) || 0
      if (!active) continue
      summary.activeTasks += 1
      const total = Number(t.total) || 0
      const done = Number(t.downloaded) || 0
      if (total > 0) {
        summary.activeTotal += total
        summary.activeDone += Math.min(done, total)
      } else {
        summary.unknownTotal += 1
        summary.activeDone += done
      }
    }
    if (summary.activeTotal > 0) {
      summary.activeProgress = Math.min(1, summary.activeDone / summary.activeTotal)
      if (summary.activeSpeed > 0) {
        summary.activeEta = Math.max(0, (summary.activeTotal - summary.activeDone) / summary.activeSpeed)
      }
    }
    return summary
  }

  function visibleRaw() {
    return [...state.tasks.values()].filter((t) => !state.hidden.has(t.id))
  }
  function visibleSnapshots(limit) {
    const list = visibleRaw().map(snapshot)
    return limit > 0 ? list.slice(0, limit) : list
  }
  function visibleSnapshotsSorted(limit) {
    // 与旧引擎一致：进行中在前，其余按创建时间倒序
    const rank = (s) => (s.status === 'downloading' ? 0 : s.status === 'queued' ? 1 : s.status === 'paused' ? 2 : s.status === 'failed' ? 3 : s.status === 'canceled' ? 4 : 5)
    const list = visibleRaw().map(snapshot).sort((a, b) => {
      const diff = rank(a) - rank(b)
      if (diff !== 0) return diff
      return String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
    })
    return limit > 0 ? list.slice(0, limit) : list
  }

  // ---------------- 内核事件 / 刷新 ----------------
  function handleKernelEvent(ev) {
    if (ev.ev === 'progress' && ev.id) {
      const t = state.tasks.get(ev.id) || { id: ev.id, url: '' }
      Object.assign(t, { id: ev.id, total: ev.total, done: ev.done, speed: ev.speed })
      state.tasks.set(ev.id, t)
      return
    }
    if (ev.ev === 'state' && ev.id) {
      const t = state.tasks.get(ev.id) || { id: ev.id, url: '' }
      Object.assign(t, { id: ev.id, status: ev.status, error: ev.error || '' })
      state.tasks.set(ev.id, t)
      if (ev.status === 'completed' || ev.status === 'failed') scheduleTerminal(ev.id)
      return
    }
    if (ev.ev === 'error') return
  }

  function scheduleTerminal(id) {
    if (terminalTimers.has(id)) return
    const timer = setTimeout(async () => {
      terminalTimers.delete(id)
      try {
        await refresh()
        const raw = state.tasks.get(id)
        if (!raw) return
        if (raw.status === 'completed') {
          if (state.exportIds.has(id)) {
            state.exportIds.delete(id)
            try { await exportTask(id) } catch (error) { log('warn', `自动导出失败：${error?.message ?? error}`) }
          }
          await notifyTask(snapshot(raw))
        } else if (raw.status === 'failed') {
          await notifyTask(snapshot(raw))
        }
      } catch (error) {
        log('warn', `任务终态处理失败：${error?.message ?? error}`)
      }
    }, 300)
    timer.unref?.()
    terminalTimers.set(id, timer)
  }

  // startKernel=false 供 UI 轮询使用：只读内存/落盘缓存，绝不拉起内核。
  // 工具调用（getKernel）和显式控制操作才会启动内核。
  async function refresh({ startKernel = true } = {}) {
    await ensureTaskCacheLoaded()
    if (startKernel) initKernel()
    // 初始化（含可能的自动下载）尚未完成时先返回缓存，避免 UI 轮询被拖住
    const k = kernel || (startKernel
      ? await Promise.race([kernelInit.catch(() => null), new Promise((resolve) => { const t = setTimeout(() => resolve(null), 1500); t.unref?.() })])
      : null)
    if (!k || (!k.ready && !k.child)) return [...state.tasks.values()]
    const list = await k.list()
    // 拿不到列表（超时 / 内核忙 / 回执异常）时保留缓存：不能把「没拿到」当成「任务为空」把界面清空
    if (list === null) {
      state.listError = '内核暂时没有返回任务列表（可能正忙或超时），显示的是缓存'
      return [...state.tasks.values()]
    }
    state.listError = ''
    const seen = new Set()
    for (const t of list) {
      const prev = state.tasks.get(t.id) || {}
      // 布尔字段用显式 false 覆盖（内核 omitempty 时不带该字段，浅合并会保留上一轮的 true）
      state.tasks.set(t.id, {
        ...prev, ...t, speed: prev.speed ?? 0,
        postProcessing: t.postProcessing === true,
        seeding: t.seeding === true,
        seedingDone: t.seedingDone === true,
        extractedOwned: t.extractedOwned === true,
      })
      seen.add(t.id)
    }
    for (const id of [...state.tasks.keys()]) if (!seen.has(id)) state.tasks.delete(id)
    await persistTaskCache()
    return [...state.tasks.values()]
  }

  // ---------------- 选项 / 加任务 / 等待 ----------------
  // ---------------- 安全校验（目录白名单 / 文件名 / 请求头） ----------------
  // 功能优先：默认允许常见目录（下载目录 / 用户目录 / 临时目录 / 手机存储）；/etc 等系统目录仍被拒绝。
  // 可用 allowedDirRoots 配置覆盖（只允许列出的目录）。
  const defaultAllowedRoots = [options.dir, os.homedir(), os.tmpdir(), '/tmp', '/storage/emulated/0', '/sdcard']
  const allowedDirRoots = (options.allowedDirRoots.length ? options.allowedDirRoots : defaultAllowedRoots).map((p) => path.resolve(p))
  // 把目录白名单传给内核 serve（--allow-dir）：内核侧也拒绝写白名单之外的目录（纵深防御）。
  // 若显式指定外部自编译的极旧内核不支持 --allow-dir，可用配置 passAllowDir: false 关闭（默认开启）。
  if (config.passAllowDir !== false) {
    for (const root of allowedDirRoots) serveArgs.push('--allow-dir', root)
  }

  const localAllowedRoots = options.allowedLocalRoots.length ? options.allowedLocalRoots.map((p) => path.resolve(p)) : allowedDirRoots

  /** 解析真实路径：不存在的尾部逐级回退到最深已存在祖先再拼回（符号链接在已存在段生效）。 */
  function realResolve(target) {
    let cur = path.resolve(String(target))
    const tail = []
    for (;;) {
      try {
        const r = fs.realpathSync(cur)
        return tail.length ? path.join(r, ...tail.reverse()) : r
      } catch (error) {
        // 路径尚不存在：向上找最近的已存在祖先（ENOENT/ENOTDIR 属正常），其它错误记日志
        if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') {
          log('warn', `realpath 失败（回退到最近祖先）：${cur}：${error?.message ?? error}`)
        }
      }
      const parent = path.dirname(cur)
      if (parent === cur) return path.resolve(String(target))
      tail.push(path.basename(cur))
      cur = parent
    }
  }

  function withinRoots(target, roots = allowedDirRoots) {
    // 白名单为空视为配置失效：拒绝一切路径（fail-closed），绝不退化为不限制
    if (!Array.isArray(roots) || roots.length === 0) return false
    const real = realResolve(target)
    return roots.some((root) => {
      const rr = realResolve(root)
      const prefix = rr.endsWith(path.sep) ? rr : rr + path.sep
      return real === rr || real.startsWith(prefix)
    })
  }

  /** 校验并规范化下载目录：必须在 allowedDirRoots 之内。 */
  function validateDir(dir) {
    const abs = path.resolve(String(dir))
    if (!withinRoots(abs)) {
      throw new Error(`目录不在允许范围（allowedDirRoots）：${dir}；可在插件配置 allowedDirRoots 里加入该目录`)
    }
    return abs
  }

  /** 文件名只能是纯文件名：拒绝路径分隔符、NUL、. 与 ..（防止写到 dir 之外）。 */
  const WINDOWS_RESERVED = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i
  function validateFilename(name) {
    const value = String(name)
    if (value === '.' || value === '..' || /[\\/:*?"<>|\0-\x1f]/.test(value)) {
      throw new Error(`文件名不合法：${name}（只能是纯文件名，不能含路径分隔符、控制字符或 Windows 非法字符）`)
    }
    if (value.length > 255) throw new Error(`文件名过长（上限 255）：${value.slice(0, 32)}…`)
    if (/[. ]$/.test(value)) throw new Error(`文件名不合法：${name}（不能以点或空格结尾）`)
    const base = value.split('.')[0]
    if (WINDOWS_RESERVED.test(base)) throw new Error(`文件名不合法：${name}（Windows 保留设备名）`)
    return value
  }

  const FORBIDDEN_HEADERS = new Set(['host', 'content-length', 'transfer-encoding', 'connection', 'upgrade', 'te', 'trailer', 'expect'])
  /** 过滤自定义请求头：拒绝危险头名与 CR/LF 注入。 */
  function validateHeaders(headers) {
    if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return undefined
    const out = {}
    const entries = Object.entries(headers)
    if (entries.length > 64) throw new Error('请求头过多（上限 64 个）')
    for (const [k, v] of entries) {
      const key = String(k).trim()
      if (key.length > 128) throw new Error(`请求头名过长：${key.slice(0, 32)}…`)
      if (!/^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$/.test(key)) throw new Error(`请求头名不合法：${k}`)
      if (FORBIDDEN_HEADERS.has(key.toLowerCase())) throw new Error(`不允许自定义请求头：${key}`)
      const value = String(v)
      if (value.length > 8192) throw new Error(`请求头值过长：${key}`)
      if (/[\r\n\0]/.test(value)) throw new Error(`请求头值不合法：${key}`)
      out[key] = value
    }
    return Object.keys(out).length ? out : undefined
  }

  /** 代理 URL 校验：http/https/socks5/socks5h 且有 host（在 buildOptions 作用域内使用其 str）。 */
  function validateProxy(value, strFn) {
    const v = (strFn || ((x) => (typeof x === 'string' && x.trim() ? x.trim() : undefined)))(value)
    if (!v) return undefined
    let parsed
    try { parsed = new URL(v) } catch { throw new Error(`proxy 不是合法 URL：${v}`) }
    if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(parsed.protocol) || !parsed.hostname) {
      throw new Error(`proxy 只支持 http/https/socks5/socks5h：${v}`)
    }
    return v
  }

  /** 安全的相对子目录名（category / extractDir）：禁止绝对路径与 .. 逃逸。 */
  function validateRelSubdir(value, label) {
    const v = String(value ?? '').trim()
    if (!v) return undefined
    if (v.length > 128) throw new Error(`${label} 过长（上限 128）：${v.slice(0, 32)}…`)
    const parts = v.replace(/\\/g, '/').split('/')
    for (const part of parts) {
      if (!part || part === '.' || part === '..' || /[\0:*?"<>|]/.test(part)) {
        throw new Error(`${label} 不合法：${value}（只能是相对子目录名，不能含 ..、绝对路径或非法字符）`)
      }
    }
    return parts.join('/')
  }

  function buildOptions(input = {}) {
    const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
    const int = (v, d, min = 0) => {
      const n = Number(v)
      return Number.isFinite(n) ? Math.max(min, Math.trunc(n)) : d
    }
    const bool = (v) => (typeof v === 'boolean' ? v : undefined)
    const strList = (v) => (Array.isArray(v) && v.length ? v.map(String).filter(Boolean) : undefined)
    const enumOf = (v, allowed) => {
      const s = str(v)
      if (s === undefined) return undefined
      const low = s.toLowerCase()
      if (!allowed.includes(low)) throw new Error(`参数取值不合法：${v}（可选 ${allowed.join('/')}）`)
      return low
    }
    const urlsList = (v, label) => {
      const arr = strList(v)
      if (!arr) return undefined
      for (const u of arr) {
        let parsed
        try { parsed = new URL(u) } catch { throw new Error(`${label} 不是合法 URL：${u}`) }
        if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error(`${label} 只支持 http/https：${u}`)
      }
      return arr
    }
    const o = {
      dir: validateDir(str(input.dir) || options.dir),
      name: validateFilename(str(input.filename) || str(input.name) || ''),
      connections: Math.min(64, int(input.connections, options.connections, 1)),
      minSegmentSize: Math.max(16 * 1024, int(input.minSegmentSize, options.minSegmentSize, 1)),
      speedLimit: int(input.speedLimit, 0),
      retries: input.retries === undefined ? options.retries : int(input.retries, options.retries),
      sha256: str(input.sha256),
      checksum: str(input.checksum) || str(input.sha256),
      headers: validateHeaders(input.headers),
      proxy: validateProxy(input.proxy, str),
      userAgent: str(input.userAgent),
      priority: input.priority === undefined ? undefined : int(input.priority, 0, -1000000),
      verifyResume: bool(input.verifyResume),
      mirrors: strList(input.mirrors),
      stripeMirrors: bool(input.stripeMirrors),
      subtitles: str(input.subtitles),
      audioLang: str(input.audioLang),
      tlsCAFile: str(input.tlsCAFile),
      tlsClientCert: str(input.tlsClientCert),
      tlsClientKey: str(input.tlsClientKey),
      tlsInsecureSkipVerify: bool(input.tlsInsecureSkipVerify),
      netrc: bool(input.netrc),
      netrcFile: str(input.netrcFile),
      digestAuth: bool(input.digestAuth),
      ntlmAuth: bool(input.ntlmAuth),
      startAt: input.startAt === undefined ? undefined : int(input.startAt, 0, 0),
      timeoutMs: input.timeoutMs ? int(input.timeoutMs, 0) : undefined,
      cleanupOnFailure: bool(input.cleanupOnFailure),
      autoMirror: bool(input.autoMirror),
      autoProxy: bool(input.autoProxy),
      btFiles: Array.isArray(input.btFiles) && input.btFiles.length ? input.btFiles.map(Number).filter(Number.isFinite) : undefined,
      btSeed: bool(input.btSeed),
      btUpload: bool(input.btUpload),
      btSeedTimeMs: input.btSeedTimeMs ? int(input.btSeedTimeMs, 0) : undefined,
      btSeedRatio: input.btSeedRatio ? Number(input.btSeedRatio) : undefined,
      ed2kServers: strList(input.ed2kServers),
      maxBandwidth: input.maxBandwidth ? int(input.maxBandwidth, 0) : undefined,
      httpMode: str(input.httpMode),
      cookies: str(input.cookies),
      saveCookies: str(input.saveCookies),
      http2: bool(input.http2),
      h3Connections: input.h3Connections === undefined ? undefined : int(input.h3Connections, 0, 0),
      h3CongestionControl: enumOf(input.h3CongestionControl, ['newreno', 'prague']),
      h3MaxStreamWindow: input.h3MaxStreamWindow ? int(input.h3MaxStreamWindow, 0, 0) : undefined,
      h3MaxConnWindow: input.h3MaxConnWindow ? int(input.h3MaxConnWindow, 0, 0) : undefined,
      sshHostKey: str(input.sshHostKey),
      sshKnownHosts: str(input.sshKnownHosts),
      sshInsecureIgnoreHostKey: bool(input.sshInsecureIgnoreHostKey),
      // ---- 0.6.0：resolver / 递归 / FTP 树 / BT 增强 / 后处理 ----
      resolver: enumOf(input.resolver ?? options.resolver, ['auto', 'ytdlp', 'js', 'command', 'none']),
      resolverPath: str(input.resolverPath) || options.resolverPath || undefined,
      resolverScript: str(input.resolverScript) || options.resolverScript || undefined,
      resolverCommand: str(input.resolverCommand) || options.resolverCommand || undefined,
      resolverArgs: strList(input.resolverArgs),
      // 默认只用内置 goja 沙箱；只有用户配置了 nodePath 或已通过 install-node 安装了 Node.js 才默认 auto（goja 优先、node 兜底）
      jsRuntime: enumOf(input.jsRuntime ?? options.jsRuntime ?? ((options.nodePath || state.nodePath) ? 'auto' : undefined), ['auto', 'goja', 'node']),
      nodePath: str(input.nodePath) || options.nodePath || state.nodePath || undefined,
      playlist: bool(input.playlist),
      netdisk: bool(input.netdisk),
      recursive: bool(input.recursive),
      maxDepth: input.maxDepth ? int(input.maxDepth, 0, 1) : undefined,
      maxFiles: input.maxFiles ? int(input.maxFiles, 0, 1) : undefined,
      includePattern: strList(input.includePattern)?.join(','),
      excludePattern: strList(input.excludePattern)?.join(','),
      ftpsInsecure: bool(input.ftpsInsecure) ?? (options.ftpsInsecure ? true : undefined),
      trackers: strList(input.trackers),
      trackerSubscriptions: strList(input.trackerSubscriptions) || (options.trackerSubscriptions.length ? options.trackerSubscriptions : undefined),
      autoSeed: bool(input.autoSeed),
      seedOnly: bool(input.seedOnly),
      seedName: str(input.seedName),
      autoExtract: bool(input.autoExtract) ?? (options.autoExtract ? true : undefined),
      extractDir: validateRelSubdir(input.extractDir, 'extractDir'),
      extractDelete: bool(input.extractDelete),
      category: validateRelSubdir(input.category ?? options.category, 'category'),
      autoClassify: bool(input.autoClassify) ?? (options.autoClassify ? true : undefined),
      postScript: str(input.postScript) || options.postScript || undefined,
      webhooks: urlsList(input.webhooks, 'webhook') || (options.webhooks.length ? options.webhooks : undefined),
      githubMirror: str(input.githubMirror) || options.githubMirror || undefined,
      githubMirrorAuto: bool(input.githubMirrorAuto) ?? (options.githubMirrorAuto ? true : undefined),
      muxMode: enumOf(input.muxMode ?? options.muxMode, ['auto', 'purego', 'ffmpeg', 'none']),
      blockPrivateNetwork: bool(input.blockPrivateNetwork) ?? (options.blockPrivateNetwork ? true : undefined),
      allowPrivateNetwork: bool(input.allowPrivateNetwork) ?? (options.allowPrivateNetwork ? true : undefined),
      allowHTML: bool(input.allowHTML) ?? (options.allowHTML ? true : undefined),
    }
    if (!o.name) delete o.name
    for (const key of Object.keys(o)) if (o[key] === undefined) delete o[key]
    return o
  }

  /** 等内核把 probe 跑完（拿到 total 或进入终态），让第一次返回的快照就有 mode/分片信息。 */
  async function waitProbed(ids, timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      await refresh()
      const tasks = ids.map((id) => state.tasks.get(id)).filter(Boolean)
      if (tasks.length === ids.length && tasks.every((t) => (Number(t.total) > 0) || TERMINAL.has(t.status))) return
      if (Date.now() >= deadline) return
      await new Promise((r) => setTimeout(r, 100))
    }
  }

  async function waitTask(id, timeoutMs) {
    const deadline = Date.now() + Math.min(600000, Math.max(1000, Number(timeoutMs) || 60000))
    for (;;) {
      await refresh()
      const t = state.tasks.get(id)
      if (!t) throw new Error(`没有这个任务：${id}`)
      // 后处理（解压/脚本/webhook）期间即使 status=completed 也不算终态
      const terminal = TERMINAL.has(t.status) && !(t.status === 'completed' && t.postProcessing === true)
      if (terminal) return { timedOut: false, task: snapshot(t) }
      if (Date.now() >= deadline) return { timedOut: true, task: snapshot(t) }
      await new Promise((r) => setTimeout(r, 200))
    }
  }

  /** 本地源路径（file:// 或绝对路径）→ 文件路径；不是本地路径返回 ''。 */
  function localUrlPath(raw) {
    const s = String(raw ?? '').trim()
    if (s.startsWith('file://')) {
      try { return fileURLToPath(s) } catch { return s.slice(7) }
    }
    if (!s.includes('://') && path.isAbsolute(s)) return s
    return ''
  }

  async function addTasks(input = {}) {
    const urls = []
    if (Array.isArray(input.urls)) urls.push(...input.urls.map((u) => String(u ?? '').trim()).filter(Boolean))
    if (typeof input.url === 'string' && input.url.trim()) urls.push(input.url.trim())
    if (urls.length === 0) throw new Error('需要 url 或 urls（至少一条下载地址）')
    if (urls.length > 50) throw new Error(`一次最多 50 条，收到 ${urls.length} 条`)
    // 本地 .torrent/.meta4 源路径：限制在 allowedLocalRoots（默认同 allowedDirRoots）
    for (const u of urls) {
      const lp = localUrlPath(u)
      if (lp && !withinRoots(lp, localAllowedRoots)) {
        throw new Error(`本地路径不在允许范围（allowedLocalRoots / allowedDirRoots）：${lp}`)
      }
    }
    const opts = buildOptions(input)
    const k = await getKernel()
    const res = await k.request({ op: 'add', urls, options: opts }, 120000)
    if (res.ev !== 'added') {
      const msg = String(res.message || '创建任务失败')
      if (/NEED_NODE/.test(msg)) throw new Error(needNodeText(msg))
      throw new Error(msg)
    }
    const ids = Array.isArray(res.ids) && res.ids.length ? res.ids : [res.id]
    for (const id of ids) {
      state.hidden.delete(id)
      if (input.export === true || options.exportToPhone) state.exportIds.add(id)
    }
    // 批量/解析展开时可能有部分 URL 失败（内核在同一条回执里给出 failed/errors）：必须让调用方看到
    const failed = Array.isArray(res.failed) ? res.failed.map(String) : []
    const errors = Array.isArray(res.errors) ? res.errors.map(String) : []
    if (failed.length) log('warn', `有 ${failed.length} 条地址未能创建任务：${errors.join(' | ').slice(0, 500)}`)
    await waitProbed(ids)
    return { ids, failed, errors }
  }

  // ---------------- 控制 ----------------
  async function waitStatus(id, predicate, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      await refresh()
      const t = state.tasks.get(id)
      if (!t || predicate(t)) return t
      if (Date.now() >= deadline) return t
      await new Promise((r) => setTimeout(r, 100))
    }
  }

  async function removeFiles(id, deleteFile, taskOverride) {
    // taskOverride：任务已从内核移除（缓存里查不到）时，用调用方手里那份快照来删文件
    const t = taskOverride || state.tasks.get(id)
    if (!t) return
    let name = t.name || nameFromURL(t.url || '')
    try { name = validateFilename(name) } catch { return }
    if (!name || name === '.' || name === '..') return
    const dir = t.dir || options.dir
    const targets = []
    if (deleteFile) {
      targets.push(path.join(dir, name + '.part'), path.join(dir, name))
      for (const f of Array.isArray(t.files) ? t.files : []) targets.push(f)
      // 自动解压出来的目录属于这个任务的产物：删除任务文件时一并清掉（仍受 allowedDirRoots 限制）。
      // 只有 extractedOwned=true（解压时该目录是新建的）才整目录删除；复用预先存在的目录（如 extractDir 指向已有文件夹）
      // 时绝不递归删除，避免误删用户原有文件。
      if (typeof t.extractedDir === 'string' && t.extractedDir) {
        const exReal = realResolve(t.extractedDir)
        const sharedByOther = [...state.tasks.values()].some((other) => other && other.id !== id
          && typeof other.extractedDir === 'string' && other.extractedDir
          && realResolve(other.extractedDir) === exReal)
        if (sharedByOther) {
          log('warn', `跳过删除解压目录（被其它任务共享，避免误删）：${t.extractedDir}`)
        } else if (t.extractedOwned === true) {
          targets.push(t.extractedDir)
        } else {
          log('warn', `跳过删除解压目录（非本次新建，避免误删已有文件）：${t.extractedDir}`)
        }
      }
    }
    const dirReal = realResolve(dir)
    for (const p of targets) {
      if (!withinRoots(p) || realResolve(p) === dirReal) {
        log('warn', `跳过删除：路径不在 allowedDirRoots 内或指向目录本身：${p}`)
        continue
      }
      await fsp.rm(p, { force: true, recursive: true }).catch((error) => log('warn', `删除文件失败：${p}：${error?.message ?? error}`))
    }
  }

  /** 下载并安装 Node.js 运行时到 <stateDir>/node（用内核下载 + 自动解压，支持 tar.xz/tar.gz/zip）。 */
  async function installNodeRuntime() {
    const existing = resolveNodeBinary()
    if (existing) {
      const ver = await nodeVersionOf(existing)
      return { ok: true, nodePath: existing, version: ver || null, text: `Node.js 已可用：${existing}${ver ? '（' + ver + '）' : ''}` }
    }
    const version = String(options.nodeVersion || 'v22.14.0').trim()
    const plat = process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'darwin' : 'linux'
    const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
    const ext = process.platform === 'win32' ? 'zip' : (process.platform === 'linux' ? 'tar.xz' : 'tar.gz')
    const stem = `node-${version}-${plat}-${arch}`
    const asset = `${stem}.${ext}`
    const dir = path.join(options.stateDir, 'node')
    const bases = [...new Set([
      String(options.nodeDownloadBase || 'https://nodejs.org/dist').replace(/\/+$/, ''),
      'https://npmmirror.com/mirrors/node',
    ])]
    await fsp.mkdir(dir, { recursive: true })
    const k = await getKernel()
    const errors = []
    for (const base of bases) {
      const url = `${base}/${version}/${asset}`
      let id = ''
      try {
        // 校验 SHA-256：先取同镜像的 SHASUMS256.txt，拿不到再取官方 nodejs.org 的
        let checksum = ''
        const sumBases = [base, 'https://nodejs.org/dist']
        for (const sb of sumBases) {
          try {
            const sumRes = await fetch(`${sb}/${version}/SHASUMS256.txt`, { signal: AbortSignal.timeout(15000) })
            if (sumRes.ok) {
              const text = await sumRes.text()
              const line = String(text).split(/\r?\n/).map((l) => l.trim()).find((l) => l.endsWith(`  ${asset}`) || l.endsWith(` ${asset}`) || l.endsWith(`*${asset}`))
              if (line) {
                const hex = line.split(/\s+/)[0].toLowerCase()
                if (/^[a-f0-9]{64}$/.test(hex)) { checksum = `sha256:${hex}`; break }
              }
            }
          } catch (error) {
            log('warn', `获取 Node.js SHASUMS256.txt 失败（${sb}）：${error?.message ?? error}`)
          }
        }
        if (!checksum) {
          // 默认 fail-closed：没有校验值不下载/执行 Node.js（除非显式允许）
          if (options.allowUnverifiedNode !== true) {
            throw new Error(`未找到 Node.js 发行包 ${asset} 的 SHA-256 校验值（SHASUMS256.txt），拒绝安装未校验的 Node.js（可设置 allowUnverifiedNode=true 显式放行）`)
          }
          log('warn', `未找到 Node.js 发行包 ${asset} 的 SHA-256 校验值，按显式配置跳过哈希校验`)
        }
        const addOptions = { dir, name: asset, resolver: 'none', autoExtract: true, extractDelete: true, connections: 4 }
        if (checksum) addOptions.checksum = checksum
        const res = await k.request({ op: 'add', urls: [url], options: addOptions }, 120000)
        if (res.ev !== 'added') throw new Error(res.message || '创建下载任务失败')
        id = Array.isArray(res.ids) && res.ids.length ? res.ids[0] : res.id
        state.hidden.add(id)
        await refresh()
        const result = await waitTask(id, 300000)
        if (result.timedOut) throw new Error('下载 Node.js 超时（300s）')
        if (result.task.status !== 'completed') throw new Error(result.task.error || `任务状态 ${result.task.status}`)
        const exe = process.platform === 'win32' ? 'node.exe' : 'node'
        const candidates = []
        const ex = result.task.extractedDir || path.join(dir, stem)
        candidates.push(process.platform === 'win32' ? path.join(ex, exe) : path.join(ex, 'bin', exe))
        candidates.push(path.join(dir, stem, exe))
        let bin = ''
        for (const c of candidates) {
          try {
            await fsp.access(c)
            bin = c
            break
          } catch { /* 继续找下一个候选 */ }
        }
        if (!bin) {
          // 兜底：扫描一级子目录
          const entries = await fsp.readdir(dir, { withFileTypes: true })
          for (const e of entries) {
            if (!e.isDirectory()) continue
            const c = process.platform === 'win32' ? path.join(dir, e.name, exe) : path.join(dir, e.name, 'bin', exe)
            try {
              await fsp.access(c)
              bin = c
              break
            } catch { /* 继续 */ }
          }
        }
        if (!bin) throw new Error('解压后未找到 node 可执行文件')
        await fsp.chmod(bin, 0o755).catch((error) => log('warn', `设置 node 可执行权限失败：${error?.message ?? error}`))
        state.nodePath = bin
        await fsp.writeFile(nodeStateFile, JSON.stringify({ path: bin, version, at: new Date().toISOString() }), 'utf8').catch((error) => log('warn', `写入 node.json 失败：${error?.message ?? error}`))
        await k.request({ op: 'remove', id }, 15000).catch(() => null)
        const ver = await nodeVersionOf(bin)
        return { ok: true, nodePath: bin, version: ver || version, text: `Node.js 已安装：${bin}${ver ? '（' + ver + '）' : ''}` }
      } catch (error) {
        errors.push(`${url}: ${error?.message ?? error}`)
        if (id) await k.request({ op: 'remove', id }, 15000).catch(() => null)
      }
    }
    throw new Error(`下载 Node.js 环境失败：${errors.join(' | ').slice(0, 600)}`)
  }

  /** 统一控制入口：工具和 HTTP 路由共用。 */
  async function runControl({ id, action, deleteFile = true, rate, name, version } = {}) {
    const needId = ['pause', 'resume', 'retry', 'cancel', 'remove', 'export'].includes(action)
    if (needId && !id) throw new Error(`${action} 需要 id`)
    const k = await getKernel()
    switch (action) {
      case 'pause': {
        const res = await k.request({ op: 'pause', id }, 15000)
        if (res.ev !== 'ok') throw new Error(res.message || '暂停失败')
        const t = await waitStatus(id, (x) => x.status === 'paused', 6000)
        return { ok: true, task: snapshot(t) }
      }
      case 'resume': {
        const res = await k.request({ op: 'resume', id }, 15000)
        if (res.ev !== 'ok') throw new Error(res.message || '恢复失败')
        state.hidden.delete(id)
        const t = await waitStatus(id, (x) => x.status === 'queued' || x.status === 'downloading' || TERMINAL.has(x.status), 3000)
        return { ok: true, task: snapshot(t) }
      }
      case 'retry': {
        const res = await k.request({ op: 'retry', id }, 15000)
        if (res.ev !== 'ok') throw new Error(res.message || '重试失败')
        state.hidden.delete(id)
        await refresh()
        return { ok: true, task: snapshot(state.tasks.get(id)) }
      }
      case 'cancel': {
        const res = await k.request({ op: 'cancel', id }, 15000)
        if (res.ev !== 'ok') throw new Error(res.message || '取消失败')
        const t = await waitStatus(id, (x) => TERMINAL.has(x.status), 8000)
        await removeFiles(id, deleteFile)
        return { ok: true, task: snapshot(t) }
      }
      case 'remove': {
        await refresh()
        const t = state.tasks.get(id)
        if (!t) throw new Error(`没有这个任务：${id}`)
        if (!TERMINAL.has(t.status)) {
          await k.request({ op: 'cancel', id }, 15000)
          await waitStatus(id, (x) => TERMINAL.has(x.status), 8000)
        }
        // 先校验目录白名单：校验失败就什么都不动（不能先删内核记录再报错，留下「记录没了、文件还在」的半完成状态）
        if (deleteFile && !withinRoots(t.dir || options.dir)) {
          throw new Error(`任务目录不在允许范围（allowedDirRoots）：${t.dir || options.dir}；不能删除其文件`)
        }
        // 让内核也彻底移除这条记录：进行中的先取消，后台自动做种（autoSeed）一并停止并关闭 torrent client。
        // 内核只删记录与运行态，不删磁盘文件；文件仍由下面按 deleteFile 处理。任务已不存在时忽略错误。
        const rm = await k.request({ op: 'remove', id }, 20000)
        if (rm.ev !== 'ok') log('warn', `内核移除任务 ${id} 失败（忽略）：${rm.message || rm.ev || '未知原因'}`)
        await refresh()
        await removeFiles(id, deleteFile, t)
        state.hidden.add(id)
        persistHidden()
        state.exported.delete(id)
        state.exportErrors.delete(id)
        state.exportIds.delete(id)
        return { ok: true, removed: true, id }
      }
      case 'export': {
        return { ok: true, task: await exportTask(id) }
      }
      case 'pauseAll': {
        let count = 0
        for (const t of await refresh()) {
          if (['downloading', 'queued'].includes(t.status)) {
            const res = await k.request({ op: 'pause', id: t.id }, 10000)
            if (res.ev === 'ok') count++
          }
        }
        await new Promise((r) => setTimeout(r, 200))
        const tasks = visibleSnapshotsSorted(30)
        return { ok: true, count, tasks, summary: summaryOf(tasks) }
      }
      case 'resumeAll': {
        let count = 0
        for (const t of await refresh()) {
          if (['paused', 'failed'].includes(t.status)) {
            const res = await k.request({ op: 'resume', id: t.id }, 10000)
            if (res.ev === 'ok') { state.hidden.delete(t.id); count++ }
          }
        }
        await new Promise((r) => setTimeout(r, 200))
        const tasks = visibleSnapshotsSorted(30)
        return { ok: true, count, tasks, summary: summaryOf(tasks) }
      }
      case 'clear': {
        let cleared = 0
        for (const t of await refresh()) {
          if (TERMINAL.has(t.status) && !state.hidden.has(t.id)) {
            // 同步让内核移除记录：否则后台自动做种的 BT 任务会变成「界面已清理、后台仍在做种」的隐形泄漏
            const rm = await k.request({ op: 'remove', id: t.id }, 20000)
            if (rm.ev !== 'ok') log('warn', `内核移除任务 ${t.id} 失败（忽略）：${rm.message || rm.ev || '未知原因'}`)
            state.hidden.add(t.id)
            cleared++
          }
        }
        if (cleared > 0) persistHidden()
        await refresh()
        const tasks = visibleSnapshotsSorted(30)
        return { ok: true, cleared, tasks, summary: summaryOf(tasks) }
      }
      case 'node-status': {
        const bin = resolveNodeBinary()
        const version = bin ? await nodeVersionOf(bin) : ''
        return {
          ok: true,
          available: Boolean(bin),
          nodePath: bin || null,
          version: version || null,
          text: bin ? `Node.js 可用：${bin}${version ? '（' + version + '）' : ''}` : '未检测到 Node.js（JS 解析默认使用内核内置 goja 沙箱；需要 Node API 时可调用 install-node 下载）',
        }
      }
      case 'helper-status': {
        const payload = await helperStatusAction()
        return { ...payload, text: payload.text || '完成' }
      }
      case 'install-helper': {
        const hname = String(name ?? '').trim()
        if (!hname) throw new Error('install-helper 需要 name（yt-dlp）')
        const payload = await installHelper(hname, version ? String(version).trim() : undefined)
        return { ...payload, text: payload.text || (payload.ok ? '完成' : '失败') }
      }
      case 'install-node': {
        return await installNodeRuntime()
      }
      case 'limit': {
        const value = Math.max(0, Math.trunc(Number(rate) || 0))
        const res = await k.request({ op: 'limit', rate: value }, 8000)
        if (res.ev !== 'ok') throw new Error(res.message || '设置全局限速失败')
        state.globalRate = value
        return { ok: true, rate: value }
      }
      default:
        throw new Error(`不认识的动作：${action}（可用 pause/resume/retry/cancel/remove/export/pauseAll/resumeAll/clear/limit/node-status/install-node）`)
    }
  }

  // ---------------- 启动内核 / 收尾 ----------------
  // 兜底：即使宿主没有走插件 dispose 直接 process.exit，也要把内核子进程一并结束，
  // 否则残留子进程会让旧 Web / 容器无法确认退出。
  const onProcessExit = () => {
    try {
      kernel?.kill?.('SIGKILL')
    } catch (error) {
      console.warn(`[chunk-download] 退出时结束内核失败：${error?.message ?? error}`)
    }
  }
  process.once('exit', onProcessExit)
  ctx.effect?.(() => () => {
    disposed = true
    try {
      kernelAbort.abort()
    } catch (error) {
      console.warn(`[chunk-download] 中止内核初始化失败：${error?.message ?? error}`)
    }
    try {
      process.removeListener('exit', onProcessExit)
    } catch (error) {
      console.warn(`[chunk-download] 移除 exit 监听失败：${error?.message ?? error}`)
    }
    for (const timer of terminalTimers.values()) clearTimeout(timer)
    terminalTimers.clear()
    const k = kernel
    kernel = null
    // 等待内核子进程退出（带 SIGKILL 兜底），避免旧 Web 进程因残留子进程而无法退出。
    return k?.stop?.()
  })
  // 不在 apply 阶段主动启动内核：首次工具调用 / UI 轮询（refresh）时才懒启动，
  // 避免插件加载时 exec 36MB 内核拖慢其他插件启动。

  // 有 systemPrompt 服务就注入一段"下载优先用本插件"的说明
  if (options.promptSection) {
    ctx.inject?.(['systemPrompt'], (inner) => {
      try {
        inner.effect(() =>
          inner.systemPrompt.section({ name: 'chunk-download:prefer', order: 60, text: PROMPT_TEXT }),
        )
      } catch (error) {
        log('warn', `注入系统提示词失败：${error?.message ?? error}`)
      }
    })
  }

  /** 浏览器同源校验：Host 必须是本机回环地址；带 Origin 时必须是同源；可选 token。 */
  let extraTrustedHost = ''
  function isLoopbackHostname(hostname) {
    if (hostname === 'localhost' || hostname === '::1') return true
    if (/^127(\.\d{1,3}){3}$/.test(hostname)) return true
    if (/^::ffff:127(\.\d{1,3}){3}$/.test(hostname)) return true
    return false
  }
  function isLoopbackAddr(addr) {
    if (!addr) return false
    const a = String(addr).replace(/^\[|\]$/g, '').toLowerCase()
    if (a === '::1' || a === '::ffff:127.0.0.1') return true
    return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(a)
  }
  function isTrustedRequest(req) {
    if (!options.webAuth) return true
    const headers = req?.headers || {}
    // 防 Host 伪造：有 socket 信息时，非回环来源必须带 webToken
    const remote = req?.socket?.remoteAddress
    const tokenOk0 = Boolean(options.webToken) && String(headers['x-chunk-download-token'] || headers['X-Chunk-Download-Token'] || '') === options.webToken
    if (remote && !isLoopbackAddr(remote) && !tokenOk0) return false
    const host = String(headers.host || headers.Host || '').trim()
    if (!host) return false
    const hostname = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase()
    if (!isLoopbackHostname(hostname) && host !== extraTrustedHost) return false
    if (String(headers['sec-fetch-site'] || headers['Sec-Fetch-Site'] || '').toLowerCase() === 'cross-site') return false
    const method = String(req?.method || 'GET').toUpperCase()
    const origin = headers.origin || headers.Origin
    let originOk = false
    if (origin) {
      try { originOk = new URL(String(origin)).host === host } catch { originOk = false }
      if (!originOk) return false
    }
    const tokenOk = Boolean(options.webToken) && String(headers['x-chunk-download-token'] || headers['X-Chunk-Download-Token'] || '') === options.webToken
    if (options.webToken && !tokenOk) return false
    // 功能优先：POST 不再强制要求 Origin（curl / 本地脚本可直接调用）；
    // 浏览器跨站请求仍被 Origin 同源校验与 Sec-Fetch-Site 拦截。
    return true
  }

  // 浏览器半身轮询用的只读/控制接口
  ctx.inject?.(['webServer'], (inner) => {
    try {
      try {
        const origin = typeof inner.webServer.getOrigin === 'function' ? inner.webServer.getOrigin() : ''
        if (origin) extraTrustedHost = new URL(origin).host
      } catch (error) {
        log('warn', `读取 web 服务 origin 失败（仅用 Host 回环校验）：${error?.message ?? error}`)
      }
      inner.effect(() => inner.webServer.register({
        kind: 'exact',
        path: '/chunk-download/tasks',
        handler: async (req, res) => {
          if (!isTrustedRequest(req)) {
            sendJson(res, 403, { ok: false, error: 'forbidden' })
            return
          }
          try {
            // 轮询绝不拉起内核：未启动时返回上次落盘的任务快照，插件启动不再被 UI 轮询拖慢
            await refresh({ startKernel: false })
            const all = visibleSnapshotsSorted(0)
            const tasks = all.slice(0, 30)
            sendJson(res, 200, { ok: true, tasks, summary: summaryOf(all), serverTime: Date.now(), ...(state.listError ? { listError: state.listError } : {}) })
          } catch (error) {
            sendJson(res, 500, { ok: false, error: error?.message ?? String(error), tasks: [], summary: summaryOf([]) })
          }
        },
      }))
      inner.effect(() => inner.webServer.register({
        kind: 'exact',
        path: '/chunk-download/control',
        handler: async (req, res) => {
          if (!isTrustedRequest(req)) {
            sendJson(res, 403, { ok: false, error: 'forbidden' })
            return
          }
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: '只接受 POST' })
            return
          }
          try {
            const body = JSON.parse((await readBody(req)) || '{}')
            const payload = await runControl({
              id: body.id ? String(body.id) : undefined,
              action: String(body.action ?? ''),
              deleteFile: body.deleteFile !== false,
              rate: body.rate,
              name: body.name ? String(body.name).trim() : undefined,
              version: body.version ? String(body.version).trim() : undefined,
            })
            sendJson(res, 200, { ok: true, ...payload })
          } catch (error) {
            sendJson(res, 400, { ok: false, error: error?.message ?? String(error) })
          }
        },
      }))
      // 客户端自检日志：没有控制台时，用它确认客户端确实加载并注册了槽位
      inner.effect(() => inner.webServer.register({
        kind: 'exact',
        path: '/chunk-download/ui-log',
        handler: async (req, res) => {
          if (!isTrustedRequest(req)) {
            sendJson(res, 403, { ok: false, error: 'forbidden' })
            return
          }
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: '只接受 POST' })
            return
          }
          try {
            const body = await readBody(req, 32 * 1024)
            const file = path.join(options.stateDir, 'ui.log')
            await fsp.mkdir(options.stateDir, { recursive: true })
            try {
              const st = await fsp.stat(file)
              if (st.size > 256 * 1024) {
                await fsp.rename(file, `${file}.1`).catch((error) => log('warn', `轮转 ui.log 失败：${error?.message ?? error}`))
              }
            } catch (error) {
              // 首次写日志时文件还不存在，属正常
              if (error?.code !== 'ENOENT') log('warn', `检查 ui.log 失败：${error?.message ?? error}`)
            }
            // 防日志注入：去掉换行，单行化
            const safeBody = String(body).replace(/[\r\n]+/g, ' ').slice(0, 4000)
            await fsp.appendFile(file, `${new Date().toISOString()} ${safeBody}\n`)
          } catch (error) {
            log('warn', `写 ui.log 失败：${error?.message ?? error}`)
          }
          sendJson(res, 200, { ok: true })
        },
      }))
      log('info', '进度接口已注册：/chunk-download/tasks')
    } catch (error) {
      log('warn', `注册进度接口失败：${error?.message ?? error}`)
    }
  })

  // ---------------- 工具 ----------------
  const downloadProps = {
    url: { type: 'string', description: '下载地址（http/https/ftp/ftps/sftp/.meta4/.m3u8/.mpd/.torrent/magnet/ed2k）' },
    urls: { type: 'array', items: { type: 'string' }, description: '批量下载：多条地址一次建任务（最多 50 条），与 url 二选一' },
    dir: { type: 'string', description: '保存目录（绝对路径，可省略，默认 ~/Downloads）' },
    filename: { type: 'string', description: '文件名（可省略：默认由内核探测/URL 推断）' },
    headers: { type: 'object', additionalProperties: true, description: '额外请求头对象，如 {"referer":"https://...","cookie":"..."}（部分网盘直链必须带，否则 403）' },
    connections: { type: 'integer', description: '并发连接数 1~64，默认 16；CDN 限 IP 连接数时调低' },
    minSegmentSize: { type: 'integer', description: '最小分片大小（字节，默认 512KiB；小文件会切成更多段以用满连接数）' },
    speedLimit: { type: 'integer', description: '本任务限速（字节/秒），0/省略为不限速' },
    sha256: { type: 'string', description: '下载完成后校验 SHA-256（不匹配则任务标记失败）' },
    checksum: { type: 'string', description: '更通用的校验：裸 hex / algo:hex / SRI（md5/sha1/sha256/sha512）' },
    mirrors: { type: 'array', items: { type: 'string' }, description: '多源镜像 URL 列表（探测后按延迟排序，故障自动切换）' },
    stripeMirrors: { type: 'boolean', description: '多源镜像条带化：Range 分片轮流分给多个镜像源并行下载（默认 false=主源优先、失败才换镜像）；要求各源 ETag 一致，不一致的镜像会被剔除' },
    subtitles: { type: 'string', description: 'HLS/DASH 字幕：空=不下载；all=全部字幕轨；或逗号分隔语言码（如 zh,en）；保存为 <name>.<lang>.vtt' },
    audioLang: { type: 'string', description: 'DASH 音轨语言（空=最高码率；如 zh/en）' },
    tlsCAFile: { type: 'string', description: '自定义 CA 证书 PEM 文件（替代系统根证书）' },
    tlsClientCert: { type: 'string', description: '客户端证书 PEM（mTLS；需同时给 tlsClientKey）' },
    tlsClientKey: { type: 'string', description: '客户端私钥 PEM' },
    tlsInsecureSkipVerify: { type: 'boolean', description: '显式跳过 TLS 证书校验（危险，仅测试/受控环境；默认 false）' },
    netrc: { type: 'boolean', description: '使用 ~/.netrc（或 $NETRC）里的 host 凭据做 Basic Auth（请求未自带 Authorization 时）' },
    netrcFile: { type: 'string', description: '自定义 netrc 文件路径' },
    digestAuth: { type: 'boolean', description: '收到 401 + WWW-Authenticate: Digest 时自动计算 Digest Authorization 重试（凭据来自 URL userinfo 或 netrc；不支持 NTLM）' },
    ntlmAuth: { type: 'boolean', description: '服务器要求 NTLM/Negotiate 时自动完成 NTLMv2 握手（凭据来自 URL userinfo 或 netrc；仅 NTLMv2）' },
    startAt: { type: 'integer', description: '定时开始时间（Unix 毫秒；省略=立即；到点前任务保持 queued）' },
    autoMirror: { type: 'boolean', description: '按内核配置的镜像前缀自动生成镜像' },
    proxy: { type: 'string', description: '代理 URL（http/https/socks5/socks5h）' },
    autoProxy: { type: 'boolean', description: '境外走代理、境内直连（配合 proxy）' },
    userAgent: { type: 'string', description: '自定义 User-Agent' },
    priority: { type: 'integer', description: '优先级（大优先）' },
    verifyResume: { type: 'boolean', description: '续传时按段 SHA-256 校验' },
    retries: { type: 'integer', description: '重试次数（默认 4）' },
    timeoutMs: { type: 'integer', description: '单任务超时（毫秒，0 不限）' },
    cleanupOnFailure: { type: 'boolean', description: '失败时删除 .part（默认保留以便续传）' },
    btFiles: { type: 'array', items: { type: 'integer' }, description: 'BT 只下这些文件下标（默认全部）' },
    btSeed: { type: 'boolean', description: 'BT 下完做种' },
    btUpload: { type: 'boolean', description: 'BT 下载期间允许上传（互惠；默认 false）' },
    btSeedTimeMs: { type: 'integer', description: '做种时长 ms' },
    btSeedRatio: { type: 'number', description: '做种分享率' },
    ed2kServers: { type: 'array', items: { type: 'string' }, description: 'ED2K 服务器列表（默认用 server.met + KAD）' },
    maxBandwidth: { type: 'integer', description: 'HLS/DASH 画质上限（bps，0=最高）' },
    httpMode: { type: 'string', enum: ['auto', 'h1', 'h2', 'h3'], description: 'HTTP 协议：auto（默认自动测速选 H1/H2）/ h1 / h2 / h3（优先 HTTP/3/QUIC，仅 HTTPS、未配代理时启用，失败自动回退 h1/h2；弱网场景用）' },
    cookies: { type: 'string', description: 'Netscape/curl 格式 Cookie 文件路径（任务开始时读入私有 cookie jar；跨 host 重定向遵循 cookie 域规则）' },
    saveCookies: { type: 'string', description: '任务结束时把本次见到的 Cookie 写回该文件（0600，Netscape 格式；空=不保存）' },
    h3Connections: { type: 'integer', description: 'HTTP/3 每 host 并行 QUIC 连接数：0/省略=自动 min(4, connections)；1=单连接（关闭多连接）；2..16=显式。多连接可隔离丢包/聚合 cwnd，代价是握手与服务端连接数' },
    h3CongestionControl: { type: 'string', enum: ['newreno', 'prague'], description: 'HTTP/3 拥塞控制（默认关闭=NewReno；prague 实验性、需 ECN；quic-go 无 BBR）。注意下载方向主要受服务端拥塞控制影响' },
    h3MaxStreamWindow: { type: 'integer', description: 'HTTP/3 最大 stream 接收窗口（字节；省略/0=quic-go 默认 6MiB）。高 BDP 链路可调大；默认关闭这项调优' },
    h3MaxConnWindow: { type: 'integer', description: 'HTTP/3 最大连接接收窗口（字节；省略/0=quic-go 默认 15MiB）。高 BDP 链路可调大；默认关闭这项调优' },
    sshHostKey: { type: 'string', description: 'SFTP 主机公钥（authorized_keys 行或 SHA256 指纹；不填则用 known_hosts 校验）' },
    sshKnownHosts: { type: 'string', description: 'SFTP known_hosts 路径（默认 ~/.ssh/known_hosts）' },
    sshInsecureIgnoreHostKey: { type: 'boolean', description: '不推荐：显式关闭 SFTP 主机密钥校验（仅测试/受控环境）' },
    blockPrivateNetwork: { type: 'boolean', description: '启用 SSRF 防护：阻止访问内网/回环/链路本地/云元数据（默认 false：默认允许）' },
    allowPrivateNetwork: { type: 'boolean', description: '启用 SSRF 防护时显式允许访问内网/回环/链路本地地址（默认 false；未启用防护时无需设置）' },
    allowHTML: { type: 'boolean', description: '允许下载返回 HTML 的页面（默认 false：分享页/错误页 HTML 会被拒绝；URL 以 .html/.htm 结尾视为明确要网页）' },
    resolver: { type: 'string', enum: ['auto', 'ytdlp', 'js', 'command', 'none'], description: '解析器：auto（默认，仅视频页/播放列表/网盘链接自动调 yt-dlp）/ ytdlp / js（node 脚本）/ command（自定义可执行文件）/ none' },
    resolverPath: { type: 'string', description: 'yt-dlp 可执行文件路径（默认从 PATH 找）' },
    resolverScript: { type: 'string', description: 'JS 解析脚本路径（node 执行，stdout 输出 JSON：{"url":...} 或 {"entries":[...]} 或数组）' },
    resolverCommand: { type: 'string', description: '自定义解析命令（可执行文件路径，URL 作为最后一个参数传入，stdout 输出 JSON）' },
    resolverArgs: { type: 'array', items: { type: 'string' }, description: '传给解析器的额外参数' },
    jsRuntime: { type: 'string', enum: ['auto', 'goja', 'node'], description: 'JS 解析运行环境：默认 goja（严格内置沙箱，不需要 Node.js，脚本无法自行回退 node）；node（外部 Node.js）；auto（goja 优先，脚本用到 Node API 时回退 node，需显式指定或已安装 node）' },
    nodePath: { type: 'string', description: '外部 node 可执行文件路径（默认从配置/已下载环境/PATH 找）' },
    playlist: { type: 'boolean', description: '强制按播放列表解析（yt-dlp --yes-playlist）' },
    netdisk: { type: 'boolean', description: '按网盘分享链接解析（配合 resolver）' },
    recursive: { type: 'boolean', description: '递归下载：展开 HTTP 页面链接 / FTP 目录树' },
    maxDepth: { type: 'integer', description: '递归深度（默认 2，上限 5）' },
    maxFiles: { type: 'integer', description: '递归/目录树最多文件数（默认 200，上限 1000）' },
    includePattern: { type: 'array', items: { type: 'string' }, description: '只下载匹配的文件通配（如 ["*.mp4","*.mkv"]）' },
    excludePattern: { type: 'array', items: { type: 'string' }, description: '排除匹配的文件通配' },
    ftpsInsecure: { type: 'boolean', description: 'FTPS/FTPES 跳过证书校验（自签证书，不推荐）' },
    trackers: { type: 'array', items: { type: 'string' }, description: '自定义 BT tracker URL 列表（udp:// / http:// / https:// / wss://）' },
    trackerSubscriptions: { type: 'array', items: { type: 'string' }, description: 'tracker 订阅地址（纯文本/JSON/bencode 列表，自动拉取并合并）' },
    autoSeed: { type: 'boolean', description: '下载完成后转后台自动做种（任务本身正常完成，不阻塞）；与 btSeed 同时传时以 autoSeed 为准。移除/清理任务会停止后台做种' },
    seedOnly: { type: 'boolean', description: '不下载，直接对 dir 中已有文件做种' },
    seedName: { type: 'string', description: 'seedOnly / 做种时显式指定的种子（文件或目录）名，优先于 torrent 自带名' },
    autoExtract: { type: 'boolean', description: '下载完成后自动解压 zip/7z/rar/tar(.gz/.bz2/.xz)/tgz' },
    extractDir: { type: 'string', description: '解压到子目录（相对目录名，默认与压缩包同名）' },
    extractDelete: { type: 'boolean', description: '解压成功后删除原压缩包' },
    category: { type: 'string', description: '下载到分类子目录（可多级相对目录，如 Videos 或 Videos/4K；BT/ED2K 暂不生效）' },
    autoClassify: { type: 'boolean', description: '按扩展名自动分类（Images/Videos/Music/Archives/Documents/Software/Other）' },
    postScript: { type: 'string', description: '下载后脚本（.sh/.py/可执行文件；文件路径作为 argv[1]，环境变量 TTS_FILE 等，不经 shell）' },
    webhooks: { type: 'array', items: { type: 'string' }, description: '完成后 POST JSON 通知的 URL（http/https）' },
    githubMirror: { type: 'string', description: 'GitHub 下载镜像前缀（如 https://gh-proxy.com/）' },
    githubMirrorAuto: { type: 'boolean', description: 'GitHub 链接自动附带内置镜像候选' },
    muxMode: { type: 'string', enum: ['auto', 'purego', 'ffmpeg', 'none'], description: 'DASH 音视频合并：auto（默认 Rust 流式 mux 优先，回退纯 Go，再回退 ffmpeg）/ purego / ffmpeg / none' },
    export: { type: 'boolean', description: 'true = 完成后自动送进手机 Download/DeepSeekHarness' },
    waitMs: { type: 'integer', description: '>0 时阻塞等待任务结束（毫秒，建议 ≤120000），默认 0 立即返回' },
  }

  ctx.tools.register({
    name: 'chunk_download',
    description: [
      '用 Go 下载内核把文件下到本地（多连接分片、断点续传、多源镜像、限速、校验、超时重试）。',
      '支持：http(s)（含 HTTP/2 自动择优，可选 HTTP/3/QUIC）、FTP/FTPS、SFTP、Metalink(.meta4)、HLS（含直播）、DASH（含 A/V 合并）、BitTorrent(.torrent/magnet)、ED2K。',
      '下载大文件（安装包 / 模型 / 视频 / 网盘直链，>5MB）时优先用本工具，比 curl 单连接快数倍；不要用 bash 里的 curl 硬下大文件。',
      '支持一次下多个（urls，最多 50）与校验；立即返回任务信息，需要等它下完就传 waitMs。',
      '同名文件已存在时自动改名（name (1).ext），不会覆盖。',
    ].join('\n'),
    parameters: { type: 'object', properties: downloadProps, additionalProperties: false },
    output: OUTPUT,
    async execute(args = {}) {
      const urls = []
      if (Array.isArray(args.urls)) urls.push(...args.urls.map((u) => String(u ?? '').trim()).filter(Boolean))
      if (urls.length === 0 && args.url) urls.push(String(args.url).trim())
      if (urls.length === 0) throw new Error('需要 url 或 urls（至少一条下载地址）')
      if (urls.length > 50) throw new Error(`一次最多 50 条，收到 ${urls.length} 条`)

      const nodeGate = jsNodeGate(args)
      if (nodeGate) return { ok: false, needNode: true, text: nodeGate }
      const added = await addTasks({ ...args, url: undefined, urls: urls.length === 1 ? undefined : urls, ...(urls.length === 1 ? { url: urls[0] } : {}) })
      const ids = added.ids
      const tasks = ids.map((id) => state.tasks.get(id)).filter(Boolean)
      // 部分地址失败（批量 / 解析展开 / 预算耗尽）要如实告诉调用方，不能只报成功数
      const failNote = added.failed.length
        ? `\n\n⚠ 有 ${added.failed.length} 条地址未能创建任务：\n${added.failed.slice(0, 10).map((u, i) => `  ${i + 1}. ${u} — ${(added.errors[i] || '未知原因').slice(0, 160)}`).join('\n')}${added.failed.length > 10 ? `\n  … 还有 ${added.failed.length - 10} 条` : ''}`
        : ''

      // 单个 URL 解析出多个任务（播放列表 / 网盘 / 递归）时不能按「单任务」处理：
      // 只等/只报第一个任务会漏掉其余任务（waitMs 也只等了一个）。
      if (urls.length === 1 && ids.length === 1) {
        const id = ids[0]
        const waitMs = Number(args.waitMs) || 0
        if (waitMs > 0) {
          const result = await waitTask(id, waitMs)
          return {
            ok: result.task.status === 'completed' && result.task.verification?.ok !== false,
            timedOut: result.timedOut,
            task: result.task,
            ...(added.failed.length ? { failed: added.failed, errors: added.errors } : {}),
            text: `${result.timedOut ? '等待超时，任务仍在后台继续。\n' : ''}${formatTaskBlock(result.task)}${failNote}`,
          }
        }
        if (!tasks[0]) throw new Error(`任务创建后丢失${failNote}`)
        return {
          ok: true,
          task: snapshot(tasks[0]),
          ...(added.failed.length ? { failed: added.failed, errors: added.errors } : {}),
          text: `${formatTaskBlock(snapshot(tasks[0]))}\n\n进度可在桌面侧边栏 / 会话标题栏看到，也可用 chunk_download_status 查询。${failNote}`,
        }
      }
      if (urls.length === 1 && Number(args.waitMs) > 0) {
        // 解析/递归展开成多个任务：waitMs 无法同时等所有任务，明确提示并立即返回
        log('warn', `单个 URL 展开了 ${ids.length} 个任务，waitMs 仅对单任务生效，已立即返回`)
      }

      const lines = [`已提交 ${ids.length} 个下载任务（请求 ${urls.length} 条地址${added.failed.length ? `，失败 ${added.failed.length} 条` : ''}）：`]
      const results = []
      ids.forEach((id, index) => {
        const t = state.tasks.get(id)
        const snap = t ? snapshot(t) : null
        results.push(snap)
        lines.push(snap ? `  ${index + 1}. ✔ ${snap.filename}  →  ${snap.path}` : `  ${index + 1}. ✔ ${id}`)
      })
      return { ok: true, ids, tasks: results, ...(added.failed.length ? { failed: added.failed, errors: added.errors } : {}), text: lines.join('\n') + failNote }
    },
    presentCall(args) {
      const label = Array.isArray(args?.urls) && args.urls.length > 0 ? `${args.urls.length} 个链接` : (args?.url ?? '')
      return { card: 'generic', title: `分片下载 ${label}`, kind: 'fetch' }
    },
  })

  ctx.tools.register({
    name: 'chunk_download_status',
    description: '查看下载任务的进度 / 速度 / 剩余时间 / 队列；给 id 看单个详情，不给则看全部任务汇总。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '任务 id（如 dl_xxx），省略则列出全部任务' },
        limit: { type: 'integer', description: '列表最多显示多少条，默认 20' },
      },
      additionalProperties: false,
    },
    output: OUTPUT,
    async execute(args = {}) {
      if (args.id) {
        await refresh()
        const t = state.tasks.get(String(args.id))
        if (!t) throw new Error(`没有这个任务：${args.id}`)
        const snap = snapshot(t)
        let bt = null
        if (snap.protocol === 'torrent' || snap.protocol === 'magnet') {
          try {
            const stats = await fetchBTStats(String(args.id), false)
            bt = stats[0] || null
          } catch (error) {
            log('warn', `查询 BT 统计失败（仅显示任务信息）：${error?.message ?? error}`)
          }
        }
        const text = bt ? `${formatTaskBlock(snap)}\n\n${formatBTStats(bt)}` : formatTaskBlock(snap)
        return { ok: true, task: snap, ...(bt ? { bt } : {}), text }
      }
      const limit = Number(args.limit) > 0 ? Math.min(200, Math.trunc(Number(args.limit))) : 20
      await refresh()
      const all = visibleSnapshotsSorted(0)
      const tasks = all.slice(0, limit)
      const summary = summaryOf(all)
      return { ok: true, tasks, summary, ...(state.listError ? { listError: state.listError, text: `${formatTaskList(tasks, { summary })}\n（注意：${state.listError}）` } : { text: formatTaskList(tasks, { summary }) }) }
    },
  })

  ctx.tools.register({
    name: 'chunk_download_control',
    description: [
      '控制下载任务：',
      'pause 暂停 / resume 恢复 / cancel 取消（默认删 .part）/ retry 重试失败或取消的任务 / remove 删除任务记录（默认连文件一起删）/ export 送进手机；',
      'pauseAll 全部暂停 / resumeAll 全部恢复 / clear 清理已结束记录（不删文件）/ limit 设置全局限速（rate 字节/秒，0 不限）；',
      'node-status 查看 Node.js 环境是否可用 / install-node 下载安装 Node.js 运行时（JS resolver 需要 Node API 时用，约 30MB）。',
      'helper-status 查看 yt-dlp / gallery-dl / ffmpeg 是否可用 / install-helper 下载安装 yt-dlp（GitHub Release，SHA-256 校验，装到 <stateDir>/helpers/；gallery-dl 仅 PyPI 包不自动安装）。',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '任务 id（pauseAll/resumeAll/clear/limit 时可省略）' },
        action: {
          type: 'string',
          enum: ['pause', 'resume', 'retry', 'cancel', 'remove', 'export', 'pauseAll', 'resumeAll', 'clear', 'limit', 'node-status', 'install-node', 'helper-status', 'install-helper'],
          description: '要执行的动作',
        },
        deleteFile: { type: 'boolean', description: 'cancel 时删 .part；remove 时连文件一起删（默认 true）' },
        rate: { type: 'integer', description: 'limit 时：全局限速 字节/秒（0 不限）' },
        name: { type: 'string', enum: ['yt-dlp'], description: 'install-helper 时：要安装的 helper（gallery-dl 仅 PyPI 包，不自动安装）' },
        version: { type: 'string', description: 'install-helper 时：目标版本（tag，如 2026.12.28 / v1.30.5）；省略=已装则复用、未装用默认版本' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: OUTPUT,
    async execute(args = {}) {
      const action = String(args.action ?? '')
      const payload = await runControl({
        id: args.id ? String(args.id) : undefined,
        action,
        deleteFile: args.deleteFile !== false,
        rate: args.rate,
        name: args.name ? String(args.name).trim() : undefined,
        version: args.version ? String(args.version).trim() : undefined,
      })
      if (Array.isArray(payload.tasks)) {
        return { ...payload, text: formatTaskList(payload.tasks, { summary: payload.summary }) }
      }
      if (action === 'remove') return { ...payload, text: `已删除任务记录 ${args.id}${args.deleteFile !== false ? '（含文件）' : ''}` }
      if (action === 'node-status' || action === 'install-node' || action === 'helper-status' || action === 'install-helper') return { ...payload, text: payload.text || (payload.ok ? '完成' : '失败') }
      if (action === 'limit') return { ...payload, text: payload.rate > 0 ? `全局限速已设为 ${formatSpeed(payload.rate)}` : '已取消全局限速' }
      if (payload.task) return { ...payload, text: formatTaskBlock(payload.task) }
      return { ...payload, text: `已完成操作：${action}` }
    },
  })

  ctx.tools.register({
    name: 'chunk_download_wait',
    description: '阻塞等待某个下载任务进入终态（完成/失败/取消），或超时返回；用于"下完再继续"的流程。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '任务 id' },
        timeoutMs: { type: 'integer', description: '最长等待毫秒数，默认 60000，上限 600000' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    output: OUTPUT,
    async execute(args = {}) {
      const timeout = Math.min(600000, Math.max(1000, Number(args.timeoutMs) || 60000))
      const result = await waitTask(String(args.id ?? ''), timeout)
      const head = result.timedOut ? `等待超时（${timeout}ms），任务仍在后台。` : '任务已结束。'
      return {
        ok: result.task.status === 'completed' && result.task.verification?.ok !== false,
        timedOut: result.timedOut,
        task: result.task,
        text: `${head}\n${formatTaskBlock(result.task)}`,
      }
    },
  })

  /** 查询 BT 任务统计（tracker/peer/分片）。 */
  async function fetchBTStats(id, detail = false) {
    const k = await getKernel()
    const res = await k.request({ op: 'btstats', ...(id ? { id } : {}), detail: detail === true }, 15000)
    if (res.ev !== 'btstats') throw new Error(res.message || '查询 BT 统计失败')
    return Array.isArray(res.stats) ? res.stats : []
  }

  function formatBTStats(info) {
    if (!info) return '（暂无 BT 统计）'
    const lines = []
    const pct = info.pieceCount > 0 ? `${info.completedPieces}/${info.pieceCount}` : '0/0'
    lines.push(`BT 统计 ${info.id || ''}`)
    lines.push(`  peer: 已知 ${info.peerCount ?? 0} / 已连接 ${info.connectedPeers ?? 0}（上传 ${info.uploadingPeers ?? 0}，下载 ${info.downloadingPeers ?? 0}）`)
    lines.push(`  分片: 完成 ${pct}，部分 ${info.partialPieces ?? 0}${info.pieceStates ? `，状态 ${info.pieceStates.slice(0, 64)}${info.pieceStates.length > 64 ? '…' : ''}` : ''}`)
    lines.push(`  流量: 下载 ${formatBytesLocal(info.downloaded ?? 0)} / 上传 ${formatBytesLocal(info.uploaded ?? 0)}（分享率 ${Number(info.ratio || 0).toFixed(2)}）${info.seeding ? ' · 做种中' : ''}`)
    if (Array.isArray(info.trackers) && info.trackers.length) lines.push(`  tracker: ${info.trackers.slice(0, 6).join(', ')}${info.trackers.length > 6 ? ` 等 ${info.trackers.length} 个` : ''}`)
    if (Array.isArray(info.peersDetail) && info.peersDetail.length) {
      lines.push(`  peer 明细（${info.peersDetail.length}）：`)
      for (const p of info.peersDetail.slice(0, 12)) {
        lines.push(`    - ${p.addr || '?'}${p.client ? ` [${p.client}]` : ''} ↓${formatBytesLocal(p.downloaded ?? 0)} ↑${formatBytesLocal(p.uploaded ?? 0)}${p.connected === false ? '（未连接）' : ''}`)
      }
    }
    return lines.join('\n')
  }

  function formatBytesLocal(n) {
    const v = Number(n) || 0
    if (v < 1024) return `${v} B`
    const units = ['KB', 'MB', 'GB', 'TB']
    let val = v / 1024
    let i = 0
    while (val >= 1024 && i < units.length - 1) { val /= 1024; i += 1 }
    return `${val.toFixed(1)} ${units[i]}`
  }

  ctx.tools.register({
    name: 'chunk_download_resolve',
    description: [
      '只解析链接、不下载：把视频页面 / 播放列表 / 网盘分享 / FTP 目录树 / 递归网页解析成可直接下载的直链列表。',
      'resolver=auto（默认）时只对视频页/播放列表/网盘链接自动调 yt-dlp；也可指定 js（node 脚本）或 command（自定义命令）。',
      'recursive=true 时按 FTP 目录树 / 同 host 网页递归展开，条目带 relDir（建议落到的子目录）。',
      '解析出的条目可直接把 url 传给 chunk_download 下载（或给 chunk_download 传同样的 resolver 参数一步完成）；',
      '返回结果里 Cookie / Authorization 等敏感请求头值已脱敏（下载时内核会重新解析并带上真实请求头）。',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '要解析的链接（视频页 / 播放列表 / 网盘分享 / FTP 目录 / 网页）' },
        resolver: { type: 'string', enum: ['auto', 'ytdlp', 'js', 'command', 'none'], description: '解析器模式' },
        resolverPath: { type: 'string', description: 'yt-dlp 路径' },
        resolverScript: { type: 'string', description: 'JS 脚本路径（node）' },
        resolverCommand: { type: 'string', description: '自定义解析命令' },
        jsRuntime: { type: 'string', enum: ['auto', 'goja', 'node'], description: 'JS 解析运行环境：默认 goja 沙箱；node / auto（auto 允许回退 node，需显式指定或已安装 node）' },
        nodePath: { type: 'string', description: '外部 node 可执行文件路径' },
        playlist: { type: 'boolean', description: '按播放列表解析' },
        netdisk: { type: 'boolean', description: '按网盘链接解析' },
        recursive: { type: 'boolean', description: '递归展开网页链接 / FTP 目录树' },
        maxDepth: { type: 'integer', description: '递归深度（默认 2，上限 5）' },
        maxFiles: { type: 'integer', description: '最多文件数（默认 200，上限 1000）' },
        includePattern: { type: 'array', items: { type: 'string' }, description: '包含通配' },
        excludePattern: { type: 'array', items: { type: 'string' }, description: '排除通配' },
        ftpsInsecure: { type: 'boolean', description: 'FTPS/FTPES 跳过证书校验' },
        headers: { type: 'object', additionalProperties: true, description: '请求头（解析页面时使用）' },
        blockPrivateNetwork: { type: 'boolean', description: '启用 SSRF 防护：阻止解析时访问内网/回环/云元数据（默认 false：默认允许）' },
        allowPrivateNetwork: { type: 'boolean', description: '启用 SSRF 防护时显式允许解析时访问内网/回环地址（默认 false）' },
      },
      required: ['url'],
      additionalProperties: false,
    },
    output: OUTPUT,
    async execute(args = {}) {
      const url = String(args.url ?? '').trim()
      if (!url) throw new Error('需要 url')
      const nodeGate = jsNodeGate(args)
      if (nodeGate) return { ok: false, needNode: true, text: nodeGate }
      const opts = buildOptions(args)
      delete opts.dir
      const k = await getKernel()
      const res = await k.request({ op: 'resolve', url, options: opts }, 130000)
      if (res.ev !== 'resolved') {
        const msg = String(res.message || '解析失败')
        if (/NEED_NODE/.test(msg)) return { ok: false, needNode: true, text: needNodeText(msg) }
        throw new Error(msg)
      }
      const items = Array.isArray(res.items) ? res.items : []
      // 解析器返回的请求头里可能带 Cookie / Authorization 等凭据：工具结果会进对话记录，
      // 这里对敏感头的值脱敏（下载时内核会重新解析并带上真实头，不影响功能）。
      const SENSITIVE = /(auth|token|secret|password|passwd|cookie|session|credential|signature|api-key|apikey|private-key)|(^|-)key$/i
      const safeItems = items.map((it) => {
        const out = { ...it }
        if (it.headers && typeof it.headers === 'object') {
          const headers = {}
          for (const [name, value] of Object.entries(it.headers)) {
            headers[name] = SENSITIVE.test(String(name).trim()) ? '<已脱敏>' : value
          }
          out.headers = headers
        }
        return out
      })
      const redacted = items.some((it) => it.headers && Object.keys(it.headers).some((n) => SENSITIVE.test(String(n).trim())))
      const lines = [`解析出 ${items.length} 个条目：`]
      safeItems.slice(0, 50).forEach((it, i) => {
        lines.push(`  ${i + 1}. ${it.name ? `${it.name} — ` : ''}${it.url}${it.relDir ? `  → 子目录 ${it.relDir}` : ''}`)
      })
      if (items.length > 50) lines.push(`  … 还有 ${items.length - 50} 条`)
      if (items.length === 0 && res.sharePage === true) {
        lines.push('  这是网盘/视频分享页面：需要 yt-dlp 或解析脚本才能解析直链（直接下载会被内核拒绝，避免把分享页 HTML 当文件）。')
        lines.push('  可安装 yt-dlp/设置 resolverPath，或用 resolver=js/command 提供解析脚本。')
      } else if (items.length === 0) {
        lines.push('  （没有解析到可用链接；可能是直链、解析器未命中，或该链接需要显式指定 resolver）')
      }
      if (redacted) lines.push('  （部分敏感请求头已脱敏；用 chunk_download 带同样的 resolver 参数下载时内核会自动带上真实请求头）')
      if (String(args.resolver ?? options.resolver ?? '').toLowerCase() === 'js' && !resolveNodeBinary()) {
        lines.push('  （当前未安装 Node.js：本次由内核内置 goja 沙箱执行；需要 Node API 可调用 chunk_download_control {action:"install-node"}）')
      }
      return { ok: true, count: safeItems.length, items: safeItems, sharePage: res.sharePage === true, text: lines.join('\n') }
    },
  })

  ctx.tools.register({
    name: 'chunk_download_bt',
    description: '查看 BT 任务的 tracker / peer / 分片统计（给 id 看单个任务的详情，detail=true 附 peer 与分片明细；不给 id 列出全部 BT 任务摘要）。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '任务 id（BT 任务），省略则列出全部 BT 任务' },
        detail: { type: 'boolean', description: 'true = 返回 peer 与分片明细（数据较大）' },
      },
      additionalProperties: false,
    },
    output: OUTPUT,
    async execute(args = {}) {
      const stats = await fetchBTStats(args.id ? String(args.id) : undefined, args.detail === true)
      const text = stats.length ? stats.map(formatBTStats).join('\n\n') : '没有 BT 任务（或该任务没有 BT 统计）'
      return { ok: true, stats, text }
    },
  })

  ctx.tools.register({
    name: 'chunk_download_probe',
    description: '协议探测（Rust 工具）：识别链接协议（http/https/ftp/sftp/hls/dash/torrent/magnet/metalink/ed2k 等），http(s) 还会返回大小、是否支持 Range、ETag、文件名。',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        headers: { type: 'object', additionalProperties: true, description: '探测时带的请求头（可选）' },
        userAgent: { type: 'string', description: '探测时自定义 User-Agent（可选）' },
      },
      required: ['url'],
      additionalProperties: false,
    },
    output: OUTPUT,
    async execute(args = {}) {
      if (rustTool) {
        const argv = ['probe', String(args.url ?? '')]
        const safeHeaders = validateHeaders(args.headers)
        // 请求头经 stdin 传入（--header-stdin），不出现在命令行参数里（避免 Cookie/Authorization 被 ps 看到）
        let headerInput = null
        if (safeHeaders) {
          headerInput = Object.entries(safeHeaders).map(([k, v]) => `${k}: ${v}`).join('\n') + '\n'
          argv.push('--header-stdin')
        }
        if (typeof args.userAgent === 'string' && args.userAgent) {
          if (/[\r\n\0]/.test(args.userAgent) || args.userAgent.length > 512) throw new Error('userAgent 不合法（不能含 CR/LF，长度 ≤512）')
          argv.push('--user-agent', args.userAgent)
        }
        const r = await runRust(rustTool, argv, 45000, headerInput)
        const parsed = parseJsonLoose(r.stdout)
        if (parsed) return { ok: r.code === 0 && parsed.implemented !== false, tool: 'rust', result: parsed, text: r.stdout }
        return { ok: false, tool: 'rust', text: (r.stderr || r.stdout || 'Rust probe 无输出').slice(0, 2000) }
      }
      // 没有 Rust 工具时回退到 Go 内核的 detect
      const k = await getKernel().catch(() => null)
      if (!k) return { ok: false, text: '找不到内核/Rust 工具二进制（可设置 kernel / TTS_KERNEL，或等插件自动下载完成）' }
      const result = await k.detect(String(args.url ?? ''))
      return { ok: result.ok, tool: 'go', text: result.text }
    },
  })

  ctx.tools.register({
    name: 'chunk_download_verify',
    description: '校验本地文件（Rust 工具）：计算多算法摘要（md5/sha1/sha256/sha512），或用给定校验值核对（裸 hex / algo:hex / SRI base64）。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '本地文件绝对路径' },
        checksum: { type: 'string', description: '可选：校验值（裸 hex / algo:hex / SRI），给了就是核对，不给就是计算摘要' },
        algo: { type: 'string', enum: ['md5', 'sha1', 'sha256', 'sha512'], description: '只计算摘要时的算法（默认 sha256）' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    output: OUTPUT,
    async execute(args = {}) {
      const target = String(args.path ?? '')
      if (!target) throw new Error('需要 path')
      if (!withinRoots(target)) {
        throw new Error(`路径不在允许范围（allowedDirRoots）：${target}；可在插件配置 allowedDirRoots 里加入该目录`)
      }
      if (!rustTool) throw new Error('找不到 Rust 工具 dsh-dl-rs')
      if (typeof args.checksum === 'string' && args.checksum.trim()) {
        const r = await runRust(rustTool, ['verify', target, '--checksum', args.checksum.trim(), '--json'], 120000)
        const parsed = parseJsonLoose(r.stdout)
        if (parsed) {
          return { ok: r.code === 0 && parsed.ok === true, tool: 'rust', result: parsed, text: r.stdout }
        }
        return { ok: false, tool: 'rust', text: (r.stderr || r.stdout || '校验失败').slice(0, 1000) }
      }
      const algo = ['md5', 'sha1', 'sha256', 'sha512'].includes(String(args.algo)) ? String(args.algo) : 'sha256'
      const r = await runRust(rustTool, ['checksum', target, '--algo', algo, '--json'], 120000)
      const parsed = parseJsonLoose(r.stdout)
      if (parsed) {
        return { ok: r.code === 0, tool: 'rust', result: parsed, text: `${algo} ${target}\n${parsed.value || ''}` }
      }
      return { ok: false, tool: 'rust', text: (r.stderr || r.stdout || '计算摘要失败').slice(0, 1000) }
    },
  })


  ctx.tools.register({
    name: 'chunk_download_rpc',
    description: '启动/查看/停止 aria2 JSON-RPC 兼容端点（AriaNg/aria2 脚本等客户端可连接）。start 默认监听 127.0.0.1:6800，可传 listen/secret；非回环监听必须提供 secret；status 查看运行中的端点；stop 停止（不传 listen 或 all 停止全部）。端点与插件下载共用同一个内核与任务。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['start', 'status', 'stop'], description: '动作（默认 status）' },
        listen: { type: 'string', description: '监听地址（默认 127.0.0.1:6800；支持 127.0.0.1:0 让系统选端口）' },
        secret: { type: 'string', description: 'aria2 --rpc-secret 风格令牌（非回环监听必须提供；不会回显）' },
      },
      additionalProperties: false,
    },
    output: OUTPUT,
    async execute(args = {}) {
      const action = ['start', 'status', 'stop'].includes(String(args.action)) ? String(args.action) : 'status'
      const k = await getKernel()
      const req = { op: 'rpc-' + action }
      if (typeof args.listen === 'string' && args.listen.trim()) req.listen = args.listen.trim()
      if (typeof args.secret === 'string' && args.secret.trim()) req.secret = args.secret.trim()
      const res = await k.request(req, 15000)
      if (res.ev === 'error') throw new Error(res.message || `rpc ${action} 失败`)
      if (res.ev !== 'rpc') throw new Error(`rpc ${action} 未返回预期结果: ${res.ev || 'unknown'}`)
      const servers = Array.isArray(res.servers) ? res.servers : []
      const lines = []
      if (action === 'start' && res.server) {
        lines.push(`aria2 JSON-RPC 已启动：${res.server.url}${res.server.secretSet ? '（已启用 token 鉴权）' : '（未设置 secret，仅建议回环使用）'}`)
      } else if (action === 'stop') {
        lines.push(servers.length ? `已停止；仍在运行 ${servers.length} 个端点：` : '已停止全部 aria2 JSON-RPC 端点')
      } else {
        lines.push(servers.length ? `运行中的 aria2 JSON-RPC 端点（${servers.length}）：` : '没有运行中的 aria2 JSON-RPC 端点')
      }
      for (const s of servers) lines.push(`  - ${s.url}${s.secretSet ? '（secret 已设置）' : '（无 secret）'}`)
      return { ok: true, action, servers, text: lines.join('\n') }
    },
  })

}
