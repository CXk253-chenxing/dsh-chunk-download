// SPDX-License-Identifier: MIT
// 内核自动获取：本地没有时从 Release 下载并缓存；失败时给出可读错误。
import test from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { ensureKernelBinary, DEFAULT_KERNEL_DOWNLOAD_BASE, kernelAssetName, kernelCachePath, platformKey, DEFAULT_KERNEL_VERSION } from '../lib/kernel.js'
import { makePayload, makeTempDir, startFileServer } from './helpers.mjs'

test('ensureKernelBinary：本地没有 → 从 Release 下载 → 缓存复用', async () => {
  const payload = makePayload(1024 * 1024 + 128) // 源码里小于 1MB 的响应会被当成错误页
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
  const fake = path.join(root, 'my-dsh-dl')
  await fsp.writeFile(fake, 'x', { mode: 0o755 })
  try {
    const res = await ensureKernelBinary({ config: { kernel: fake }, stateDir: root, localResolver: ({ kernel }) => kernel || '' })
    assert.equal(res.binary, fake)
    assert.equal(res.source, 'config')
  } finally {
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('kernelAssetName：插件平台键 → 内核 Release 资产名（x64 映射 amd64 / win32 映射 windows）', () => {
  assert.equal(kernelAssetName('linux', 'arm64'), 'dsh-dl-linux-arm64')
  assert.equal(kernelAssetName('linux', 'x64'), 'dsh-dl-linux-amd64')
  assert.equal(kernelAssetName('darwin', 'arm64'), 'dsh-dl-darwin-arm64')
  assert.equal(kernelAssetName('darwin', 'x64'), 'dsh-dl-darwin-amd64')
  assert.equal(kernelAssetName('win32', 'x64'), 'dsh-dl-windows-amd64.exe')
  assert.equal(kernelAssetName('win32', 'arm64'), 'dsh-dl-windows-arm64.exe')
  assert.equal(kernelAssetName('linux', 'ia32'), 'dsh-dl-linux-386')
  assert.equal(kernelAssetName('win32', 'ia32'), 'dsh-dl-windows-386.exe')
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
  const buf = Buffer.alloc(1024 * 1024 + 32, 7)
  let seen = ''
  const fetchImpl = async (url) => {
    seen = String(url)
    return { ok: true, status: 200, arrayBuffer: async () => buf }
  }
  try {
    assert.match(DEFAULT_KERNEL_VERSION, /^v\d+\.\d+\.\d+$/)
    const res = await ensureKernelBinary({ config: { kernelVersion: 'v9.9.9' }, stateDir, fetchImpl, localResolver: () => '' })
    assert.equal(res.source, 'download')
    assert.ok(seen.includes('/releases/download/v9.9.9/'), `应走 pin 的 tag URL：${seen}`)
    assert.ok(DEFAULT_KERNEL_DOWNLOAD_BASE.startsWith('https://github.com/CXk253-chenxing/tts-kernel/'), `默认下载源应指向新仓库 tts-kernel：${DEFAULT_KERNEL_DOWNLOAD_BASE}`)
    assert.ok(seen.endsWith(kernelAssetName()), `资产名应匹配平台：${seen}`)

    // kernelVersion='' → 跟 latest
    await ensureKernelBinary({ config: { kernelVersion: '' }, stateDir: path.join(root, 'state2'), fetchImpl, localResolver: () => '' })
    assert.ok(seen.includes('/releases/latest/download/'), `空版本应走 latest：${seen}`)
  } finally {
    await fsp.rm(root, { recursive: true, force: true })
  }
})
