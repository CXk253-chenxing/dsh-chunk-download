/**
 * SPDX-License-Identifier: MIT
 * Go 下载内核客户端：把 `tts-kernel serve` 作为子进程拉起，通过 NDJSON 通信。
 *
 * 内核源码：https://github.com/CXk253-chenxing/tts-kernel（Go）；
 * 本文件负责：找/自动获取内核二进制、进程管理、请求/响应匹配、事件转发。
 */
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(HERE, '..')

/** 是否原生 Android 运行环境（Termux / DSH Android 容器 / 显式 TTS_PLATFORM / Node 报 android）。 */
export function isNativeAndroid(platform = process.platform) {
  if (platform === 'android') return true
  const forced = String(process.env.TTS_PLATFORM || '').trim().toLowerCase()
  if (forced.startsWith('android')) return true
  if (forced.startsWith('linux')) return false
  if (process.env.TERMUX_VERSION) return true
  const prefix = String(process.env.PREFIX || '')
  if (/com\.termux|com\.termux\.files/.test(prefix)) return true
  // DSH Android 容器（proot）也带 ANDROID_ROOT；用 DSH 自己的运行时标记确认是 Android 资产可用环境
  if (process.env.DSHA_ANDROID_RUNTIME === '1' && process.env.ANDROID_ROOT) return true
  return false
}

/** 默认平台与架构（考虑 TTS_PLATFORM 覆盖与 Android 检测）；显式传 platform/arch 时不走这里。 */
function defaultPlatformParts() {
  const forced = String(process.env.TTS_PLATFORM || '').trim().toLowerCase()
  if (forced) {
    const i = forced.lastIndexOf('-')
    if (i > 0) return { platform: forced.slice(0, i), arch: forced.slice(i + 1) }
    return { platform: forced, arch: process.arch }
  }
  return { platform: isNativeAndroid() ? 'android' : process.platform, arch: process.arch }
}

function normalizeOS(platform) {
  if (platform === 'windows') return 'win32'
  return platform
}

function cpuKey(arch) {
  return arch === 'arm64' ? 'arm64' : arch === 'x64' ? 'x64' : arch === 'ia32' ? 'x86' : arch
}

/** 当前平台 key，例如 linux-arm64 / android-arm64 / darwin-x64 / win32-x64 / linux-x86 / win32-x86 */
export function platformKey(platform, arch) {
  if (platform === undefined) {
    const d = defaultPlatformParts()
    return `${normalizeOS(d.platform)}-${cpuKey(arch ?? d.arch)}`
  }
  return `${normalizeOS(platform)}-${cpuKey(arch ?? process.arch)}`
}

/**
 * 内核 GitHub Release 的资产名（对应内核仓库的发布命名）：
 *   linux-x64 → tts-kernel-linux-amd64；darwin-x64 → tts-kernel-darwin-amd64；win32-x64 → tts-kernel-windows-amd64.exe
 * 注意插件自带的目录名用 platformKey()（linux-x64 / linux-x86 等），两者命名不同：x64→amd64、ia32→386。
 */
export function kernelAssetName(platform, arch) {
  let p, a
  if (platform === undefined) {
    const d = defaultPlatformParts()
    p = d.platform
    a = arch ?? d.arch
  } else {
    p = platform
    a = arch ?? process.arch
  }
  p = normalizeOS(p)
  const os = p === 'linux' ? 'linux' : p === 'darwin' ? 'darwin' : p === 'win32' ? 'windows' : p
  const cpu = a === 'arm64' ? 'arm64' : a === 'x64' ? 'amd64' : a === 'ia32' ? '386' : a
  return `tts-kernel-${os}-${cpu}${p === 'win32' ? '.exe' : ''}`
}

/** 内核 GitHub Release（latest/download）默认下载前缀，可用 config.kernelDownloadBase 覆盖。 */
export const DEFAULT_KERNEL_DOWNLOAD_BASE = 'https://github.com/CXk253-chenxing/tts-kernel/releases/latest/download'

/** 默认 pin 的内核版本（与插件版本对应；config.kernelVersion='' 则跟 latest）。 */
export const DEFAULT_KERNEL_VERSION = 'v0.6.0'

/** 插件使用的 NDJSON 协议 API 版本（与内核 version 回执的 api 字段比较，建立版本兼容性检查）。 */
export const KERNEL_NDJSON_API = 2

/**
 * 运行 `tts-kernel version` 取版本号（拿不到返回 ''）。
 *
 * 必须异步：插件在宿主启动路径（apply → initKernel → ensureKernelBinary）里调用它。
 * 以前用 spawnSync，会同步阻塞整个 Node 事件循环；在 Android / proot 下 exec 20MB 二进制偶尔很慢，
 * spawnSync 最长会卡 10 秒，表现为「DSH 启动/插件加载无缘无故卡住，而且没有报错」。
 */
export function kernelVersionOf(binary, timeoutMs = 5000) {
  return new Promise((resolve) => {
    if (!binary) {
      resolve('')
      return
    }
    let out = ''
    let done = false
    let child = null
    let timer = null
    const finish = (value) => {
      if (done) return
      done = true
      if (timer) clearTimeout(timer)
      resolve(value)
    }
    timer = setTimeout(() => {
      try {
        child?.kill('SIGKILL')
      } catch (error) {
        if (error?.code !== 'ESRCH') { /* 进程已退出，忽略 */ }
      }
      finish('')
    }, timeoutMs)
    timer.unref?.()
    try {
      child = spawn(binary, ['version'], { stdio: ['ignore', 'pipe', 'pipe'] })
    } catch {
      finish('')
      return
    }
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { out += d })
    child.on('error', () => finish(''))
    child.on('close', (code) => {
      if (code !== 0) {
        finish('')
        return
      }
      const m = /(\d+\.\d+\.\d+)/.exec(String(out))
      finish(m ? m[1] : '')
    })
  })
}

/** 解析语义化版本号（"tts-kernel 0.6.0" / "v0.6.0" / "0.6.0" → [0,6,0]）；解析不了返回 null。 */
export function parseKernelVersion(v) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(v ?? ''))
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

/**
 * 判断内核版本是否与期望版本兼容（「非破坏性更新都算兼容」）：
 *   - 主版本必须相同；
 *   - 0.x 阶段次版本必须相同（0.x 的 minor 视为破坏性边界）；>=1.0 只看主版本。
 * 例：期望 0.6.0 → 接受 0.6.x；拒绝 0.5.x / 0.7.x / 1.x。
 */
export function isKernelVersionCompatible(actual, expected) {
  const a = parseKernelVersion(actual)
  const e = parseKernelVersion(expected)
  if (!a || !e) return false
  if (a[0] !== e[0]) return false
  if (e[0] === 0 && a[1] !== e[1]) return false
  // 同系列内必须不低于期望版本（旧 patch 可能缺修复）
  for (let i = 0; i < 3; i += 1) {
    if (a[i] > e[i]) return true
    if (a[i] < e[i]) return false
  }
  return true
}

/** 自动下载的内核缓存路径：<stateDir>/bin/<plat>/tts-kernel[.exe] */
export function kernelCachePath(stateDir) {
  const dir = stateDir || path.join(os.homedir(), '.dsh', 'chunk-download')
  return path.join(dir, 'bin', platformKey(), process.platform === 'win32' ? 'tts-kernel.exe' : 'tts-kernel')
}

/**
 * 找内核二进制：config.kernel → TTS_KERNEL（旧 DSH_DL_KERNEL）→ 插件自带 bin/<os>-<arch>/tts-kernel。
 * 三种发布包中，只有 Linux arm64 / Windows x86 内核包会在 bin/ 里带内核；无内核包没有，由 ensureKernelBinary 查缓存或从 Release 下载。
 */
export function resolveKernelBinary(config = {}) {
  const candidates = [
    config.kernel,
    process.env.TTS_KERNEL,
    process.env.DSH_DL_KERNEL,
    path.join(PLUGIN_ROOT, 'bin', platformKey(), process.platform === 'win32' ? 'tts-kernel.exe' : 'tts-kernel'),
  ].filter((p) => typeof p === 'string' && p.trim())
  for (const p of candidates) {
    try {
      fs.accessSync(p, fs.constants.X_OK)
      return p
    } catch {
      // 候选不存在/不可执行：试下一个
      continue
    }
  }
  return ''
}

/**
 * 下载内核二进制到临时文件（不覆盖正式缓存路径）：哈希/版本校验都在临时文件上完成，
 * 全部通过后调用方才把它原子改名发布为正式缓存，避免“先发布、后校验”的窗口。
 * 返回 { tmp, buf }。
 */
async function downloadKernelTemp(url, dest, { fetchImpl = fetch, timeoutMs = 180000 } = {}) {
  const res = await fetchImpl(url, { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const buf = Buffer.from(await res.arrayBuffer())
  // 内核二进制 15MB+；太小说明下到的是错误页/跳转页
  if (buf.length < 1024 * 1024) throw new Error(`下载内容过小（${buf.length} 字节），可能不是内核二进制`)
  await fsp.mkdir(path.dirname(dest), { recursive: true })
  // Windows 上执行文件必须带 .exe 扩展名，临时文件同样保留该扩展名；randomUUID 防并发撞名
  const suffix = process.platform === 'win32' ? '.exe' : ''
  const tmp = `${dest}.download-${process.pid}-${randomUUID()}${suffix}`
  try {
    await fsp.writeFile(tmp, buf, { mode: 0o755 })
    await fsp.chmod(tmp, 0o755).catch(() => {})
  } catch (error) {
    await fsp.rm(tmp, { force: true }).catch(() => {})
    throw error
  }
  return { tmp, buf }
}

// 同一缓存路径的同进程调用串行化（Promise 链），避免并发 ensureKernelBinary 同时改同一缓存文件。
const kernelInitLocks = new Map()
async function withLocalKernelLock(key, fn) {
  const prev = kernelInitLocks.get(key) || Promise.resolve()
  const run = prev.catch(() => {}).then(fn)
  const tail = run.then(() => {}, () => {})
  kernelInitLocks.set(key, tail)
  try {
    return await run
  } finally {
    if (kernelInitLocks.get(key) === tail) kernelInitLocks.delete(key)
  }
}

/**
 * 跨进程缓存文件锁：用 O_EXCL 创建 `${cached}.lock`，同 stateDir 多进程共享时防止“一个进程刚 rename
 * 新二进制、另一个进程读到旧 sidecar 误判篡改并删掉新文件”的竞争。带超时与陈旧锁回收，不无限阻塞。
 */
async function withCacheFileLock(lockPath, log, fn) {
  await fsp.mkdir(path.dirname(lockPath), { recursive: true }).catch(() => {})
  const deadline = Date.now() + 20000
  let handle = null
  while (!handle) {
    try {
      handle = await fsp.open(lockPath, 'wx', 0o600)
      await handle.writeFile(String(process.pid)).catch(() => {})
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        log?.('warn', `创建内核缓存锁失败（继续执行）：${error?.message ?? error}`)
        break
      }
      try {
        const st = await fsp.stat(lockPath)
        if (Date.now() - st.mtimeMs > 10 * 60 * 1000) {
          await fsp.rm(lockPath, { force: true }).catch(() => {})
          continue
        }
      } catch { /* 锁刚被释放 */ continue }
      if (Date.now() >= deadline) {
        log?.('warn', '等待内核缓存锁超时，继续执行（请避免多实例同时初始化同一 stateDir）')
        break
      }
      await new Promise((r) => setTimeout(r, 50 + Math.floor(Math.random() * 80)))
    }
  }
  try {
    return await fn()
  } finally {
    if (handle) {
      await handle.close().catch(() => {})
      await fsp.rm(lockPath, { force: true }).catch(() => {})
    }
  }
}

// 清扫缓存目录里超过 1 小时的临时残片（.download-* / .sha256.tmp-*）。在持有跨进程锁时调用，
// 1 小时阈值也保证不会误删其它慢速下载进程仍在写入的临时文件。
async function cleanupStaleKernelTemps(dir) {
  try {
    const names = await fsp.readdir(dir)
    const cutoff = Date.now() - 3600 * 1000
    await Promise.all(names.map(async (name) => {
      if (!/\.download-/.test(name) && !/\.sha256\.tmp-/.test(name)) return
      const p = path.join(dir, name)
      try {
        const st = await fsp.stat(p)
        if (st.mtimeMs < cutoff) await fsp.rm(p, { force: true })
      } catch { /* 已被清理 */ }
    }))
  } catch { /* 目录不存在或不可读：忽略 */ }
}

/** 下载并校验 Release 的 SHA256SUMS（存在才校验；拿不到则跳过）。 */
async function verifyReleaseSha256(sumsURL, asset, buf, fetchImpl) {
  try {
    const url = sumsURL
    const res = await fetchImpl(url, { redirect: 'follow', signal: AbortSignal.timeout(15000) })
    if (!res || !res.ok || typeof res.text !== 'function') return { checked: false }
    const text = await res.text()
    const line = String(text).split(/\r?\n/).map((l) => l.trim()).find((l) => l.endsWith(`  ${asset}`) || l.endsWith(` ${asset}`) || l.endsWith(`*${asset}`))
    if (!line) return { checked: false }
    const expected = line.split(/\s+/)[0].toLowerCase()
    const actual = createHash('sha256').update(buf).digest('hex')
    return { checked: true, ok: actual === expected, expected, actual }
  } catch {
    return { checked: false }
  }
}

/**
 * 确保能拿到 Go 内核二进制：
 *   1. 显式配置 config.kernel / 环境变量 TTS_KERNEL（旧 DSH_DL_KERNEL）；
 *   2. 插件自带 bin/<os>-<arch>/tts-kernel（仅 Linux arm64 / Windows x86 内核包内置；无内核包没有）；
 *   3. 之前自动下载的缓存 <stateDir>/bin/<plat>/tts-kernel（首次下载前先查这里）；
 *   4. 缓存缺失或不兼容时，从内核仓库 GitHub Release 下载（默认 latest/download，可 config.kernelDownloadBase 覆盖），
 *      校验 SHA256SUMS 后缓存并返回 source='download'（调用方据此通知用户）。
 * 全部失败返回 { binary: '', error }（不抛异常，由调用方决定如何提示）。
 */
export function ensureKernelBinary(opts = {}) {
  const cached = kernelCachePath(opts.stateDir)
  const key = path.resolve(cached)
  return withLocalKernelLock(key, () =>
    withCacheFileLock(`${cached}.lock`, opts.log, () => ensureKernelBinaryUnlocked(opts)))
}

async function ensureKernelBinaryUnlocked({ config = {}, stateDir, log, fetchImpl, downloadBase, localResolver = resolveKernelBinary } = {}) {
  const explicit = config.kernel || ''
  const cached = kernelCachePath(stateDir)
  let found = localResolver({ kernel: explicit })
  // 如果 localResolver 返回的就是自动缓存路径本身（且非显式 config.kernel/TTS_KERNEL），
  // 不走下方“本地文件”提前返回分支，统一走带 .sha256 严格校验的缓存分支。
  const isExplicitKernel = Boolean(explicit || process.env.TTS_KERNEL || process.env.DSH_DL_KERNEL)
  if (found && !isExplicitKernel && path.resolve(found) === path.resolve(cached)) {
    found = ''
  }
  const version = config.kernelVersion === undefined ? DEFAULT_KERNEL_VERSION : String(config.kernelVersion || '').trim()

  // 本地自带/配置的内核存在但没有可执行位（解压/拷贝常丢权限，或自编译产物没 chmod）时，
  // 不要直接掉进网络下载：先尝试补上可执行位再探测一次版本。
  const ensureExecutable = async (file) => {
    if (!file || process.platform === 'win32') return false
    try {
      await fsp.chmod(file, 0o755)
      return true
    } catch (error) {
      log?.('warn', `设置内核可执行权限失败（${file}）：${error?.message ?? error}`)
      return false
    }
  }

  if (found) {
    const bundled = path.join(PLUGIN_ROOT, 'bin', platformKey(), process.platform === 'win32' ? 'tts-kernel.exe' : 'tts-kernel')
    const isExplicit = Boolean(explicit || process.env.TTS_KERNEL || process.env.DSH_DL_KERNEL)
    const source = isExplicit ? 'config' : found === bundled ? 'bundled' : 'local'
    if (isExplicit || !version) {
      // 显式指定 / 不校验版本：仍尽量确保可执行
      await ensureExecutable(found)
      return { binary: found, source }
    }
    // 非显式指定：检查版本兼容性（同主版本；0.x 同次版本）
    let ver = await kernelVersionOf(found)
    if (!ver) {
      // 可能是没有可执行位：补权限后再试一次，避免无谓地走网络下载（无 v0.6.0 Release 时会卡很久然后失败）
      if (await ensureExecutable(found)) ver = await kernelVersionOf(found)
    }
    if (!ver) {
      log?.('warn', `无法确认内核版本（${found} 不能运行 version），跳过`)
    } else if (isKernelVersionCompatible(ver, version)) {
      if (parseKernelVersion(ver).join('.') !== parseKernelVersion(version).join('.')) {
        log?.('info', `使用兼容内核版本 ${ver}（期望 ${version}；同系列非破坏性更新）`)
      }
      return { binary: found, source, version: ver }
    } else {
      log?.('warn', `内核 ${found} 版本 ${ver} 与期望 ${version} 不兼容（需同主版本；0.x 需同次版本且不低于期望），尝试获取兼容版本`)
    }
  }
  try {
    const st = await fsp.stat(cached)
    if (st.size >= 1024 * 1024) {
      // 缓存完整性：.sha256 必须存在、格式合法且与缓存文件一致；缺失/格式错误/不匹配都视为不可信，
      // 直接丢弃缓存并重新下载（不再把“没有摘要记录”当成可信）。
      let trusted = false
      try {
        const sidecar = await fsp.readFile(`${cached}.sha256`, 'utf8')
        const expected = sidecar.trim().split(/\s+/)[0].toLowerCase()
        if (!/^[a-f0-9]{64}$/.test(expected)) {
          throw new Error('摘要记录格式无效')
        }
        const actual = createHash('sha256').update(await fsp.readFile(cached)).digest('hex')
        if (actual !== expected) {
          throw new Error(`哈希不一致（记录 ${expected}，实际 ${actual}）`)
        }
        trusted = true
      } catch (error) {
        log?.('warn', `缓存内核完整性校验未通过（${error?.message ?? error}），丢弃缓存重新下载：${cached}`)
        await fsp.rm(cached, { force: true }).catch((error) => log?.('warn', `清理不可信内核缓存失败：${error?.message ?? error}`))
        await fsp.rm(`${cached}.sha256`, { force: true }).catch(() => {})
      }
      if (trusted) {
        const ver = await kernelVersionOf(cached)
        if (!version || (ver && isKernelVersionCompatible(ver, version))) {
          await fsp.chmod(cached, 0o755).catch((error) => log?.('warn', `设置缓存内核可执行权限失败：${error?.message ?? error}`))
          return { binary: cached, source: 'cache', ...(ver ? { version: ver } : {}) }
        }
        log?.('warn', `缓存内核版本 ${ver || '未知'} 与期望 ${version} 不兼容，重新下载`)
      }
    }
  } catch (error) {
    // 缓存不存在（首次运行）属正常；其它错误（权限等）记日志后继续走下载
    if (error?.code !== 'ENOENT') log?.('warn', `检查内核缓存失败（忽略）：${error?.message ?? error}`)
  }
  const asset = kernelAssetName()
  const baseOverride = String(downloadBase || config.kernelDownloadBase || process.env.TTS_KERNEL_BASE || process.env.DSH_DL_KERNEL_BASE || '').replace(/\/+$/, '')
  // 版本 pin：默认按 tag 下载（releases/download/<ver>/<asset>）；version='' 跟 latest；自定义 base 覆盖一切
  const url = baseOverride
    ? `${baseOverride}/${asset}`
    : version
      ? `${DEFAULT_KERNEL_DOWNLOAD_BASE.replace('/latest/download', `/download/${version}`)}/${asset}`
      : `${DEFAULT_KERNEL_DOWNLOAD_BASE}/${asset}`
  await cleanupStaleKernelTemps(path.dirname(cached))
  try {
    log?.('info', `未找到 Go 内核，自动下载：${url}`)
    const { tmp, buf } = await downloadKernelTemp(url, cached, { fetchImpl })
    let sideTmp = ''
    let publishedBinary = false
    try {
      // 1) 先在临时文件上校验哈希（任何下载源都必须校验），全部通过后才发布为正式缓存
      const sumsURL = baseOverride
        ? `${baseOverride}/SHA256SUMS`
        : version
          ? `${DEFAULT_KERNEL_DOWNLOAD_BASE.replace('/latest/download', `/download/${version}`)}/SHA256SUMS`
          : `${DEFAULT_KERNEL_DOWNLOAD_BASE}/SHA256SUMS`
      const check = await verifyReleaseSha256(sumsURL, asset, buf, fetchImpl)
      if (check.checked && !check.ok) {
        throw new Error(`SHA-256 校验失败：期望 ${check.expected}，实际 ${check.actual}`)
      }
      if (!check.checked) {
        // 默认 fail-closed：拿不到 SHA256SUMS 就不执行下载的二进制（除非显式允许未校验）
        const allowUnverified = config.allowUnverifiedKernel === true || process.env.TTS_ALLOW_UNVERIFIED_KERNEL === '1'
        if (!allowUnverified) {
          throw new Error(`未找到 SHA256SUMS（${sumsURL}），拒绝执行未校验的内核二进制（可设置 allowUnverifiedKernel=true 或 TTS_ALLOW_UNVERIFIED_KERNEL=1 显式放行）`)
        }
        log?.('warn', '未找到 SHA256SUMS，按显式配置跳过二进制哈希校验')
      }
      // 2) 版本自报：任何下载源都要能执行并报出版本；官方源 + pin 版本时再校验兼容性。
      //    在临时文件上执行，未通过校验的二进制不会被发布到正式缓存路径。
      const actual = await kernelVersionOf(tmp)
      if (!actual) {
        throw new Error(`无法确认下载的内核版本（${cached} 不能运行 version）`)
      }
      if (!baseOverride && version && !isKernelVersionCompatible(actual, version)) {
        throw new Error(`内核版本不兼容：期望 ${version}（同系列且不低于），实际 ${actual}`)
      }
      // 3) 校验全部通过后在跨进程锁内发布：sidecar 记录已校验（或显式放行时本次自算）的 SHA-256，
      //    保证后续缓存复用时能通过完整性校验（allowUnverifiedKernel 无 SHA256SUMS 时也不会每次重下）。
      //    sidecar 与二进制任一步发布失败都会清理临时文件并移除不完整缓存，绝不留下混合不一致态。
      await fsp.mkdir(path.dirname(cached), { recursive: true })
      const digest = check.checked ? check.actual : createHash('sha256').update(buf).digest('hex')
      sideTmp = `${cached}.sha256.tmp-${process.pid}-${randomUUID()}`
      await fsp.writeFile(sideTmp, digest + '  ' + asset + '\n', 'utf8')
      // Windows 上若 cached 正被其它实例作为运行中的进程映像使用，rename 覆盖会 EPERM：
      // 此时若旧缓存本身仍完整且版本兼容，回落复用旧缓存，而不是直接报“无内核可用”。
      try {
        await fsp.rename(tmp, cached)
        publishedBinary = true
      } catch (renameErr) {
        const code = renameErr?.code || ''
        if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') {
          const side = await fsp.readFile(`${cached}.sha256`, 'utf8').catch(() => '')
          const oldExp = side.trim().split(/\s+/)[0]?.toLowerCase() || ''
          const oldActual = /^[a-f0-9]{64}$/.test(oldExp)
            ? createHash('sha256').update(await fsp.readFile(cached).catch(() => Buffer.alloc(0))).digest('hex')
            : ''
          if (oldActual && oldActual === oldExp) {
            const oldVer = await kernelVersionOf(cached)
            if (!version || (oldVer && isKernelVersionCompatible(oldVer, version))) {
              await fsp.rm(sideTmp, { force: true }).catch(() => {})
              log?.('warn', `缓存内核被占用（${code}），本次回落复用现有内核（v${oldVer}）`)
              return { binary: cached, source: 'cache', ...(oldVer ? { version: oldVer } : {}) }
            }
          }
        }
        throw renameErr
      }
      await fsp.rename(sideTmp, `${cached}.sha256`)
      log?.('info', `Go 内核已自动下载并缓存：${cached}（v${actual}）`)
      return { binary: cached, source: 'download', version: actual }
    } catch (error) {
      await fsp.rm(tmp, { force: true }).catch(() => {})
      if (sideTmp) await fsp.rm(sideTmp, { force: true }).catch(() => {})
      if (publishedBinary) {
        // 二进制已替换但 sidecar 发布失败：删掉不完整的二进制，避免下次误读到“新二进制+旧摘要”
        await fsp.rm(cached, { force: true }).catch(() => {})
      }
      throw error
    }
  } catch (error) {
    const message = String(error?.message ?? error)
    log?.('warn', `自动获取 Go 内核失败（${message}）：可手动设置 config.kernel 或环境变量 TTS_KERNEL（旧 DSH_DL_KERNEL），或把 tts-kernel 放到 ${cached}`)
    return { binary: '', source: 'none', error: message }
  }
}

/** 长操作：内核按 stdin 顺序串行处理，期间其它请求会排队（回执仍按请求顺序返回）。 */
const LONG_OPS = new Set(['add', 'resolve'])
/** 超时后等待迟到回执的宽限期：必须大于内核最长处理时间（add 100s / resolve 120s），否则会被提前回收造成错配。 */
const STALE_REAP_MS = 180000

export class KernelClient {
  /**
   * @param {object} opts
   * @param {string} opts.binary 内核二进制路径
   * @param {string} opts.stateDir 内核状态目录
   * @param {string[]} [opts.args] serve 附加参数
   * @param {(ev: any) => void} [opts.onEvent] progress / state / 未匹配的 error 等事件
   * @param {(level: 'info'|'warn', msg: string) => void} [opts.log]
   */
  constructor({ binary, stateDir, args = [], env = null, onEvent, log, restartDelayMs = 3000, listTimeoutMs = 8000 }) {
    this.binary = binary
    this.stateDir = stateDir
    this.args = args
    this.env = env
    this.onEvent = onEvent || (() => {})
    this.log = log || (() => {})
    this.restartDelayMs = restartDelayMs
    this.listTimeoutMs = listTimeoutMs
    this.ridSeq = 0
    this.ridSeen = false
    this.ridDisabled = false
    this.child = null
    this.ready = false
    this.stopping = false
    this.pending = []
    this.restartTimer = null
    this.buf = ''
  }

  /** 当前仍在等待回执的长操作的最早截止时间（没有则为 0）。 */
  #longOpDeadline() {
    let deadline = 0
    for (const entry of this.pending) {
      if (entry.long && !entry.stale && entry.deadline > deadline) deadline = entry.deadline
    }
    return deadline
  }

  /** 清掉一个等待槽上的所有定时器。 */
  #clearEntryTimers(entry) {
    clearTimeout(entry.timer)
    if (entry.reap) clearTimeout(entry.reap)
  }

  start() {
    if (this.child || this.stopping) return
    if (!this.binary) {
      this.log('warn', '找不到内核二进制（tts-kernel）')
      return
    }
    const args = ['serve', '--state', this.stateDir, ...this.args]
    let child
    try {
      // env 只用于补充少数子进程变量（如 TTS_RUST_TOOL）；仍继承宿主环境
      const spawnOpts = { stdio: ['pipe', 'pipe', 'pipe'] }
      if (this.env && typeof this.env === 'object') spawnOpts.env = { ...process.env, ...this.env }
      child = spawn(this.binary, args, spawnOpts)
    } catch (error) {
      this.log('warn', `启动内核失败：${error?.message ?? error}`)
      return
    }
    this.child = child
    this.ready = true
    this.buf = ''

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      this.buf += chunk
      let idx
      while ((idx = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, idx).trim()
        this.buf = this.buf.slice(idx + 1)
        if (line) this.#handleLine(line)
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (d) => {
      const text = String(d).trim()
      if (text) this.log('warn', `内核: ${text.slice(0, 300)}`)
    })

    const gone = (reason) => {
      if (this.child !== child) return
      this.child = null
      this.ready = false
      for (const waiter of this.pending.splice(0)) {
        this.#clearEntryTimers(waiter)
        if (!waiter.stale) waiter.resolve({ ev: 'error', message: '内核已退出' })
      }
      if (this.stopping) return
      this.log('warn', `内核退出（${reason}），${this.restartDelayMs}ms 后重启`)
      if (!this.restartTimer) {
        this.restartTimer = setTimeout(() => {
          this.restartTimer = null
          this.start()
        }, this.restartDelayMs)
        this.restartTimer.unref?.()
      }
    }
    child.on('error', (error) => {
      this.log('warn', `内核进程错误：${error?.message ?? error}`)
      gone('error')
    })
    child.on('exit', (code, signal) => gone(`code=${code} sig=${signal}`))
    this.log('info', `Go 内核已启动：${this.binary} (pid=${child.pid}) state=${this.stateDir}`)
  }

  /** 立即向内核子进程发信号（用于进程退出钩子，不等待）。 */
  kill(signal = 'SIGKILL') {
    const child = this.child
    this.child = null
    this.ready = false
    try {
      child?.stdin?.end()
    } catch (error) {
      this.log('warn', `关闭内核 stdin 失败：${error?.message ?? error}`)
    }
    try {
      child?.kill(signal)
    } catch (error) {
      if (error?.code !== 'ESRCH') this.log('warn', `结束内核进程失败：${error?.message ?? error}`)
    }
  }

  /** 停止内核进程；返回 Promise，在子进程退出（或超时兜底）后 resolve。 */
  stop() {
    this.stopping = true
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    const child = this.child
    this.child = null
    this.ready = false
    for (const waiter of this.pending.splice(0)) {
      this.#clearEntryTimers(waiter)
      if (!waiter.stale) waiter.resolve({ ev: 'error', message: '插件已停止' })
    }
    if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
    return new Promise((resolve) => {
      let done = false
      let killTimer = null
      let giveUp = null
      const finish = () => {
        if (done) return
        done = true
        if (killTimer) clearTimeout(killTimer)
        if (giveUp) clearTimeout(giveUp)
        resolve()
      }
      child.once('exit', finish)
      child.once('close', finish)
      try {
        child.stdin?.end()
      } catch (error) {
        this.log('warn', `关闭内核 stdin 失败：${error?.message ?? error}`)
      }
      try {
        child.kill()
      } catch (error) {
        if (error?.code !== 'ESRCH') this.log('warn', `结束内核进程失败：${error?.message ?? error}`)
      }
      // 内核不响应 SIGTERM 时升级为 SIGKILL，避免旧 Web 进程因为子进程句柄无法退出。
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch (error) {
          if (error?.code !== 'ESRCH') this.log('warn', `强制结束内核进程失败：${error?.message ?? error}`)
        }
      }, 500)
      giveUp = setTimeout(finish, 3000)
      killTimer.unref?.()
      giveUp.unref?.()
    })
  }

  #handleLine(line) {
    let ev
    try {
      ev = JSON.parse(line)
    } catch {
      this.log('warn', `内核非 JSON 输出：${line.slice(0, 160)}`)
      return
    }
    if (ev.ev === 'progress' || ev.ev === 'state') {
      this.onEvent(ev)
      return
    }
    if (ev.ev === 'log') return

    // 回执匹配：
    // 1) 内核回显 rid（0.6.0+）→ 按 rid 精确匹配，彻底消除「回执顺序 = 请求顺序」的假设；
    //    超时请求的迟到回执会按 rid 找到自己的槽并被丢弃，不会错配给别人。
    // 2) 旧内核不回 rid → 退回 FIFO：已超时的槽留在队列里吃掉自己的迟到回执。
    const rid = typeof ev.rid === 'string' ? ev.rid : ''
    let waiter = null
    if (rid) {
      this.ridSeen = true
      const i = this.pending.findIndex((entry) => entry.rid === rid)
      if (i < 0) {
        // 对不上任何在途请求（内核重启后迟到 / 重复回执）：当主动事件处理
        this.onEvent(ev)
        this.log('warn', `收到无法关联的回执（rid=${rid}, ev=${String(ev.ev || '')}）`)
        return
      }
      waiter = this.pending.splice(i, 1)[0]
    } else {
      waiter = this.pending.shift() || null
    }

    if (waiter) {
      this.#clearEntryTimers(waiter)
      if (waiter.stale) {
        this.log('warn', `丢弃迟到回执（op=${waiter.op}，请求早已超时）：${String(ev.ev || '')}`)
        return
      }
      // 旧内核不认识 rid 字段，会直接回 error：自动回退为不带 rid 重发一次（之后不再发 rid）。
      // 这样新插件配旧内核也能工作，只是退回顺序匹配。
      if (!this.ridDisabled && waiter.rid && ev.ev === 'error' && /unknown field "rid"/.test(String(ev.message || ''))) {
        this.ridDisabled = true
        this.log('warn', '内核不支持请求关联 id（rid），回退为按顺序匹配回执')
        this.request(waiter.obj, waiter.timeoutMs).then(waiter.resolve)
        return
      }
      waiter.resolve(ev)
      return
    }
    // 没有等待中的请求：这是内核主动事件（如无对应请求的 error）
    this.onEvent(ev)
    if (ev.ev === 'error') this.log('warn', `内核错误：${ev.message || ''}`)
  }

  /**
   * 发送一条请求并等待对应回执（ok / added / list / resolved / btstats / error / timeout）。
   * 每条请求带 rid，内核回执原样回显；超时后等待槽仍留在队列里吸收迟到回执
   * （见 #handleLine），宽限期 STALE_REAP_MS 后才回收。
   */
  request(obj, timeoutMs = 20000) {
    return new Promise((resolve) => {
      if (!this.child || !this.child.stdin.writable) {
        resolve({ ev: 'error', message: '内核未运行' })
        return
      }
      const op = String(obj?.op ?? '')
      const long = LONG_OPS.has(op)
      // 内核串行处理：长操作（add/resolve 最长约 100~120s）在途时，其它请求的回执会被排在它后面，
      // 这里把等待时间顺延到长操作结束之后，避免无谓超时；没有长操作在途时保持原超时。
      const busyWait = Math.max(0, this.#longOpDeadline() - Date.now())
      const effective = long || busyWait === 0 ? timeoutMs : Math.max(timeoutMs, busyWait + 5000)
      const rid = String(++this.ridSeq)
      const entry = { resolve, timer: null, reap: null, stale: false, op, long, rid, obj, timeoutMs, deadline: Date.now() + timeoutMs }
      entry.timer = setTimeout(() => {
        if (entry.stale) return
        entry.stale = true
        resolve({ ev: 'timeout' })
        // 保留在 pending 里等迟到回执；迟迟不来（内核卡死/丢回执）才回收并告警
        entry.reap = setTimeout(() => {
          const i = this.pending.indexOf(entry)
          if (i >= 0) {
            this.pending.splice(i, 1)
            this.log('warn', `内核回执超时未达（op=${op}），已回收等待槽`)
          }
        }, STALE_REAP_MS)
        entry.reap.unref?.()
      }, effective)
      entry.timer.unref?.()
      this.pending.push(entry)
      try {
        // 内核支持时带 rid（回执原样回显）；已知不支持（ridDisabled）就不带
        const payload = this.ridDisabled ? obj : { ...obj, rid }
        this.child.stdin.write(JSON.stringify(payload) + '\n')
      } catch (error) {
        this.#clearEntryTimers(entry)
        const i = this.pending.indexOf(entry)
        if (i >= 0) this.pending.splice(i, 1)
        resolve({ ev: 'error', message: error?.message ?? String(error) })
      }
    })
  }

  /**
   * 取任务列表（原始 TaskView 数组）。
   * 拿不到列表（超时 / 内核未运行 / 回执异常）时返回 null，调用方必须保留缓存，
   * 不能把 null 当成「任务列表为空」把界面清空。
   */
  async list() {
    const res = await this.request({ op: 'list' }, this.listTimeoutMs)
    return res.ev === 'list' && Array.isArray(res.tasks) ? res.tasks : null
  }

  /** 运行 `tts-kernel detect <url>`（异步，不阻塞宿主事件循环）。 */
  detect(url, timeoutMs = 40000) {
    return new Promise((resolve) => {
      if (!this.binary) { resolve({ ok: false, text: '找不到内核二进制' }); return }
      let out = ''
      let done = false
      const finish = (ok) => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve({ ok, text: out.trim().slice(0, 4000) || '无输出' })
      }
      const child = spawn(this.binary, ['detect', String(url ?? '')], { stdio: ['ignore', 'pipe', 'pipe'] })
      const timer = setTimeout(() => {
        try {
          child.kill()
        } catch (error) {
          if (error?.code !== 'ESRCH') this.log('warn', `结束探测进程失败：${error?.message ?? error}`)
        }
        finish(false)
      }, timeoutMs)
      timer.unref?.()
      child.stdout.on('data', (d) => { out += d })
      child.stderr.on('data', (d) => { out += d })
      child.on('error', (e) => { out = `探测失败：${e?.message ?? e}`; finish(false) })
      child.on('close', (code) => finish(code === 0))
    })
  }
}
