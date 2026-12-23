/**
 * UI 组件渲染测试（可选）：用真实 React 做服务端静态渲染，验证
 * 标题栏胶囊 / 侧边栏行 / 面板在"有任务数据"时能正确输出，不抛错。
 *
 * 依赖 react + react-dom，仓库本身不装它们（零依赖原则），所以：
 *   npm i -D react react-dom   # 或临时目录安装后在此项目里 link
 *   node --test test/render.test.mjs
 * 没装就自动 skip，CI 里不会失败。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import vm from 'node:vm'

const CLIENT_PATH = new URL('../client.js', import.meta.url)

let React = null
let renderToStaticMarkup = null
try {
  React = (await import('react')).default
  renderToStaticMarkup = (await import('react-dom/server')).renderToStaticMarkup
} catch {
  React = null
}

test('UI 渲染：标题栏胶囊 / 侧边栏行 / 面板', { skip: React === null ? '未安装 react / react-dom（可选测试）' : false }, async () => {
  const code = await fsp.readFile(CLIENT_PATH, 'utf8')
  let mod = null
  vm.runInNewContext(code, { window: { __ModuleLoader__: { load: (m) => { mod = m } } }, console })

  const exportsObj = mod.factory((name) => {
    if (name === 'react') return React
    if (name === 'react-dom') return { createPortal: (node) => node }
    throw new Error(`unexpected require(${name})`)
  })

  const registrations = []
  const slots = {
    inject: (_name, callback) => callback(),
    register: (options, component) => {
      registrations.push({ options, component })
      return () => {}
    },
  }
  exportsObj.apply({ get: (key) => (key === 'slots' ? slots : undefined) })

  const baseData = {
      summary: { total: 2, downloading: 1, queued: 0, paused: 0, completed: 1, failed: 0, canceled: 0, activeSpeed: 3.5e6 },
      tasks: [
        {
          id: 'dl_1', status: 'downloading', filename: 'node-v22.tar.gz', total: 44987783,
          downloaded: 20500000, progress: 0.4557, speed: 3500000, etaSeconds: 7,
          mode: 'chunked', chunkCount: 128, completedChunks: 58,
        },
        {
          id: 'dl_2', status: 'completed', filename: 'SHASUMS256.txt', total: 3748,
          downloaded: 3748, progress: 1, speed: 0, etaSeconds: null, verification: { ok: true },
        },
      ],
    }
  exportsObj.__internal.store.set({ data: baseData, open: true, panelHost: 'header' })

  const render = (name) => {
    const reg = registrations.find((item) => item.options.name === name)
    const element = reg.component()
    return renderToStaticMarkup(React.createElement(element.type, element.props))
  }

  const chip = render('conversation.session.header.utilities')
  assert.match(chip, /45\.6%/, '胶囊应显示百分比')
  assert.match(chip, /MB\/s/, '胶囊应显示速度')

  const bar = render('conversation.input.left')
  assert.ok(bar.includes('cdl-tbar'), '工具栏里应有下载进度条')
  assert.match(bar, /45\.6%/, '进度条应显示百分比')
  assert.ok(bar.includes('role="progressbar"'), '进度条应带 progressbar 语义')
  assert.ok(bar.includes('cdl-tbar--running'), '下载中应有动画态')

  // 完成提示：状态从 downloading 变成 completed 时出现「下载完成」toast
  // （toast 由常驻的标题栏组件托管，不依赖对话栏槽位是否被占用）
  const completed = {
    id: 'dl_test_1', url: 'https://example.com/a.bin', filename: 'a.bin', status: 'completed',
    total: 1000, downloaded: 1000, speed: 0, etaSeconds: null, completedChunks: 1, chunks: 1,
  }
  exportsObj.__internal.store.set({ data: { tasks: [completed], summary: {}, queueOrder: [], globalSpeed: 0 }, notices: [{ id: completed.id, filename: 'a.bin', kind: 'completed', at: Date.now() }] })
  const done = render('conversation.session.header.utilities')
  assert.ok(done.includes('下载完成'), '完成时应在标题栏宿主组件中显示「下载完成」')
  assert.ok(done.includes('cdl-toast--completed'), '完成提示应带成功样式')
  const toolbarNoToast = render('conversation.input.left')
  assert.ok(!toolbarNoToast.includes('cdl-toast'), '完成提示不应只在工具栏里出现（槽位被占用时会丢失）')
  exportsObj.__internal.store.set({ data: baseData, notices: [] })

  const row = render('sidebar.footer.action')
  assert.ok(row.includes('1 个任务'), '侧边栏行应显示活动任务数')
  assert.match(row, /role="progressbar"|cdl-bar/, '侧边栏行应有进度条')

  const panel = render('conversation.session.header.utilities')
  assert.ok(panel.includes('node-v22.tar.gz'), '面板应列出任务文件名')
  assert.ok(panel.includes('role="progressbar"'), '面板每行应有进度条')
  assert.ok(panel.includes('aria-label="暂停 node-v22.tar.gz"'), '下载中的任务应有带文件名的暂停按钮')
  assert.ok(panel.includes('校验通过'), '已完成且校验通过应显示校验结果')
  assert.ok(panel.includes('全部 2') && panel.includes('进行中 1') && panel.includes('已结束 1'), '面板应提供带数量的任务筛选')
  assert.ok(panel.includes('清理已结束'), '批量清理应准确描述已结束任务')
  assert.ok(panel.includes('aria-modal="true"'), '面板应具备模态对话框语义')
  assert.ok(panel.includes('移除记录 SHASUMS256.txt'), '已结束任务应能单独移除记录')
  assert.ok(panel.includes('总进度'), '面板应保留总进度汇总行')
})
