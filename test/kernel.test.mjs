// SPDX-License-Identifier: MIT
// 内核自动获取：本地没有时从 Release 下载并缓存；失败时给出可读错误。
import test from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { ensureKernelBinary, resolveKernelBinary, kernelAssetName, kernelCachePath, platformKey, DEFAULT_KERNEL_VERSION, parseKernelVersion, isKernelVersionCompatible } from '../lib/kernel.js'
import { makePayload, makeTempDir, startFileServer } from './helpers.mjs'

/** 生成一个 >1MB 的可执行假内核（打印指定版本），用于下载/缓存/版本校验测试。 */
function fakeKernelScript(version) {
  const head = `#!/bin/sh\necho "tts-kernel ${version}"\n`
  return Buffer.concat([Buffer.from(head), Buffer.alloc(1024 * 1024 + 64, 0x23)])
}

test('ensureKernelBinary：本地没有 → 从 Release 下载 → 缓存复用', async () => {
  const payload = fakeKernelScript('0.6.0') // >1MB 且是可执行脚本（能响应 version）
  const server = await startFileServer({ payload })
  const root = await makeTempDir()
  const stateDir = path.join(root, 'state')
  try {
    const first = await ensureKernelBinary({
      config: { kernelDownloadBase: server.url },
      stateDir,
      localResolver: () => '',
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
    })
    assert.equal(second.source, 'cache')
    assert.equal(second.binary, first.binary)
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
})

test('platformKey：x86（ia32）平台键为 linux-x86 / win32-x86（不再误判成 x64）', () => {
  assert.equal(platformKey('linux', 'x64'), 'linux-x64')
  assert.equal(platformKey('linux', 'arm64'), 'linux-arm64')
  assert.equal(platformKey('linux', 'ia32'), 'linux-x86')
  assert.equal(platformKey('win32', 'ia32'), 'win32-x86')
  assert.equal(platformKey('win32', 'x64'), 'win32-x64')
  assert.equal(platformKey('darwin', 'x64'), 'darwin-x64')
})

test('ensureKernelBinary：默认按 kernelVersion pin 下载（releases/download/<ver>/<asset>）', async () => {
  const root = await makeTempDir()
  const stateDir = path.join(root, 'state')
  const buf = fakeKernelScript('9.9.9')
  let seen = ''
  const fetchImpl = async (url) => {
    if (String(url).includes('SHA256SUMS')) return { ok: false, status: 404 }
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

test('ensureKernelBinary：找到兼容内核就复用（同系列非破坏性更新），不兼容则跳过重新获取', async () => {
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
    const buf = Buffer.alloc(1024 * 1024 + 16, 3)
    let seen = ''
    const r2 = await ensureKernelBinary({
      config: { kernelVersion: 'v0.6.0', kernelDownloadBase: 'https://example.invalid/releases' },
      stateDir: path.join(root, 's2'),
      localResolver: () => incompat,
      fetchImpl: async (url) => { seen = String(url); return { ok: true, status: 200, arrayBuffer: async () => buf } },
    })
    assert.equal(r2.source, 'download')
    assert.ok(seen.includes('/tts-kernel-'), `应尝试下载：${seen}`)
  } finally {
    await fsp.rm(root, { recursive: true, force: true })
  }
})
