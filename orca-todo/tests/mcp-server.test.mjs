// MCP Server 工具调用测试：node tests/mcp-server.test.mjs
import assert from 'node:assert/strict'
import { createMcpHandler } from '../src/mcp-server.mjs'

let passed = 0
async function test(name, fn) {
  try {
    await fn()
    passed++
    console.log(`  ok - ${name}`)
  } catch (err) {
    console.error(`  FAIL - ${name}`)
    console.error(String(err?.message || err))
    process.exitCode = 1
  }
}

// ---------- mock 代理 ----------
function makeMockCaller(store) {
  let seq = 0
  return async (method, args = {}) => {
    if (method === 'addTodo') {
      const title = String(args.title || '').trim()
      if (!title) throw new Error('标题不能为空')
      const todo = {
        id: `mock-${++seq}`,
        title,
        notes: args.notes,
        priority: args.priority || 'medium',
        tags: Array.isArray(args.tags) ? args.tags : [],
        dueAt: args.dueAt,
        status: 'pending',
        source: 'ai',
      }
      store.push(todo)
      return { todo }
    }
    if (method === 'listTodos') {
      let list = store
      if (args.view === 'active') list = list.filter((t) => t.status === 'pending')
      if (args.tag) list = list.filter((t) => t.tags.includes(args.tag))
      return { total: list.length, todos: list }
    }
    if (method === 'completeTodo') {
      const t = store.find((x) => x.id === args.id)
      if (!t) throw new Error(`未找到 id 为 ${args.id} 的待办`)
      if (t.status === 'done') return { todo: t, alreadyDone: true }
      t.status = 'done'
      return { todo: t }
    }
    if (method === 'updateTodo') {
      const t = store.find((x) => x.id === args.id)
      if (!t) throw new Error(`未找到 id 为 ${args.id} 的待办`)
      Object.assign(t, args)
      return { todo: t }
    }
    if (method === 'deleteTodo') {
      const i = store.findIndex((x) => x.id === args.id)
      if (i < 0) throw new Error(`未找到 id 为 ${args.id} 的待办`)
      return { deleted: store.splice(i, 1)[0] }
    }
    throw new Error('METHOD_NOT_ALLOWED')
  }
}

async function main() {
  const store = []
  const handler = createMcpHandler(makeMockCaller(store))

  await test('todo_add: 正常添加', async () => {
    const r = await handler('todo_add', { title: '写周报', tags: ['工作'], dueAt: '2026-12-19T18:00' })
    assert.equal(r.isError, undefined)
    assert.match(r.content[0].text, /已添加待办：写周报/)
    assert.equal(store.length, 1)
    assert.equal(store[0].source, 'ai')
  })

  await test('todo_add: 空标题报错', async () => {
    const r = await handler('todo_add', { title: '   ' })
    assert.equal(r.isError, true)
    assert.match(r.content[0].text, /title 不能为空/)
  })

  await test('todo_list: 全部与按标签筛选', async () => {
    await handler('todo_add', { title: '买菜', tags: ['生活'] })
    let r = await handler('todo_list', { view: 'active' })
    assert.match(r.content[0].text, /共 2 条/)
    assert.match(r.content[0].text, /\[ \] mock-1 · 写周报/)
    r = await handler('todo_list', { tag: '生活' })
    assert.match(r.content[0].text, /买菜/)
    assert.doesNotMatch(r.content[0].text, /写周报/)
  })

  await test('todo_list: 空清单文案', async () => {
    const r = await handler('todo_list', { tag: '不存在' })
    assert.match(r.content[0].text, /清单为空/)
  })

  await test('todo_complete: 完成 / 重复完成 / 未找到', async () => {
    let r = await handler('todo_complete', { id: 'mock-1' })
    assert.match(r.content[0].text, /已完成：写周报/)
    r = await handler('todo_complete', { id: 'mock-1' })
    assert.match(r.content[0].text, /此前已完成/)
    r = await handler('todo_complete', { id: 'nope' })
    assert.equal(r.isError, true)
    assert.match(r.content[0].text, /未找到/)
  })

  await test('todo_update: 修改字段', async () => {
    const r = await handler('todo_update', { id: 'mock-2', title: '买菜并做饭', priority: 'high' })
    assert.match(r.content[0].text, /已更新：买菜并做饭/)
    assert.equal(store[1].priority, 'high')
  })

  await test('todo_delete: 删除', async () => {
    const r = await handler('todo_delete', { id: 'mock-2' })
    assert.match(r.content[0].text, /已删除：买菜并做饭/)
    assert.equal(store.length, 1)
  })

  await test('未知工具报错', async () => {
    const r = await handler('todo_nope', {})
    assert.equal(r.isError, true)
    assert.match(r.content[0].text, /Unknown tool/)
  })

  await test('代理抛错 → isError', async () => {
    const badHandler = createMcpHandler(async () => { throw new Error('待办插件未运行') })
    const r = await badHandler('todo_list', {})
    assert.equal(r.isError, true)
    assert.match(r.content[0].text, /待办插件未运行/)
  })

  console.log(`\n${passed} passed`)
}

main()
