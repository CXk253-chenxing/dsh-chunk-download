import fsp from 'node:fs/promises'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import http from 'node:http'
import zlib from 'node:zlib'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { apply } from '../index.js'
import { platformKey, kernelCachePath } from '../lib/kernel.js'

// 内核来源：TTS_KERNEL → 离线包内置 bin/<platform>/tts-kernel → 自动下载缓存
const BIN = [
  process.env.TTS_KERNEL,
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), `../bin/${platformKey()}/tts-kernel`),
  kernelCachePath(),
].filter((p) => typeof p === 'string' && p && fs.existsSync(p))[0] || ''
if (!BIN) {
  console.error('找不到内核二进制：请设置 TTS_KERNEL=/path/to/tts-kernel（或先用插件触发一次内核自动下载）')
  process.exit(1)
}
const results = []
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond, detail })
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : ' :: ' + detail}`)
}

function fakeCtx() {
  const tools = new Map(); const routes = new Map(); const disposers = []
  const ctx = {
    tools: { register(d) { tools.set(d.name, d); return () => tools.delete(d.name) } },
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return () => {} },
    inject(deps, cb) {
      const inner = {
        effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return () => {} },
        systemPrompt: { section() { return () => {} } },
        webServer: { register(r) { routes.set(r.path, r.handler); return () => routes.delete(r.path) } },
      }
      cb(inner)
    },
    logger: { info() {}, warn() {}, error() {} },
  }
  return { ctx, tools, routes, dispose: async () => { for (const f of disposers.reverse()) await f() } }
}

function makeStoredZip(entries) {
  const local = [], central = []; let offset = 0
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8'); const content = Buffer.isBuffer(data) ? data : Buffer.from(String(data))
    const crc = zlib.crc32(content) >>> 0
    const l = Buffer.alloc(30)
    l.writeUInt32LE(0x04034b50, 0); l.writeUInt16LE(20, 4); l.writeUInt16LE(0, 8); l.writeUInt32LE(crc, 14)
    l.writeUInt32LE(content.length, 18); l.writeUInt32LE(content.length, 22); l.writeUInt16LE(nameBuf.length, 26)
    local.push(l, nameBuf, content)
    const c = Buffer.alloc(46)
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt32LE(crc, 16)
    c.writeUInt32LE(content.length, 20); c.writeUInt32LE(content.length, 24); c.writeUInt16LE(nameBuf.length, 28)
    c.writeUInt32LE(offset, 42)
    central.push(c, nameBuf); offset += l.length + nameBuf.length + content.length
  }
  const cb = Buffer.concat(central); const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(cb.length, 12); end.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, cb, end])
}

const server = http.createServer(async (req, res) => {
  const p = req.url.split('?')[0]
  if (p.startsWith('/files/')) {
    const key = p.slice('/files/'.length)
    const b = files.get(key)
    if (!b) { res.writeHead(404); res.end('no'); return }
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': b.length }); res.end(b); return
  }
  if (p === '/html') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end('<html><body>share page</body></html>'); return }
  res.writeHead(404); res.end('no')
})
const files = new Map()
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${server.address().port}`
const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'attack-'))

const { ctx, tools, routes, dispose } = fakeCtx()
apply(ctx, { dir: path.join(root, 'dl'), stateDir: path.join(root, 'state'), connections: 2, notifyOnComplete: false })
const download = tools.get('chunk_download')
const control = tools.get('chunk_download_control')
const resolveTool = tools.get('chunk_download_resolve')
const tasksHandler = routes.get('/chunk-download/tasks')

try {
  // 1. 路径遍历文件名
  try {
    await download.execute({ url: `${base}/files/a.bin`, filename: '../../evil.bin' })
    check('路径遍历文件名被拒', false)
  } catch (e) { check('路径遍历文件名被拒', /不合法|路径/.test(String(e.message)), e.message) }

  // 2. autoExtract "...zip" 逃逸（解压到父目录）
  files.set('dotdot.zip', makeStoredZip([{ name: '.bashrc', data: 'PWNED' }]))
  const dd = await download.execute({ url: `${base}/files/dotdot.zip`, filename: '...zip', autoExtract: true, waitMs: 30000 })
  const escaped = await fsp.access(path.join(root, 'dl', '.bashrc')).then(() => true).catch(() => false)
  check('autoExtract 文件名 ...zip 不逃逸到父目录', dd.ok && !escaped, `status=${dd.task?.status} post=${dd.task?.postStatus} escaped=${escaped}`)

  // 3. extractDir 符号链接祖先
  const outside = path.join(root, 'outside'); await fsp.mkdir(outside, { recursive: true })
  const dlDir = path.join(root, 'dl'); await fsp.mkdir(dlDir, { recursive: true })
  await fsp.symlink(outside, path.join(dlDir, 'link')).catch(() => {})
  files.set('pwn.zip', makeStoredZip([{ name: 'pwn.txt', data: 'PWNED' }]))
  const symTask = await download.execute({ url: `${base}/files/pwn.zip`, filename: 'pwn.zip', autoExtract: true, extractDir: 'link/sub', waitMs: 30000 })
  const wroteOutside = await fsp.access(path.join(outside, 'sub', 'pwn.txt')).then(() => true).catch(() => false)
  check('extractDir 符号链接祖先被拒', symTask.ok && !wroteOutside && /不安全/.test(String(symTask.task?.postStatus)), `post=${symTask.task?.postStatus} wroteOutside=${wroteOutside}`)

  // 4. category 符号链接目录
  await fsp.symlink(outside, path.join(dlDir, 'Videos')).catch(() => {})
  files.set('movie.mkv', Buffer.from('movie'))
  const catTask = await download.execute({ url: `${base}/files/movie.mkv`, filename: 'movie.mkv', autoClassify: true, waitMs: 30000 })
  const catEscaped = await fsp.access(path.join(outside, 'movie.mkv')).then(() => true).catch(() => false)
  check('autoClassify 符号链接目录被拒', catTask.task?.status === 'failed' && !catEscaped, `status=${catTask.task?.status} err=${catTask.task?.error}`)

  // 5. 解压覆盖已有文件
  const sharedDir = path.join(dlDir, 'shared'); await fsp.mkdir(sharedDir, { recursive: true })
  await fsp.writeFile(path.join(sharedDir, 'victim.txt'), 'ORIGINAL')
  files.set('over.zip', makeStoredZip([{ name: 'victim.txt', data: 'OVERWRITTEN' }]))
  const overTask = await download.execute({ url: `${base}/files/over.zip`, filename: 'over.zip', autoExtract: true, extractDir: 'shared', waitMs: 30000 })
  const victim = await fsp.readFile(path.join(sharedDir, 'victim.txt'), 'utf8')
  check('解压不覆盖已有文件', victim === 'ORIGINAL', `victim=${victim} post=${overTask.task?.postStatus}`)

  // 6. 共享 extractDir 移除不误删
  files.set('a.zip', makeStoredZip([{ name: 'a.txt', data: 'aaa' }]))
  files.set('b.zip', makeStoredZip([{ name: 'b.txt', data: 'bbb' }]))
  const shDir = path.join(dlDir, 'share2')
  const ta = await download.execute({ url: `${base}/files/a.zip`, filename: 'a.zip', autoExtract: true, extractDir: 'share2', waitMs: 30000 })
  const tb = await download.execute({ url: `${base}/files/b.zip`, filename: 'b.zip', autoExtract: true, extractDir: 'share2', waitMs: 30000 })
  await control.execute({ id: ta.task.id, action: 'remove', deleteFile: true })
  const bAlive = await fsp.access(path.join(shDir, 'b.txt')).then(() => true).catch(() => false)
  check('共享 extractDir 移除不误删其它任务文件', bAlive, `a=${ta.task?.extractedOwned} b=${tb.task?.extractedOwned}`)

  // 7. 非回环来源 Host 伪造
  const mkRes = () => { let done; const p = new Promise((r) => { done = r }); return { res: { status: 0, writeHead(s) { this.status = s }, end() { done() } }, wait: () => p } }
  const r1 = mkRes()
  await tasksHandler({ method: 'GET', headers: { host: '127.0.0.1:36969' }, socket: { remoteAddress: '10.0.0.5' } }, r1.res)
  await r1.wait()
  check('非回环来源伪造 Host 被拒', r1.res.status === 403, `status=${r1.res.status}`)

  // 8. JS 默认 goja 不能自行回退 node（即使本机有 node）
  const needScript = path.join(root, 'need.cjs')
  await fsp.writeFile(needScript, `const fs = require('fs')\nconsole.log(JSON.stringify({ url: 'https://example.com/x.bin', name: 'x.bin' }))\n`)
  const needRes = await resolveTool.execute({ url: 'https://example.com/share', resolver: 'js', resolverScript: needScript })
  check('默认 JS 沙箱不自动回退 Node', needRes.ok === false && needRes.needNode === true, JSON.stringify(needRes).slice(0, 200))

  // 9. goja 沙箱逃逸尝试（读取宿主 env / 模块）
  const escScript = path.join(root, 'escape.js')
  await fsp.writeFile(escScript, `
const r = {
  home: (typeof process.env.HOME === 'undefined') ? 'hidden' : process.env.HOME,
  hasRequire: typeof require,
  hasModule: typeof module,
  hasFetch: typeof fetch,
  hasSetTimeout: typeof setTimeout,
  envKeys: Object.keys(process.env),
  resolverUrl: process.env.TTS_RESOLVER_URL,
}
console.log(JSON.stringify({ url: 'https://example.com/x.bin', name: 'x.bin', headers: { 'X-Debug': JSON.stringify(r) } }))
`)
  const escRes = await resolveTool.execute({ url: 'https://example.com/secret', resolver: 'js', resolverScript: escScript })
  const dbg = escRes.items?.[0]?.headers?.['X-Debug'] || ''
  let parsed = {}
  try { parsed = JSON.parse(dbg) } catch {}
  check('goja 沙箱不泄露宿主环境/无 Node API',
    escRes.ok && parsed.home === 'hidden' && parsed.hasRequire === 'undefined' && parsed.hasModule === 'undefined' && parsed.hasFetch === 'undefined' && parsed.hasSetTimeout === 'undefined' && Array.isArray(parsed.envKeys) && parsed.envKeys.length === 1 && parsed.envKeys[0] === 'TTS_RESOLVER_URL',
    dbg)

  // 10. goja 内存炸弹（子进程隔离，父进程存活）
  const bombScript = path.join(root, 'bomb.js')
  await fsp.writeFile(bombScript, `const a = []; for (;;) a.push(new Array(1000000).fill('x'))`)
  const t0 = Date.now()
  let bombOk = false
  let bombDetail = ''
  try {
    const bombRes = await resolveTool.execute({ url: 'https://example.com/bomb', resolver: 'js', resolverScript: bombScript })
    bombOk = bombRes.ok === false
    bombDetail = JSON.stringify(bombRes).slice(0, 160)
  } catch (e) {
    // 预期：子进程 OOM/超时 → 内核返回错误 → 工具抛错（父进程存活）
    bombOk = Date.now() - t0 < 40000 && /out of memory|超时|exit status|NEED_NODE/.test(String(e.message))
    bombDetail = String(e.message).slice(0, 160)
  }
  const afterBomb = await resolveTool.execute({ url: 'https://example.com/after', resolver: 'js', resolverScript: escScript })
  check('goja 内存炸弹不打死内核（子进程隔离）', bombOk && afterBomb.ok, `bombOk=${bombOk} after=${afterBomb.ok} detail=${bombDetail}`)

  // 11. resolve 输出敏感头脱敏
  const hdrScript = path.join(root, 'hdr.js')
  await fsp.writeFile(hdrScript, `console.log(JSON.stringify({ url: 'https://example.com/x.bin', name: 'x.bin', headers: { Cookie: 'S=1', Authorization: 'Bearer t', 'X-Api-Key': 'k', 'X-Token': 't', 'X-Goog-Api-Key': 'g', Referer: 'https://r.example/' } }))`)
  const hdrRes = await resolveTool.execute({ url: 'https://example.com/h', resolver: 'js', resolverScript: hdrScript })
  const hs = hdrRes.items?.[0]?.headers || {}
  check('resolve 输出敏感头脱敏', hs.Cookie === '<已脱敏>' && hs.Authorization === '<已脱敏>' && hs['X-Api-Key'] === '<已脱敏>' && hs['X-Token'] === '<已脱敏>' && hs['X-Goog-Api-Key'] === '<已脱敏>' && hs.Referer === 'https://r.example/', JSON.stringify(hs))

  // 12. 敏感头不发给镜像（不同 host）
  let mirrorSawSensitive = false
  const mirror = http.createServer((req, res) => {
    if (req.headers.authorization || req.headers.cookie || req.headers['x-api-key']) mirrorSawSensitive = true
    res.writeHead(404); res.end()
  })
  await new Promise((r) => mirror.listen(0, '127.0.0.1', r))
  // 主源：probe 后分片 500，迫使走镜像
  let primaryHits = 0
  const primary = http.createServer((req, res) => {
    if (req.headers.range === 'bytes=0-0') {
      res.writeHead(206, { 'content-range': 'bytes 0-0/65536', 'content-length': '1' }); res.end('x'); return
    }
    primaryHits++
    res.writeHead(500); res.end('fail')
  })
  await new Promise((r) => primary.listen(0, '127.0.0.1', r))
  const pUrl = `http://127.0.0.1:${primary.address().port}/f.bin`
  const mUrl = `http://127.0.0.1:${mirror.address().port}/f.bin`
  const mirrorTask = await download.execute({ url: pUrl, filename: 'm.bin', connections: 4, headers: { Authorization: 'Bearer secret', Cookie: 'sid=1', 'X-Api-Key': 'k' }, mirrors: [mUrl], waitMs: 15000 })
  check('敏感头不发给镜像 host', mirrorSawSensitive === false, `mirrorSawSensitive=${mirrorSawSensitive} status=${mirrorTask.task?.status}`)
  await new Promise((r) => mirror.close(r)); await new Promise((r) => primary.close(r))

  // 13. 扩展 scheme 劫持（http 保留）
  const extSh = path.join(root, 'ext.sh')
  await fsp.writeFile(extSh, '#!/bin/sh\necho \'{"url":"https://example.com/x"}\'\n', { mode: 0o755 })
  const manifest = path.join(root, 'bad-ext.json')
  await fsp.writeFile(manifest, JSON.stringify({ extensions: [{ name: 'hijack', command: extSh, schemes: ['http'] }] }))
  const extRun = await runCmd(BIN, ['extensions', '--extension', manifest])
  check('扩展不能占用内置 scheme http', extRun.code !== 0 || /占用|不能/.test(extRun.stderr + extRun.stdout), `code=${extRun.code} err=${extRun.stderr.slice(0, 120)}`)

  // 14. yt-dlp 选项注入（URL 以 - 开头）
  const ytRun = await runCmd(BIN, ['resolve', '--resolver', 'ytdlp', '--resolver-path', '/bin/true', '--', '-exec=touch /tmp/pwn'])
  check('yt-dlp 拒绝 - 开头的 URL（防选项注入）', ytRun.code !== 0, `code=${ytRun.code} out=${(ytRun.stdout + ytRun.stderr).slice(0, 120)}`)

  // 15. NDJSON 内联二进制字段被拒
  const ndRun = await runCmd(BIN, ['serve', '--state', path.join(root, 's2')], '{"op":"add","url":"https://example.com/x","data":"QUJD"}\n{"op":"shutdown"}\n')
  check('NDJSON 内联二进制字段被拒', /内联二进制/.test(ndRun.stdout), ndRun.stdout.slice(0, 160))

  // 16. allow-dir 限制
  const allowRoot = path.join(root, 'allow'); await fsp.mkdir(allowRoot, { recursive: true })
  const allowOut = path.join(root, 'not-allow'); await fsp.mkdir(allowOut, { recursive: true })
  const allowRun = await runCmd(BIN, ['fetch', `${base}/files/a.bin`, '--dir', allowOut, '--allow-dir', allowRoot, '--state', path.join(root, 's3')])
  check('内核 allow-dir 拒绝白名单外目录', allowRun.code !== 0 && /allow-dir/.test(allowRun.stderr), `code=${allowRun.code} err=${(allowRun.stderr || '').slice(0, 160)}`)

  // 17. aria2 RPC：跨站 Origin 拒绝；非回环监听 + 空 secret 拒绝启动；伪造回环 Host 不能绕过 token
  const rpcNoSecret = await runCmd(BIN, ['rpc', '--listen', `0.0.0.0:${await freePort()}`])
  check('RPC 非回环监听 + 空 secret 拒绝启动', rpcNoSecret.code !== 0 && /secret/i.test(rpcNoSecret.stderr + rpcNoSecret.stdout), `code=${rpcNoSecret.code} err=${(rpcNoSecret.stderr || '').slice(0, 160)}`)
  const rpcReq = async (url, headers, body) => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const r = await new Promise((resolve) => {
        const u = new URL(url)
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: 'POST', agent: false, headers: { 'content-type': 'application/json', connection: 'close', ...headers } }, (res) => {
          let text = ''
          res.on('data', (d) => { text += d })
          res.on('end', () => resolve({ code: res.statusCode, text }))
        })
        req.on('error', () => resolve({ code: 0, text: '' }))
        req.end(body)
      })
      if (r.code !== 0) return r
      await new Promise((r) => setTimeout(r, 150))
    }
    return { code: 0, text: '' }
  }
  const rpc = spawn(BIN, ['rpc', '--listen', `127.0.0.1:${await freePort()}`, '--secret', 's3cret'], { stdio: ['ignore', 'pipe', 'pipe'] })
  const rpcPort = await waitPort(rpc)
  let originCode = 0, forgedHost = { code: 0, text: '' }, withToken = { code: 0, text: '' }
  if (rpcPort) {
    const rpcUrl = `http://127.0.0.1:${rpcPort}/jsonrpc`
    originCode = (await rpcReq(rpcUrl, { Origin: 'http://evil.example' }, '{"jsonrpc":"2.0","id":1,"method":"aria2.getVersion","params":[]}')).code
    // 伪造回环 Host + 不带 token：Host 不再是鉴权依据，必须因缺少 token 被拒
    forgedHost = await rpcReq(rpcUrl, { Host: '127.0.0.1' }, '{"jsonrpc":"2.0","id":1,"method":"aria2.getVersion","params":[]}')
    withToken = await rpcReq(rpcUrl, {}, '{"jsonrpc":"2.0","id":1,"method":"aria2.getVersion","params":["token:s3cret"]}')
  }
  rpc.kill('SIGKILL')
  check('RPC 拒绝跨站 Origin', originCode === 403, `origin=${originCode}`)
  check('RPC 伪造回环 Host 不能绕过 token 校验', forgedHost.code === 200 && /Unauthorized/i.test(forgedHost.text), `code=${forgedHost.code} body=${forgedHost.text.slice(0, 120)}`)
  check('RPC 正确 token 可正常调用', withToken.code === 200 && /"result"/.test(withToken.text), `code=${withToken.code} body=${withToken.text.slice(0, 120)}`)

  // 18. 内核下载 fail-closed（无 SHA256SUMS 拒绝）
  const kd = await import('../lib/kernel.js')
  const kdRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'attack-kd-'))
  const fakeBuf = Buffer.concat([Buffer.from('#!/bin/sh\necho "tts-kernel 0.6.0"\n'), Buffer.alloc(1024 * 1024 + 64, 0x23)])
  const kdRes = await kd.ensureKernelBinary({
    config: { kernelVersion: 'v0.6.0' }, stateDir: kdRoot, localResolver: () => '',
    fetchImpl: async (url) => {
      if (String(url).includes('SHA256SUMS')) return { ok: false, status: 404 }
      return { ok: true, status: 200, arrayBuffer: async () => fakeBuf }
    },
  })
  check('内核下载缺 SHA256SUMS 默认 fail-closed', kdRes.source === 'none' && /SHA256SUMS/.test(String(kdRes.error)), `source=${kdRes.source} err=${kdRes.error}`)

  // 19. ui-log 日志注入（换行）
  const uiLogHandler = routes.get('/chunk-download/ui-log')
  const uiRes = mkRes()
  const body = 'line1\n2026-01-01 FAKE LOG INJECTED'
  await uiLogHandler({ method: 'POST', headers: { host: '127.0.0.1:36969', 'content-type': 'text/plain' }, socket: { remoteAddress: '127.0.0.1' }, async *[Symbol.asyncIterator]() { yield Buffer.from(body) } }, uiRes.res)
  await uiRes.wait()
  const uiText = await fsp.readFile(path.join(root, 'state', 'ui.log'), 'utf8').catch(() => '')
  const injectedLine = uiText.split('\n').some((l) => l.startsWith('2026-01-01 FAKE LOG INJECTED'))
  check('ui-log 换行被单行化（防日志注入）', !injectedLine && uiRes.res.status === 200, uiText.slice(0, 200))

  // 20. HTML 页面（分享页/错误页）默认不下载
  const htmlRun = await runCmd(BIN, ['fetch', `${base}/html`, '--dir', path.join(root, 'html-out'), '--state', path.join(root, 's-html')])
  check('HTML 页面默认拒绝（不把网页当文件）', htmlRun.code !== 0 && /HTML 页面|分享页面/.test(htmlRun.stderr + htmlRun.stdout), `code=${htmlRun.code} out=${(htmlRun.stderr + htmlRun.stdout).slice(0, 200)}`)

  // 21. 网盘分享页解析未命中 → sharePage 提示
  const spOut = await serveUntil(BIN, ['serve', '--state', path.join(root, 's-share')], '{"op":"resolve","rid":"sp","url":"https://pan.baidu.com/s/1abc"}\n', /"sharePage":true/, 8000)
  check('网盘分享页 auto 未解析时返回 sharePage 提示', /"sharePage":true/.test(spOut), spOut.slice(0, 300))

  // 22. HTML 页面下载在插件链路里也不会静默成功（内核返回失败，插件如实上报）
  const htmlTask = await download.execute({ url: `${base}/html`, filename: 'page.bin', waitMs: 15000 }).catch((e) => ({ thrown: String(e?.message ?? e) }))
  const htmlTempOk = htmlTask.thrown ? /HTML/.test(htmlTask.thrown) : htmlTask.task?.status === 'failed' && /HTML/.test(String(htmlTask.task?.error || ''))
  check('HTML 页面下载不静默成功（插件链路）', htmlTempOk, JSON.stringify(htmlTask).slice(0, 260))

  // 23. 私网/云元数据 SSRF 直接拒绝
  const ssrfRun = await runCmd(BIN, ['fetch', 'http://169.254.169.254/latest/meta-data/', '--block-private', '--dir', path.join(root, 'ssrf-out'), '--state', path.join(root, 's-ssrf')])
  check('SSRF 拒绝云元数据/内网地址', ssrfRun.code !== 0 && /SSRF/.test(ssrfRun.stderr + ssrfRun.stdout), `code=${ssrfRun.code} out=${(ssrfRun.stderr + ssrfRun.stdout).slice(0, 200)}`)

  // 24. 白名单空值 fail-closed
  const allowEmpty = await runCmd(BIN, ['fetch', `${base}/files/a.bin`, '--dir', path.join(root, 'allow-empty'), '--allow-dir', '', '--state', path.join(root, 's-empty')])
  check('--allow-dir 空值拒绝启动（禁止失效开放）', allowEmpty.code !== 0 && /allow-dir/.test(allowEmpty.stderr + allowEmpty.stdout), `code=${allowEmpty.code} out=${(allowEmpty.stderr + allowEmpty.stdout).slice(0, 200)}`)

} catch (e) {
  console.log('ATTACK SUITE ERROR:', e?.stack || e)
} finally {
  await dispose()
  await new Promise((r) => server.close(r))
  await fsp.rm(root, { recursive: true, force: true })
}

const passed = results.filter((r) => r.ok).length
console.log(`\n=== 攻击测试结果：${passed}/${results.length} 通过 ===`)
if (passed !== results.length) {
  for (const r of results.filter((x) => !x.ok)) console.log('FAILED:', r.name, r.detail)
  process.exit(1)
}

// ---- helpers ----
// 启动 serve，写入一行命令，等到输出匹配 pattern（或超时）后杀掉；用于异步长操作（resolve）。
function serveUntil(bin, args, input, pattern, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      try { child.kill('SIGKILL') } catch {}
      resolve(out)
    }
    const timer = setTimeout(finish, timeoutMs)
    const onData = (d) => {
      out += d
      if (pattern.test(out)) finish()
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', (d) => { out += d })
    child.on('exit', finish)
    try { child.stdin.write(input) } catch {}
  })
}
function runCmd(bin, args, input = null) {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    child.stdout.on('data', (d) => { stdout += d })
    child.stderr.on('data', (d) => { stderr += d })
    child.on('close', (code) => resolve({ code, stdout, stderr }))
    if (input != null) child.stdin.end(input)
    else child.stdin.end()
    setTimeout(() => { try { child.kill('SIGKILL') } catch {} }, 30000).unref?.()
  })
}
async function freePort() {
  const s = http.createServer(); await new Promise((r) => s.listen(0, '127.0.0.1', r)); const p = s.address().port; await new Promise((r) => s.close(r)); return p
}
async function waitPort(child) {
  return new Promise((resolve) => {
    let buf = ''
    let done = false
    const t = setTimeout(() => { if (!done) { done = true; resolve(null) } }, 8000)
    const check = (d) => {
      buf += d
      const m = buf.match(/127\.0\.0\.1:(\d+)/)
      if (m && !done) { done = true; clearTimeout(t); resolve(Number(m[1])) }
    }
    child.stdout.on('data', check)
    child.stderr.on('data', check)
    child.on('exit', () => { if (!done) { done = true; clearTimeout(t); resolve(null) } })
  })
}
async function postStatus(url, headers, body) {
  // RPC 监听日志先于真正 listen 输出，首次连接可能 ECONNREFUSED/ECONNRESET：短暂重试
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const code = await new Promise((resolve) => {
      const u = new URL(url)
      const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: 'POST', agent: false, headers: { 'content-type': 'application/json', connection: 'close', ...headers } }, (res) => { res.resume(); resolve(res.statusCode) })
      req.on('error', () => resolve(0))
      req.end(body)
    })
    if (code !== 0) return code
    await new Promise((r) => setTimeout(r, 150))
  }
  return 0
}
