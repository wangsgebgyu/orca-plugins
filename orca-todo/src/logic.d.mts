// logic.mjs 的类型声明（worker.ts 引用用）
export declare const DUE_SOON_WINDOW_MS: number
export declare const OVERDUE_NOTIFY_WINDOW_MS: number
export declare function makeId(): string
export declare function parseDueAt(v: unknown): number | undefined
export declare function isSameLocalDay(a: number, b: number): boolean
export declare function classifyDue(todo: any, now?: number): 'overdue' | 'due-soon' | 'today' | 'later' | 'none'
export declare function reminderFor(todo: any, now?: number): 'soon' | 'overdue' | null
export declare function sortTodos(todos: any[]): any[]
export declare function filterTodos(todos: any[], view: string, now?: number): any[]
export declare function computeStats(todos: any[], now?: number): { pending: number; done: number; dueToday: number; overdue: number }
export declare function normalizeTags(v: unknown): string[]
export declare function sanitizeTodos(raw: unknown, now?: number): any[]
