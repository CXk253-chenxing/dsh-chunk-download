/**
 * 客户端半身冒烟测试：不跑浏览器，只验证
 *  - 模块加载格式（window.__ModuleLoader__.load）
 *  - 三个槽位注册（会话标题栏 / 侧边栏 / 浮层）
 *  - 无数据时不渲染、格式化函数正确
 * 这样在没有浏览器的情况下也能挡住语法与注册错误。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import vm from 'node:vm'

const CLIENT_PATH = new URL('../client.js', import.meta.url)

async function loadClientModule() {
  const code = await fsp.readFile(CLIENT_PATH, 'utf8')
  let loaded = null
  const sandbox = {
    window: { __ModuleLoader__: { load: (mod) => { loaded = mod } } },
    console,
  }
  vm.runInNewContext(code, sandbox)
  assert.ok(loaded, 'client.js 必须调用 window.__ModuleLoader__.load')
  return loaded
}

/** 极简 React 替身：只保证组件函数可调用。 */
function fakeReact() {
  return {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: (initial) => [initial, () => {}],
    useEffect: () => {},
    useReducer: (reducer, initial) => [initial, () => {}],
    Fragment: 'Fragment',
    createPortal: (node) => node,
  }
}

test('客户端半身：加载格式 + 三个槽位注册', async () => {
  const mod = await loadClientModule()
  assert.equal(mod.id, 'dsh-chunk-download')

  const exportsObj = mod.factory((name) => {
    assert.ok(['react', 'react-dom'].includes(name), `客户端不应 require(${name})`)
    return fakeReact()
  })
  assert.equal(JSON.stringify(exportsObj.inject), '["slots"]', '客户端必须声明 inject: [slots]，否则 apply 跑在 slots 服务就绪之前')
  assert.equal(typeof exportsObj.apply, 'function')

  const registrations = []
  const slots = {
    inject: (_name, callback) => callback(),
    register: (options, component) => {
      registrations.push({ options, component })
      return () => {}
    },
  }
  exportsObj.apply({ get: (key) => (key === 'slots' ? slots : undefined) })

  assert.deepEqual(
    registrations.map((r) => r.options.name),
    ['conversation.input.left', 'sidebar.footer.action', 'conversation.session.header.utilities'],
  )
  assert.ok(
    !registrations.some((r) => r.options.name === 'shell.overlay'),
    '不得占用 shell.overlay（会盖住桌宠等悬浮层）',
  )
  for (const reg of registrations) {
    assert.ok(reg.options.id, '每个槽位都要有稳定 id')
    assert.equal(typeof reg.component, 'function')
    // 槽位注册的是"返回元素"的函数；把组件真正调一次，无数据时应安静返回 null
    const element = reg.component()
    assert.ok(element && typeof element.type === 'function', `${reg.options.name} 应返回一个 React 元素`)
    const rendered = element.type(element.props)
    assert.equal(rendered, null, `${reg.options.name} 在无数据时应返回 null`)
  }
})

test('客户端半身：完成提示逻辑（首次不补弹历史、之后完成/失败才弹、不重复）', async () => {
  const mod = await loadClientModule()
  const exportsObj = mod.factory(() => fakeReact())
  const { collectNotices } = exportsObj.__internal
  assert.equal(typeof collectNotices, 'function')

  // 首次加载：已有完成任务只记基线，不弹历史完成提示
  const notified = new Set()
  let notices = collectNotices([], [{ id: 'old', status: 'completed', filename: 'old.bin' }], [], { baseline: false, notified })
  assert.equal(notices.length, 0, '首次加载不应弹出历史完成提示')

  // 之后：工具调用期间就完成（两次轮询之间）的新任务，补一条完成提示
  notices = collectNotices([], [{ id: 'new', status: 'completed', filename: 'new.bin' }], notices, { baseline: true, notified })
  assert.equal(notices.length, 1)
  assert.equal(notices[0].kind, 'completed')
  assert.equal(notices[0].filename, 'new.bin')

  // 同一任务再次轮询：不重复弹
  notices = collectNotices([{ id: 'new', status: 'completed' }], [{ id: 'new', status: 'completed' }], notices, { baseline: true, notified })
  assert.equal(notices.length, 1, '同一完成事件不应重复提示')

  // 重试后再次完成：再次弹
  collectNotices([{ id: 'new', status: 'completed' }], [{ id: 'new', status: 'downloading' }], notices, { baseline: true, notified })
  notices = collectNotices([{ id: 'new', status: 'downloading' }], [{ id: 'new', status: 'completed' }], notices, { baseline: true, notified })
  assert.equal(notices.length, 2, '重试后再次完成应再次提示')

  // 失败也提示
  notices = collectNotices([{ id: 'bad', status: 'downloading' }], [{ id: 'bad', status: 'failed', filename: 'bad.bin' }], notices, { baseline: true, notified })
  assert.equal(notices[notices.length - 1].kind, 'failed')
  assert.equal(notices[notices.length - 1].filename, 'bad.bin')
})

test('客户端半身：完成提示由标题栏托管，不依赖对话栏槽位', async () => {
  const mod = await loadClientModule()
  const exportsObj = mod.factory(() => fakeReact())
  const registrations = []
  const slots = {
    inject: (_name, callback) => callback(),
    entries: (name) => name === 'conversation.input.left' ? [{ options: { id: 'other-plugin' } }] : [],
    register: (options, component) => { registrations.push({ options, component }); return () => {} },
  }
  exportsObj.apply({ get: (key) => (key === 'slots' ? slots : undefined) })
  assert.ok(!registrations.some((r) => r.options.name === 'conversation.input.left'), '对话栏被占用时不注册')
  const header = registrations.find((r) => r.options.name === 'conversation.session.header.utilities')
  assert.ok(header, '标题栏组件应始终注册')

  exportsObj.__internal.store.set({
    data: { tasks: [{ id: 'done1', status: 'completed', filename: 'done.bin', total: 1000, downloaded: 1000 }], summary: {} },
    notices: [{ id: 'done1', filename: 'done.bin', kind: 'completed', at: Date.now() }],
  })
  const element = header.component()
  const tree = element.type(element.props)
  const json = JSON.stringify(tree)
  assert.match(json, /cdl-toast--completed/, '标题栏应渲染完成 toast')
  assert.match(json, /下载完成/, '完成 toast 应显示「下载完成」')
  assert.match(json, /done\.bin/, '完成 toast 应带文件名')
  exportsObj.__internal.store.set({ data: null, notices: [] })
})

test('客户端半身：对话栏槽位被占用时不强行注册，标题栏/侧边栏仍注册', async () => {
  const mod = await loadClientModule()
  const exportsObj = mod.factory(() => fakeReact())
  const registrations = []
  const slots = {
    inject: (_name, callback) => callback(),
    entries: (name) => name === 'conversation.input.left' ? [{ options: { id: 'other-plugin' } }] : [],
    register: (options, component) => { registrations.push({ options, component }); return () => {} },
  }
  exportsObj.apply({ get: (key) => (key === 'slots' ? slots : undefined) })
  assert.deepEqual(
    registrations.map((r) => r.options.name),
    ['sidebar.footer.action', 'conversation.session.header.utilities'],
    '对话栏被占用时只注册侧边栏和标题栏',
  )
})

test('客户端半身：格式化函数与主题令牌', async () => {
  const mod = await loadClientModule()
  const exportsObj = mod.factory(() => fakeReact())
  const internal = exportsObj.__internal
  assert.equal(typeof internal.fmtBytes, 'function')

  assert.equal(internal.fmtBytes(0), '0 B')
  assert.equal(internal.fmtBytes(1536), '1.5 KB')
  assert.equal(internal.fmtBytes(50 * 1024 * 1024), '50.0 MB')
  assert.equal(internal.fmtSpeed(1024), '1.0 KB/s')
  assert.equal(internal.fmtEta(45), '45s')
  assert.equal(internal.fmtEta(125), '2m05s')

  assert.equal(internal.ratioOf({ progress: 0.25 }), 0.25)
  assert.equal(internal.ratioOf({ downloaded: 5, total: 10 }), 0.5)
  assert.equal(internal.pctText({ status: 'completed', progress: 1, total: 10, downloaded: 10 }), '100%')
  assert.equal(internal.pctText({ status: 'downloading', progress: 0.4567, total: 10, downloaded: 4 }), '45.7%')

  const code = await fsp.readFile(CLIENT_PATH, 'utf8')
  for (const token of ['--dsw-alias-brand-primary', '--dsw-alias-state-success-primary', '--dsw-alias-border-l1']) {
    assert.ok(code.includes(token), `样式应只用主题令牌，缺少 ${token}`)
  }
})
