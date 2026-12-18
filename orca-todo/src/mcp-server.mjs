#!/usr/bin/env node
// 待办清单 MCP Server：让 Orca 里的 AI 助手直接记录/查询/完成待办。
// 通过带随机会话令牌的本机 127.0.0.1 回环代理调用 worker（模式同 weixin-bot），令牌不落地明文。

import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createInterface } from 'node:readline'

const SERVER_INFO = { name: 'orca-todo', version: '0.1.0' }
const PROTOCOL_VERSION = '2024-11-05'
const DEFAULT_PROXY_INFO_PATH = join(homedir(), '.config', 'orca-todo', 'mcp-proxy.json')

export const TOOLS = [
  {
    name: 'todo_add',
    description: '添加一条待办事项到用户的待办清单（Orca 待办插件）。用户说"帮我记一下…"时调用。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '待办标题（必填，简洁明了）' },
        notes: { type: 'string', description: '可选：补充说明' },
        priority: { type: 'string', enum: ['high', 'medium', 'low'], description: '可选：优先级，默认 medium' },
        tags: { type: 'array', items: { type: 'string' }, description: '可选：标签数组，如 ["工作"]' },
        dueAt: { type: 'string', description: '可选：截止时间，ISO 字符串（如 2026-12-19T15:00）或毫秒时间戳' },
      },
      required: ['title'],
      additionalProperties: false,
    },
  },
  {
    name: 'todo_list',
    description: '查询用户的待办清单（Orca 待办插件），可按视图/状态/标签筛选。',
    inputSchema: {
      type: 'object',
      properties: {
        view: { type: 'string', enum: ['active', 'today', 'done', 'all'], description: '可选：视图，默认 active（未完成）' },
        tag: { type: 'string', description: '可选：按标签筛选' },
        limit: { type: 'number', description: '可选：最多返回多少条，默认 50' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'todo_complete',
    description: '把某条待办标记为已完成（Orca 待办插件）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '待办 id（从 todo_list 结果中获得）' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'todo_update',
    description: '修改某条待办的标题、备注、优先级、标签或截止时间（Orca 待办插件）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '待办 id' },
        title: { type: 'string', description: '可选：新标题' },
        notes: { type: 'string', description: '可选：新备注' },
        priority: { type: 'string', enum: ['high', 'medium', 'low'], description: '可选：新优先级' },
        tags: { type: 'array', items: { type: 'string' }, description: '可选：新标签数组' },
        dueAt: { type: 'string', description: '可选：新截止时间（ISO 字符串或毫秒时间戳），传空字符串清除' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'todo_delete',
    description: '删除某条待办（Orca 待办插件）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '待办 id' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
]

export async function defaultProxyCaller(method, args = {}, proxyInfoPath = DEFAULT_PROXY_INFO_PATH) {
  if (!existsSync(proxyInfoPath)) {
    throw new Error('待办插件未运行：请在 Orca 中打开「待办清单」面板')
  }
  const info = JSON.parse(await readFile(proxyInfoPath, 'utf8'))
  if (!info || typeof info.port !== 'number' || !info.token) {
    throw new Error('待办插件本地代理信息无效，请在 Orca 中重新打开面板')
  }
  const res = await fetch(`http://127.0.0.1:${info.port}/rpc`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${info.token}`,
    },
    body: JSON.stringify({ method, args }),
    signal: AbortSignal.timeout(30000),
  })
  const data = await res.json().catch(() => null)
  if (!res.ok || !data?.ok) {
    throw new Error(data?.error || `待办插件代理调用失败 (HTTP ${res.status})`)
  }
  return data.result
}

export function createMcpHandler(proxyCall = defaultProxyCaller) {
  return async function handleToolCall(name, args = {}) {
    try {
      if (name === 'todo_add') {
        if (!String(args.title || '').trim()) {
          return { content: [{ type: 'text', text: 'title 不能为空' }], isError: true }
        }
        const result = await proxyCall('addTodo', args)
        return { content: [{ type: 'text', text: `已添加待办：${result?.todo?.title}\nid: ${result?.todo?.id}` }] }
      }
      if (name === 'todo_list') {
        const result = await proxyCall('listTodos', args)
        const todos = result?.todos || []
        if (!todos.length) {
          return { content: [{ type: 'text', text: '清单为空（当前筛选条件下没有待办）' }] }
        }
        const lines = todos.map((t) => {
          const due = t.dueAt ? ` | 截止 ${new Date(t.dueAt).toLocaleString()}` : ''
          const pr = t.priority !== 'medium' ? ` | ${t.priority === 'high' ? '高' : '低'}优先级` : ''
          const tg = t.tags?.length ? ` | #${t.tags.join(' #')}` : ''
          const mark = t.status === 'done' ? '[x]' : '[ ]'
          return `${mark} ${t.id} · ${t.title}${due}${pr}${tg}`
        })
        return { content: [{ type: 'text', text: `共 ${result.total} 条：\n${lines.join('\n')}` }] }
      }
      if (name === 'todo_complete') {
        const result = await proxyCall('completeTodo', { id: args.id })
        if (result?.alreadyDone) {
          return { content: [{ type: 'text', text: `该待办此前已完成：${result?.todo?.title}` }] }
        }
        return { content: [{ type: 'text', text: `已完成：${result?.todo?.title}` }] }
      }
      if (name === 'todo_update') {
        const result = await proxyCall('updateTodo', args)
        return { content: [{ type: 'text', text: `已更新：${result?.todo?.title}\nid: ${result?.todo?.id}` }] }
      }
      if (name === 'todo_delete') {
        const result = await proxyCall('deleteTodo', { id: args.id })
        return { content: [{ type: 'text', text: `已删除：${result?.deleted?.title}` }] }
      }
      return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true }
    } catch (err) {
      return { content: [{ type: 'text', text: String(err?.message || err || '执行失败') }], isError: true }
    }
  }
}

export function startStdioServer(proxyCall = defaultProxyCaller) {
  const handleToolCall = createMcpHandler(proxyCall)

  function send(msg) {
    process.stdout.write(JSON.stringify(msg) + '\n')
  }

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('line', async (line) => {
      const trimmed = line.trim()
      if (!trimmed) return
      let req
      try { req = JSON.parse(trimmed) } catch { return }
      const id = req.id
      const method = req.method
      if (method === 'notifications/initialized' || id === undefined) return

      try {
        if (method === 'initialize') {
          send({
            jsonrpc: '2.0',
            id,
            result: { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: SERVER_INFO },
          })
          return
        }
        if (method === 'tools/list') {
          send({ jsonrpc: '2.0', id, result: { tools: TOOLS } })
          return
        }
        if (method === 'tools/call') {
          const res = await handleToolCall(req.params?.name, req.params?.arguments || {})
          send({ jsonrpc: '2.0', id, result: res })
          return
        }
        send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
      } catch (err) {
        send({ jsonrpc: '2.0', id, error: { code: -32603, message: String(err?.message || err) } })
      }
    })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startStdioServer()
}
