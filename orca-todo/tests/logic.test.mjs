// 待办清单纯逻辑测试：node tests/logic.test.mjs
import assert from 'node:assert/strict'
import {
  classifyDue,
  computeStats,
  filterTodos,
  makeId,
  normalizeTags,
  parseDueAt,
  reminderFor,
  sanitizeTodos,
  sortTodos,
  DUE_SOON_WINDOW_MS,
  OVERDUE_NOTIFY_WINDOW_MS,
} from '../src/logic.mjs'

const NOW = new Date('2026-12-18T10:00:00').getTime()
const MIN = 60 * 1000
const HOUR = 60 * MIN
const DAY = 24 * HOUR

let passed = 0
function test(name, fn) {
  try {
    fn()
    passed++
    console.log(`  ok - ${name}`)
  } catch (err) {
    console.error(`  FAIL - ${name}`)
    console.error(String(err?.message || err))
    process.exitCode = 1
  }
}

// ---------- parseDueAt ----------
test('parseDueAt: ISO 字符串', () => {
  const ms = parseDueAt('2026-12-19T15:00')
  assert.equal(ms, new Date('2026-12-19T15:00').getTime())
})
test('parseDueAt: 毫秒时间戳 number', () => {
  assert.equal(parseDueAt(1766121600000), 1766121600000)
})
test('parseDueAt: 毫秒时间戳字符串（13 位）', () => {
  assert.equal(parseDueAt('1766121600000'), 1766121600000)
})
test('parseDueAt: 秒级时间戳（10 位）自动转毫秒', () => {
  assert.equal(parseDueAt('1766121600'), 1766121600000)
})
test('parseDueAt: 无效输入返回 undefined', () => {
  for (const v of [null, undefined, '', 'abc', 'next friday', -5, 0, '99999999999999']) {
    assert.equal(parseDueAt(v), undefined, `input=${JSON.stringify(v)}`)
  }
})
test('parseDueAt: 超过 2100 年视为无效', () => {
  assert.equal(parseDueAt(4200000000000), undefined)
})

// ---------- classifyDue ----------
const mk = (over) => ({ status: 'pending', dueAt: over, ...{} })
test('classifyDue: 已逾期', () => {
  assert.equal(classifyDue(mk(NOW - 5 * MIN), NOW), 'overdue')
})
test('classifyDue: 即将到期（10 分钟窗口内）', () => {
  assert.equal(classifyDue(mk(NOW + 9 * MIN), NOW), 'due-soon')
  assert.equal(classifyDue(mk(NOW + DUE_SOON_WINDOW_MS), NOW), 'due-soon')
})
test('classifyDue: 今天晚些时候', () => {
  const d = new Date(NOW)
  d.setHours(23, 50, 0, 0)
  assert.equal(classifyDue(mk(d.getTime()), NOW), 'today')
})
test('classifyDue: 更晚 / 无期限 / 已完成', () => {
  assert.equal(classifyDue(mk(NOW + 2 * DAY), NOW), 'later')
  assert.equal(classifyDue({ status: 'pending', dueAt: undefined }, NOW), 'none')
  assert.equal(classifyDue({ status: 'done', dueAt: NOW - MIN }, NOW), 'none')
})

// ---------- reminderFor ----------
test('reminderFor: 10 分钟内到期 → soon', () => {
  assert.equal(reminderFor(mk(NOW + 5 * MIN), NOW), 'soon')
})
test('reminderFor: 已逾期 7 天内 → overdue', () => {
  assert.equal(reminderFor(mk(NOW - 2 * HOUR), NOW), 'overdue')
})
test('reminderFor: 逾期超过 7 天不再提醒', () => {
  assert.equal(reminderFor(mk(NOW - OVERDUE_NOTIFY_WINDOW_MS - MIN), NOW), null)
})
test('reminderFor: 已提醒过的不重复', () => {
  assert.equal(reminderFor({ status: 'pending', dueAt: NOW - MIN, notifiedOverdue: true }, NOW), null)
  assert.equal(reminderFor({ status: 'pending', dueAt: NOW + MIN, notifiedSoon: true }, NOW), null)
})
test('reminderFor: 无期限 / 已完成不提醒', () => {
  assert.equal(reminderFor({ status: 'pending' }, NOW), null)
  assert.equal(reminderFor({ status: 'done', dueAt: NOW + MIN }, NOW), null)
})

// ---------- sortTodos / filterTodos / computeStats ----------
const todos = [
  { id: 'a', title: '逾期任务', status: 'pending', priority: 'low', tags: [], dueAt: NOW - HOUR, createdAt: 1 },
  { id: 'b', title: '今天到期', status: 'pending', priority: 'high', tags: [], dueAt: NOW + 2 * HOUR, createdAt: 2 },
  { id: 'c', title: '无期限', status: 'pending', priority: 'medium', tags: [], createdAt: 3 },
  { id: 'd', title: '已完成旧', status: 'done', priority: 'medium', tags: [], completedAt: NOW - DAY, createdAt: 4 },
  { id: 'e', title: '已完成新', status: 'done', priority: 'medium', tags: [], completedAt: NOW, createdAt: 5 },
]
test('sortTodos: 未完成在前按截止时间，无期限靠后；已完成按完成时间倒序', () => {
  const s = sortTodos(todos)
  assert.deepEqual(s.map((t) => t.id), ['a', 'b', 'c', 'e', 'd'])
})
test('filterTodos: 各视图', () => {
  assert.deepEqual(filterTodos(todos, 'active').map((t) => t.id), ['a', 'b', 'c'])
  assert.deepEqual(filterTodos(todos, 'done').map((t) => t.id), ['d', 'e'])
  assert.deepEqual(filterTodos(todos, 'today').map((t) => t.id), ['a', 'b'])
  assert.equal(filterTodos(todos, 'all').length, 5)
})
test('computeStats: pending/done/dueToday/overdue', () => {
  assert.deepEqual(computeStats(todos, NOW), { pending: 3, done: 2, dueToday: 2, overdue: 1 })
})

// ---------- normalizeTags / sanitizeTodos ----------
test('normalizeTags: 字符串与数组、去重截断', () => {
  assert.deepEqual(normalizeTags(' 工作, 生活；  学习 '), ['工作', '生活', '学习'])
  assert.deepEqual(normalizeTags(['a', 'b', '']), ['a', 'b'])
  assert.equal(normalizeTags('1,2,3,4,5,6,7,8,9,10,11').length, 10)
})
test('sanitizeTodos: 丢弃无标题、修正非法字段', () => {
  const s = sanitizeTodos([
    { id: 'x', title: '  合法  ', priority: 'urgent', tags: 't1,t2', dueAt: '2026-12-20', createdAt: 5, source: 'ai' },
    { title: '' },
    null,
    'junk',
  ], NOW)
  assert.equal(s.length, 1)
  assert.equal(s[0].title, '合法')
  assert.equal(s[0].priority, 'medium')
  assert.deepEqual(s[0].tags, ['t1', 't2'])
  assert.equal(s[0].source, 'ai')
  assert.equal(s[0].dueAt, new Date('2026-12-20').getTime())
})
test('sanitizeTodos: 非数组输入返回空数组', () => {
  assert.deepEqual(sanitizeTodos(null), [])
  assert.deepEqual(sanitizeTodos('nope'), [])
})

// ---------- makeId ----------
test('makeId: 唯一性', () => {
  const ids = new Set(Array.from({ length: 200 }, () => makeId()))
  assert.equal(ids.size, 200)
})

console.log(`\n${passed} passed`)
