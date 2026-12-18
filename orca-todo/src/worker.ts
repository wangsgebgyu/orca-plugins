// 待办清单 Orca 插件 worker：状态持久化、面板 RPC、到期桌面提醒、MCP 回环代理
import { createServer, type Server } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import type { OrcaWorkerApi } from 'orca/worker'
import type { Todo, TodoBootstrapResult, TodoChangedEvent, TodoStats } from './protocol'
import {
  classifyDue,
  computeStats,
  makeId,
  normalizeTags,
  parseDueAt,
  reminderFor,
  sortTodos,
  sanitizeTodos,
} from './logic.mjs'

const STATUS_BAR_ID = 'orca-todo-status'
const PLUGIN_ID_SUFFIX = '.orca-todo'
const STORAGE_TODOS_KEY = 'todoItems'
const STORAGE_NOTIFY_KEY = 'todoNotifyEnabled'
const CONFIG_DIR = join(homedir(), '.config', 'orca-todo')
const PROXY_INFO_PATH = join(CONFIG_DIR, 'mcp-proxy.json')
const MCP_ENTRY_PATH = join(CONFIG_DIR, 'mcp-entry.json')
const MAX_TODOS = 2000

/** 去掉 undefined 属性，保证返回值是严格 JsonValue（面板 RPC / panels.post 要求） */
function jsonClean<T>(v: T): T {
  return JSON.parse(JSON.stringify(v ?? null))
}

// ---------- orca CLI（打开面板用，模式同 weixin-bot） ----------

export function resolveOrcaBin(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
  execPath: string = process.execPath,
): string {
  if (env.ORCA_CLI_COMMAND && existsSync(env.ORCA_CLI_COMMAND)) return env.ORCA_CLI_COMMAND
  if (platform === 'win32') {
    const candidates = [
      join(cwd, 'resources', 'bin', 'orca.exe'),
      join(dirname(execPath), 'resources', 'bin', 'orca.exe'),
      env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin', 'orca.exe') : '',
      env.ProgramFiles ? join(env.ProgramFiles, 'Orca', 'resources', 'bin', 'orca.exe') : '',
    ].filter(Boolean)
    for (const p of candidates) if (existsSync(p)) return p
    return 'orca.exe'
  }
  return 'orca'
}

function orcaCli(args: string[], timeoutMs = 10000): Promise<{ ok: boolean; data?: any }> {
  const childEnv = { ...process.env }
  delete childEnv.ELECTRON_RUN_AS_NODE
  return new Promise((resolvePromise) => {
    const child = spawn(resolveOrcaBin(), args, { stdio: ['ignore', 'pipe', 'pipe'], env: childEnv })
    let stdout = ''
    let settled = false
    const finish = (ok: boolean, data?: any) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise({ ok, data })
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM') } catch {}
      finish(false)
    }, timeoutMs)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (c) => { stdout += c })
    child.on('error', () => finish(false))
    child.on('close', (code) => {
      let data: any
      try { data = JSON.parse(stdout) } catch {}
      finish(code === 0, data)
    })
  })
}

let cachedSelfPluginKey: string | null = null
async function resolveSelfPluginKey(): Promise<string> {
  if (cachedSelfPluginKey) return cachedSelfPluginKey
  try {
    const res = await orcaCli(['plugin', 'list', '--json'], 6000)
    const list = res.ok && Array.isArray(res.data?.result?.plugins) ? res.data.result.plugins : []
    const match = list.find((p: any) => typeof p?.pluginKey === 'string' && p.pluginKey.endsWith(PLUGIN_ID_SUFFIX))
    if (match?.pluginKey) {
      cachedSelfPluginKey = String(match.pluginKey)
      return cachedSelfPluginKey
    }
  } catch {}
  return `local${PLUGIN_ID_SUFFIX}`
}

// ---------- 输入清洗 ----------

/** 面板 / MCP 新增输入 → 清洗后的字段 */
export function cleanTodoInput(args: any) {
  return {
    title: String(args?.title ?? '').trim().slice(0, 500),
    notes: args?.notes ? String(args.notes).trim().slice(0, 4000) : undefined,
    priority: ['high', 'medium', 'low'].includes(args?.priority) ? args.priority : 'medium',
    tags: normalizeTags(args?.tags),
    dueAt: parseDueAt(args?.dueAt),
  }
}

/** 新增校验：返回 { clean } 或 { error } */
export function validateTodoInput(args: any): { clean?: any; error?: string } {
  const clean = cleanTodoInput(args)
  if (!clean.title) return { error: '标题不能为空' }
  return { clean }
}

/** 更新已有待办：逐字段覆盖（字段不存在则不动）。返回错误信息或 null */
export function applyUpdate(todo: Todo, args: any): string | null {
  if ('title' in args) {
    const t = String(args.title ?? '').trim()
    if (!t) return '标题不能为空'
    if (t.length > 500) return '标题过长（最多 500 字符）'
    todo.title = t
  }
  if ('notes' in args) {
    const n = args.notes ? String(args.notes).trim().slice(0, 4000) : undefined
    todo.notes = n || undefined
  }
  if ('priority' in args) {
    if (!['high', 'medium', 'low'].includes(args.priority)) return '优先级无效（high/medium/low）'
    todo.priority = args.priority
  }
  if ('tags' in args) todo.tags = normalizeTags(args.tags)
  if ('dueAt' in args) {
    if (args.dueAt === null || args.dueAt === '') {
      todo.dueAt = undefined
    } else {
      const d = parseDueAt(args.dueAt)
      if (d === undefined) return '截止时间格式无效（支持时间戳或 ISO 日期字符串）'
      todo.dueAt = d
    }
    // 截止时间变化后重置提醒去重标记，允许重新提醒
    todo.notifiedSoon = false
    todo.notifiedOverdue = false
  }
  return null
}

// ---------- worker 主逻辑 ----------

export function registerWorkerHandlers(orca: OrcaWorkerApi, options: {
  enableLocalProxy?: boolean
  proxyInfoPath?: string
  mcpEntryPath?: string
  reminderTickMs?: number
  reminderEnabled?: boolean
} = {}): () => Promise<void> {
  const enableLocalProxy = options.enableLocalProxy !== false
  const proxyInfoPath = options.proxyInfoPath ?? PROXY_INFO_PATH
  const mcpEntryPath = options.mcpEntryPath ?? MCP_ENTRY_PATH
  const reminderTickMs = options.reminderTickMs ?? 30 * 1000
  const reminderEnabled = options.reminderEnabled !== false

  // 内存状态（与 storage:own 同步）
  let todos: Todo[] = []
  let loaded = false
  let notifyEnabled = true
  let proxyServer: Server | null = null
  let reminderTimer: ReturnType<typeof setInterval> | null = null
  let stopped = false

  async function loadState(): Promise<void> {
    if (loaded) return
    const [tRes, nRes] = await Promise.all([
      orca.host.call('storage.get', { key: STORAGE_TODOS_KEY }),
      orca.host.call('storage.get', { key: STORAGE_NOTIFY_KEY }),
    ])
    todos = sanitizeTodos(tRes?.value)
    if (typeof nRes?.value === 'boolean') notifyEnabled = nRes.value
    loaded = true
  }

  async function persistState(): Promise<void> {
    const payload = jsonClean(sortTodos(todos).slice(0, MAX_TODOS))
    await orca.host
      .call('storage.set', { key: STORAGE_TODOS_KEY, value: payload as any })
      .catch((err) => {
        console.error('[orca-todo] storage.set failed:', String(err?.message || err))
      })
  }

  function getStats(): TodoStats {
    return computeStats(todos)
  }

  async function refreshStatusBar(): Promise<void> {
    const { pending, overdue } = getStats()
    try {
      if (pending === 0) {
        await orca.host.call('statusBar.update', {
          id: STATUS_BAR_ID,
          text: '待办 ✓',
          tone: 'neutral',
          tooltip: '所有待办已完成，点击打开待办清单 (Ctrl/Cmd+Alt+T)',
        })
      } else if (overdue > 0) {
        await orca.host.call('statusBar.update', {
          id: STATUS_BAR_ID,
          text: `待办 ${pending} · 逾期 ${overdue}`,
          tone: 'accent',
          tooltip: `有 ${overdue} 项已逾期，点击打开待办清单 (Ctrl/Cmd+Alt+T)`,
        })
      } else {
        await orca.host.call('statusBar.update', {
          id: STATUS_BAR_ID,
          text: `待办 ${pending}`,
          tone: 'neutral',
          tooltip: `还有 ${pending} 项未完成，点击打开待办清单 (Ctrl/Cmd+Alt+T)`,
        })
      }
    } catch {}
  }

  async function broadcast(reason: string): Promise<void> {
    const event: TodoChangedEvent = { todos: sortTodos(todos), stats: getStats(), reason }
    await persistState()
    orca.panels.post('todo.changed', jsonClean(event) as any)
    await refreshStatusBar()
  }

  // --- 到期提醒循环 ---
  function reminderTick(): void {
    if (stopped || !notifyEnabled) return
    const now = Date.now()
    let fired = 0
    for (const t of todos) {
      const kind = reminderFor(t, now)
      if (!kind) continue
      const label = kind === 'overdue' ? '已逾期' : '即将到期'
      const when = t.dueAt ? new Date(t.dueAt).toLocaleString() : ''
      void orca.host
        .call('notifications.show', {
          title: `待办提醒 · ${label}`,
          body: `${t.title}${when ? `\n截止：${when}` : ''}`,
        })
        .catch(() => {})
      if (kind === 'soon') t.notifiedSoon = true
      else t.notifiedOverdue = true
      fired++
    }
    if (fired > 0) void persistState()
  }

  function startReminderLoop(): void {
    if (!reminderEnabled || reminderTimer) return
    reminderTimer = setInterval(() => reminderTick(), reminderTickMs)
    setTimeout(() => {
      void loadState()
        .then(() => reminderTick())
        .catch(() => {})
    }, 2000)
  }

  function stopReminderLoop(): void {
    if (reminderTimer) {
      clearInterval(reminderTimer)
      reminderTimer = null
    }
  }

  // --- MCP 回环代理（token 不落地明文，模式同 weixin-bot）---
  async function startLocalProxy(): Promise<void> {
    if (!enableLocalProxy || proxyServer) return
    const sessionToken = randomBytes(32).toString('hex')
    const expectedAuth = Buffer.from(`Bearer ${sessionToken}`, 'utf8')

    const srv = createServer(async (req, res) => {
      try {
        if (req.method !== 'POST' || req.url !== '/rpc') {
          res.writeHead(404, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'NOT_FOUND' }))
          return
        }
        const authBuf = Buffer.from(String(req.headers.authorization || ''), 'utf8')
        if (authBuf.length !== expectedAuth.length || !timingSafeEqual(authBuf, expectedAuth)) {
          res.writeHead(401, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'UNAUTHORIZED' }))
          return
        }
        const chunks: Buffer[] = []
        let total = 0
        for await (const chunk of req) {
          const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          total += b.length
          if (total > 256 * 1024) {
            res.writeHead(413, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ ok: false, error: 'PAYLOAD_TOO_LARGE' }))
            return
          }
          chunks.push(b)
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
        const method = String(body?.method || '')
        const args = body?.args || {}
        await loadState()

        const send = (status: number, payload: unknown) => {
          res.writeHead(status, { 'content-type': 'application/json' })
          res.end(JSON.stringify(payload))
        }

        if (method === 'status') {
          send(200, { ok: true, result: { count: todos.length, stats: getStats(), notifyEnabled } })
          return
        }
        if (method === 'listTodos') {
          const { status, tag, view, limit } = args
          let list = todos
          if (view === 'today') list = todos.filter((t) => t.status === 'pending' && ['overdue', 'due-soon', 'today'].includes(classifyDue(t)))
          else if (view === 'active') list = todos.filter((t) => t.status === 'pending')
          else if (view === 'done') list = todos.filter((t) => t.status === 'done')
          if (status === 'pending' || status === 'done') list = list.filter((t) => t.status === status)
          if (tag) list = list.filter((t) => t.tags.includes(String(tag)))
          list = sortTodos(list)
          const lim = Math.min(Math.max(Number(limit) || 50, 1), 200)
          send(200, { ok: true, result: { total: list.length, todos: list.slice(0, lim) } })
          return
        }
        if (method === 'addTodo') {
          const v = validateTodoInput(args)
          if (v.error) {
            send(400, { ok: false, error: v.error })
            return
          }
          const todo: Todo = {
            id: makeId(),
            ...v.clean,
            status: 'pending',
            createdAt: Date.now(),
            source: 'ai',
          }
          todos.push(todo)
          await broadcast('mcp:addTodo')
          send(200, { ok: true, result: { todo } })
          return
        }
        if (method === 'completeTodo') {
          const id = String(args.id || '').trim()
          const t = todos.find((x) => x.id === id)
          if (!t) {
            send(404, { ok: false, error: `未找到 id 为 ${id || '(空)'} 的待办` })
            return
          }
          if (t.status === 'done') {
            send(200, { ok: true, result: { todo: t, alreadyDone: true } })
            return
          }
          t.status = 'done'
          t.completedAt = Date.now()
          await broadcast('mcp:completeTodo')
          send(200, { ok: true, result: { todo: t } })
          return
        }
        if (method === 'updateTodo') {
          const id = String(args.id || '').trim()
          const t = todos.find((x) => x.id === id)
          if (!t) {
            send(404, { ok: false, error: `未找到 id 为 ${id || '(空)'} 的待办` })
            return
          }
          const err = applyUpdate(t, args)
          if (err) {
            send(400, { ok: false, error: err })
            return
          }
          await broadcast('mcp:updateTodo')
          send(200, { ok: true, result: { todo: t } })
          return
        }
        if (method === 'deleteTodo') {
          const id = String(args.id || '').trim()
          const idx = todos.findIndex((x) => x.id === id)
          if (idx < 0) {
            send(404, { ok: false, error: `未找到 id 为 ${id || '(空)'} 的待办` })
            return
          }
          const removed = todos.splice(idx, 1)[0]
          await broadcast('mcp:deleteTodo')
          send(200, { ok: true, result: { deleted: removed } })
          return
        }
        send(400, { ok: false, error: 'METHOD_NOT_ALLOWED' })
      } catch (err: any) {
        try {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: String(err?.message || err || 'RPC_FAILED') }))
        } catch {}
      }
    })

    await new Promise<void>((resolveListen, rejectListen) => {
      srv.once('error', rejectListen)
      srv.listen(0, '127.0.0.1', () => {
        srv.off('error', rejectListen)
        resolveListen()
      })
    })
    srv.unref()
    proxyServer = srv
    const addr = srv.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    if (port > 0) {
      await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 }).catch(() => {})
      await writeFile(proxyInfoPath, JSON.stringify({ port, token: sessionToken, pid: process.pid }) + '\n', { mode: 0o600 })
      await chmod(proxyInfoPath, 0o600).catch(() => {})
      // 写入 MCP 入口绝对路径，dev 模式（插件不在 %APPDATA% 安装目录）下也能被 manifest 的查找脚本找到
      const selfMcpServer = fileURLToPath(new URL('./mcp-server.mjs', import.meta.url))
      await writeFile(MCP_ENTRY_PATH, JSON.stringify({ path: selfMcpServer }) + '\n', { mode: 0o600 }).catch(() => {})
    }
  }

  // --- 命令 ---
  orca.commands.register('orca-todo.openPanel', async () => {
    const pluginKey = await resolveSelfPluginKey()
    await orcaCli(['plugin', 'open', pluginKey, '--panel', 'orca-todo-panel', '--json'], 10000)
    return { opened: true }
  })

  // --- 面板 RPC ---
  orca.panels.handle('todo.bootstrap', async (): Promise<TodoBootstrapResult> => {
    await loadState()
    await refreshStatusBar()
    return jsonClean({ todos: sortTodos(todos), stats: getStats(), notifyEnabled })
  })

  orca.panels.handle('todo.add', async (args) => {
    await loadState()
    const v = validateTodoInput(args as any)
    if (v.error) return { ok: false, error: v.error }
    const todo: Todo = {
      id: makeId(),
      ...v.clean,
      status: 'pending',
      createdAt: Date.now(),
      source: 'manual',
    }
    todos.push(todo)
    await broadcast('add')
    return jsonClean({ ok: true, todo })
  })

  orca.panels.handle('todo.update', async (args) => {
    await loadState()
    const a = (args || {}) as any
    const t = todos.find((x) => x.id === String(a.id || ''))
    if (!t) return { ok: false, error: '未找到该待办' }
    const err = applyUpdate(t, a)
    if (err) return { ok: false, error: err }
    await broadcast('update')
    return jsonClean({ ok: true, todo: t })
  })

  orca.panels.handle('todo.toggle', async (args) => {
    await loadState()
    const a = (args || {}) as any
    const t = todos.find((x) => x.id === String(a.id || ''))
    if (!t) return { ok: false, error: '未找到该待办' }
    if (t.status === 'pending') {
      t.status = 'done'
      t.completedAt = Date.now()
    } else {
      t.status = 'pending'
      t.completedAt = undefined
      // 恢复未完成时重置提醒标记，允许再次提醒
      t.notifiedSoon = false
      t.notifiedOverdue = false
    }
    await broadcast('toggle')
    return jsonClean({ ok: true, todo: t })
  })

  orca.panels.handle('todo.delete', async (args) => {
    await loadState()
    const a = (args || {}) as any
    const idx = todos.findIndex((x) => x.id === String(a.id || ''))
    if (idx < 0) return { ok: false, error: '未找到该待办' }
    const removed = todos.splice(idx, 1)[0]
    await broadcast('delete')
    return jsonClean({ ok: true, deleted: removed })
  })

  orca.panels.handle('todo.clearDone', async () => {
    await loadState()
    const n = todos.filter((t) => t.status === 'done').length
    todos = todos.filter((t) => t.status !== 'done')
    await broadcast('clearDone')
    return { ok: true, removed: n }
  })

  orca.panels.handle('todo.setNotify', async (args) => {
    await loadState()
    notifyEnabled = Boolean((args as any)?.enabled)
    await orca.host
      .call('storage.set', { key: STORAGE_NOTIFY_KEY, value: notifyEnabled })
      .catch(() => {})
    return { ok: true, notifyEnabled }
  })

  // --- 生命周期 ---
  void loadState().catch(() => {})
  void startLocalProxy().catch(() => {})
  startReminderLoop()

  return async () => {
    stopped = true
    stopReminderLoop()
    if (proxyServer) {
      const s = proxyServer
      proxyServer = null
      await new Promise<void>((r) => s.close(() => r()))
      await rm(proxyInfoPath, { force: true }).catch(() => {})
    }
  }
}

let activeStop: (() => Promise<void>) | null = null

export default function activate(orca: OrcaWorkerApi): void {
  activeStop = registerWorkerHandlers(orca)
}

export async function deactivate(): Promise<void> {
  const stop = activeStop
  activeStop = null
  if (stop) await stop().catch(() => {})
}
