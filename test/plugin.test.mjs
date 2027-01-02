/**
 * 插件层测试：用一个假的 ctx 把 index.js 装起来，验证
 *  - 四个工具注册成功、参数 schema 只用 harness 允许的关键字；
 *  - 系统提示词注入；
 *  - 真的能调用 chunk_download / status / control / wait 把文件下下来。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import path from 'node:path'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import zlib from 'node:zlib'
import { createHash } from 'node:crypto'

import { apply, name as pluginName, inject } from '../index.js'
import { kernelAssetName, kernelCachePath } from '../lib/kernel.js'
import { makePayload, makeTempDir, startFileServer } from './helpers.mjs'

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex')

/** 极简 ServerResponse 替身：只实现插件用到的 writeHead / end。 */
function makeMockResponse() {
  let resolveDone
  const done = new Promise((resolve) => { resolveDone = resolve })
  const res = {
    status: 0,
    headers: null,
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers },
    end(body) { this.body = String(body ?? ''); resolveDone() },
  }
  return { res, wait: () => done }
}

/** 极简 IncomingMessage 替身：POST body 走 async iterable。 */
function makeMockRequest(payload) {
  const body = Buffer.from(JSON.stringify(payload))
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json', host: '127.0.0.1:36969', origin: 'http://127.0.0.1:36969' },
    async *[Symbol.asyncIterator]() { yield body },
  }
}

/** harness 的 JSON Schema 子集（dsh-tools/json-schema）允许的关键字 */
const SCHEMA_KEYWORDS = new Set([
  'type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const',
  'description', 'title', 'default', 'examples',
])

function validateSchemaKeywords(schema, where = 'schema') {
  if (Array.isArray(schema)) {
    schema.forEach((item, index) => validateSchemaKeywords(item, `${where}[${index}]`))
    return
  }
  if (!schema || typeof schema !== 'object') return
  for (const [key, value] of Object.entries(schema)) {
    assert.ok(SCHEMA_KEYWORDS.has(key), `${where} 出现 harness 不支持的关键字：${key}`)
    if (key === 'oneOf') value.forEach((item, index) => validateSchemaKeywords(item, `${where}.oneOf[${index}]`))
    if (key === 'properties') {
      for (const [prop, sub] of Object.entries(value)) validateSchemaKeywords(sub, `${where}.properties.${prop}`)
    }
    if (key === 'items') validateSchemaKeywords(value, `${where}.items`)
  }
}

function createFakeContext() {
  const tools = new Map()
  const promptSections = []
  const disposers = []
  const routes = new Map()
  const ctx = {
    tools: {
      register(definition) {
        assert.ok(!tools.has(definition.name), `工具重名：${definition.name}`)
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
    effect(execute) {
      const disposer = execute()
      if (typeof disposer === 'function') disposers.push(disposer)
      return () => {}
    },
    inject(deps, callback) {
      const inner = {
        effect(execute) {
          const disposer = execute()
          if (typeof disposer === 'function') disposers.push(disposer)
          return () => {}
        },
        systemPrompt: {
          section(section) {
            promptSections.push(section)
            return () => {}
          },
        },
        webServer: {
          register(route) {
            routes.set(route.path, route.handler)
            return () => routes.delete(route.path)
          },
        },
      }
      callback(inner)
    },
    logger: {
      info() {},
      warn() {},
      error() {},
    },
  }
  return { ctx, tools, promptSections, routes, dispose: async () => { for (const fn of disposers.reverse()) await fn() } }
}

test('插件注册：九个工具 + 合法 schema + 系统提示词', async () => {
  assert.equal(pluginName, 'chunk-download')
  assert.deepEqual(inject, ['tools'])

  const { ctx, tools, promptSections, dispose } = createFakeContext()
  apply(ctx, { notifyOnComplete: false })
  try {
    assert.deepEqual([...tools.keys()].sort(), [
      'chunk_download',
      'chunk_download_bt',
      'chunk_download_control',
      'chunk_download_probe',
      'chunk_download_resolve',
      'chunk_download_rpc',
      'chunk_download_status',
      'chunk_download_verify',
      'chunk_download_wait',
    ])
    for (const tool of tools.values()) {
      assert.ok(tool.description.length > 10, `${tool.name} 缺少描述`)
      assert.equal(tool.parameters.type, 'object')
      validateSchemaKeywords(tool.parameters, `${tool.name}.parameters`)
      validateSchemaKeywords(tool.output.schema, `${tool.name}.output.schema`)
      assert.equal(typeof tool.execute, 'function')
      assert.equal(typeof tool.output.render, 'function')
    }
    const downloadSchema = tools.get('chunk_download').parameters
    assert.equal(downloadSchema.required, undefined, 'url / urls 二选一，不能硬性 required')
    for (const key of ['url', 'urls', 'sha256', 'checksum', 'dir', 'connections', 'waitMs', 'mirrors', 'stripeMirrors', 'subtitles', 'audioLang', 'tlsCAFile', 'tlsClientCert', 'tlsClientKey', 'tlsInsecureSkipVerify', 'netrc', 'netrcFile', 'digestAuth', 'ntlmAuth', 'startAt', 'autoMirror', 'httpMode', 'h3Connections', 'h3CongestionControl', 'h3MaxStreamWindow', 'h3MaxConnWindow', 'cookies', 'saveCookies', 'btFiles', 'ed2kServers']) {
      assert.ok(downloadSchema.properties[key], `缺少参数 ${key}`)
    }
    for (const key of ['resolver', 'resolverScript', 'jsRuntime', 'nodePath', 'recursive', 'trackers', 'trackerSubscriptions', 'autoSeed', 'autoExtract', 'category', 'autoClassify', 'postScript', 'webhooks', 'githubMirror', 'muxMode', 'ftpsInsecure']) {
      assert.ok(downloadSchema.properties[key], `缺少 0.6.0 新参数 ${key}`)
    }
    assert.equal(downloadSchema.properties.resolver.enum.includes('ytdlp'), true)
    assert.equal(downloadSchema.properties.httpMode.enum.includes('h3'), true)
    assert.equal(downloadSchema.properties.h3CongestionControl.enum.includes('prague'), true)
    assert.equal(downloadSchema.properties.muxMode.enum.includes('purego'), true)
    assert.deepEqual(tools.get('chunk_download_control').parameters.properties.action.enum, [
      'pause', 'resume', 'retry', 'cancel', 'remove', 'export', 'pauseAll', 'resumeAll', 'clear', 'limit', 'node-status', 'install-node', 'helper-status', 'install-helper',
    ])
    assert.deepEqual(tools.get('chunk_download_control').parameters.properties.name.enum, ['yt-dlp'])

    assert.equal(promptSections.length, 1, '应注入一段"优先用本插件下载"的系统提示')
    assert.match(promptSections[0].text, /chunk_download/)
    assert.equal(promptSections[0].name, 'chunk-download:prefer')
  } finally {
    await dispose()
  }
})

test('端到端：chunk_download 下载 → status 查进度 → wait 完成', async () => {
  const payload = makePayload(8 * 1024 * 1024)
  const server = await startFileServer({ payload, chunkDelayMs: 1 })
  const root = await makeTempDir()
  const { ctx, tools, dispose } = createFakeContext()
  apply(ctx, { dir: path.join(root, 'out'), stateDir: path.join(root, 'state'), connections: 4, notifyOnComplete: false })
  const download = tools.get('chunk_download')
  const status = tools.get('chunk_download_status')
  const wait = tools.get('chunk_download_wait')
  try {
    const started = await download.execute({ url: server.url, filename: 'e2e.bin' })
    assert.equal(started.ok, true)
    assert.equal(started.task.mode, 'chunked')
    assert.match(started.text, /分片/)

    const running = await status.execute({ id: started.task.id })
    assert.ok(['downloading', 'queued', 'completed'].includes(running.task.status))

    const finished = await wait.execute({ id: started.task.id, timeoutMs: 30000 })
    assert.equal(finished.ok, true)
    assert.equal(finished.task.status, 'completed')
    assert.match(finished.text, /已完成/)

    const file = await fsp.readFile(path.join(root, 'out', 'e2e.bin'))
    assert.equal(sha256(file), sha256(payload))

    const list = await status.execute({})
    assert.match(list.text, /分片下载任务/)
    assert.equal(list.summary.completed, 1)

    const rendered = download.output.render({}, started)
    assert.equal(rendered[0].type, 'text')
    assert.ok(rendered[0].text.length > 0)
  } finally {
    await dispose()
    await server.close()
  }
})

test('批量下载：urls 一次建多个任务', async () => {
  const payload = makePayload(512 * 1024)
  const server = await startFileServer({ payload })
  const origin = new URL(server.url).origin
  const root = await makeTempDir()
  const { ctx, tools, dispose } = createFakeContext()
  apply(ctx, {
    dir: path.join(root, 'out'), stateDir: path.join(root, 'state'), connections: 2, notifyOnComplete: false,
  })
  const download = tools.get('chunk_download')
  const wait = tools.get('chunk_download_wait')
  try {
    const started = await download.execute({
      urls: [`${origin}/batch-a.bin`, `${origin}/batch-b.bin`, `${origin}/batch-c.bin`],
    })
    assert.equal(started.ok, true)
    assert.equal(started.tasks.length, 3)
    for (const task of started.tasks) {
      const done = await wait.execute({ id: task.id, timeoutMs: 30000 })
      assert.equal(done.task.status, 'completed')
    }
    for (const name of ['batch-a.bin', 'batch-b.bin', 'batch-c.bin']) {
      const file = await fsp.readFile(path.join(root, 'out', name))
      assert.equal(sha256(file), sha256(payload))
    }
  } finally {
    await dispose()
    await server.close()
  }
})

test('HTTP 接口：GET /tasks 与 POST /control', async () => {
  const payload = makePayload(4 * 1024 * 1024)
  const server = await startFileServer({ payload, chunkDelayMs: 4 })
  const root = await makeTempDir()
  const { ctx, tools, routes, dispose } = createFakeContext()
  apply(ctx, {
    dir: path.join(root, 'out'), stateDir: path.join(root, 'state'), connections: 2, notifyOnComplete: false,
  })
  const download = tools.get('chunk_download')
  const tasksHandler = routes.get('/chunk-download/tasks')
  const controlHandler = routes.get('/chunk-download/control')
  assert.equal(typeof tasksHandler, 'function', '应注册 /chunk-download/tasks')
  assert.equal(typeof controlHandler, 'function', '应注册 /chunk-download/control')
  try {
    const started = await download.execute({ url: server.url, filename: 'api.bin' })
    const getRes = makeMockResponse()
    await tasksHandler({ method: 'GET', headers: { host: '127.0.0.1:36969' } }, getRes.res)
    await getRes.wait()
    const payloadGet = JSON.parse(getRes.res.body)
    assert.equal(payloadGet.ok, true)
    assert.ok(Array.isArray(payloadGet.tasks))
    assert.ok(payloadGet.tasks.some((t) => t.id === started.task.id))

    const postRes = makeMockResponse()
    await controlHandler(makeMockRequest({ id: started.task.id, action: 'pause' }), postRes.res)
    await postRes.wait()
    const payloadPost = JSON.parse(postRes.res.body)
    assert.equal(payloadPost.ok, true)
    assert.equal(payloadPost.task.status, 'paused')

    const badRes = makeMockResponse()
    await controlHandler({ method: 'GET', headers: { host: '127.0.0.1:36969' } }, badRes.res)
    await badRes.wait()
    assert.equal(badRes.res.status, 405)
  } finally {
    await dispose()
    await server.close()
  }
})

test('端到端：control 暂停 → 状态 paused → resume 续传完成', async () => {
  const payload = makePayload(16 * 1024 * 1024)
  const server = await startFileServer({ payload, chunkDelayMs: 6 })
  const root = await makeTempDir()
  const { ctx, tools, dispose } = createFakeContext()
  apply(ctx, { dir: path.join(root, 'out'), stateDir: path.join(root, 'state'), connections: 4, notifyOnComplete: false })
  const download = tools.get('chunk_download')
  const control = tools.get('chunk_download_control')
  const status = tools.get('chunk_download_status')
  const wait = tools.get('chunk_download_wait')
  try {
    // 限速让 16MiB 至少需要 ~4s，避免快机器上在 pause 之前就下完（曾导致 CI 偶发 completed !== paused）
    const started = await download.execute({ url: server.url, filename: 'pause.bin', speedLimit: 4 * 1024 * 1024 })
    let running
    for (let i = 0; i < 100; i++) {
      running = await status.execute({ id: started.task.id })
      if (running.task.status === 'downloading' && running.task.downloaded > 0) break
      if (['completed', 'failed', 'canceled'].includes(running.task.status)) break
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.equal(running.task.status, 'downloading', `暂停前应仍在下载（实际 ${running.task.status}）`)

    const paused = await control.execute({ id: started.task.id, action: 'pause' })
    assert.equal(paused.task.status, 'paused')
    assert.ok(paused.task.downloaded > 0, '暂停时应已下载了一部分')

    const resumed = await control.execute({ id: started.task.id, action: 'resume' })
    assert.ok(['queued', 'downloading'].includes(resumed.task.status))

    const finished = await wait.execute({ id: started.task.id, timeoutMs: 30000 })
    assert.equal(finished.task.status, 'completed')

    const file = await fsp.readFile(path.join(root, 'out', 'pause.bin'))
    assert.equal(sha256(file), sha256(payload))

    const removed = await control.execute({ id: started.task.id, action: 'remove', deleteFile: true })
    assert.equal(removed.ok, true)
    await assert.rejects(fsp.access(path.join(root, 'out', 'pause.bin')))
  } finally {
    await dispose()
    await server.close()
  }
})

test('取消/重试：deleteFile=false 保留 .part；默认删除 .part 后重试仍完整（回归）', async () => {
  const payload = makePayload(2 * 1024 * 1024)
  const server = await startFileServer({ payload, chunkDelayMs: 5 })
  const root = await makeTempDir()
  const { ctx, tools, dispose } = createFakeContext()
  apply(ctx, { dir: path.join(root, 'out'), stateDir: path.join(root, 'state'), connections: 4, notifyOnComplete: false })
  const download = tools.get('chunk_download')
  const control = tools.get('chunk_download_control')
  const wait = tools.get('chunk_download_wait')
  const opts = { connections: 4, minSegmentSize: 256 * 1024, speedLimit: 512 * 1024 }
  try {
    // 1) cancel 且 deleteFile=false：.part 保留，retry 续传后内容完整
    const first = await download.execute({ url: server.url, filename: 'cancel-keep.bin', ...opts })
    await new Promise((resolve) => setTimeout(resolve, 400))
    const canceledKeep = await control.execute({ id: first.task.id, action: 'cancel', deleteFile: false })
    assert.equal(canceledKeep.task.status, 'canceled')
    await fsp.access(path.join(root, 'out', 'cancel-keep.bin.part'))
    await control.execute({ id: first.task.id, action: 'retry' })
    const doneKeep = await wait.execute({ id: first.task.id, timeoutMs: 60000 })
    assert.equal(doneKeep.task.status, 'completed')
    assert.equal(sha256(await fsp.readFile(path.join(root, 'out', 'cancel-keep.bin'))), sha256(payload))

    // 2) cancel 默认删 .part：retry 必须整体重下，不能沿用旧分片进度写出损坏文件
    const second = await download.execute({ url: server.url, filename: 'cancel-drop.bin', ...opts })
    await new Promise((resolve) => setTimeout(resolve, 400))
    const canceledDrop = await control.execute({ id: second.task.id, action: 'cancel' })
    assert.equal(canceledDrop.task.status, 'canceled')
    await assert.rejects(fsp.access(path.join(root, 'out', 'cancel-drop.bin.part')))
    await control.execute({ id: second.task.id, action: 'retry' })
    const doneDrop = await wait.execute({ id: second.task.id, timeoutMs: 60000 })
    assert.equal(doneDrop.task.status, 'completed')
    assert.equal(sha256(await fsp.readFile(path.join(root, 'out', 'cancel-drop.bin'))), sha256(payload))
  } finally {
    await dispose()
    await server.close()
  }
})

test('启动：apply 与 /tasks 轮询都不会启动内核（启动卡顿回归）', async () => {
  const root = await makeTempDir()
  const marker = path.join(root, 'kernel-invoked')
  const bin = path.join(root, 'fake-kernel')
  await fsp.writeFile(bin, `#!/bin/sh\necho "$1" >> "${marker}"\nif [ "$1" = "version" ]; then echo "tts-kernel 0.6.0"; exit 0; fi\ncat >/dev/null\n`, { mode: 0o755 })
  const { ctx, routes, dispose } = createFakeContext()
  apply(ctx, {
    dir: path.join(root, 'out'), stateDir: path.join(root, 'state'), kernel: bin, notifyOnComplete: false,
  })
  try {
    const tasksHandler = routes.get('/chunk-download/tasks')
    const res = makeMockResponse()
    await tasksHandler({ method: 'GET', headers: { host: '127.0.0.1:36969' } }, res.res)
    await res.wait()
    assert.equal(res.res.status, 200)
    await new Promise((resolve) => setTimeout(resolve, 400))
    await assert.rejects(fsp.access(marker), 'apply 与 UI 轮询不应触发内核 version/serve 启动')
  } finally {
    await dispose()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('启动：内核未运行时 /tasks 返回落盘任务缓存（不启动内核）', async () => {
  const payload = makePayload(64 * 1024)
  const server = await startFileServer({ payload })
  const root = await makeTempDir()
  const stateDir = path.join(root, 'state')
  const outDir = path.join(root, 'out')
  const first = createFakeContext()
  apply(first.ctx, { dir: outDir, stateDir, connections: 2, notifyOnComplete: false })
  const download = first.tools.get('chunk_download')
  try {
    const started = await download.execute({ url: server.url, filename: 'cache.bin', waitMs: 30000 })
    assert.equal(started.task.status, 'completed')
    await first.dispose()
    // 新进程：用一个“一旦启动就留痕”的假内核，确认轮询只读缓存、不启动它
    const marker = path.join(root, 'kernel-invoked')
    const bin = path.join(root, 'fake-kernel')
    await fsp.writeFile(bin, `#!/bin/sh\necho "$1" >> "${marker}"\nif [ "$1" = "version" ]; then echo "tts-kernel 0.6.0"; exit 0; fi\ncat >/dev/null\n`, { mode: 0o755 })
    const second = createFakeContext()
    apply(second.ctx, {
      dir: outDir, stateDir, kernel: bin, notifyOnComplete: false,
    })
    try {
      const tasksHandler = second.routes.get('/chunk-download/tasks')
      const res = makeMockResponse()
      await tasksHandler({ method: 'GET', headers: { host: '127.0.0.1:36969' } }, res.res)
      await res.wait()
      assert.equal(res.res.status, 200)
      const body = JSON.parse(res.res.body)
      assert.ok(body.tasks.some((t) => t.id === started.task.id), '应能显示上次落盘的任务')
      await new Promise((resolve) => setTimeout(resolve, 300))
      await assert.rejects(fsp.access(marker), '轮询缓存不应启动内核')
    } finally {
      await second.dispose()
    }
  } finally {
    await server.close()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('卸载/更新竞态：内核仍在下载时 dispose，不能再启动内核子进程', async () => {
  const root = await makeTempDir()
  const stateDir = path.join(root, 'state')
  const marker = path.join(root, 'kernel-spawned')
  const script = `#!/bin/sh\nif [ "$1" = "version" ]; then echo "tts-kernel 0.7.0"; exit 0; fi\necho "$@" > "${marker}"\nexit 0\n`
  const buf = Buffer.concat([Buffer.from(script), Buffer.alloc(1024 * 1024 + 64, 0x23)])
  const fetchImpl = (url, init = {}) => new Promise((resolve, reject) => {
    if (String(url).includes('SHA256SUMS')) { resolve({ ok: false, status: 404 }); return }
    const timer = setTimeout(() => resolve({ ok: true, status: 200, arrayBuffer: async () => buf }), 300)
    init.signal?.addEventListener('abort', () => {
      clearTimeout(timer)
      const error = new Error('aborted')
      error.name = 'AbortError'
      reject(error)
    }, { once: true })
  })
  const { ctx, dispose } = createFakeContext()
  apply(ctx, {
    dir: path.join(root, 'out'), stateDir, kernelVersion: 'v0.7.0',
    kernelDownloadBase: 'https://example.invalid/releases', fetchImpl, notifyOnComplete: false,
  })
  await dispose()
  await new Promise((resolve) => setTimeout(resolve, 600))
  await assert.rejects(fsp.access(marker), 'dispose 后不应再启动内核子进程')
  await fsp.rm(root, { recursive: true, force: true })
})

test('Rust 工具：chunk_download_probe 与 chunk_download_verify', async () => {
  const payload = makePayload(128 * 1024)
  const server = await startFileServer({ payload })
  const root = await makeTempDir()
  const { ctx, tools, dispose } = createFakeContext()
  apply(ctx, { dir: path.join(root, 'out'), stateDir: path.join(root, 'state'), connections: 2, notifyOnComplete: false })
  try {
    const probed = await tools.get('chunk_download_probe').execute({ url: server.url })
    assert.equal(probed.tool, 'rust')
    assert.equal(probed.ok, true)
    assert.equal(probed.result.protocol, 'http')
    assert.equal(probed.result.total, payload.length)
    assert.equal(probed.result.supportsRange, true)

    const outDir = path.join(root, 'out')
    await fsp.mkdir(outDir, { recursive: true })
    const file = path.join(outDir, 'verify.bin')
    await fsp.writeFile(file, payload)
    const verify = tools.get('chunk_download_verify')
    const ok = await verify.execute({ path: file, checksum: `sha256:${sha256(payload)}` })
    assert.equal(ok.ok, true)
    assert.equal(ok.result.ok, true)
    const bad = await verify.execute({ path: file, checksum: 'sha256:' + '0'.repeat(64) })
    assert.equal(bad.ok, false)
    assert.equal(bad.result.ok, false)
    const digest = await verify.execute({ path: file, algo: 'md5' })
    assert.equal(digest.ok, true)
    assert.equal(digest.result.algo, 'md5')
    assert.equal(digest.result.value.length, 32)
  } finally {
    await dispose()
    await server.close()
  }
})

test('安全：文件名路径遍历 / 目录白名单 / 危险请求头 / 越界校验 / file 探测语义', async () => {
  const payload = makePayload(64 * 1024)
  const server = await startFileServer({ payload })
  const root = await makeTempDir()
  const outDir = path.join(root, 'out')
  const { ctx, tools, routes, dispose } = createFakeContext()
  apply(ctx, { dir: outDir, stateDir: path.join(root, 'state'), connections: 2, notifyOnComplete: false, allowedDirRoots: [outDir] })
  const download = tools.get('chunk_download')
  const verify = tools.get('chunk_download_verify')
  const probe = tools.get('chunk_download_probe')
  try {
    // S1 filename 路径遍历 → 拒绝
    for (const bad of ['../../pwned.bin', 'sub/x.bin', '..\\win.bin', '..']) {
      await assert.rejects(download.execute({ url: server.url, filename: bad }), /文件名不合法/, `应拒绝 filename=${bad}`)
    }
    // S1b dir 越界 → 拒绝（白名单外的绝对路径）
    await assert.rejects(download.execute({ url: server.url, dir: '/tmp/evil-dir' }), /目录不在允许范围/)
    // Windows 盘符/ADS 冒号也拒绝
    await assert.rejects(download.execute({ url: server.url, filename: 'C:evil.bin' }), /文件名不合法/)
    // 本地 .torrent/.meta4 源路径必须在允许范围内
    await assert.rejects(download.execute({ url: '/etc/passwd.torrent' }), /本地路径不在允许范围/)
    // probe 的 headers 同样校验（Host 头 / CRLF）
    await assert.rejects(probe.execute({ url: server.url, headers: { Host: 'evil' } }), /不允许自定义请求头/)
    // Windows 保留设备名 / 尾随点 / 非法字符 → 拒绝
    for (const bad of ['CON.bin', 'con.txt', 'NUL', 'a:b.bin', 'a.b.']) {
      await assert.rejects(download.execute({ url: server.url, filename: bad }), /文件名不合法/, `应拒绝 filename=${bad}`)
    }
    // 符号链接越界（白名单内的链接指向外部）→ 拒绝
    try {
      await fsp.mkdir(outDir, { recursive: true })
      const outsideFile = path.join(root, 'outside.bin')
      await fsp.writeFile(outsideFile, payload)
      const linkFile = path.join(outDir, 'link.bin')
      await fsp.symlink(outsideFile, linkFile)
      await assert.rejects(verify.execute({ path: linkFile }), /路径不在允许范围/)
      const outsideDir = path.join(root, 'outside-dir')
      await fsp.mkdir(outsideDir, { recursive: true })
      const linkDir = path.join(outDir, 'linkdir')
      await fsp.symlink(outsideDir, linkDir)
      await assert.rejects(download.execute({ url: server.url, dir: linkDir }), /目录不在允许范围/)
    } catch (e) {
      if (!/EPERM|EACCES|not permitted|operation not permitted/i.test(String(e?.message || e))) throw e
      // Windows 无权限建符号链接时跳过
    }
    // 白名单内正常下载
    const ok = await download.execute({ url: server.url, filename: 'ok.bin', waitMs: 30000 })
    assert.equal(ok.ok, true)
    assert.equal(ok.task.status, 'completed')
    // S5 危险请求头 → 拒绝
    await assert.rejects(download.execute({ url: server.url, headers: { Host: 'evil.example' } }), /不允许自定义请求头/)
    await assert.rejects(download.execute({ url: server.url, headers: { 'X-Test': 'a\r\nInjected: 1' } }), /请求头值不合法/)
    // S2 verify 越界（白名单外）→ 拒绝；白名单内可用
    await assert.rejects(verify.execute({ path: '/etc/shadow' }), /路径不在允许范围/)
    // 白名单内的符号链接指向白名单外 → withinRoots 必须拒绝（不能只看词法路径）
    const outsideDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'outside-dir-'))
    const outsideFile = path.join(outsideDir, 'secret.bin')
    await fsp.writeFile(outsideFile, payload)
    const link = path.join(outDir, 'escape-link.bin')
    await fsp.symlink(outsideFile, link)
    try {
      await assert.rejects(verify.execute({ path: link }), /路径不在允许范围/, '指向外部的符号链接应被拒绝')
      await assert.rejects(download.execute({ url: server.url, dir: path.join(outDir, '..', path.basename(outsideDir)), filename: 'x.bin' }), /目录不在允许范围/)
    } finally {
      await fsp.rm(outsideDir, { recursive: true, force: true })
    }
    const okVerify = await verify.execute({ path: path.join(outDir, 'ok.bin'), checksum: `sha256:${sha256(payload)}` })
    assert.equal(okVerify.ok, true)
    // S2b probe file:// → ok=false（不再误报 ok）
    const fileProbe = await probe.execute({ url: 'file:///etc/passwd' })
    assert.equal(fileProbe.ok, false)
    assert.equal(fileProbe.result.protocol, 'file')
    // S4 web 路由：缺 Host / 非回环 Host / 跨站 Origin → 403
    const tasksHandler = routes.get('/chunk-download/tasks')
    const controlHandler = routes.get('/chunk-download/control')
    for (const headers of [{}, { host: 'evil.example' }, { host: '127.0.0.1:36969', origin: 'http://evil.example' }, { host: '127.0.0.1:36969', 'sec-fetch-site': 'cross-site' }]) {
      const r = makeMockResponse()
      await tasksHandler({ method: 'GET', headers }, r.res)
      await r.wait()
      assert.equal(r.res.status, 403, `应拒绝 headers=${JSON.stringify(headers)}`)
    }
    const cross = makeMockResponse()
    await controlHandler({ ...makeMockRequest({ action: 'clear' }), headers: { host: '127.0.0.1:36969', origin: 'http://evil.example', 'content-type': 'application/json' } }, cross.res)
    await cross.wait()
    assert.equal(cross.res.status, 403)
    // POST 缺 Origin：功能优先，允许（Host 回环）；跨站 Origin 仍被拒
    const noOrigin = makeMockResponse()
    await controlHandler({ ...makeMockRequest({ action: 'clear' }), headers: { host: '127.0.0.1:36969', 'content-type': 'application/json' } }, noOrigin.res)
    await noOrigin.wait()
    assert.ok([200, 400].includes(noOrigin.res.status), `no-origin POST should be allowed, got ${noOrigin.res.status}`)
    // 伪造回环前缀 Host（127.0.0.1.evil.com）→ 403
    const fakeLoop = makeMockResponse()
    await tasksHandler({ method: 'GET', headers: { host: '127.0.0.1.evil.com' } }, fakeLoop.res)
    await fakeLoop.wait()
    assert.equal(fakeLoop.res.status, 403)
  } finally {
    await dispose()
    await server.close()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

/** 构造一个只存储（不压缩）的 ZIP 缓冲：entries = [{ name, data }]。 */
function makeStoredZip(entries) {
  const localParts = []
  const centralParts = []
  let offset = 0
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8')
    const content = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8')
    const crc = zlib.crc32(content) >>> 0
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(0, 8) // store
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(content.length, 18)
    local.writeUInt32LE(content.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    localParts.push(local, nameBuf, content)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(content.length, 20)
    central.writeUInt32LE(content.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    centralParts.push(central, nameBuf)

    offset += local.length + nameBuf.length + content.length
  }
  const centralBuf = Buffer.concat(centralParts)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralBuf.length, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20)
  return Buffer.concat([...localParts, centralBuf, end])
}

test('0.6.0：resolver（JS 脚本）解析 → 自动分类下载', async () => {
  const payload = makePayload(64 * 1024)
  const server = await startFileServer({ payload })
  const root = await makeTempDir()
  const { ctx, tools, dispose } = createFakeContext()
  apply(ctx, { dir: path.join(root, 'out'), stateDir: path.join(root, 'state'), connections: 2, notifyOnComplete: false })
  const resolve = tools.get('chunk_download_resolve')
  const download = tools.get('chunk_download')
  const wait = tools.get('chunk_download_wait')
  try {
    const scriptPath = path.join(root, 'resolver.mjs')
    const shareURL = 'https://share.example.invalid/video/123'
    await fsp.writeFile(scriptPath, `const u = process.argv[2]\nconsole.log(JSON.stringify({ entries: [{ url: ${JSON.stringify(server.url)}, name: 'video.mp4' }] }))\n`)
    // 1) 只解析
    const resolved = await resolve.execute({ url: shareURL, resolver: 'js', resolverScript: scriptPath })
    assert.equal(resolved.ok, true)
    assert.equal(resolved.count, 1)
    assert.equal(resolved.items[0].url, server.url)
    assert.equal(resolved.items[0].name, 'video.mp4')
    assert.match(resolved.text, /video\.mp4/)
    // 2) 一步解析 + 下载 + autoClassify → out/Videos/video.mp4
    const started = await download.execute({
      url: shareURL, resolver: 'js', resolverScript: scriptPath, autoClassify: true, waitMs: 30000,
    })
    assert.equal(started.ok, true)
    assert.equal(started.task.status, 'completed')
    const file = await fsp.readFile(path.join(root, 'out', 'Videos', 'video.mp4'))
    assert.equal(sha256(file), sha256(payload))
    // 3) 坏脚本（非 JSON）→ 报错
    const badScript = path.join(root, 'bad.mjs')
    await fsp.writeFile(badScript, 'console.log("not json")\n')
    await assert.rejects(resolve.execute({ url: shareURL, resolver: 'js', resolverScript: badScript }), /解析|JSON|json/)
    // 4) 危险 scheme 解析结果被拒
    const evilScript = path.join(root, 'evil.mjs')
    await fsp.writeFile(evilScript, `console.log(JSON.stringify({ url: 'file:///etc/passwd' }))\n`)
    await assert.rejects(resolve.execute({ url: shareURL, resolver: 'js', resolverScript: evilScript }), /不允许|协议|URL/)
    await wait.execute({ id: started.task.id, timeoutMs: 5000 }).catch(() => {})
  } finally {
    await dispose()
    await server.close()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('0.6.0：autoExtract 自动解压 zip + extractDelete + snapshot 字段', async () => {
  const zip = makeStoredZip([
    { name: 'hello.txt', data: 'hello-from-zip' },
    { name: 'sub/inner.txt', data: 'inner-content' },
  ])
  const server = await startFileServer({ payload: zip })
  const root = await makeTempDir()
  const { ctx, tools, dispose } = createFakeContext()
  apply(ctx, { dir: path.join(root, 'out'), stateDir: path.join(root, 'state'), connections: 2, notifyOnComplete: false })
  const download = tools.get('chunk_download')
  const wait = tools.get('chunk_download_wait')
  try {
    const started = await download.execute({
      url: server.url, filename: 'archive.zip', autoExtract: true, extractDelete: true, waitMs: 30000,
    })
    assert.equal(started.ok, true)
    assert.equal(started.task.status, 'completed')
    assert.equal(started.task.extractedDir, path.join(root, 'out', 'archive'))
    assert.match(started.task.postStatus, /已解压/)
    assert.match(started.task.postStatus, /已删除原压缩包/)
    const hello = await fsp.readFile(path.join(root, 'out', 'archive', 'hello.txt'), 'utf8')
    assert.equal(hello, 'hello-from-zip')
    const inner = await fsp.readFile(path.join(root, 'out', 'archive', 'sub', 'inner.txt'), 'utf8')
    assert.equal(inner, 'inner-content')
    await assert.rejects(fsp.access(path.join(root, 'out', 'archive.zip')), /ENOENT/)
    // category 参数（相对子目录校验）
    const cat = await download.execute({ url: server.url, filename: 'cat.zip', category: 'Archives', waitMs: 30000 })
    assert.equal(cat.ok, true)
    await fsp.access(path.join(root, 'out', 'Archives', 'cat.zip'))
    await assert.rejects(download.execute({ url: server.url, filename: 'bad.zip', category: '../escape' }), /category 不合法/)
    await assert.rejects(download.execute({ url: server.url, filename: 'bad2.zip', webhooks: ['ftp://x'] }), /webhook 只支持/)
    await wait.execute({ id: started.task.id, timeoutMs: 5000 }).catch(() => {})
  } finally {
    await dispose()
    await server.close()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('0.6.0：postScript 执行 + webhook 回调 + chunk_download_bt 空结果', async () => {
  const payload = makePayload(32 * 1024)
  const server = await startFileServer({ payload })
  const root = await makeTempDir()
  const marker = path.join(root, 'marker.txt')
  const hooks = []
  const hookServer = http.createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    hooks.push({ url: req.url, contentType: req.headers['content-type'], body })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"ok":true}')
  })
  await new Promise((resolve) => hookServer.listen(0, '127.0.0.1', resolve))
  const hookURL = `http://127.0.0.1:${hookServer.address().port}/hook`
  const { ctx, tools, dispose } = createFakeContext()
  apply(ctx, { dir: path.join(root, 'out'), stateDir: path.join(root, 'state'), connections: 2, notifyOnComplete: false })
  const download = tools.get('chunk_download')
  const bt = tools.get('chunk_download_bt')
  try {
    const scriptPath = path.join(root, 'post.sh')
    await fsp.writeFile(scriptPath, `#!/bin/sh\nprintf '%s' "$TTS_FILE" > ${JSON.stringify(marker)}\n`, { mode: 0o755 })
    const started = await download.execute({
      url: server.url, filename: 'scripted.bin', postScript: scriptPath, webhooks: [hookURL], waitMs: 30000,
    })
    assert.equal(started.ok, true)
    assert.equal(started.task.status, 'completed')
    assert.match(started.task.postStatus, /脚本执行成功/)
    assert.match(started.task.postStatus, /Webhook 成功 1 条/)
    const marked = await fsp.readFile(marker, 'utf8')
    assert.equal(marked, path.join(root, 'out', 'scripted.bin'))
    assert.equal(hooks.length, 1)
    assert.equal(hooks[0].contentType, 'application/json')
    const body = JSON.parse(hooks[0].body)
    assert.equal(body.event, 'download.completed')
    assert.equal(body.name, 'scripted.bin')
    assert.equal(body.size, payload.length)
    // 非 BT 任务查询 BT 统计：ok 但为空
    const stats = await bt.execute({})
    assert.equal(stats.ok, true)
    assert.equal(stats.stats.length, 0)
  } finally {
    await dispose()
    await server.close()
    await new Promise((resolve) => hookServer.close(resolve))
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('0.6.0：resolve 递归（relDir）+ 敏感请求头脱敏', async () => {
  const payload = makePayload(16 * 1024)
  const server = http.createServer((req, res) => {
    const p = req.url.split('?')[0]
    if (p === '/d/' || p === '/d') {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<html><body><a href="root.bin">root</a><a href="sub/">sub</a></body></html>')
      return
    }
    if (p === '/d/sub/') {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<html><body><a href="inner.bin">inner</a></body></html>')
      return
    }
    if (p === '/d/root.bin' || p === '/d/sub/inner.bin') {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': payload.length })
      res.end(payload)
      return
    }
    res.writeHead(404)
    res.end('nope')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const root = await makeTempDir()
  const { ctx, tools, dispose } = createFakeContext()
  apply(ctx, { dir: path.join(root, 'out'), stateDir: path.join(root, 'state'), connections: 2, notifyOnComplete: false })
  const resolve = tools.get('chunk_download_resolve')
  try {
    // 1) 只解析递归：2 个文件，子目录文件带 relDir
    const rec = await resolve.execute({ url: `${base}/d/`, recursive: true, maxDepth: 2 })
    assert.equal(rec.ok, true)
    assert.equal(rec.count, 2, `应解析出 2 个文件：${JSON.stringify(rec.items)}`)
    const inner = rec.items.find((it) => it.url.endsWith('/d/sub/inner.bin'))
    assert.ok(inner, '应包含子目录文件')
    assert.equal(inner.relDir, 'sub')
    assert.match(rec.text, /子目录 sub/)

    // 2) 解析器返回的敏感请求头必须脱敏（工具结果会进对话记录）
    const script = path.join(root, 'resolver.mjs')
    await fsp.writeFile(script, `console.log(JSON.stringify({ url: ${JSON.stringify(`${base}/d/root.bin`)}, name: 'root.bin', headers: { Cookie: 'SESSION=super-secret', Referer: 'https://x.example/', Authorization: 'Bearer tok' } }))\n`)
    const res = await resolve.execute({ url: 'https://share.example.invalid/s/abc', resolver: 'js', resolverScript: script })
    assert.equal(res.ok, true)
    assert.equal(res.items[0].headers.Cookie, '<已脱敏>')
    assert.equal(res.items[0].headers.Authorization, '<已脱敏>')
    assert.equal(res.items[0].headers.Referer, 'https://x.example/', '非敏感头保留')
    assert.ok(!res.text.includes('super-secret'), '文本里不能出现凭据')
    assert.ok(!JSON.stringify(res.items).includes('super-secret'), '结构化结果里不能出现凭据')
    assert.match(res.text, /脱敏/)
  } finally {
    await dispose()
    await new Promise((resolve) => server.close(resolve))
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('0.6.0：remove / clear 会让内核彻底移除任务记录（停后台做种、清状态文件）', async () => {
  const payload = makePayload(32 * 1024)
  const server = await startFileServer({ payload })
  const root = await makeTempDir()
  const stateDir = path.join(root, 'state')
  const outDir = path.join(root, 'out')
  const { ctx, tools, dispose } = createFakeContext()
  apply(ctx, { dir: outDir, stateDir, connections: 2, notifyOnComplete: false })
  const download = tools.get('chunk_download')
  const control = tools.get('chunk_download_control')
  const wait = tools.get('chunk_download_wait')
  const kernelTaskFiles = async () => {
    try {
      const names = await fsp.readdir(stateDir)
      return names.filter((n) => n.endsWith('.json') && n !== 'hidden.json')
    } catch { return [] }
  }
  try {
    const a = await download.execute({ url: server.url, filename: 'a.bin', waitMs: 30000 })
    const b = await download.execute({ url: server.url, filename: 'b.bin', waitMs: 30000 })
    assert.equal(a.task.status, 'completed')
    assert.equal(b.task.status, 'completed')
    assert.equal((await kernelTaskFiles()).length, 2, '内核状态目录应有 2 个任务文件')

    // remove：内核记录 + 磁盘文件都要没
    const removed = await control.execute({ id: a.task.id, action: 'remove', deleteFile: true })
    assert.equal(removed.ok, true)
    assert.equal((await kernelTaskFiles()).length, 1, 'remove 后内核应只剩 1 个任务记录')
    await assert.rejects(fsp.access(path.join(outDir, 'a.bin')), /ENOENT/)

    // clear：清理已结束记录（不删文件），内核记录也要清掉
    const cleared = await control.execute({ action: 'clear' })
    assert.equal(cleared.ok, true)
    assert.equal((await kernelTaskFiles()).length, 0, 'clear 后内核不应再有任务记录')
    await fsp.access(path.join(outDir, 'b.bin')) // 文件保留
    await wait.execute({ id: b.task.id, timeoutMs: 1000 }).catch(() => {})
  } finally {
    await dispose()
    await server.close()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('0.6.0：批量部分失败要如实返回 failed / errors（不能只报成功数）', async () => {
  const payload = makePayload(16 * 1024)
  const server = await startFileServer({ payload })
  const root = await makeTempDir()
  const { ctx, tools, dispose } = createFakeContext()
  apply(ctx, { dir: path.join(root, 'out'), stateDir: path.join(root, 'state'), connections: 2, notifyOnComplete: false })
  const download = tools.get('chunk_download')
  try {
    // 解析脚本：URL 含 bad 时直接失败（模拟某个分享链接解析不出来）
    const script = path.join(root, 'resolver.mjs')
    await fsp.writeFile(script, [
      'const u = process.argv[2] || process.env.TTS_RESOLVER_URL || ""',
      'if (u.includes("bad")) { console.error("解析失败：链接已失效"); process.exit(1) }',
      `console.log(JSON.stringify({ url: ${JSON.stringify(server.url)}, name: 'ok.bin' }))`,
      '',
    ].join('\n'))
    const res = await download.execute({
      urls: ['https://share.example.invalid/good', 'https://share.example.invalid/bad'],
      resolver: 'js',
      resolverScript: script,
      waitMs: 0,
    })
    assert.equal(res.ok, true)
    assert.equal(res.ids.length, 1, `只应创建 1 个任务：${JSON.stringify(res.ids)}`)
    assert.equal(res.failed.length, 1)
    assert.match(res.failed[0], /bad/)
    assert.equal(res.errors.length, 1)
    assert.match(res.text, /未能创建任务/)
  } finally {
    await dispose()
    await server.close()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('0.6.0：remove 只删本次新建的解压目录，复用预存在目录时不误删用户文件', async () => {
  const zip = makeStoredZip([
    { name: 'hello.txt', data: 'owned-hello' },
    { name: 'sub/inner.txt', data: 'owned-inner' },
  ])
  const server = await startFileServer({ payload: zip })
  const root = await makeTempDir()
  const outDir = path.join(root, 'out')
  const { ctx, tools, dispose } = createFakeContext()
  apply(ctx, { dir: outDir, stateDir: path.join(root, 'state'), connections: 2, notifyOnComplete: false })
  const download = tools.get('chunk_download')
  const control = tools.get('chunk_download_control')
  try {
    // 1) 默认解压目录（本次新建）→ extractedOwned=true，remove 时整目录删掉
    const owned = await download.execute({ url: server.url, filename: 'owned.zip', autoExtract: true, waitMs: 30000 })
    assert.equal(owned.task.status, 'completed')
    assert.equal(owned.task.extractedOwned, true)
    await fsp.access(path.join(outDir, 'owned', 'hello.txt'))
    const rm1 = await control.execute({ id: owned.task.id, action: 'remove', deleteFile: true })
    assert.equal(rm1.ok, true)
    await assert.rejects(fsp.access(path.join(outDir, 'owned')), /ENOENT/)
    await assert.rejects(fsp.access(path.join(outDir, 'owned.zip')), /ENOENT/)

    // 2) extractDir 指向预先存在的目录（里面已有用户文件）→ extractedOwned=false，remove 不能删目录
    const shared = path.join(outDir, 'shared')
    await fsp.mkdir(shared, { recursive: true })
    await fsp.writeFile(path.join(shared, 'keep.txt'), 'user-data')
    const reused = await download.execute({
      url: server.url, filename: 'reused.zip', autoExtract: true, extractDir: 'shared', waitMs: 30000,
    })
    assert.equal(reused.task.status, 'completed')
    assert.equal(reused.task.extractedOwned, false)
    await fsp.access(path.join(shared, 'hello.txt'))
    const rm2 = await control.execute({ id: reused.task.id, action: 'remove', deleteFile: true })
    assert.equal(rm2.ok, true)
    // 用户原有文件与解压出的文件都保留（不整目录删），只有压缩包按 deleteFile 删除
    const keep = await fsp.readFile(path.join(shared, 'keep.txt'), 'utf8')
    assert.equal(keep, 'user-data')
    await fsp.access(path.join(shared, 'hello.txt'))
    await assert.rejects(fsp.access(path.join(outDir, 'reused.zip')), /ENOENT/)
  } finally {
    await dispose()
    await server.close()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('0.6.0：单个 URL 解析/递归出多个任务时按批量返回（不再只报第一个任务）', async () => {
  const payload = makePayload(8 * 1024)
  const server = http.createServer((req, res) => {
    const p = req.url.split('?')[0]
    if (p === '/d/' || p === '/d') {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<html><body><a href="one.bin">1</a><a href="two.bin">2</a></body></html>')
      return
    }
    if (p === '/d/one.bin' || p === '/d/two.bin') {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': payload.length })
      res.end(payload)
      return
    }
    res.writeHead(404)
    res.end('no')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const root = await makeTempDir()
  const { ctx, tools, dispose } = createFakeContext()
  apply(ctx, { dir: path.join(root, 'out'), stateDir: path.join(root, 'state'), connections: 2, notifyOnComplete: false })
  const download = tools.get('chunk_download')
  const wait = tools.get('chunk_download_wait')
  try {
    const res = await download.execute({ url: `${base}/d/`, recursive: true, waitMs: 5000 })
    assert.equal(res.ok, true)
    assert.equal(res.ids.length, 2, `应创建 2 个任务：${JSON.stringify(res.ids)}`)
    assert.equal(res.tasks.length, 2, '应返回全部任务快照')
    assert.match(res.text, /已提交 2 个下载任务/)
    for (const id of res.ids) {
      const done = await wait.execute({ id, timeoutMs: 30000 })
      assert.equal(done.task.status, 'completed')
    }
    const one = await fsp.readFile(path.join(root, 'out', 'one.bin'))
    assert.equal(sha256(one), sha256(payload))
    const two = await fsp.readFile(path.join(root, 'out', 'two.bin'))
    assert.equal(sha256(two), sha256(payload))
  } finally {
    await dispose()
    await new Promise((resolve) => server.close(resolve))
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('JS resolver：无 Node 时首次提示下载，第二次用内置 goja 沙箱解析（不需要 node）', async () => {
  const payload = makePayload(16 * 1024)
  const server = await startFileServer({ payload })
  const root = await makeTempDir()
  const { ctx, tools, dispose } = createFakeContext()
  apply(ctx, {
    dir: path.join(root, 'out'), stateDir: path.join(root, 'state'), connections: 2, notifyOnComplete: false,
  })
  const resolve = tools.get('chunk_download_resolve')
  const control = tools.get('chunk_download_control')
  const download = tools.get('chunk_download')
  const wait = tools.get('chunk_download_wait')
  const oldPath = process.env.PATH
  process.env.PATH = '' // 模拟环境里没有 Node.js
  try {
    const scriptPath = path.join(root, 'goja.mjs')
    // 只用 console.log + process.argv：goja 沙箱可直接执行
    await fsp.writeFile(scriptPath, `console.log(JSON.stringify({ url: ${JSON.stringify(server.url)}, name: 'goja.bin' }))\n`)
    const url = 'https://share.example.invalid/v/1'

    // 1) 首次使用：没有 node → 返回 needNode 提示，不执行
    const first = await resolve.execute({ url, resolver: 'js', resolverScript: scriptPath })
    assert.equal(first.ok, false)
    assert.equal(first.needNode, true)
    assert.match(first.text, /Node\.js/)
    assert.match(first.text, /install-node/)
    // 提示状态落盘
    const promptFile = path.join(root, 'state', 'node-prompt.json')
    const saved = JSON.parse(await fsp.readFile(promptFile, 'utf8'))
    assert.equal(saved.prompted, true)

    // 2) 第二次（同一 stateDir，已提示过）→ 直接用 goja 沙箱解析成功
    const second = await resolve.execute({ url, resolver: 'js', resolverScript: scriptPath })
    assert.equal(second.ok, true)
    assert.equal(second.count, 1)
    assert.equal(second.items[0].url, server.url)
    assert.match(second.text, /goja/)

    // 3) 用 goja 沙箱直接下载（chunk_download 同样跳过提示）
    const started = await download.execute({ url, resolver: 'js', resolverScript: scriptPath, waitMs: 30000 })
    assert.equal(started.ok, true)
    assert.equal(started.task.status, 'completed')
    const file = await fsp.readFile(path.join(root, 'out', 'goja.bin'))
    assert.equal(sha256(file), sha256(payload))

    // 4) 脚本需要 Node API 且没有 node → NEED_NODE → 提示（而不是静默失败）
    const nodeScript = path.join(root, 'nodeapi.mjs')
    await fsp.writeFile(nodeScript, `const fs = require('fs')\nconsole.log(JSON.stringify({ url: ${JSON.stringify(server.url)}, name: 'x.bin' }))\n`)
    const need = await resolve.execute({ url, resolver: 'js', jsRuntime: 'node', resolverScript: nodeScript })
    assert.equal(need.ok, false)
    assert.equal(need.needNode, true)
    assert.match(need.text, /Node\.js|install-node/)
    await wait.execute({ id: started.task.id, timeoutMs: 2000 }).catch(() => {})
  } finally {
    process.env.PATH = oldPath
    // 环境恢复后 node-status 应报告可用
    const status = await control.execute({ action: 'node-status' })
    assert.equal(status.ok, true)
    assert.equal(status.available, true)
    await dispose()
    await server.close()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('JS resolver：默认沙箱不会因脚本 require 自动回退 node（需显式 jsRuntime=node/auto）', async () => {
  const root = await makeTempDir()
  const { ctx, tools, dispose } = createFakeContext()
  apply(ctx, {
    dir: path.join(root, 'out'), stateDir: path.join(root, 'state'), connections: 2, notifyOnComplete: false,
  })
  const resolve = tools.get('chunk_download_resolve')
  try {
    const nodeScript = path.join(root, 'needs-node.cjs')
    await fsp.writeFile(nodeScript, `const fs = require('fs')\nconsole.log(JSON.stringify({ url: 'https://example.com/x.bin', name: 'x.bin' }))\n`)
    // 默认（不传 jsRuntime）→ 仅 goja 沙箱；脚本 require 不能触发回退 → 提示（不执行 node）
    const need = await resolve.execute({ url: 'https://example.com/x', resolver: 'js', resolverScript: nodeScript })
    assert.equal(need.ok, false)
    assert.equal(need.needNode, true)
    assert.match(need.text, /Node\.js|jsRuntime/)
    // 显式 jsRuntime=node（测试环境有 node）→ 可以成功
    const ok = await resolve.execute({ url: 'https://example.com/x', resolver: 'js', jsRuntime: 'node', resolverScript: nodeScript })
    assert.equal(ok.ok, true)
    assert.equal(ok.count, 1)
  } finally {
    await dispose()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('后处理完成前 waitMs 不返回终态（postProcessing 等待）', async () => {
  const payload = makePayload(8 * 1024)
  const server = await startFileServer({ payload })
  const root = await makeTempDir()
  const { ctx, tools, dispose } = createFakeContext()
  apply(ctx, { dir: path.join(root, 'out'), stateDir: path.join(root, 'state'), connections: 2, notifyOnComplete: false })
  const download = tools.get('chunk_download')
  try {
    const script = path.join(root, 'slow.sh')
    await fsp.writeFile(script, '#!/bin/sh\nsleep 1\n', { mode: 0o755 })
    const started = Date.now()
    const res = await download.execute({
      url: server.url, filename: 'slow.bin', postScript: script, waitMs: 30000,
    })
    const elapsed = Date.now() - started
    assert.equal(res.ok, true)
    assert.equal(res.task.status, 'completed')
    assert.ok(elapsed >= 900, `waitMs 应在后处理完成后才返回（实际 ${elapsed}ms）`)
    assert.match(String(res.task.postStatus || ''), /脚本执行成功/)
    assert.equal(res.task.postProcessing, false)
  } finally {
    await dispose()
    await server.close()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('安全：非回环来源请求被拒（防 Host 伪造），回环正常', async () => {
  const root = await makeTempDir()
  const { ctx, routes, dispose } = createFakeContext()
  apply(ctx, { dir: path.join(root, 'out'), stateDir: path.join(root, 'state'), notifyOnComplete: false })
  const tasksHandler = routes.get('/chunk-download/tasks')
  try {
    const remote = makeMockResponse()
    await tasksHandler({ method: 'GET', headers: { host: '127.0.0.1:36969' }, socket: { remoteAddress: '10.0.0.5' } }, remote.res)
    await remote.wait()
    assert.equal(remote.res.status, 403, '非回环来源伪造 Host 应被拒')
    const local = makeMockResponse()
    await tasksHandler({ method: 'GET', headers: { host: '127.0.0.1:36969' }, socket: { remoteAddress: '127.0.0.1' } }, local.res)
    await local.wait()
    assert.equal(local.res.status, 200)
  } finally {
    await dispose()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('安全：共享 extractDir 时移除一个任务不会删掉另一个任务的文件', async () => {
  const zipA = makeStoredZip([{ name: 'a.txt', data: 'aaa' }])
  const zipB = makeStoredZip([{ name: 'b.txt', data: 'bbb' }])
  const serverA = await startFileServer({ payload: zipA })
  const serverB = await startFileServer({ payload: zipB })
  const root = await makeTempDir()
  const outDir = path.join(root, 'out')
  const { ctx, tools, dispose } = createFakeContext()
  apply(ctx, { dir: outDir, stateDir: path.join(root, 'state'), connections: 2, notifyOnComplete: false })
  const download = tools.get('chunk_download')
  const control = tools.get('chunk_download_control')
  try {
    const a = await download.execute({ url: serverA.url, filename: 'a.zip', autoExtract: true, extractDir: 'shared', waitMs: 30000 })
    const b = await download.execute({ url: serverB.url, filename: 'b.zip', autoExtract: true, extractDir: 'shared', waitMs: 30000 })
    assert.equal(a.task.extractedOwned, true)
    assert.equal(b.task.extractedOwned, false)
    await fsp.access(path.join(outDir, 'shared', 'a.txt'))
    await fsp.access(path.join(outDir, 'shared', 'b.txt'))
    // 移除 A（owned=true 的创建者）不应把 shared 整目录删掉（B 还在用）
    const rm = await control.execute({ id: a.task.id, action: 'remove', deleteFile: true })
    assert.equal(rm.ok, true)
    await fsp.access(path.join(outDir, 'shared', 'b.txt'))
  } finally {
    await dispose()
    await serverA.close()
    await serverB.close()
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('安全：allowedDirRoots 显式配置含空项/非数组时拒绝启动（禁止白名单失效开放）', async () => {
  const root = await makeTempDir()
  const { ctx, dispose } = createFakeContext()
  try {
    assert.throws(() => apply(ctx, { dir: path.join(root, 'out'), stateDir: path.join(root, 'state'), allowedDirRoots: ['', '   '] }), /allowedDirRoots/)
    assert.throws(() => apply(ctx, { dir: path.join(root, 'out'), stateDir: path.join(root, 'state'), allowedDirRoots: ['/ok', ''] }), /allowedDirRoots/)
    assert.throws(() => apply(ctx, { dir: path.join(root, 'out'), stateDir: path.join(root, 'state'), allowedDirRoots: '/tmp' }), /allowedDirRoots/)
  } finally {
    await dispose()
    await fsp.rm(root, { recursive: true, force: true })
  }
})


const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer()
  srv.once('error', reject)
  srv.listen(0, '127.0.0.1', () => {
    const { port } = srv.address()
    srv.close(() => resolve(port))
  })
})

test('chunk_download_rpc：启动/查询/停止 aria2 JSON-RPC 端点', async () => {
  const root = await makeTempDir()
  const { ctx, tools, dispose } = createFakeContext()
  apply(ctx, { dir: path.join(root, 'out'), stateDir: path.join(root, 'state'), connections: 2, notifyOnComplete: false })
  const rpc = tools.get('chunk_download_rpc')
  const port = await freePort()
  try {
    await assert.rejects(() => rpc.execute({ action: 'start', listen: '0.0.0.0:0' }), /secret/)
    const started = await rpc.execute({ action: 'start', listen: `127.0.0.1:${port}`, secret: 's3cret' })
    assert.equal(started.ok, true)
    assert.equal(started.servers.length, 1)
    assert.equal(started.servers[0].url, `http://127.0.0.1:${port}/jsonrpc`)
    assert.match(started.text, /aria2 JSON-RPC 已启动/)
    assert.doesNotMatch(started.text, /s3cret/)

    const call = (params) => new Promise((resolve, reject) => {
      const body = JSON.stringify({ jsonrpc: '2.0', id: '1', method: 'aria2.getVersion', params })
      const req = http.request(started.servers[0].url, { method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => {
        let raw = ''
        res.on('data', (d) => { raw += d })
        res.on('end', () => {
          try { resolve(JSON.parse(raw)) } catch (error) { reject(error) }
        })
      })
      req.on('error', reject)
      req.end(body)
    })
    const ok = await call(['token:s3cret'])
    assert.equal(ok.error, undefined)
    assert.ok(ok.result.version)
    const denied = await call([])
    assert.ok(denied.error)

    const status = await rpc.execute({ action: 'status' })
    assert.equal(status.servers.length, 1)
    const stopped = await rpc.execute({ action: 'stop', listen: `127.0.0.1:${port}` })
    assert.equal(stopped.servers.length, 0)
    await assert.rejects(() => call(['token:s3cret']))
  } finally {
    await dispose()
  }
})

test('设备桥：完成通知 + export 自动导出 + 手动导出', async () => {
  const payload = makePayload(256 * 1024)
  const server = await startFileServer({ payload })
  const calls = []
  const bridge = http.createServer((req, res) => {
    calls.push(req.url)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, path: '/sdcard/Download/DeepSeekHarness/bridge.bin' }))
  })
  await new Promise((resolve) => bridge.listen(0, '127.0.0.1', resolve))
  const bridgePort = bridge.address().port
  const root = await makeTempDir()
  const { ctx, tools, dispose } = createFakeContext()
  apply(ctx, {
    dir: path.join(root, 'out'), stateDir: path.join(root, 'state'), connections: 2,
    bridgeUrl: `http://127.0.0.1:${bridgePort}`, notifyOnComplete: true,
  })
  const download = tools.get('chunk_download')
  const wait = tools.get('chunk_download_wait')
  const control = tools.get('chunk_download_control')
  try {
    const started = await download.execute({ url: server.url, filename: 'bridge.bin', export: true })
    assert.equal(started.ok, true)
    const done = await wait.execute({ id: started.task.id, timeoutMs: 30000 })
    assert.equal(done.task.status, 'completed')
    const deadline = Date.now() + 4000
    while (Date.now() < deadline && !(calls.some((u) => u.startsWith('/app/notify?title=')) && calls.some((u) => u.startsWith('/app/export?path=')))) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.ok(calls.some((u) => u.startsWith('/app/notify?title=')), `完成通知未调用: ${calls}`)
    assert.ok(calls.some((u) => u.startsWith('/app/export?path=')), `自动导出未调用: ${calls}`)
    const exported = await control.execute({ action: 'export', id: started.task.id })
    assert.equal(exported.ok, true)
    assert.ok(calls.filter((u) => u.startsWith('/app/export?path=')).length >= 2, `手动导出未调用: ${calls}`)
  } finally {
    await dispose()
    await server.close()
    await new Promise((resolve) => bridge.close(resolve))
  }
})


test('内核按需下载：无缓存时从 Release 下载并通知；之后复用缓存不重复下载', async (t) => {
  if (process.platform === 'win32') return t.skip('需要可执行的 shebang 脚本')
  const asset = kernelAssetName()
  const script = `#!/usr/bin/env node
const args = process.argv.slice(2)
if (args[0] === 'version') { console.log('tts-kernel 0.6.0'); process.exit(0) }
let buf = ''
process.stdin.on('data', (d) => {
  buf += d
  let i
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1)
    if (!line.trim()) continue
    const req = JSON.parse(line)
    const rid = req.rid ? { rid: req.rid } : {}
    if (req.op === 'version') console.log(JSON.stringify({ ev: 'version', version: '0.6.0', api: 2, protocol: 'ndjson', minPlugin: '0.6.0', ...rid }))
    else if (req.op === 'list') console.log(JSON.stringify({ ev: 'list', tasks: [], ...rid }))
    else if (req.op === 'shutdown') { console.log(JSON.stringify({ ev: 'ok', op: 'shutdown', ...rid })); process.exit(0) }
    else console.log(JSON.stringify({ ev: 'ok', op: req.op, ...rid }))
  }
})
/*${'x'.repeat(1024 * 1024 + 64)}*/`
  const payload = Buffer.from(script)
  const sum = sha256(payload)
  let downloads = 0
  const server = http.createServer((req, res) => {
    if (req.url.endsWith('/SHA256SUMS')) { res.writeHead(200, { 'content-type': 'text/plain' }); res.end(`${sum}  ${asset}\n`); return }
    if (req.url.endsWith(`/${asset}`)) { downloads += 1; res.writeHead(200); res.end(payload); return }
    res.writeHead(404); res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const calls = []
  const bridge = http.createServer((req, res) => {
    calls.push(req.url)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })
  await new Promise((resolve) => bridge.listen(0, '127.0.0.1', resolve))
  const bridgeUrl = `http://127.0.0.1:${bridge.address().port}`
  const root = await makeTempDir()
  const stateDir = path.join(root, 'state')
  const oldTts = process.env.TTS_KERNEL
  const oldDsh = process.env.DSH_DL_KERNEL
  delete process.env.TTS_KERNEL
  delete process.env.DSH_DL_KERNEL
  const first = createFakeContext()
  try {
    apply(first.ctx, {
      dir: path.join(root, 'out'), stateDir, connections: 2,
      kernelDownloadBase: base, bridgeUrl, notifyOnComplete: false, notifyOnKernelDownload: true,
    })
    const status = first.tools.get('chunk_download_status')
    const res = await status.execute({})
    assert.equal(res.ok, true)
    const cached = kernelCachePath(stateDir)
    assert.ok(await fsp.stat(cached).then((st) => st.size > 1024 * 1024), '下载的内核应缓存到 stateDir/bin/<platform>/tts-kernel')
    assert.equal(downloads, 1)
    const deadline = Date.now() + 4000
    while (Date.now() < deadline && !calls.some((u) => u.startsWith('/app/notify?title='))) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.ok(calls.some((u) => u.startsWith('/app/notify?title=')), `内核下载完成后应通知用户：${calls}`)
    assert.ok(decodeURIComponent(calls.find((u) => u.startsWith('/app/notify?title='))).includes('内核下载完成'), '通知标题应为内核下载完成')
    await first.dispose()

    // 第二次：缓存已存在 → 不再下载、不再通知
    const before = calls.length
    const second = createFakeContext()
    apply(second.ctx, {
      dir: path.join(root, 'out'), stateDir, connections: 2,
      kernelDownloadBase: 'http://127.0.0.1:1', bridgeUrl, notifyOnComplete: false, notifyOnKernelDownload: true,
    })
    try {
      const res2 = await second.tools.get('chunk_download_status').execute({})
      assert.equal(res2.ok, true)
      assert.equal(downloads, 1, '有缓存时不应重复下载')
      await new Promise((resolve) => setTimeout(resolve, 300))
      assert.equal(calls.length, before, '复用缓存时不应再发内核下载通知')
    } finally {
      await second.dispose()
    }
  } finally {
    if (oldTts === undefined) delete process.env.TTS_KERNEL; else process.env.TTS_KERNEL = oldTts
    if (oldDsh === undefined) delete process.env.DSH_DL_KERNEL; else process.env.DSH_DL_KERNEL = oldDsh
    await first.dispose()
    await new Promise((resolve) => server.close(resolve))
    await new Promise((resolve) => bridge.close(resolve))
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('插件透传：digestAuth + netrc 通过内核完成 Digest 认证下载', async () => {
  const payload = makePayload(256 * 1024)
  const realm = 'plugin-test'
  const nonce = 'nonce-42'
  const user = 'alice'
  const pass = 's3cret'
  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization || ''
    if (!auth.startsWith('Digest ')) {
      res.writeHead(401, { 'WWW-Authenticate': `Digest realm="${realm}", nonce="${nonce}", qop="auth", algorithm=MD5` })
      res.end()
      return
    }
    const params = {}
    for (const m of auth.matchAll(/(\w+)=("([^"]*)"|[^,\s]+)/g)) params[m[1]] = m[3] ?? m[2]
    const ha1 = createHash('md5').update(`${user}:${realm}:${pass}`).digest('hex')
    const ha2 = createHash('md5').update(`${req.method}:${req.url}`).digest('hex')
    const want = createHash('md5').update(`${ha1}:${nonce}:${params.nc}:${params.cnonce}:auth:${ha2}`).digest('hex')
    if (params.response !== want || params.username !== user) {
      res.writeHead(401, { 'WWW-Authenticate': `Digest realm="${realm}", nonce="${nonce}", qop="auth", algorithm=MD5` })
      res.end()
      return
    }
    res.writeHead(200, { 'Content-Length': String(payload.length) })
    res.end(payload)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const root = await makeTempDir()
  const netrcFile = path.join(root, 'netrc')
  await fsp.writeFile(netrcFile, `machine 127.0.0.1 login ${user} password ${pass}\n`, { mode: 0o600 })
  const { ctx, tools, dispose } = createFakeContext()
  apply(ctx, { dir: path.join(root, 'out'), stateDir: path.join(root, 'state'), connections: 1, notifyOnComplete: false })
  try {
    const started = await tools.get('chunk_download').execute({
      url: `http://127.0.0.1:${port}/digest.bin`, filename: 'digest.bin',
      netrc: true, netrcFile, digestAuth: true, connections: 1,
    })
    assert.equal(started.ok, true, `download 启动失败：${JSON.stringify(started)}`)
    const waited = await tools.get('chunk_download_wait').execute({ id: started.task.id, timeoutMs: 15000 })
    assert.equal(waited.ok, true)
    const got = await fsp.readFile(path.join(root, 'out', 'digest.bin'))
    assert.equal(sha256(got), sha256(payload))
  } finally {
    await dispose()
    await new Promise((resolve) => server.close(resolve))
  }
})

test('插件配置：scheduleWindows 作为 --schedule-windows 传给内核并持久化', async () => {
  const root = await makeTempDir()
  const { ctx, tools, dispose } = createFakeContext()
  apply(ctx, {
    dir: path.join(root, 'out'), stateDir: path.join(root, 'state'),
    scheduleWindows: [{ start: '22:00', end: '06:00', days: [1, 2, 3, 4, 5], rate: 123456 }],
    notifyOnComplete: false,
  })
  try {
    const res = await tools.get('chunk_download_status').execute({})
    assert.equal(res.ok, true)
    const raw = JSON.parse(await fsp.readFile(path.join(root, 'state', 'settings.json'), 'utf8'))
    assert.equal(Array.isArray(raw.scheduleWindows), true, `settings.json 缺少 scheduleWindows：${JSON.stringify(raw)}`)
    assert.equal(raw.scheduleWindows[0].rate, 123456)
    assert.equal(raw.scheduleWindows[0].start, '22:00')
    assert.deepEqual(raw.scheduleWindows[0].days, [1, 2, 3, 4, 5])
  } finally {
    await dispose()
  }
})
