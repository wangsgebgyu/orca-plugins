// 待办清单插件共享类型定义（仅类型，运行时无副作用）

export type TodoStatus = 'pending' | 'done'
export type TodoPriority = 'high' | 'medium' | 'low'
export type TodoSource = 'manual' | 'ai'

export interface Todo {
  id: string
  title: string
  notes?: string
  status: TodoStatus
  priority: TodoPriority
  /** 截止时间（毫秒时间戳），不设为无期限 */
  dueAt?: number
  tags: string[]
  createdAt: number
  completedAt?: number
  /** 到期提醒去重标记：已发过「即将到期」通知 */
  notifiedSoon?: boolean
  /** 到期提醒去重标记：已发过「已逾期」通知 */
  notifiedOverdue?: boolean
  /** 记录来源：手动添加 or AI 通过 MCP 添加 */
  source: TodoSource
}

export interface TodoStats {
  pending: number
  done: number
  /** 今天到期或已逾期（含即将到期）的数量 */
  dueToday: number
  overdue: number
}

/** worker → 面板 广播事件 todo.changed 的载荷 */
export interface TodoChangedEvent {
  todos: Todo[]
  stats: TodoStats
  reason: string
}

/** 面板 bootstrap 返回 */
export interface TodoBootstrapResult {
  todos: Todo[]
  stats: TodoStats
  notifyEnabled: boolean
}
