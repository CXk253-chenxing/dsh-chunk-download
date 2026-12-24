// SPDX-License-Identifier: MIT
/**
 * dsh-chunk-download —— 浏览器半身（0.5.0 重写）。
 *
 * 只做三件事：
 *  1) 输入框左侧工具栏：正在下时显示百分比 + 动态进度条（槽位被占用时不强行注册）。
 *  2) 会话标题栏：进度胶囊（圆环 + 百分比 + 当前速度）；同时托管完成/失败 toast
 *     （刚下完/失败时短暂显示，8 秒后自动收起，不依赖工具栏槽位）。
 *     调用工具/新增任务时不弹，只在完成或失败时弹。
 *  3) 侧边栏「下载」入口 + 浮动面板：任务列表、暂停/继续/取消/导出/清理已完成。
 *
 * 数据来自宿主同源接口：GET /chunk-download/tasks、POST /chunk-download/control。
 * 所有样式只用 DSH 主题 token；图标内联 SVG；状态色只用 success / warn / error。
 */
window.__ModuleLoader__.load({
  id: 'dsh-chunk-download',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const ReactDOM = require('react-dom')
    const h = React.createElement

    const API_TASKS = '/chunk-download/tasks'
    const API_CONTROL = '/chunk-download/control'
    const POLL_ACTIVE_MS = 1000
    const POLL_IDLE_MS = 4000

    // ---------------------------------------------------------------- 展示工具
    function fmtBytes(n) {
      n = Number(n)
      if (!Number.isFinite(n) || n <= 0) return '0 B'
      if (n < 1024) return n + ' B'
      const units = ['KB', 'MB', 'GB', 'TB']
      let v = n / 1024
      let i = 0
      while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1 }
      return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`
    }
    function fmtSpeed(bps) {
      const n = Number(bps)
      if (!Number.isFinite(n) || n <= 0) return '0 B/s'
      return `${fmtBytes(n)}/s`
    }
    function fmtEta(seconds) {
      const n = Number(seconds)
      if (!Number.isFinite(n) || n <= 0) return ''
      const s = Math.round(n)
      if (s < 60) return `${s}s`
      const m = Math.floor(s / 60)
      if (m < 60) return `${m}m${String(s % 60).padStart(2, '0')}s`
      return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`
    }
    function ratioOf(task) {
      if (typeof task.progress === 'number' && Number.isFinite(task.progress)) return Math.max(0, Math.min(1, task.progress))
      if (task.total > 0) return Math.max(0, Math.min(1, task.downloaded / task.total))
      return 0
    }
    function pctText(task) {
      if (task.status === 'completed') return '100%'
      if (!(task.total > 0)) return fmtBytes(task.downloaded)
      return `${(ratioOf(task) * 100).toFixed(1)}%`
    }
    const STATUS_TEXT = { downloading: '下载中', queued: '排队中', paused: '已暂停', completed: '已完成', failed: '失败', canceled: '已取消' }
    const ACTIVE = { downloading: 1, queued: 1, paused: 1 }
    const ORDER = { downloading: 0, queued: 1, paused: 2, failed: 3, completed: 4, canceled: 5 }

    function accentOf(status) {
      if (status === 'completed') return 'var(--dsw-alias-state-success-primary)'
      if (status === 'failed') return 'var(--dsw-alias-state-error-primary)'
      if (status === 'paused') return 'var(--dsw-alias-state-warn-primary)'
      if (status === 'queued' || status === 'canceled') return 'var(--dsw-alias-state-idle-primary)'
      return 'var(--dsw-alias-brand-primary)'
    }

    // ---------------------------------------------------------------- 状态仓库
    function createStore() {
      let state = { data: null, error: null, actionError: null, pending: {}, open: false, panelHost: null, notices: [] }
      const listeners = new Set()
      return {
        get: () => state,
        set(patch) {
          state = Object.assign({}, state, patch)
          listeners.forEach((fn) => {
            try {
              fn()
            } catch (error) {
              // 单个订阅者异常不能影响其它订阅者，记到客户端自检日志
              uiLog('store listener failed: ' + describeError(error))
            }
          })
        },
        subscribe(fn) {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
      }
    }
    const store = createStore()
    /** 把错误转成可读文本（优先 stack），供日志/自检上报使用。 */
    function describeError(error) {
      if (!error) return String(error)
      return error.stack || error.message || String(error)
    }
    function useStore() {
      const [snap, setSnap] = React.useState(store.get())
      React.useEffect(() => store.subscribe(() => setSnap(store.get())), [])
      return snap
    }

    // ---------------------------------------------------------------- 轮询
    let pollTimer = null
    let pollRefs = 0
    let inFlight = false
    let baselineReady = false
    const notifiedTerminal = new Set()

    /**
     * 比较两次任务列表，找出需要弹提示的“刚完成/刚失败”任务：
     *  - 首次加载：已有任务只记基线，不补弹历史完成提示；
     *  - 之后：新任务若在两次轮询之间就完成（例如工具调用直接下完），也补一条完成提示；
     *  - 重试/恢复（状态回到非终态）会清除已通知标记，再次完成会再次提示。
     */
    function collectNotices(prevTasks, nextTasks, notices, { baseline = false, notified = notifiedTerminal } = {}) {
      const prevById = new Map((prevTasks || []).map((t) => [t.id, t]))
      const out = [...(notices || [])]
      for (const t of (nextTasks || [])) {
        if (!t || !t.id) continue
        if (t.status !== 'completed' && t.status !== 'failed') { notified.delete(t.id); continue }
        const before = prevById.get(t.id)
        if (!before) {
          if (!baseline) { notified.add(t.id); continue }
          if (notified.has(t.id)) continue
        } else if (before.status === t.status) {
          notified.add(t.id)
          continue
        }
        if (notified.has(t.id)) continue
        notified.add(t.id)
        out.push({ id: t.id, filename: t.filename || t.url, kind: t.status, at: Date.now() })
      }
      return out.slice(-5)
    }
    function activeCount(data) {
      const s = data && data.summary
      return s ? (s.downloading || 0) + (s.queued || 0) : 0
    }
    async function loadOnce() {
      if (inFlight) return
      inFlight = true
      try {
        const res = await fetch(API_TASKS, { headers: { accept: 'application/json' }, cache: 'no-store', signal: AbortSignal.timeout(8000) })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const next = await res.json()
        const prev = store.get().data
        const notices = collectNotices((prev && prev.tasks) || [], next.tasks || [], store.get().notices || [], { baseline: baselineReady })
        baselineReady = true
        store.set({ data: next, error: null, notices })
      } catch (error) {
        store.set({ error: error && error.message ? error.message : String(error) })
      } finally {
        inFlight = false
      }
    }
    function loop() {
      if (pollRefs <= 0) return
      if (typeof document !== 'undefined' && document.hidden) {
        pollTimer = setTimeout(loop, POLL_IDLE_MS)
        return
      }
      loadOnce().finally(() => {
        if (pollRefs <= 0) return
        pollTimer = setTimeout(loop, activeCount(store.get().data) > 0 ? POLL_ACTIVE_MS : POLL_IDLE_MS)
      })
    }
    function usePolling() {
      React.useEffect(() => {
        pollRefs += 1
        if (pollRefs === 1) loop()
        return () => {
          pollRefs -= 1
          if (pollRefs <= 0 && pollTimer) { clearTimeout(pollTimer); pollTimer = null }
        }
      }, [])
    }
    const ACTION_TEXT = { pause: '暂停', resume: '恢复', retry: '重试', cancel: '取消', remove: '移除', export: '导出', clear: '清理', pauseAll: '全部暂停', resumeAll: '全部恢复' }
    function pendingKey(action, id) { return id ? `${action}:${id}` : action }
    function isPending(s, action, id) { return Boolean((s.pending || {})[pendingKey(action, id)]) }
    function patchPending(key, value) {
      const pending = { ...(store.get().pending || {}) }
      if (value) pending[key] = true
      else delete pending[key]
      store.set({ pending })
    }
    function applyControlPayload(payload, action, id) {
      const current = store.get().data
      if (Array.isArray(payload.tasks)) {
        store.set({ data: { ...(current || {}), tasks: payload.tasks, summary: payload.summary || (current && current.summary) || {} } })
      } else if (payload.task && current && Array.isArray(current.tasks)) {
        const tasks = current.tasks.map((task) => task.id === payload.task.id ? { ...task, ...payload.task } : task)
        store.set({ data: { ...current, tasks } })
      } else if (action === 'remove' && current && Array.isArray(current.tasks)) {
        store.set({ data: { ...current, tasks: current.tasks.filter((task) => task.id !== id) } })
      }
    }
    async function control(action, id, extra = {}) {
      const key = pendingKey(action, id)
      if (isPending(store.get(), action, id)) return false
      patchPending(key, true)
      store.set({ actionError: null })
      try {
        const res = await fetch(API_CONTROL, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ id, action, ...extra }),
          signal: AbortSignal.timeout(action === 'export' ? 120000 : 60000),
        })
        const payload = await res.json().catch(() => ({}))
        if (!res.ok || payload.ok === false) throw new Error(payload.error || `HTTP ${res.status}`)
        applyControlPayload(payload, action, id)
        await loadOnce()
        return true
      } catch (error) {
        const reason = error && error.message ? error.message : String(error)
        store.set({ actionError: `${ACTION_TEXT[action] || '操作'}失败：${reason}` })
        return false
      } finally {
        patchPending(key, false)
      }
    }
    async function uiLog(message) {
      try {
        const res = await fetch('/chunk-download/ui-log', {
          method: 'POST', headers: { 'content-type': 'text/plain' },
          body: String(message).slice(0, 2000), keepalive: true,
        })
        if (!res.ok && typeof console !== 'undefined') console.warn('[chunk-download] ui-log HTTP ' + res.status)
      } catch (error) {
        // 自检日志是尽力而为：宿主没有该路由/网络失败时退回控制台，不影响主流程
        if (typeof console !== 'undefined') console.warn('[chunk-download] ui-log 失败：' + describeError(error))
      }
    }
    function openPanel(host) {
      const s = store.get()
      if (s.open && s.panelHost === host) store.set({ open: false, panelHost: null })
      else store.set({ open: true, panelHost: host })
    }

    // ---------------------------------------------------------------- 图标
    const svg = (size, children) => h('svg', {
      width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor',
      strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', style: { display: 'block', flex: 'none' },
    }, children)
    const IconDownload = ({ size = 14 }) => svg(size, [h('path', { key: 'a', d: 'M8 2v8' }), h('path', { key: 'b', d: 'M4.6 7.3 8 10.7l3.4-3.4' }), h('path', { key: 'c', d: 'M2.5 13.3h11' })])
    const IconCheck = ({ size = 14 }) => svg(size, h('path', { d: 'M3 8.5 6.5 12 13 4.5' }))
    const IconClose = ({ size = 14 }) => svg(size, [h('path', { key: 'a', d: 'M4 4l8 8' }), h('path', { key: 'b', d: 'M12 4l-8 8' })])
    const IconPause = ({ size = 14 }) => svg(size, [h('path', { key: 'a', d: 'M6 3.5v9' }), h('path', { key: 'b', d: 'M10 3.5v9' })])
    const IconPlay = ({ size = 14 }) => svg(size, h('path', { d: 'M5 3.2v9.6L12.5 8 5 3.2z' }))
    const IconRetry = ({ size = 14 }) => svg(size, [h('path', { key: 'a', d: 'M13 8a5 5 0 1 1-1.5-3.5' }), h('path', { key: 'b', d: 'M13 2.5v3h-3' })])

    function Ring({ ratio, size = 16, accent }) {
      const r = 6
      const c = 2 * Math.PI * r
      return h('svg', { width: size, height: size, viewBox: '0 0 16 16', 'aria-hidden': 'true', style: { flex: 'none' } },
        h('circle', { cx: 8, cy: 8, r, fill: 'none', stroke: 'var(--dsw-alias-border-l2)', strokeWidth: 2 }),
        h('circle', {
          cx: 8, cy: 8, r, fill: 'none', stroke: accent || 'var(--dsw-alias-brand-primary)', strokeWidth: 2,
          strokeLinecap: 'round', strokeDasharray: c, strokeDashoffset: c * (1 - Math.max(0, Math.min(1, ratio))),
          transform: 'rotate(-90 8 8)', style: { transition: 'stroke-dashoffset 250ms ease' },
        }))
    }

    function currentTask(data) {
      const tasks = (data && Array.isArray(data.tasks)) ? data.tasks : []
      return tasks.find((t) => t.status === 'downloading') || tasks.find((t) => t.status === 'queued') || null
    }

    /** 总进度：所有未结束任务聚合（已下载 / 总大小；总大小未知的任务单独计数）。 */
    function aggregate(tasks) {
      const list = (tasks || []).filter((t) => ACTIVE[t.status])
      let total = 0, done = 0, speed = 0, unknown = 0
      for (const t of list) {
        const tot = Number(t.total) || 0
        const d = Number(t.downloaded) || 0
        if (tot > 0) { total += tot; done += Math.min(d, tot) } else { unknown += 1; done += d }
        if (t.status === 'downloading') speed += Number(t.speed) || 0
      }
      return { count: list.length, total, done, speed, unknown, ratio: total > 0 ? Math.min(1, done / total) : 0, hasTotal: total > 0 }
    }
    function aggregatePct(agg) { return agg.hasTotal ? `${(agg.ratio * 100).toFixed(1)}%` : fmtBytes(agg.done) }

    // ---------------------------------------------------------------- 小组件

    /** 完成/失败提示 toast（portal 到 body；旧版在工具栏里，现由常驻的标题栏胶囊组件托管，不依赖工具栏槽位是否被占用）。 */
    function noticeToast(s) {
      const notices = (s.notices || []).filter((n) => Date.now() - n.at < 8000)
      if (notices.length === 0) return null
      const latest = notices[notices.length - 1]
      const done = latest.kind === 'completed'
      return portalToBody(h('div', {
        className: 'cdl-scope cdl-toast cdl-toast--' + latest.kind, role: 'status', 'aria-live': 'polite',
      },
        h(done ? IconCheck : IconClose, { size: 14 }),
        h('span', null, `${done ? '下载完成' : '下载失败'}${latest.filename ? ' · ' + latest.filename : ''}`)))
    }

    /** 输入框左侧工具栏：进度条（完成/失败提示由 HeaderChip 托管）。 */
    function ToolbarBar() {
      usePolling()
      const s = useStore()
      const tasks = (s.data && Array.isArray(s.data.tasks)) ? s.data.tasks : []
      const unfinished = tasks.filter((t) => ACTIVE[t.status])
      if (unfinished.length === 0) return null

      const task = currentTask(s.data) || unfinished[0] || null
      const agg = aggregate(tasks)
      const multi = unfinished.length > 1
      let bar = null
      if (task) {
        // 对话栏只占一个很小的窗口：仅百分比 + 细进度条（详情在标题/面板里）
        const ratio = multi ? agg.ratio : ratioOf(task)
        const running = unfinished.some((t) => t.status === 'downloading')
        const pct = multi ? aggregatePct(agg) : pctText(task)
        bar = h('button', {
          type: 'button', className: 'cdl-scope cdl-tbar cdl-tbar--mini' + (running ? ' cdl-tbar--running' : ''),
          title: multi ? `共 ${unfinished.length} 个任务 · ${pct}${agg.hasTotal ? ` · ${fmtBytes(agg.done)} / ${fmtBytes(agg.total)}` : ''}` : `${task.filename || task.url} · ${pctText(task)}`,
          'aria-label': multi ? `下载任务 ${unfinished.length} 个，总进度 ${pct}，打开面板` : `下载任务 ${unfinished.length} 个，${task.filename} ${pctText(task)}，打开面板`,
          onClick: () => store.set({ open: true, panelHost: 'toolbar' }),
        },
          h('span', { className: 'cdl-tbar-bar', role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.round(ratio * 100) },
            h('i', { style: { width: `${ratio * 100}%`, background: accentOf(task.status) } })),
          h('span', { className: 'cdl-tbar-pct' }, pct))
      }

      const ownsPanel = s.open && s.panelHost === 'toolbar'
      return h(React.Fragment, null, bar, ownsPanel ? portalPanel() : null)
    }

    /** 会话标题栏胶囊：下载中的任务进度环。 */
    function HeaderChip() {
      usePolling()
      const s = useStore()
      const tasks = (s.data && Array.isArray(s.data.tasks)) ? s.data.tasks : []
      const unfinished = tasks.filter((t) => ACTIVE[t.status])
      const notices = (s.notices || []).filter((n) => Date.now() - n.at < 8000)
      const [, bump] = React.useReducer((x) => x + 1, 0)
      React.useEffect(() => {
        if (notices.length === 0) return undefined
        const timer = setInterval(bump, 1000)
        return () => clearInterval(timer)
      }, [notices.length])
      const toast = noticeToast(s)
      if (unfinished.length === 0) return toast
      const task = currentTask(s.data) || unfinished[0]
      const agg = aggregate(tasks)
      const multi = unfinished.length > 1
      const ratio = multi ? agg.ratio : ratioOf(task)
      const pct = multi ? aggregatePct(agg) : pctText(task)
      const speed = multi ? agg.speed : (task.speed || 0)
      const extra = multi ? ` +${unfinished.length - 1}` : ''
      const chip = h('button', {
        type: 'button', className: 'cdl-scope cdl-chip',
        title: multi ? `共 ${unfinished.length} 个任务 · 总进度 ${pct}` : `${task.filename} · ${STATUS_TEXT[task.status] || task.status}${extra}`,
        'aria-label': multi ? `下载任务 ${unfinished.length} 个，总进度 ${pct}` : `下载任务 ${unfinished.length} 个，${task.filename} ${pctText(task)}`,
        onClick: () => openPanel('header'),
      },
        h(Ring, { ratio, accent: accentOf(task.status) }),
        h('span', { className: 'cdl-chip-pct' }, multi ? `${unfinished.length} 个 · ${pct}` : pctText(task)),
        speed > 0 && (multi || task.status === 'downloading') ? h('span', { className: 'cdl-chip-speed' }, fmtSpeed(speed)) : null)
      const ownsPanel = s.open && s.panelHost === 'header'
      return h(React.Fragment, null, chip, toast, ownsPanel ? portalPanel() : null)
    }

    /** 桌面侧边栏底部：一行摘要 + 迷你进度条（始终显示，打开面板的固定入口）。 */
    function SidebarRow() {
      usePolling()
      const s = useStore()
      const tasks = (s.data && Array.isArray(s.data.tasks)) ? s.data.tasks : []
      const unfinished = tasks.filter((t) => ACTIVE[t.status])
      const task = currentTask(s.data) || unfinished[0] || null
      if (tasks.length === 0) return null
      const label = unfinished.length > 0 ? `下载 · ${unfinished.length} 个任务` : '下载'
      const agg = aggregate(tasks)
      const multi = unfinished.length > 1
      const ratio = task ? (multi ? agg.ratio : ratioOf(task)) : 0
      const pct = task ? (multi ? aggregatePct(agg) : pctText(task)) : ''
      const row = h('button', {
        type: 'button', className: 'cdl-scope cdl-row', 'aria-label': '打开下载面板', onClick: () => openPanel('sidebar'),
      },
        h(IconDownload, { size: 14 }),
        h('span', { className: 'cdl-row-label' }, label),
        unfinished.length > 0 && task
          ? h('span', { className: 'cdl-bar', style: { maxWidth: 56 } }, h('i', { style: { width: `${ratio * 100}%`, background: accentOf(task.status) } }))
          : null,
        h('span', { className: 'cdl-row-meta' }, pct))
      const ownsPanel = s.open && s.panelHost === 'sidebar'
      return h(React.Fragment, null, row, ownsPanel ? portalPanel() : null)
    }

    function TaskItem({ task }) {
      const s = useStore()
      const [confirmAction, setConfirmAction] = React.useState(null)
      const ratio = ratioOf(task)
      const running = task.status === 'downloading'
      const terminal = task.status === 'completed' || task.status === 'failed' || task.status === 'canceled'
      const batchBusy = ['pauseAll', 'resumeAll', 'clear'].some((action) => isPending(s, action))
      const busy = batchBusy || ['pause', 'resume', 'retry', 'cancel', 'remove', 'export'].some((action) => isPending(s, action, task.id))
      const meta = []
      if (task.total > 0) meta.push(`${fmtBytes(task.downloaded)} / ${fmtBytes(task.total)}`)
      else meta.push(fmtBytes(task.downloaded))
      if (running) {
        meta.push(fmtSpeed(task.speed))
        const eta = fmtEta(task.etaSeconds)
        if (eta) meta.push(`剩余 ${eta}`)
      } else if (task.status === 'failed' && task.error) {
        meta.push(String(task.error).slice(0, 100))
      } else if (task.status === 'completed' && task.verification) {
        meta.push(task.verification.ok ? '校验通过' : '校验失败')
      }
      if (task.exportedPath) meta.push('已导出')
      if (task.protocol && !['http', 'https'].includes(task.protocol)) meta.push(task.protocol)
      React.useEffect(() => {
        if (!confirmAction) return undefined
        const timer = setTimeout(() => setConfirmAction(null), 5000)
        return () => clearTimeout(timer)
      }, [confirmAction])
      const run = async (action, extra = {}) => {
        const ok = await control(action, task.id, extra)
        if (ok) setConfirmAction(null)
      }
      const name = task.filename || task.url
      const progressLabel = task.total > 0 || task.status === 'completed' ? Math.round(ratio * 100) : undefined
      return h('div', { className: 'cdl-item' + (busy ? ' cdl-item--busy' : ''), 'aria-busy': busy },
        h('div', { className: 'cdl-item-top' },
          h('span', { className: 'cdl-dot', style: { background: accentOf(task.status) } }),
          h('span', { className: 'cdl-name', title: task.path || task.url }, name),
          h('div', { className: 'cdl-item-actions' },
            running
              ? h('button', { type: 'button', className: 'cdl-iconbtn', title: busy ? '正在处理…' : '暂停', 'aria-label': `暂停 ${name}`, disabled: busy, onClick: () => run('pause') }, h(IconPause, { size: 14 }))
              : task.status === 'paused'
                ? h('button', { type: 'button', className: 'cdl-iconbtn', title: busy ? '正在处理…' : '继续', 'aria-label': `继续 ${name}`, disabled: busy, onClick: () => run('resume') }, h(IconPlay, { size: 14 }))
                : null,
            (task.status === 'failed' || task.status === 'canceled')
              ? h('button', { type: 'button', className: 'cdl-iconbtn', title: busy ? '正在处理…' : '重试', 'aria-label': `重试 ${name}`, disabled: busy, onClick: () => run('retry') }, h(IconRetry, { size: 14 }))
              : null,
            task.status === 'completed' && !task.exportedPath
              ? h('button', { type: 'button', className: 'cdl-iconbtn', title: busy ? '正在导出…' : '导出到手机 Download', 'aria-label': `导出 ${name}`, disabled: busy, onClick: () => run('export') }, h(IconDownload, { size: 13 }))
              : null,
            (task.status === 'downloading' || task.status === 'queued' || task.status === 'paused')
              ? h('button', { type: 'button', className: 'cdl-iconbtn cdl-iconbtn--danger', title: '取消任务', 'aria-label': `取消 ${name}`, disabled: busy, onClick: () => setConfirmAction('cancel') }, h(IconClose, { size: 14 }))
              : null,
            terminal
              ? h('button', { type: 'button', className: 'cdl-iconbtn cdl-iconbtn--danger', title: '从列表移除（保留文件）', 'aria-label': `移除记录 ${name}`, disabled: busy, onClick: () => setConfirmAction('remove') }, h(IconClose, { size: 14 }))
              : null)),
        h('div', { className: 'cdl-item-meta' },
          h('span', { className: 'cdl-status', style: { color: accentOf(task.status) } }, STATUS_TEXT[task.status] || task.status),
          h('span', { className: 'cdl-sep' }, '·'),
          h('span', null, pctText(task)),
          meta.map((text, index) => h(React.Fragment, { key: index }, h('span', { className: 'cdl-sep' }, '·'), h('span', { title: text }, text)))),
        confirmAction
          ? h('div', { className: 'cdl-confirm', role: 'alert' },
              h('span', null, confirmAction === 'cancel' ? '确认取消？未完成的临时分片会被清理。' : '从列表移除这条记录？已下载文件会保留。'),
              h('div', { className: 'cdl-confirm-actions' },
                h('button', { type: 'button', className: 'cdl-textbtn', disabled: busy, onClick: () => setConfirmAction(null) }, '返回'),
                h('button', { type: 'button', className: 'cdl-textbtn cdl-textbtn--danger', disabled: busy, onClick: () => run(confirmAction, confirmAction === 'remove' ? { deleteFile: false } : {}) }, busy ? '处理中…' : confirmAction === 'cancel' ? '确认取消' : '确认移除')))
          : null,
        h('div', {
          className: 'cdl-bar' + (running && !(task.total > 0) ? ' cdl-bar--indeterminate' : ''), role: 'progressbar',
          'aria-label': `${name} 下载进度`, 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': progressLabel,
          'aria-valuetext': progressLabel === undefined ? `已下载 ${fmtBytes(task.downloaded)}` : `${progressLabel}%`,
        }, h('i', { style: { width: `${ratio * 100}%`, background: accentOf(task.status) } })))
    }

    const FILTERS = [
      { id: 'all', label: '全部' },
      { id: 'active', label: '进行中' },
      { id: 'done', label: '已结束' },
    ]
    function filterTasks(tasks, filter) {
      if (filter === 'active') return tasks.filter((task) => Boolean(ACTIVE[task.status]))
      if (filter === 'done') return tasks.filter((task) => task.status === 'completed' || task.status === 'failed' || task.status === 'canceled')
      return tasks
    }

    function Panel() {
      const s = useStore()
      const [filter, setFilter] = React.useState('all')
      const tasks = ((s.data && Array.isArray(s.data.tasks)) ? s.data.tasks : []).slice()
      const close = () => store.set({ open: false, panelHost: null, actionError: null })
      React.useEffect(() => {
        const onKey = (event) => { if (event.key === 'Escape') close() }
        if (typeof window !== 'undefined') window.addEventListener('keydown', onKey)
        const previousOverflow = typeof document !== 'undefined' ? document.body.style.overflow : ''
        if (typeof document !== 'undefined') document.body.style.overflow = 'hidden'
        return () => {
          if (typeof window !== 'undefined') window.removeEventListener('keydown', onKey)
          if (typeof document !== 'undefined') document.body.style.overflow = previousOverflow
        }
      }, [])
      const sorted = filterTasks(tasks, filter).sort((a, b) => (ORDER[a.status] ?? 9) - (ORDER[b.status] ?? 9))
      const pausable = tasks.filter((t) => t.status === 'downloading' || t.status === 'queued').length
      const resumable = tasks.filter((t) => t.status === 'paused' || t.status === 'failed').length
      const clearable = tasks.filter((t) => t.status === 'completed' || t.status === 'failed' || t.status === 'canceled').length
      const batchBusy = ['pauseAll', 'resumeAll', 'clear'].some((action) => isPending(s, action))
      const active = tasks.filter((t) => Boolean(ACTIVE[t.status])).length
      const done = clearable
      const filterCount = (id) => id === 'active' ? active : id === 'done' ? done : tasks.length
      const emptyText = filter === 'active' ? '当前没有进行中的任务' : filter === 'done' ? '暂无已结束的任务' : '暂无下载任务'
      const agg = aggregate(tasks)
      const summaryRow = agg.count > 0
        ? h('div', { className: 'cdl-summary' },
            h('span', { className: 'cdl-summary-label' }, agg.count > 1 ? `总进度 · ${agg.count} 个任务` : '总进度'),
            h('span', { className: 'cdl-summary-bar', role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.round(agg.ratio * 100) },
              h('i', { style: { width: `${agg.ratio * 100}%` } })),
            h('span', { className: 'cdl-summary-pct' }, aggregatePct(agg)),
            h('span', { className: 'cdl-summary-meta' },
              agg.hasTotal ? `${fmtBytes(agg.done)} / ${fmtBytes(agg.total)}` : fmtBytes(agg.done),
              agg.speed > 0 ? ` · ${fmtSpeed(agg.speed)}` : '',
              agg.unknown > 0 ? ` · ${agg.unknown} 个大小未知` : ''))
        : null
      return h('div', { className: 'cdl-scope' },
        h('div', { className: 'cdl-mask', onClick: close }),
        h('div', { className: 'cdl-panel', role: 'dialog', 'aria-modal': true, 'aria-label': '下载任务' },
          h('div', { className: 'cdl-panel-head' },
            h(IconDownload, { size: 15 }),
            h('span', { className: 'cdl-panel-title' }, '下载'),
            h('span', { className: 'cdl-panel-count' }, `${tasks.length}`),
            h('button', { type: 'button', className: 'cdl-iconbtn cdl-panel-close', title: '关闭（Esc）', 'aria-label': '关闭下载面板', autoFocus: true, onClick: close }, h(IconClose, { size: 14 }))),
          h('div', { className: 'cdl-panel-tools' },
            h('div', { className: 'cdl-filters', 'aria-label': '筛选下载任务' },
              FILTERS.map((item) => h('button', {
                key: item.id, type: 'button', className: 'cdl-filter' + (filter === item.id ? ' cdl-filter--active' : ''),
                'aria-pressed': filter === item.id, onClick: () => setFilter(item.id),
              }, `${item.label} ${filterCount(item.id)}`))),
            h('div', { className: 'cdl-batch-actions' },
              pausable > 0
                ? h('button', { type: 'button', className: 'cdl-textbtn', disabled: batchBusy, onClick: () => control('pauseAll') }, isPending(s, 'pauseAll') ? '暂停中…' : '全部暂停')
                : null,
              resumable > 0
                ? h('button', { type: 'button', className: 'cdl-textbtn', disabled: batchBusy, onClick: () => control('resumeAll') }, isPending(s, 'resumeAll') ? '恢复中…' : '全部恢复')
                : null,
              clearable > 0
                ? h('button', { type: 'button', className: 'cdl-textbtn', disabled: batchBusy, onClick: () => control('clear') }, isPending(s, 'clear') ? '清理中…' : '清理已结束')
                : null)),
          summaryRow,
          s.actionError
            ? h('div', { className: 'cdl-banner cdl-banner--error', role: 'alert' },
                h('span', null, s.actionError),
                h('button', { type: 'button', className: 'cdl-iconbtn', title: '关闭错误提示', 'aria-label': '关闭错误提示', onClick: () => store.set({ actionError: null }) }, h(IconClose, { size: 12 })))
            : null,
          s.error
            ? h('div', { className: 'cdl-banner', role: 'status' },
                h('span', null, tasks.length > 0 ? `刷新失败，当前显示上次结果（${s.error}）` : `暂时无法获取任务（${s.error}）`),
                h('button', { type: 'button', className: 'cdl-textbtn', onClick: () => loadOnce() }, '重试'))
            : null,
          h('div', { className: 'cdl-list' },
            sorted.length === 0
              ? h('div', { className: 'cdl-empty' },
                  h('span', { className: 'cdl-empty-icon' }, h(IconCheck, { size: 22 })),
                  !s.data && !s.error ? '正在加载任务…' : emptyText)
              : sorted.map((task) => h(TaskItem, { key: task.id || task.url, task })))))
    }

    function portalToBody(node) {
      try {
        if (typeof document !== 'undefined' && ReactDOM && typeof ReactDOM.createPortal === 'function') {
          return ReactDOM.createPortal(node, document.body)
        }
      } catch (error) {
        // portal 失败（如测试环境没有 document.body）时退回原地渲染
        if (typeof console !== 'undefined') console.warn('[chunk-download] createPortal 失败，退回原地渲染：', error)
      }
      return node
    }
    function portalPanel() {
      return portalToBody(h(Panel, null))
    }

    // ---------------------------------------------------------------- 样式
    const CSS = `
.cdl-scope { font-family: var(--dsw-font-family, inherit); color: var(--dsw-alias-label-primary); }
.cdl-scope * { box-sizing: border-box; }
.cdl-chip { display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 10px; margin-right: 4px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); font-size: 12px; line-height: 1; cursor: pointer; user-select: none; transition: background 180ms ease, border-color 180ms ease; }
.cdl-chip:hover { background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-1)); border-color: var(--dsw-alias-border-l2); }
.cdl-chip:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.cdl-chip-pct { font-variant-numeric: tabular-nums; font-weight: 600; }
.cdl-chip-speed { color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }
.cdl-row { display: inline-flex; align-items: center; gap: 8px; height: 30px; padding: 0 10px; border-radius: 8px; border: 0; background: transparent; color: var(--dsw-alias-label-secondary); font-size: 13px; cursor: pointer; max-width: 100%; transition: background 180ms ease, color 180ms ease; }
.cdl-row:hover { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.cdl-row:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.cdl-row-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cdl-row-meta { margin-left: auto; font-size: 11px; color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }
.cdl-tbar { display: inline-flex; align-items: center; gap: 5px; height: 26px; padding: 0 8px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); font-size: 11px; line-height: 1; cursor: pointer; }
.cdl-tbar--mini { max-width: 86px; padding: 0 6px; gap: 4px; }
.cdl-tbar:hover { border-color: var(--dsw-alias-border-l2); }
.cdl-tbar:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.cdl-tbar-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 130px; }
.cdl-tbar-bar { position: relative; width: 30px; height: 4px; border-radius: 999px; background: var(--dsw-alias-bg-layer-1); overflow: hidden; flex: none; }
.cdl-tbar-bar > i { display: block; height: 100%; border-radius: 999px; transition: width 300ms ease; }
.cdl-tbar--running .cdl-tbar-bar > i { background-image: linear-gradient(90deg, rgba(255,255,255,0) 0%, rgba(255,255,255,.5) 50%, rgba(255,255,255,0) 100%); background-size: 200% 100%; animation: cdl-shimmer 1.2s linear infinite; }
@keyframes cdl-shimmer { 0% { background-position: 150% 0; } 100% { background-position: -50% 0; } }
.cdl-tbar-pct { font-variant-numeric: tabular-nums; font-weight: 600; }
.cdl-tbar-speed { color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }
@media (max-width: 520px) { .cdl-tbar--mini { max-width: 78px; } }
.cdl-toast { position: fixed; top: 14px; left: 50%; transform: translateX(-50%); z-index: 80; display: inline-flex; align-items: center; gap: 8px; padding: 9px 14px; border-radius: 10px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-overlay); color: var(--dsw-alias-label-primary); font-size: 13px; box-shadow: 0 8px 24px rgba(0,0,0,.18); animation: cdl-toast-in 220ms ease-out; }
.cdl-toast--completed { border-color: var(--dsw-alias-state-success-primary); }
.cdl-toast--completed > svg { color: var(--dsw-alias-state-success-primary); }
.cdl-toast--failed { border-color: var(--dsw-alias-state-error-primary); }
.cdl-toast--failed > svg { color: var(--dsw-alias-state-error-primary); }
@keyframes cdl-toast-in { from { opacity: 0; transform: translate(-50%, -6px); } to { opacity: 1; transform: translate(-50%, 0); } }
.cdl-mask { position: fixed; inset: 0; z-index: 70; background: var(--dsw-alias-bg-mask-1, rgba(0,0,0,.25)); }
.cdl-panel { position: fixed; z-index: 71; left: 50%; top: 56px; transform: translateX(-50%); width: min(460px, calc(100vw - 24px)); max-height: min(70vh, 620px); display: flex; flex-direction: column; border-radius: 14px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-overlay); box-shadow: 0 18px 48px rgba(0,0,0,.24); overflow: hidden; }
@media (max-width: 520px) { .cdl-panel { top: 10px; width: calc(100vw - 16px); max-height: 76vh; } }
.cdl-panel-head { display: flex; align-items: center; gap: 8px; padding: 12px 14px 10px; color: var(--dsw-alias-label-primary); }
.cdl-panel-title { font-weight: 600; font-size: 14px; }
.cdl-panel-count { font-size: 12px; color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-2); border-radius: 999px; padding: 1px 8px; font-variant-numeric: tabular-nums; }
.cdl-panel-close { margin-left: auto; }
.cdl-panel-tools { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 0 10px 10px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.cdl-filters { display: flex; align-items: center; gap: 2px; padding: 2px; border-radius: 8px; background: var(--dsw-alias-bg-layer-2); }
.cdl-filter { min-height: 26px; padding: 3px 8px; border: 0; border-radius: 6px; background: transparent; color: var(--dsw-alias-label-secondary); font-size: 11.5px; cursor: pointer; white-space: nowrap; }
.cdl-filter:hover { color: var(--dsw-alias-label-primary); }
.cdl-filter--active { background: var(--dsw-alias-bg-overlay); color: var(--dsw-alias-label-primary); box-shadow: 0 1px 3px rgba(0,0,0,.12); }
.cdl-batch-actions { display: flex; align-items: center; justify-content: flex-end; gap: 2px; }
.cdl-textbtn { border: 0; background: transparent; color: var(--dsw-alias-label-secondary); font-size: 12px; padding: 5px 8px; border-radius: 6px; cursor: pointer; white-space: nowrap; }
.cdl-textbtn:hover { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.cdl-textbtn--danger { color: var(--dsw-alias-state-error-primary); }
.cdl-iconbtn { display: inline-flex; align-items: center; justify-content: center; width: 30px; height: 30px; border: 0; border-radius: 6px; background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; flex: none; }
.cdl-iconbtn:hover { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.cdl-iconbtn--danger:hover { color: var(--dsw-alias-state-error-primary); }
.cdl-textbtn:disabled, .cdl-iconbtn:disabled { opacity: .45; cursor: wait; }
.cdl-filter:focus-visible, .cdl-textbtn:focus-visible, .cdl-iconbtn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.cdl-banner { display: flex; align-items: center; gap: 8px; padding: 8px 12px; border-bottom: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font-size: 12px; }
.cdl-banner > span { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.cdl-banner--error { color: var(--dsw-alias-state-error-primary); }
.cdl-list { overflow: auto; padding: 4px 0; overscroll-behavior: contain; }
.cdl-summary { display: flex; align-items: center; gap: 8px; padding: 8px 14px; border-bottom: 1px solid var(--dsw-alias-border-l1); font-size: 12px; color: var(--dsw-alias-label-secondary); flex-wrap: wrap; }
.cdl-summary-label { color: var(--dsw-alias-label-primary); font-weight: 600; }
.cdl-summary-bar { position: relative; flex: 1; min-width: 80px; height: 6px; border-radius: 999px; background: var(--dsw-alias-bg-layer-1); overflow: hidden; }
.cdl-summary-bar > i { display: block; height: 100%; border-radius: 999px; background: var(--dsw-alias-brand-primary); transition: width 300ms ease; }
.cdl-summary-pct { font-variant-numeric: tabular-nums; font-weight: 600; color: var(--dsw-alias-label-primary); }
.cdl-summary-meta { font-variant-numeric: tabular-nums; }
.cdl-empty { display: flex; flex-direction: column; align-items: center; gap: 8px; padding: 28px 12px; color: var(--dsw-alias-label-secondary); font-size: 12px; text-align: center; }
.cdl-empty-icon { color: var(--dsw-alias-label-secondary); opacity: .6; }
.cdl-item { padding: 10px 14px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.cdl-item:last-child { border-bottom: 0; }
.cdl-item--busy { opacity: .72; }
.cdl-item-top { display: flex; align-items: center; gap: 8px; }
.cdl-dot { width: 8px; height: 8px; border-radius: 999px; flex: none; }
.cdl-name { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; }
.cdl-item-actions { display: flex; align-items: center; gap: 0; flex: none; }
.cdl-item-meta { display: flex; align-items: center; gap: 6px; margin: 4px 0 6px 16px; font-size: 11.5px; color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; flex-wrap: wrap; }
.cdl-item-meta > span:not(.cdl-sep) { min-width: 0; overflow-wrap: anywhere; }
.cdl-status { font-weight: 500; }
.cdl-sep { opacity: .5; }
.cdl-confirm { display: flex; align-items: center; gap: 8px; margin: 7px 0 8px 16px; padding: 7px 9px; border-radius: 8px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font-size: 11.5px; }
.cdl-confirm > span { flex: 1; min-width: 0; }
.cdl-confirm-actions { display: flex; align-items: center; flex: none; }
.cdl-bar { display: block; height: 6px; margin-left: 16px; border-radius: 999px; background: var(--dsw-alias-bg-layer-2); overflow: hidden; }
.cdl-bar > i { display: block; height: 100%; border-radius: 999px; transition: width 300ms ease; }
.cdl-bar--indeterminate > i { width: 35% !important; animation: cdl-indeterminate 1.4s ease-in-out infinite; }
@keyframes cdl-indeterminate { 0% { transform: translateX(-110%); } 100% { transform: translateX(310%); } }
@media (max-width: 620px) { .cdl-panel-tools { align-items: stretch; flex-direction: column; } .cdl-filters { align-self: flex-start; } .cdl-batch-actions { justify-content: flex-start; flex-wrap: wrap; } .cdl-confirm { align-items: flex-start; flex-direction: column; } .cdl-confirm-actions { align-self: flex-end; } .cdl-iconbtn { width: 34px; height: 34px; } }
@media (prefers-reduced-motion: reduce) { .cdl-tbar--running .cdl-tbar-bar > i, .cdl-toast, .cdl-bar--indeterminate > i { animation: none; } .cdl-bar > i, .cdl-tbar-bar > i { transition: none; } }
`

    // ---------------------------------------------------------------- 注册
    function apply(ctx) {
      uiLog('apply')
      try {
        ctx.effect?.(() => {
          const style = document.createElement('style')
          style.id = 'cdl-style'
          style.textContent = CSS
          document.head.appendChild(style)
          return () => {
            try {
              style.remove()
            } catch (error) {
              uiLog('remove style failed: ' + describeError(error))
            }
          }
        })
      } catch (error) {
        uiLog('inject style failed: ' + describeError(error))
      }
      const slots = ctx.slots || (ctx.get && ctx.get('slots'))
      if (!slots) { uiLog('slots service unavailable'); return }
      /**
       * 注册槽位：不强行占位。先查槽位的注册列表；如果已有别的插件注册（或我们自己已注册），
       * 就不注册、后续也不再重试（只记录日志）。fake 测试环境没有 entries() 时视为空列表。
       */
      function mount(slotName, order, label, Component, { onlyIfEmpty = false } = {}) {
        try {
          slots.inject(slotName, function () {
            try {
              const existing = typeof slots.entries === 'function' ? (slots.entries(slotName) || []) : []
              const others = existing.filter((e) => !(e && e.options && e.options.id === 'chunk-download'))
              const mine = existing.some((e) => e && e.options && e.options.id === 'chunk-download')
              if (mine) { uiLog('slot ' + slotName + ' already registered by us; skip'); return function () {} }
              if (onlyIfEmpty && others.length > 0) {
                uiLog('slot ' + slotName + ' already occupied by ' + others.length + ' other entry(ies); skip (not forcing registration)')
                return function () {}
              }
              return slots.register({ name: slotName, id: 'chunk-download', order, label }, function () { return h(Component, null) })
            } catch (error) { uiLog('register failed [' + slotName + ']: ' + (error && (error.stack || error.message))); return function () {} }
          })
        } catch (error) { uiLog('inject failed [' + slotName + ']: ' + (error && (error.stack || error.message))) }
      }
      // 对话栏：只在槽位还没有其他注册时占用一个很小的窗口（百分比）；否则不强行挤占
      mount('conversation.input.left', 30, '下载进度', ToolbarBar, { onlyIfEmpty: true })
      mount('sidebar.footer.action', 6, '下载', SidebarRow)
      mount('conversation.session.header.utilities', 6, '下载进度', HeaderChip)
      uiLog('apply: done')
    }

    exports.inject = ['slots']
    exports.apply = apply
    exports.__internal = { fmtBytes, fmtSpeed, fmtEta, ratioOf, pctText, store, collectNotices, control, filterTasks, isPending, pendingKey }
    return module.exports
  },
})
