/**
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * Go 下载内核客户端：把 `dsh-dl serve` 作为子进程拉起，通过 NDJSON 通信。
 *
 * 内核源码在 /root/dsh-dl-kernel（Go）；本文件只负责进程管理 + 请求/响应匹配 + 事件转发。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(HERE, '..')

/** 找内核二进制：config.kernel → DSH_DL_KERNEL → 插件自带 bin/<os>-<arch>/dsh-dl → /root/dsh-dl-kernel/dsh-dl */
export function resolveKernelBinary(config = {}) {
  const plat = `${process.platform === 'linux' ? 'linux' : process.platform === 'darwin' ? 'darwin' : 'win32'}-${process.arch === 'arm64' ? 'arm64' : 'x64'}`
  const candidates = [
    config.kernel,
    process.env.DSH_DL_KERNEL,
    path.join(PLUGIN_ROOT, 'bin', plat, process.platform === 'win32' ? 'dsh-dl.exe' : 'dsh-dl'),
    '/root/dsh-dl-kernel/dsh-dl',
  ].filter((p) => typeof p === 'string' && p.trim())
  for (const p of candidates) {
    try {
      fs.accessSync(p, fs.constants.X_OK)
      return p
    } catch {}
  }
  return ''
}

export class KernelClient {
  /**
   * @param {object} opts
   * @param {string} opts.binary 内核二进制路径
   * @param {string} opts.stateDir 内核状态目录
   * @param {string[]} [opts.args] serve 附加参数
   * @param {(ev: any) => void} [opts.onEvent] progress / state / 未匹配的 error 等事件
   * @param {(level: 'info'|'warn', msg: string) => void} [opts.log]
   */
  constructor({ binary, stateDir, args = [], onEvent, log, restartDelayMs = 3000 }) {
    this.binary = binary
    this.stateDir = stateDir
    this.args = args
    this.onEvent = onEvent || (() => {})
    this.log = log || (() => {})
    this.restartDelayMs = restartDelayMs
    this.child = null
    this.ready = false
    this.stopping = false
    this.pending = []
    this.restartTimer = null
    this.buf = ''
  }

  start() {
    if (this.child || this.stopping) return
    if (!this.binary) {
      this.log('warn', '找不到内核二进制（dsh-dl）')
      return
    }
    const args = ['serve', '--state', this.stateDir, ...this.args]
    let child
    try {
      child = spawn(this.binary, args, { stdio: ['pipe', 'pipe', 'pipe'] })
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
        clearTimeout(waiter.timer)
        waiter.resolve({ ev: 'error', message: '内核已退出' })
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

  stop() {
    this.stopping = true
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    const child = this.child
    this.child = null
    this.ready = false
    try { child?.stdin?.end() } catch {}
    try { child?.kill() } catch {}
    for (const waiter of this.pending.splice(0)) {
      clearTimeout(waiter.timer)
      waiter.resolve({ ev: 'error', message: '插件已停止' })
    }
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
    if (ev.ev === 'error' && this.pending.length === 0) {
      this.onEvent(ev)
      this.log('warn', `内核错误：${ev.message || ''}`)
      return
    }
    const waiter = this.pending.shift()
    if (waiter) {
      clearTimeout(waiter.timer)
      waiter.resolve(ev)
      return
    }
    this.onEvent(ev)
  }

  /** 发送一条请求并等待对应回执（ok / added / list / error / timeout）。 */
  request(obj, timeoutMs = 20000) {
    return new Promise((resolve) => {
      if (!this.child || !this.child.stdin.writable) {
        resolve({ ev: 'error', message: '内核未运行' })
        return
      }
      const entry = { resolve, timer: null }
      entry.timer = setTimeout(() => {
        const i = this.pending.indexOf(entry)
        if (i >= 0) this.pending.splice(i, 1)
        resolve({ ev: 'timeout' })
      }, timeoutMs)
      entry.timer.unref?.()
      this.pending.push(entry)
      try {
        this.child.stdin.write(JSON.stringify(obj) + '\n')
      } catch (error) {
        clearTimeout(entry.timer)
        const i = this.pending.indexOf(entry)
        if (i >= 0) this.pending.splice(i, 1)
        resolve({ ev: 'error', message: error?.message ?? String(error) })
      }
    })
  }

  /** 取任务列表（原始 TaskView 数组）。 */
  async list() {
    const res = await this.request({ op: 'list' }, 8000)
    return res.ev === 'list' && Array.isArray(res.tasks) ? res.tasks : []
  }

  /** 运行 `dsh-dl detect <url>`（异步，不阻塞宿主事件循环）。 */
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
      const timer = setTimeout(() => { try { child.kill() } catch {} finish(false) }, timeoutMs)
      timer.unref?.()
      child.stdout.on('data', (d) => { out += d })
      child.stderr.on('data', (d) => { out += d })
      child.on('error', (e) => { out = `探测失败：${e?.message ?? e}`; finish(false) })
      child.on('close', (code) => finish(code === 0))
    })
  }
}
