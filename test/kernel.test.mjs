// SPDX-License-Identifier: MIT
// 内核自动获取：本地没有时从 Release 下载并缓存；失败时给出可读错误。
import test from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { ensureKernelBinary, resolveKernelBinary, kernelAssetName, kernelCachePath, platformKey, DEFAULT_KERNEL_VERSION, parseKernelVersion, isKernelVersionCompatible, KernelClient } from '../lib/kernel.js'
import { makePayload, makeTempDir, startFileServer } from './helpers.mjs'

// 假内核的版本要与插件默认期望的内核版本一致，否则默认配置下会被版本兼容检查判为不兼容。
const FAKE_DEFAULT_KERNEL_VERSION = DEFAULT_KERNEL_VERSION.replace(/^v/, '')

// 测试隔离：宿主的 TTS_KERNEL / DSH_DL_KERNEL 会把 ensureKernelBinary 的 source 从 local 变成 config，
// 让「localResolver 自造内核」的用例（例如 ensureKernelBinary 的 source=local 断言）依赖外部环境。这里统一清掉并在进程退出时恢复；
// 需要测试环境变量优先级的用例自己在用例内设置并恢复。
const HOST_KERNEL_ENV = {
  TTS_KERNEL: process.env.TTS_KERNEL,
  DSH_DL_KERNEL: process.env.DSH_DL_KERNEL,
}
delete process.env.TTS_KERNEL
delete process.env.DSH_DL_KERNEL
process.once('exit', () => {
  for (const [key, value] of Object.entries(HOST_KERNEL_ENV)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

/** 生成一个 >1MB 的可执行假内核（打印指定版本），用于下载/缓存/版本校验测试。 */
function fakeKernelScript(version) {
  const head = `#!/bin/sh\necho "tts-kernel ${version}"\n`
  return Buffer.concat([Buffer.from(head), Buffer.alloc(1024 * 1024 + 64, 0x23)])
}

test('ensureKernelBinary：本地没有 → 从 Release 下载 → 缓存复用', async (t) => {
  if (process.platform === 'win32') return t.skip('假内核是 POSIX shebang 脚本，Windows 不能直接执行')
  const payload = fakeKernelScript(FAKE_DEFAULT_KERNEL_VERSION) // >1MB 且是可执行脚本（能响应 version）
  const sum = createHash('sha256').update(payload).digest('hex')
  const server = await startFileServer({ payload })
  const root = await makeTempDir()
  const stateDir = path.join(root, 'state')
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith('/SHA256SUMS')) {
      return { ok: true, status: 200, text: async () => `${sum}  ${kernelAssetName()}\n` }
    }
    return fetch(url, init)
  }
  try {
    const first = await ensureKernelBinary({
      config: { kernelDownloadBase: server.url },
      stateDir,
      localResolver: () => '',
      fetchImpl,
    })
    assert.equal(first.source, 'download')
    assert.equal(first.binary, kernelCachePath(stateDir))
    const st = await fsp.stat(first.binary)
    assert.equal(st.size, payload.length)
    if (process.platform !== 'win32') assert.ok((st.mode & 0o111) !== 0, '下载的内核必须有可执行权限')
    assert.deepEqual(await fsp.readFile(first.binary), payload)

    const second = await ensureKernelBinary({
      config: { kernelDownloadBase: server.url },
      stateDir,
      localResolver: () => '',
      fetchImpl,
    })
    assert.equal(second.source, 'cache')
    assert.equal(second.binary, first.binary)
  } finally {
    await server.close()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('ensureKernelBinary：缓存摘要缺失/格式错误/不匹配 → 丢弃缓存重新下载', async (t) => {
  if (process.platform === 'win32') return t.skip('假内核是 POSIX shebang 脚本，Windows 不能直接执行')
  const payload = fakeKernelScript(FAKE_DEFAULT_KERNEL_VERSION)
  const sum = createHash('sha256').update(payload).digest('hex')
  const server = await startFileServer({ payload })
  const root = await makeTempDir()
  const stateDir = path.join(root, 'state')
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith('/SHA256SUMS')) {
      return { ok: true, status: 200, text: async () => `${sum}  ${kernelAssetName()}\n` }
    }
    return fetch(url, init)
  }
  try {
    // 首次下载：写入缓存与 sidecar 摘要
    const first = await ensureKernelBinary({ config: { kernelDownloadBase: server.url }, stateDir, localResolver: () => '', fetchImpl })
    assert.equal(first.source, 'download')
    const cached = kernelCachePath(stateDir)
    assert.match(await fsp.readFile(`${cached}.sha256`, 'utf8'), /^[a-f0-9]{64}\s/)

    // 摘要缺失：缺失不等于可信，必须丢弃缓存重新下载
    await fsp.rm(`${cached}.sha256`, { force: true })
    const missing = await ensureKernelBinary({ config: { kernelDownloadBase: server.url }, stateDir, localResolver: () => '', fetchImpl })
    assert.equal(missing.source, 'download', '摘要缺失时应重新下载而不是复用缓存')
    assert.ok(await fsp.readFile(`${cached}.sha256`, 'utf8'), '重新下载后应补回摘要记录')

    // 摘要格式错误：同样视为不可信，重新下载
    await fsp.writeFile(`${cached}.sha256`, 'not-a-valid-digest\n')
    const malformed = await ensureKernelBinary({ config: { kernelDownloadBase: server.url }, stateDir, localResolver: () => '', fetchImpl })
    assert.equal(malformed.source, 'download', '摘要格式错误时应重新下载')

    // 缓存内容被篡改（摘要不匹配）：重新下载并恢复原内容
    await fsp.appendFile(cached, 'tampered')
    const tampered = await ensureKernelBinary({ config: { kernelDownloadBase: server.url }, stateDir, localResolver: () => '', fetchImpl })
    assert.equal(tampered.source, 'download', '缓存内容与摘要不一致时应重新下载')
    assert.deepEqual(await fsp.readFile(cached), payload)
  } finally {
    await server.close()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('ensureKernelBinary：allowUnverifiedKernel 无 SHA256SUMS 时也写 sidecar，后续复用缓存不重下', async (t) => {
  if (process.platform === 'win32') return t.skip('假内核是 POSIX shebang 脚本，Windows 不能直接执行')
  const payload = fakeKernelScript(FAKE_DEFAULT_KERNEL_VERSION)
  const server = await startFileServer({ payload }) // startFileServer 不提供 SHA256SUMS（404/其它）
  const root = await makeTempDir()
  const stateDir = path.join(root, 'state')
  // 构造只给二进制、不给 SHA256SUMS 的 fetchImpl
  const buf = payload
  const fetchImpl = async (url) => {
    if (String(url).includes('SHA256SUMS')) return { ok: false, status: 404, text: async () => '' }
    return { ok: true, status: 200, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) }
  }
  let downloads = 0
  const countingFetch = async (url, init) => {
    if (!String(url).includes('SHA256SUMS')) downloads += 1
    return fetchImpl(url, init)
  }
  try {
    const cfg = { kernelDownloadBase: 'https://example.invalid/releases', allowUnverifiedKernel: true }
    const first = await ensureKernelBinary({ config: cfg, stateDir, localResolver: () => '', fetchImpl: countingFetch })
    assert.equal(first.source, 'download')
    assert.equal(downloads, 1)
    // sidecar 已写入（自算摘要作为本地缓存完整性记录）
    assert.match(await fsp.readFile(`${first.binary}.sha256`, 'utf8'), /^[a-f0-9]{64}\s/)
    const second = await ensureKernelBinary({ config: cfg, stateDir, localResolver: () => '', fetchImpl: countingFetch })
    assert.equal(second.source, 'cache', '第二次应复用缓存而不是每次重下')
    assert.equal(downloads, 1, 'allowUnverifiedKernel 放行后缓存可复用，不应重复下载')
  } finally {
    await server.close()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('ensureKernelBinary：并发同 stateDir 串行化 + 锁与临时文件无残留 + localResolver 指向缓存不绕过摘要校验', async (t) => {
  if (process.platform === 'win32') return t.skip('假内核是 POSIX shebang 脚本，Windows 不能直接执行')
  const payload = fakeKernelScript(FAKE_DEFAULT_KERNEL_VERSION)
  const sum = createHash('sha256').update(payload).digest('hex')
  const server = await startFileServer({ payload })
  const root = await makeTempDir()
  const stateDir = path.join(root, 'state')
  let downloads = 0
  const fetchImpl = async (url) => {
    if (String(url).includes('SHA256SUMS')) return { ok: true, status: 200, text: async () => `${sum}  ${kernelAssetName()}\n` }
    downloads += 1
    return { ok: true, status: 200, arrayBuffer: async () => payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength) }
  }
  try {
    const cfg = { kernelDownloadBase: server.url }
    // 预放超过 1 小时的陈旧临时残片，验证会被清扫
    const cacheDir = path.dirname(kernelCachePath(stateDir))
    await fsp.mkdir(cacheDir, { recursive: true })
    const staleTmp = `${kernelCachePath(stateDir)}.download-99999-stale`
    await fsp.writeFile(staleTmp, 'stale')
    const oldTime = new Date(Date.now() - 2 * 3600 * 1000)
    await fsp.utimes(staleTmp, oldTime, oldTime)

    // 并发两次调用同一 stateDir：都被串行化，只下一次，另一个直接复用缓存
    const [a, b] = await Promise.all([
      ensureKernelBinary({ config: cfg, stateDir, localResolver: () => '', fetchImpl }),
      ensureKernelBinary({ config: cfg, stateDir, localResolver: () => '', fetchImpl }),
    ])
    assert.ok(a.source === 'download' && b.source === 'cache' || a.source === 'cache' && b.source === 'download', `a=${a.source} b=${b.source}`)
    assert.equal(downloads, 1)
    const entries = await fsp.readdir(cacheDir)
    assert.ok(!entries.some((n) => n.includes('.download-') || n.includes('.sha256.tmp-') || n.endsWith('.lock')), `残留临时/锁文件: ${entries}`)

    // localResolver 返回缓存路径本身：缓存被篡改时不允许绕过 .sha256 严格检查
    await fsp.appendFile(kernelCachePath(stateDir), 'corrupt-by-external')
    const tampered = await ensureKernelBinary({ config: cfg, stateDir, localResolver: () => kernelCachePath(stateDir), fetchImpl })
    assert.equal(tampered.source, 'download', 'localResolver 返回缓存路径也不能跳过摘要校验')
  } finally {
    await server.close()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('ensureKernelBinary：下载失败 → 返回空 binary + error（不抛异常）', async () => {
  const server = await startFileServer({ payload: makePayload(1024) })
  const root = await makeTempDir()
  const stateDir = path.join(root, 'state')
  const logs = []
  try {
    const res = await ensureKernelBinary({
      config: { kernelDownloadBase: `${server.url}/no-such-asset` },
      stateDir,
      log: (level, msg) => logs.push(`${level}:${msg}`),
      localResolver: () => '',
    })
    assert.equal(res.binary, '')
    assert.equal(res.source, 'none')
    // 测试服务器不校验路径，会返回 1024 字节的小 payload → 被判定为「不是内核二进制」
    assert.ok(res.error && /下载内容过小|HTTP \d+/.test(res.error), `错误应说明原因：${res.error}`)
    assert.ok(logs.some((l) => l.startsWith('warn:')), '应当有 warn 日志')
  } finally {
    await server.close()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('ensureKernelBinary：显式 config.kernel 优先', async () => {
  const root = await makeTempDir()
  const fake = path.join(root, 'my-tts-kernel')
  await fsp.writeFile(fake, 'x', { mode: 0o755 })
  try {
    const res = await ensureKernelBinary({ config: { kernel: fake }, stateDir: root, localResolver: ({ kernel }) => kernel || '' })
    assert.equal(res.binary, fake)
    assert.equal(res.source, 'config')
  } finally {
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('resolveKernelBinary：TTS_KERNEL 优先，旧 DSH_DL_KERNEL 仍兼容', async () => {
  const root = await makeTempDir()
  const fake = path.join(root, 'my-tts-kernel')
  await fsp.writeFile(fake, 'x', { mode: 0o755 })
  const oldTts = process.env.TTS_KERNEL
  const oldDsh = process.env.DSH_DL_KERNEL
  try {
    process.env.TTS_KERNEL = fake
    delete process.env.DSH_DL_KERNEL
    assert.equal(resolveKernelBinary({}), fake)
    delete process.env.TTS_KERNEL
    process.env.DSH_DL_KERNEL = fake
    assert.equal(resolveKernelBinary({}), fake, '旧环境变量仍应兼容')
  } finally {
    if (oldTts === undefined) delete process.env.TTS_KERNEL
    else process.env.TTS_KERNEL = oldTts
    if (oldDsh === undefined) delete process.env.DSH_DL_KERNEL
    else process.env.DSH_DL_KERNEL = oldDsh
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('kernelAssetName：插件平台键 → 内核 Release 资产名（x64 映射 amd64 / win32 映射 windows）', () => {
  assert.equal(kernelAssetName('linux', 'arm64'), 'tts-kernel-linux-arm64')
  assert.equal(kernelAssetName('linux', 'x64'), 'tts-kernel-linux-amd64')
  assert.equal(kernelAssetName('darwin', 'arm64'), 'tts-kernel-darwin-arm64')
  assert.equal(kernelAssetName('darwin', 'x64'), 'tts-kernel-darwin-amd64')
  assert.equal(kernelAssetName('win32', 'x64'), 'tts-kernel-windows-amd64.exe')
  assert.equal(kernelAssetName('win32', 'arm64'), 'tts-kernel-windows-arm64.exe')
  assert.equal(kernelAssetName('linux', 'ia32'), 'tts-kernel-linux-386')
  assert.equal(kernelAssetName('win32', 'ia32'), 'tts-kernel-windows-386.exe')
  // Android 资产：android-arm64 / android-arm / android-amd64 / android-386
  assert.equal(kernelAssetName('android', 'arm64'), 'tts-kernel-android-arm64')
  assert.equal(kernelAssetName('android', 'x64'), 'tts-kernel-android-amd64')
  assert.equal(kernelAssetName('android', 'ia32'), 'tts-kernel-android-386')
})

test('platformKey：x86（ia32）平台键为 linux-x86 / win32-x86（不再误判成 x64）', () => {
  assert.equal(platformKey('linux', 'x64'), 'linux-x64')
  assert.equal(platformKey('linux', 'arm64'), 'linux-arm64')
  assert.equal(platformKey('linux', 'ia32'), 'linux-x86')
  assert.equal(platformKey('win32', 'ia32'), 'win32-x86')
  assert.equal(platformKey('win32', 'x64'), 'win32-x64')
  assert.equal(platformKey('darwin', 'x64'), 'darwin-x64')
  assert.equal(platformKey('android', 'arm64'), 'android-arm64')
})

test('ensureKernelBinary：默认按 kernelVersion pin 下载（releases/download/<ver>/<asset>）', async (t) => {
  if (process.platform === 'win32') return t.skip('假内核是 POSIX shebang 脚本，Windows 不能直接执行')
  const root = await makeTempDir()
  const stateDir = path.join(root, 'state')
  const buf = fakeKernelScript('9.9.9')
  const sum = createHash('sha256').update(buf).digest('hex')
  let seen = ''
  const fetchImpl = async (url) => {
    if (String(url).includes('SHA256SUMS')) {
      return { ok: true, status: 200, text: async () => `${sum}  ${kernelAssetName()}\n` }
    }
    seen = String(url)
    return { ok: true, status: 200, arrayBuffer: async () => buf }
  }
  try {
    assert.match(DEFAULT_KERNEL_VERSION, /^v\d+\.\d+\.\d+$/)
    const res = await ensureKernelBinary({ config: { kernelVersion: 'v9.9.9' }, stateDir, fetchImpl, localResolver: () => '' })
    assert.equal(res.source, 'download')
    assert.ok(seen.includes('/releases/download/v9.9.9/'), `应走 pin 的 tag URL：${seen}`)
    assert.ok(seen.endsWith(kernelAssetName()), `资产名应匹配平台：${seen}`)

    // kernelVersion='' → 跟 latest
    await ensureKernelBinary({ config: { kernelVersion: '' }, stateDir: path.join(root, 'state2'), fetchImpl, localResolver: () => '' })
    assert.ok(seen.includes('/releases/latest/download/'), `空版本应走 latest：${seen}`)
  } finally {
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('内核版本兼容：同主版本（0.x 同次版本）即兼容，不要求逐位相等', () => {
  assert.deepEqual(parseKernelVersion('tts-kernel 0.6.0'), [0, 6, 0])
  assert.deepEqual(parseKernelVersion('v1.2.3'), [1, 2, 3])
  assert.equal(parseKernelVersion('abc'), null)
  assert.equal(isKernelVersionCompatible('0.6.0', 'v0.6.0'), true)
  assert.equal(isKernelVersionCompatible('0.6.9', 'v0.6.0'), true)
  assert.equal(isKernelVersionCompatible('0.6.0', 'v0.6.3'), false, '低于期望的 patch 不接受')
  assert.equal(isKernelVersionCompatible('0.5.9', 'v0.6.0'), false)
  assert.equal(isKernelVersionCompatible('0.7.0', 'v0.6.0'), false)
  assert.equal(isKernelVersionCompatible('1.0.0', 'v0.6.0'), false)
  assert.equal(isKernelVersionCompatible('1.9.9', 'v1.2.0'), true)
  assert.equal(isKernelVersionCompatible('1.2.0', 'v1.9.9'), false)
  assert.equal(isKernelVersionCompatible('1.2.0', 'v2.0.0'), false)
  assert.equal(isKernelVersionCompatible('', 'v0.6.0'), false)
})

test('ensureKernelBinary：找到兼容内核就复用（同系列非破坏性更新），不兼容则跳过重新获取', async (t) => {
  if (process.platform === 'win32') return t.skip('假内核是 POSIX shebang 脚本，Windows 不能直接执行')
  const root = await makeTempDir()
  const mk = async (name, version) => {
    const p = path.join(root, name)
    await fsp.writeFile(p, `#!/bin/sh\necho "tts-kernel ${version}"\n`, { mode: 0o755 })
    await fsp.chmod(p, 0o755)
    return p
  }
  try {
    // 期望 0.6.0，实际 0.6.7 → 兼容，直接复用
    const compat = await mk('tts-kernel-compat', '0.6.7')
    const r1 = await ensureKernelBinary({ config: { kernelVersion: 'v0.6.0' }, stateDir: path.join(root, 's1'), localResolver: () => compat })
    assert.equal(r1.binary, compat)
    assert.equal(r1.source, 'local')
    assert.equal(r1.version, '0.6.7')

    // 期望 0.6.0，实际 0.5.9 → 不兼容，跳过本地去下载（用自定义 base 模拟下载）
    const incompat = await mk('tts-kernel-old', '0.5.9')
    const buf = fakeKernelScript('0.6.0')
    let seen = ''
    const bufSum = createHash('sha256').update(buf).digest('hex')
    const r2 = await ensureKernelBinary({
      config: { kernelVersion: 'v0.6.0', kernelDownloadBase: 'https://example.invalid/releases' },
      stateDir: path.join(root, 's2'),
      localResolver: () => incompat,
      fetchImpl: async (url) => {
        if (String(url).endsWith('/SHA256SUMS')) return { ok: true, status: 200, text: async () => `${bufSum}  ${kernelAssetName()}\n` }
        seen = String(url)
        return { ok: true, status: 200, arrayBuffer: async () => buf }
      },
    })
    assert.equal(r2.source, 'download')
    assert.ok(seen.includes('/tts-kernel-'), `应尝试下载：${seen}`)
  } finally {
    await fsp.rm(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// KernelClient 回执匹配（插件 ↔ 内核协议的关键不变量）：
//  - 内核 0.6.0+ 在回执里回显 rid → 插件按 rid 精确匹配；
//  - 旧内核不回 rid → 退回 FIFO，已超时的槽吃掉自己的迟到回执；
//  - 无论哪种，迟到/多余的回执都不能错配给后续请求（曾导致 list 收到 error → 界面任务被清空），
//    拿不到列表时 list() 必须返回 null（调用方保留缓存）而不是 []。
// ---------------------------------------------------------------------------

/** 假内核：读 stdin 的 NDJSON 请求，按 op 决定回执时机；默认回显 rid。 */
function fakeServeScript() {
  return `#!/usr/bin/env node
const delays = { list: Number(process.env.FAKE_LIST_DELAY_MS || 0) }
const noReply = new Set(String(process.env.FAKE_NO_REPLY || '').split(',').filter(Boolean))
const noRid = process.env.FAKE_NO_RID === '1'
let buf = ''
let chain = Promise.resolve()
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  let i
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i).trim()
    buf = buf.slice(i + 1)
    if (!line) continue
    const req = JSON.parse(line)
    if (noReply.has(req.op)) continue
    if (process.env.FAKE_REJECT_RID === '1' && req.rid) {
      chain = chain.then(() => new Promise((resolve) => setTimeout(() => {
        process.stdout.write(JSON.stringify({ ev: 'error', message: 'unknown field "rid"：NDJSON 只接受 op/id/url/urls/rate/options/detail' }) + '\\n')
        resolve()
      }, 0)))
      continue
    }
    const reply = () => {
      const rid = noRid ? {} : { rid: req.rid }
      if (req.op === 'list') process.stdout.write(JSON.stringify({ ev: 'list', tasks: [{ id: 'dl_1', status: 'completed' }], ...rid }) + '\\n')
      else if (req.op === 'add') process.stdout.write(JSON.stringify({ ev: 'added', id: 'dl_new', ids: ['dl_new'], failed: [], errors: [], ...rid }) + '\\n')
      else process.stdout.write(JSON.stringify({ ev: 'ok', op: req.op, id: req.id, ...rid }) + '\\n')
    }
    // 模拟真实内核的串行处理：回执严格按请求顺序发出（每条可带自己的处理耗时）
    const d = delays[req.op] || 0
    chain = chain.then(() => new Promise((resolve) => setTimeout(() => { reply(); resolve() }, d)))
  }
})
`
}

async function startFakeKernelClient(env = {}) {
  const root = await makeTempDir()
  const bin = path.join(root, 'fake-kernel')
  await fsp.writeFile(bin, fakeServeScript(), { mode: 0o755 })
  const events = []
  const logs = []
  const client = new KernelClient({
    binary: bin,
    stateDir: path.join(root, 'state'),
    onEvent: (ev) => events.push(ev),
    log: (level, msg) => logs.push(`${level}: ${msg}`),
    listTimeoutMs: 300,
  })
  const prev = {}
  for (const [k, v] of Object.entries(env)) { prev[k] = process.env[k]; process.env[k] = v }
  client.start()
  return {
    client,
    events,
    logs,
    async cleanup() {
      await client.stop()
      for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
      await fsp.rm(root, { recursive: true, force: true })
    },
  }
}

test('KernelClient（rid）：超时请求的迟到回执按 rid 丢弃，不会错配给后续请求', async (t) => {
  if (process.platform === 'win32') return t.skip('需要可执行的 shebang 脚本')
  const { client, logs, cleanup } = await startFakeKernelClient({ FAKE_LIST_DELAY_MS: '600' })
  try {
    const first = await client.request({ op: 'list' }, 300)
    assert.equal(first.ev, 'timeout')
    const second = await client.request({ op: 'pause', id: 'dl_1' }, 5000)
    assert.equal(second.ev, 'ok')
    assert.equal(second.op, 'pause', '必须拿到自己的回执，而不是上面那条迟到的 list')
    assert.equal(second.id, 'dl_1')
    await new Promise((r) => setTimeout(r, 700)) // 等迟到的 list 回执到达并被丢弃
    assert.ok(logs.some((l) => /丢弃迟到回执/.test(l)), `应记录迟到回执被丢弃：${JSON.stringify(logs)}`)
    const third = await client.request({ op: 'resume', id: 'dl_1' }, 5000)
    assert.equal(third.op, 'resume')
  } finally {
    await cleanup()
  }
})

test('KernelClient（旧内核无 rid）：退回 FIFO，超时槽吃掉自己的迟到回执', async (t) => {
  if (process.platform === 'win32') return t.skip('需要可执行的 shebang 脚本')
  const { client, cleanup } = await startFakeKernelClient({ FAKE_LIST_DELAY_MS: '600', FAKE_NO_RID: '1' })
  try {
    const first = await client.request({ op: 'list' }, 300)
    assert.equal(first.ev, 'timeout')
    const second = await client.request({ op: 'pause', id: 'dl_1' }, 5000)
    assert.equal(second.ev, 'ok')
    assert.equal(second.op, 'pause')
    const third = await client.request({ op: 'cancel', id: 'dl_1' }, 5000)
    assert.equal(third.op, 'cancel')
  } finally {
    await cleanup()
  }
})

test('KernelClient：list 拿不到回执时返回 null（调用方保留缓存），不是空数组', async (t) => {
  if (process.platform === 'win32') return t.skip('需要可执行的 shebang 脚本')
  const { client, cleanup } = await startFakeKernelClient({ FAKE_NO_REPLY: 'list' })
  try {
    const list = await client.list()
    assert.equal(list, null, '超时/异常时必须是 null，不能是 []（否则界面会被清空）')
    // 内核永不回 list 时，后续请求仍必须拿到自己的回执（rid 精确匹配，不被丢回执的槽吃掉）
    const ok = await client.request({ op: 'cancel', id: 'dl_1' }, 5000)
    assert.equal(ok.ev, 'ok')
    assert.equal(ok.op, 'cancel')
  } finally {
    await cleanup()
  }
})

test('KernelClient：长操作（add/resolve）在途时，后续请求的等待时间顺延', async (t) => {
  if (process.platform === 'win32') return t.skip('需要可执行的 shebang 脚本')
  const { client, cleanup } = await startFakeKernelClient({ FAKE_LIST_DELAY_MS: '400' })
  try {
    const long = client.request({ op: 'add', urls: ['http://x/y'] }, 5000)
    const started = Date.now()
    const list = await client.list() // 自身只有 300ms，但有长操作在途 → 顺延
    const elapsed = Date.now() - started
    assert.ok(Array.isArray(list), `应拿到列表而不是超时：${JSON.stringify(list)}`)
    assert.ok(elapsed >= 300, `等待时间应顺延（实际 ${elapsed}ms）`)
    const added = await long
    assert.equal(added.ev, 'added')
  } finally {
    await cleanup()
  }
})

test('KernelClient：旧内核拒绝 rid 时自动回退为不带 rid 重发', async (t) => {
  if (process.platform === 'win32') return t.skip('需要可执行的 shebang 脚本')
  const { client, logs, cleanup } = await startFakeKernelClient({ FAKE_REJECT_RID: '1' })
  try {
    const first = await client.request({ op: 'pause', id: 'dl_1' }, 5000)
    assert.equal(first.ev, 'ok', `应透明重发并拿到回执：${JSON.stringify(first)}`)
    assert.equal(first.op, 'pause')
    assert.ok(logs.some((l) => /不支持请求关联 id/.test(l)), `应记录回退：${JSON.stringify(logs)}`)
    // 之后不再带 rid，直接成功
    const second = await client.request({ op: 'resume', id: 'dl_1' }, 5000)
    assert.equal(second.ev, 'ok')
    assert.equal(second.op, 'resume')
    const list = await client.list()
    assert.ok(Array.isArray(list) && list.length === 1, `list 应正常：${JSON.stringify(list)}`)
  } finally {
    await cleanup()
  }
})

test('ensureKernelBinary：版本探测异步执行，不阻塞事件循环（启动卡顿回归）', async (t) => {
  if (process.platform === 'win32') return t.skip('假内核是 POSIX shebang 脚本，Windows 不能直接执行')
  const root = await makeTempDir()
  const bin = path.join(root, 'slow-kernel')
  // 模拟「exec 慢」的内核：1s 后才报版本。若用 spawnSync，整个事件循环会被冻结 1s
  await fsp.writeFile(bin, '#!/bin/sh\nsleep 1\necho "tts-kernel 0.6.0"\n', { mode: 0o755 })
  let ticks = 0
  const timer = setInterval(() => { ticks += 1 }, 50)
  const started = Date.now()
  try {
    const res = await ensureKernelBinary({
      config: { kernelVersion: 'v0.6.0' },
      stateDir: path.join(root, 'state'),
      localResolver: () => bin,
    })
    const elapsed = Date.now() - started
    assert.equal(res.binary, bin, '应复用时延后报出版本的内核')
    assert.equal(res.source, 'local')
    assert.ok(elapsed >= 900, `应等版本探测完成（实际 ${elapsed}ms）`)
    assert.ok(ticks >= 5, `版本探测期间事件循环必须保持运转（ticks=${ticks}）`)
  } finally {
    clearInterval(timer)
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('ensureKernelBinary：自带内核缺少可执行位时自动补权限，不落入网络下载', async (t) => {
  if (process.platform === 'win32') return t.skip('Windows 没有可执行位语义')
  const root = await makeTempDir()
  const bin = path.join(root, 'noexec-kernel')
  await fsp.writeFile(bin, '#!/bin/sh\necho "tts-kernel 0.6.0"\n', { mode: 0o644 })
  const st0 = await fsp.stat(bin)
  assert.equal(st0.mode & 0o111, 0, '前置条件：初始没有可执行位')
  try {
    const res = await ensureKernelBinary({
      config: { kernelVersion: 'v0.6.0' },
      stateDir: path.join(root, 'state'),
      localResolver: () => bin,
    })
    assert.equal(res.binary, bin)
    assert.equal(res.source, 'local', '补权限后应直接可用，而不是去网络下载')
    const st = await fsp.stat(bin)
    assert.ok((st.mode & 0o111) !== 0, '应自动补上可执行位')
  } finally {
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('ensureKernelBinary：SHA256SUMS 缺失/不匹配默认 fail-closed（发布摘要校验）', async (t) => {
  if (process.platform === 'win32') return t.skip('假内核是 POSIX shebang 脚本，Windows 不能直接执行')
  const root = await makeTempDir()
  const buf = fakeKernelScript('0.6.0')
  const wrong = '0'.repeat(64)
  const mkFetch = (sumsText) => async (url) => {
    if (String(url).includes('SHA256SUMS')) return sumsText === null ? { ok: false, status: 404 } : { ok: true, status: 200, text: async () => sumsText }
    return { ok: true, status: 200, arrayBuffer: async () => buf }
  }
  try {
    // 缺失
    const missing = await ensureKernelBinary({ config: { kernelVersion: 'v0.6.0' }, stateDir: path.join(root, 's1'), localResolver: () => '', fetchImpl: mkFetch(null) })
    assert.equal(missing.source, 'none')
    assert.match(String(missing.error), /SHA256SUMS/)
    // 不匹配
    const bad = await ensureKernelBinary({ config: { kernelVersion: 'v0.6.0' }, stateDir: path.join(root, 's2'), localResolver: () => '', fetchImpl: mkFetch(`${wrong}  ${kernelAssetName()}\n`) })
    assert.equal(bad.source, 'none')
    assert.match(String(bad.error), /SHA-256 校验失败/)
    // 显式 allowUnverifiedKernel 才放行（仅测试显式配置）
    const allowed = await ensureKernelBinary({ config: { kernelVersion: 'v0.6.0', allowUnverifiedKernel: true }, stateDir: path.join(root, 's3'), localResolver: () => '', fetchImpl: mkFetch(null) })
    assert.equal(allowed.source, 'download')
  } finally {
    await fsp.rm(root, { recursive: true, force: true })
  }
})
