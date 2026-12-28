/**
 * SPDX-License-Identifier: MIT
 * 真实网络下载基准：对同一个 URL 用不同并发连接数下载，报告耗时/吞吐。
 * 需要手动运行（会消耗真实流量）；不预置任何 URL。
 *
 * 用法：
 *   node bench/real.mjs <url> [--conn 1,4,8,16] [--timeout 180] [--out 输出目录]
 *   TTS_KERNEL=/path/to/tts-kernel node bench/real.mjs <url>
 * 说明：同一 URL 可能被 CDN 缓存/限速影响，建议换不同时段多跑几次。
 */
import path from 'node:path'
import os from 'node:os'
import fsp from 'node:fs/promises'
import { KernelClient, ensureKernelBinary } from '../lib/kernel.js'

const args = process.argv.slice(2)
const url = args.find((a) => !a.startsWith('-'))
if (!url || args.includes('-h') || args.includes('--help')) {
  console.log('用法: node bench/real.mjs <url> [--conn 1,4,8,16] [--timeout 180] [--out 目录]')
  process.exit(url ? 0 : 2)
}
const option = (name, fallback) => {
  const i = args.indexOf(name)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}
const connList = String(option('--conn', '1,4,8')).split(',').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n) && n >= 1 && n <= 64)
const timeoutSec = Math.max(5, Number(option('--timeout', '180')) || 180)

const root = option('--out', '') || await fsp.mkdtemp(path.join(os.tmpdir(), 'chunk-dl-realbench-'))
await fsp.mkdir(root, { recursive: true })
const stateDir = path.join(root, 'state')
const { binary, source } = await ensureKernelBinary({ stateDir })
if (!binary) throw new Error('找不到 Go 内核：设置 TTS_KERNEL 或先安装插件内置内核')
console.log(`内核: ${binary} (${source || '?'})`)
const maxConn = Math.max(...connList, 32)
const client = new KernelClient({ binary, stateDir, args: ['--host-limit', String(maxConn)], log: (level, msg) => console.log(`[kernel:${level}] ${msg}`) })
client.start()
try {
  for (const connections of connList) {
    const dir = path.join(root, `out-${connections}`)
    await fsp.mkdir(dir, { recursive: true })
    const startedAt = Date.now()
    const added = await client.request({
      op: 'add', urls: [url],
      options: { dir, connections, minSegmentSize: 512 * 1024, retries: 3 },
    }, 60000)
    if (added.ev !== 'added') throw new Error(`创建任务失败：${added.message || added.ev}`)
    const id = added.id ?? added.ids?.[0]
    let view = null
    const deadline = Date.now() + timeoutSec * 1000
    while (Date.now() < deadline) {
      const list = await client.list()
      view = list.find((t) => t.id === id)
      if (view && ['completed', 'failed', 'canceled'].includes(view.status)) break
      await new Promise((r) => setTimeout(r, 200))
    }
    const seconds = (Date.now() - startedAt) / 1000
    if (!view || view.status !== 'completed') {
      console.log(`conn=${connections}: 失败/超时 (${view?.status || 'timeout'}): ${view?.error || ''}`)
      continue
    }
    const total = Number(view.total) || Number(view.done) || 0
    console.log(`conn=${connections}: ${seconds.toFixed(2)}s  ${(total / 1e6).toFixed(2)}MB  ${(total / seconds / 1e6).toFixed(2)}MB/s  segments=${Array.isArray(view.segments) ? view.segments.length : 0}`)
  }
} finally {
  client.stop()
  if (!option('--out', '')) await fsp.rm(root, { recursive: true, force: true })
}
