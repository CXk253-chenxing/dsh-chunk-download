/**
 * SPDX-License-Identifier: MIT
 * 加速效果演示：本地服务器模拟"单连接被限速 256KB/s"的 CDN，
 * 同一个文件分别用 1 连接（≈ curl 单线程）和 8 连接（Go 内核）下载，对比耗时。
 *
 * 运行：node bench/speedup.mjs [文件大小MB]
 * 说明：真实加速比取决于服务端是否对单连接限速；单连接已跑满带宽时并行不会更快。
 */
import path from 'node:path'
import fsp from 'node:fs/promises'
import { KernelClient, ensureKernelBinary } from '../lib/kernel.js'
import { makePayload, makeTempDir, startFileServer } from '../test/helpers.mjs'

const sizeMb = Number(process.argv[2]) || 2
const payload = makePayload(sizeMb * 1024 * 1024)
const perConnectionDelayMs = 250 // 每 64KB 等 250ms ≈ 单连接 256KB/s
const segmentSize = 256 * 1024

async function run(connections) {
  const server = await startFileServer({ payload, chunkDelayMs: perConnectionDelayMs })
  const root = await makeTempDir('chunk-dl-bench-')
  const stateDir = path.join(root, 'state')
  const { binary } = await ensureKernelBinary({ stateDir })
  if (!binary) throw new Error('找不到 Go 内核（可设置 TTS_KERNEL 指向 tts-kernel）')
  const client = new KernelClient({ binary, stateDir, log: () => {} })
  client.start()
  try {
    const startedAt = Date.now()
    const added = await client.request({
      op: 'add',
      urls: [server.url],
      options: {
        dir: path.join(root, 'out'),
        name: `bench-${connections}.bin`,
        connections,
        minSegmentSize: segmentSize,
      },
    }, 60000)
    if (added.ev !== 'added') throw new Error(`创建任务失败：${added.message || added.ev}`)
    const id = added.id ?? added.ids?.[0]
    let view = null
    const deadline = Date.now() + 300000
    while (Date.now() < deadline) {
      const list = await client.list()
      view = list.find((t) => t.id === id)
      if (view && ['completed', 'failed', 'canceled'].includes(view.status)) break
      await new Promise((r) => setTimeout(r, 100))
    }
    const seconds = (Date.now() - startedAt) / 1000
    if (!view || view.status !== 'completed') throw new Error(`下载失败：${view?.error || view?.status || 'timeout'}`)
    return {
      connections,
      seconds,
      mbps: sizeMb / seconds,
      chunks: Array.isArray(view.segments) ? view.segments.length : 0,
    }
  } finally {
    client.stop()
    await server.close()
    await fsp.rm(root, { recursive: true, force: true })
  }
}

const single = await run(1)
const multi = await run(8)
const perConnectionKbps = Math.round((64 * 1024 * 1000) / perConnectionDelayMs / 1024)
console.log(`文件大小：${sizeMb} MB（服务端把单连接限速到约 ${perConnectionKbps} KB/s）`)
console.log(`1 连接（≈ curl 单线程）：${single.seconds.toFixed(2)}s  ${single.mbps.toFixed(2)} MB/s  分片 ${single.chunks} 片`)
console.log(`8 连接（Go 内核）      ：${multi.seconds.toFixed(2)}s  ${multi.mbps.toFixed(2)} MB/s  分片 ${multi.chunks} 片`)
console.log(`加速比：${(single.seconds / multi.seconds).toFixed(2)}×`)
