# 待办清单 Todo（Orca 插件）

本地待办事项面板：快速记录与勾选、到期桌面提醒、状态栏未完成角标，并内置 `orca-todo` MCP Server，让 Orca 里的 AI 助手直接帮你记待办。

## 功能

- **待办管理**：添加（Enter 直发）、勾选完成/恢复、编辑（标题/备注/优先级/截止时间/标签）、删除、清除已完成
- **四个视图**：今天（逾期 + 10 分钟内到期 + 今天晚些时候）/ 未完成 / 已完成 / 全部
- **到期提醒**：worker 每 30 秒扫描，截止前 10 分钟弹「即将到期」通知，逾期弹「已逾期」通知；每类每条只提醒一次，修改截止时间或恢复未完成会重置提醒标记（可开关 🔔）
- **状态栏角标**：实时显示未完成数，有逾期时变色提示，点击直达面板（`Ctrl/Cmd+Alt+T`）
- **本地持久化**：数据存 Orca 插件私有存储（`storage:own`），重启不丢；上限 2000 条
- **AI 记事（MCP）**：内置 5 个 MCP 工具，AI 添加的待办带 `AI` 标记可回溯

## MCP 工具（AI 助手可调用）

| 工具 | 说明 |
| --- | --- |
| `todo_add` | 添加待办（标题必填，可选备注/优先级/标签/截止时间） |
| `todo_list` | 查询清单（按视图 active/today/done/all、标签筛选） |
| `todo_complete` | 勾选完成 |
| `todo_update` | 修改任意字段 |
| `todo_delete` | 删除 |

在 Orca 聊天里直接说「帮我记一下明天三点开会」即可触发。

## 使用

1. `orca plugin dev load . --approve <fingerprint>`（或打包安装）
2. `Ctrl/Cmd+Alt+T` 或命令面板打开「待办清单面板」
3. 输入框记事，Enter 添加；「⚙ 详情」展开优先级/截止时间/标签

## 开发

```
node tests/logic.test.mjs        # 纯逻辑测试（22 项）
node tests/mcp-server.test.mjs   # MCP 工具调用测试（9 项）
npx tsc --noEmit -p tsconfig.json
orca plugin check .              # 官方校验
```

结构：

```
orca-plugin.json   # manifest：面板/命令/快捷键/状态栏/MCP
src/worker.ts      # 状态、RPC、提醒循环、MCP 回环代理
src/panel.html     # 侧栏 UI
src/protocol.ts    # 共享类型
src/logic.mjs      # 纯逻辑（排序/筛选/提醒判定）
src/mcp-server.mjs # stdio MCP server（经 127.0.0.1 令牌代理调 worker）
```
