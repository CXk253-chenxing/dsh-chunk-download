#!/usr/bin/env node
/**
 * 生成三种发布包到 dist/：
 *   - dsh-chunk-download-<version>.tgz                    无内核（npm 同款）
 *   - dsh-chunk-download-<version>-linux-arm64-kernel.tar.gz
 *   - dsh-chunk-download-<version>-win32-x86-kernel.tar.gz
 *
 * 默认从 ../tts-kernel/dist 取内核；可用 TTS_KERNEL_DIST 指定。
 * 依赖系统 tar；发布构建在 Linux 上执行。
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const version = pkg.version
const dist = path.join(root, 'dist')
const kernelDist = path.resolve(process.env.TTS_KERNEL_DIST || path.join(root, '..', 'tts-kernel', 'dist'))

const run = (cmd, args, options = {}) => execFileSync(cmd, args, {
  cwd: root,
  stdio: ['ignore', 'pipe', 'inherit'],
  encoding: 'utf8',
  ...options,
})

const sha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex')

fs.mkdirSync(dist, { recursive: true })
if (!fs.existsSync(kernelDist)) {
  throw new Error(`找不到内核目录：${kernelDist}（设置 TTS_KERNEL_DIST）`)
}

const packed = run('npm', ['pack', '--pack-destination', dist]).trim().split(/\r?\n/).filter(Boolean).pop()
if (!packed) throw new Error('npm pack 没有输出文件名')
const regular = path.join(dist, packed)
if (!fs.existsSync(regular)) throw new Error(`找不到无内核包：${regular}`)

const variants = [
  {
    name: 'linux-arm64-kernel',
    platform: 'linux-arm64',
    asset: 'tts-kernel-linux-arm64',
    file: 'tts-kernel',
  },
  {
    name: 'win32-x86-kernel',
    platform: 'win32-x86',
    asset: 'tts-kernel-windows-386.exe',
    file: 'tts-kernel.exe',
  },
]

const outputs = [regular]
for (const variant of variants) {
  const kernel = path.join(kernelDist, variant.asset)
  if (!fs.existsSync(kernel)) throw new Error(`找不到内核：${kernel}`)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-chunk-download-pack-'))
  try {
    run('tar', ['xzf', regular, '-C', tmp])
    const targetDir = path.join(tmp, 'package', 'bin', variant.platform)
    fs.mkdirSync(targetDir, { recursive: true })
    const target = path.join(targetDir, variant.file)
    fs.copyFileSync(kernel, target)
    fs.chmodSync(target, 0o755)
    const out = path.join(dist, `dsh-chunk-download-${version}-${variant.name}.tar.gz`)
    run('tar', ['czf', out, '-C', tmp, 'package'])
    outputs.push(out)
    console.log(`已生成：${path.basename(out)}（${(fs.statSync(out).size / 1048576).toFixed(1)} MB）`)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

const sums = outputs
  .map((file) => `${sha256(file)}  ${path.basename(file)}`)
  .join('\n') + '\n'
fs.writeFileSync(path.join(dist, 'SHA256SUMS'), sums)

console.log(`无内核包：${path.basename(regular)}（${(fs.statSync(regular).size / 1048576).toFixed(1)} MB）`)
console.log(`SHA256SUMS 已写入：${path.join(dist, 'SHA256SUMS')}`)
