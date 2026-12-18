// 待办清单纯逻辑模块：排序 / 筛选 / 到期分类 / 提醒判定 / 输入清洗
// 无副作用、不依赖 Orca API，便于单独测试（worker.ts 与测试共用）

import { randomBytes } from 'node:crypto'

/** 「即将到期」窗口：截止前 10 分钟内 */
export const DUE_SOON_WINDOW_MS = 10 * 60 * 1000
/** 逾期提醒只针对最近 7 天内到期的任务，避免历史陈年老账刷屏 */
export const OVERDUE_NOTIFY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000

const PRIORITY_RANK = { high: 0, medium: 1, low: 2 }

export function makeId() {
  return `t-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`
}

/**
 * 解析截止时间输入。接受：毫秒时间戳（number / 纯数字字符串）、秒级时间戳（10 位）、
 * ISO 8601 等可被 Date.parse 解析的字符串。无效输入返回 undefined。
 */
export function parseDueAt(v) {
  if (v === null || v === undefined || v === '') return undefined
  let ms
  if (typeof v === 'number' && Number.isFinite(v)) {
    ms = v
  } else if (typeof v === 'string' && /^\d{10,13}$/.test(v.trim())) {
    ms = Number(v.trim())
  } else if (typeof v === 'string') {
    const t = Date.parse(v.trim())
    if (Number.isNaN(t)) return undefined
    ms = t
  } else {
    return undefined
  }
  if (ms < 1e11) ms *= 1000 // 秒级时间戳 → 毫秒
  if (ms <= 0 || ms > 4102444800000) return undefined // 超过 2100-01-01 视为无效
  return Math.round(ms)
}

export function isSameLocalDay(a, b) {
  const da = new Date(a)
  const db = new Date(b)
  return (
    da.getFullYear() === db.getFullYear() &&
    da.getMonth() === db.getMonth() &&
    da.getDate() === db.getDate()
  )
}

/**
 * 待办到期状态分类（仅对未完成且有截止时间的待办有意义）：
 * 'overdue' 已逾期 | 'due-soon' 10 分钟内到期 | 'today' 今天晚些时候 | 'later' 更晚 | 'none' 无关
 */
export function classifyDue(todo, now = Date.now()) {
  if (!todo || todo.status !== 'pending' || !todo.dueAt) return 'none'
  const due = todo.dueAt
  if (due < now) return 'overdue'
  if (due - now <= DUE_SOON_WINDOW_MS) return 'due-soon'
  if (isSameLocalDay(due, now)) return 'today'
  return 'later'
}

/**
 * 本轮是否应对该待办发提醒（每类只发一次，靠 notifiedSoon / notifiedOverdue 去重）。
 * 返回 null | 'soon' | 'overdue'
 */
export function reminderFor(todo, now = Date.now()) {
  if (!todo || todo.status !== 'pending' || !todo.dueAt) return null
  const due = todo.dueAt
  if (!todo.notifiedSoon && due > now && due - now <= DUE_SOON_WINDOW_MS) return 'soon'
  if (!todo.notifiedOverdue && due < now && now - due <= OVERDUE_NOTIFY_WINDOW_MS) return 'overdue'
  return null
}

/** 排序：未完成在前（按截止时间升序、无期限靠后、同期限按优先级、再按创建时间）；已完成按完成时间倒序 */
export function sortTodos(todos) {
  const arr = Array.isArray(todos) ? [...todos] : []
  arr.sort((a, b) => {
    const aDone = a?.status === 'done'
    const bDone = b?.status === 'done'
    if (aDone !== bDone) return aDone ? 1 : -1
    if (aDone) return (b?.completedAt || 0) - (a?.completedAt || 0)
    const ad = a?.dueAt ?? Infinity
    const bd = b?.dueAt ?? Infinity
    if (ad !== bd) return ad - bd
    const pr = (PRIORITY_RANK[a?.priority] ?? 1) - (PRIORITY_RANK[b?.priority] ?? 1)
    if (pr !== 0) return pr
    return (a?.createdAt || 0) - (b?.createdAt || 0)
  })
  return arr
}

/** 按视图筛选：'today' | 'active' | 'done' | 'all' */
export function filterTodos(todos, view, now = Date.now()) {
  const list = Array.isArray(todos) ? todos : []
  switch (view) {
    case 'today':
      return list.filter(
        (t) => t?.status === 'pending' && ['overdue', 'due-soon', 'today'].includes(classifyDue(t, now)),
      )
    case 'active':
      return list.filter((t) => t?.status === 'pending')
    case 'done':
      return list.filter((t) => t?.status === 'done')
    default:
      return [...list]
  }
}

/** 统计：未完成 / 已完成 / 今天到期（含逾期与即将到期）/ 已逾期 */
export function computeStats(todos, now = Date.now()) {
  let pending = 0
  let done = 0
  let dueToday = 0
  let overdue = 0
  for (const t of Array.isArray(todos) ? todos : []) {
    if (!t) continue
    if (t.status === 'done') {
      done++
      continue
    }
    pending++
    const c = classifyDue(t, now)
    if (c === 'overdue') overdue++
    if (c === 'overdue' || c === 'due-soon' || c === 'today') dueToday++
  }
  return { pending, done, dueToday, overdue }
}

/** 标签输入归一化：接受数组或逗号/分号/空白分隔的字符串，最多 10 个、每个 40 字符 */
export function normalizeTags(v) {
  const arr = Array.isArray(v)
    ? v
    : typeof v === 'string'
      ? v.split(/[,，;；\s]+/)
      : []
  return arr
    .map((x) => String(x ?? '').trim().slice(0, 40))
    .filter(Boolean)
    .slice(0, 10)
}

/** 清洗从 storage 读回的待办数组：丢弃非法条目、修正字段类型、截断长度、上限 2000 条 */
export function sanitizeTodos(raw, now = Date.now()) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const r of raw) {
    if (!r || typeof r !== 'object') continue
    const title = String(r.title ?? '').trim()
    if (!title) continue
    const status = r.status === 'done' ? 'done' : 'pending'
    const priority = r.priority === 'high' || r.priority === 'low' ? r.priority : 'medium'
    const tags = normalizeTags(r.tags)
    const dueAt = parseDueAt(r.dueAt)
    out.push({
      id: String(r.id || makeId()),
      title: title.slice(0, 500),
      notes: r.notes ? String(r.notes).slice(0, 4000) : undefined,
      status,
      priority,
      tags,
      dueAt,
      createdAt: Number(r.createdAt) || now,
      completedAt: status === 'done' ? Number(r.completedAt) || now : undefined,
      notifiedSoon: Boolean(r.notifiedSoon),
      notifiedOverdue: Boolean(r.notifiedOverdue),
      source: r.source === 'ai' ? 'ai' : 'manual',
    })
  }
  return out.slice(0, 2000)
}
