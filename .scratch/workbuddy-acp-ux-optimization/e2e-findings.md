# Ticket 14 端到端验证记录（真实浏览器 + 真实运行实例）

时间：2026-12-22 · 环境：本分支代码（`ticket/14-e2e`，含 02–13 + 本票修复）通过独立验证服务（`buildServer`，临时数据目录，端口 7799）对接**真实运行中实例 `indicator1v1`（:60208）**；web 使用本分支 worktree 的 vite dev（:5433）经本地验证代理（:7798）访问；上游流量经记录型 TCP 代理（7790 → 60208）仅记录请求元数据与 SSE 事件类型/长度（**不记录正文与凭据**）。浏览器：ego-browser（页面脚本仅记录 fetch 元数据：kind、method、url、rpc、sendId、状态码、游标）。

仅记录事件类型、归属、时序与结论。

## 1. 新对话发送与托管路径（通过）

- 打开运行中 Story → 新建会话 → `POST /api/v1/stories/indicator1v1/sessions/:id/prompt`（`202`，带 `sendId`）；页面级 `GET /api/v1/events` 建立（200）。
- 上游只收到 1 次 `initialize`（由 Node 连接所有者发出，`Accept: application/json, text/event-stream`）与 1 次 `session/new`、1 次 `session/prompt`；浏览器不再发旧 `/acp` POST `initialize`、不再开旧 `GET /api/v1/stories/:id/acp` 通知流。
- 流式渲染：阶段 `preparing → model_requesting → tool_executing(Read) → model_requesting → model_streaming → idle`，出现工具卡片与正文，最终 `completed`（`stopReason=end_turn`）。事件均归属 `sessionId` + `turnId` + 递增 `sequence`。
- 实测 POST 响应流推送了本轮所有 `agent_message_chunk`（~192 片）与 `tool_call/tool_call_update`；同轮 `GET /acp` 连接 0 条 `session/update`（与 ticket 01 F6 一致）。

## 2. 刷新/重开（通过，且无重复发送）

- 流式期间刷新页面：Node 继续消费原轮次（状态从 `running` → `completed`），上游 `session/prompt` 请求数始终为 1（无重复发送）。
- 刷新后侧栏会话列表出现「执行中」标记；重新点击该会话看到 1 条用户消息 + 工具记录 + 完整回复（无重复用户气泡）。

## 3. 停止生成（通过；修复 Accept 后）

- 首次实测发现 `session/cancel` 上游回 406（`Accept` 只带 `application/json`）→ 已修复（turn manager 的 cancel/settings/resolveInterruption 均带两者）。
- 修复后点击「停止生成」：本地立即中断（按钮消失、正文/工具保留），横幅「已中断 · 等待远端确认」；浏览器重复点击不重复发取消；服务端 `/cancel` 重复提交返回 `duplicate: true`，上游 `session/cancel` 仅 1 次；随后上游返回终态 `cancelled`（`stopReason=cancelled`）。
- 取消后实例 `sessions/live` 的 `writerOccupied=true` 持续一段时间（上游边界）；同一会话后续 prompt 因上游取消收尾进入快速 `cancelled` 一次，随后恢复。

## 4. 历史会话打开（通过）

- 打开 262 条历史会话：先展示 `GET /replay`（78ms 内渲染 57 条气泡），`/cost` 异步回填 `48.64 积分 · 5.2M tokens · 68 次调用`，`/status` 同步查询；随后 `session/resume` 200 并回填模型/模式/配置；无空白/闪烁/重复。
- 未跟踪会话走 `session/resume`；已跟踪活动轮次直接复用 Node 状态（不再 resume/load）。

## 5. 切换会话/菜单（基本通过；见发现 3）

- A 会话生成中切到 B：B 正常显示历史（57 气泡），`停止生成` 按钮只在正在生成的会话可见；侧栏保留 A 的「执行中」标记。
- 切到「需求」菜单再返回：侧栏仍显示 A 的后台标记与后台进度栏。
- **异常观察**：切到 B 触发 B 的 `session/resume`（与 A 的 POST 共享同一 ACP 连接）后，A 的 POST 流提前 EOF（`stopReason=eof`），A 进入「结果待确认」（不谎报成功、不重发）；对照 API 复现：并发 `session/resume` 与 `session/prompt` 时 prompt 流未继续收到正文（或长时间停在 preparing）。归因为上游同连接并发请求行为，列为待跟进（§8.5-1）。

## 6. 权限审批（通过）

- 在 `default` 权限模式下发送需运行的命令提示词，自然出现 `interruption_request`：页面显示审批卡片「需要确认 / 允许 / 总是允许 / 拒绝」+ 横幅「等待权限确认」+ 会话标记「待审批」。
- 切到其他会话再返回：审批卡片与待处理状态仍保留可处理（`/status` 恢复，不自动提交）。
- 两个浏览器窗口同时打开同一审批并几乎同时点「拒绝」：上游 `_codebuddy.ai/resolveInterruption` 仅 1 次；两窗口均变为「已处理：拒绝」。
- 拒绝后上游在该轮内未观察到继续输出或明确终态（状态保持 `waiting_permission`，直到取消）——上游语义边界，实现不猜测成功。

## 7. 回归

- 历史会话工具栏：模型下拉（`DeepSeek-V4.1-Flash`）、权限模式（`Always Ask`）、`Deep Thinking`、`Sandbox` 下拉与 `Multitask` 布尔开关正常渲染；切换 `Multitask` 开关发出 2 次 `session/set_config_option`（开/关，`Accept` 两者），无报错。
- `@` 文件引用菜单在输入 `@READ` 后弹出候选（如 `plugins/README.md`）。
- `/` 斜杠命令：打开历史会话后（`session/resume` 下发 `available_commands_update`）菜单正常（`/background`、`/bg`、`/branch`、`/btw` …）；**新建会话后 `/` 菜单为空**（见发现 4）。
- 附件按钮、模板按钮等入口存在且页面无错误。

## 8. 发现的问题与处理

| #   | 问题                                                                                                                                                                                        | 处理                                                                                                                                                    |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | 真实实例 `POST /api/v1/acp` 要求 `Accept` 同时含 `application/json` 与 `text/event-stream`；原 `api.request` 默认仅 `application/json`，导致连接所有者 `initialize` 406（托管连接无法建立） | **本票已修**：`CodeBuddyRequestOptions.accept`；连接所有者 initialize 与 turn manager 的 cancel / settings / resolveInterruption 均带两者；新增回归测试 |
| 2   | 托管后前端仍对 Node 已初始化的连接再次 `initialize`（400 already initialized）                                                                                                              | **本票已修**：`/acp/connect` 返回 `managed: true`；前端托管连接跳过 initialize                                                                          |
| 3   | 托管后前端仍开旧 `GET /api/v1/stories/:id/acp` 通知流；真实实例只允许一个 ACP 客户端连接，返回 409 → 判连接失效并重建（DELETE + connect），导致在途 POST 提前 EOF                           | **本票已修**：前端托管连接不再启动旧通知流（回归测试覆盖）                                                                                              |
| 4   | 新建会话后 `/` 斜杠菜单为空（`session/new` 的 `available_commands_update` 未同步到页面设置区）                                                                                              | 已记录（§8.5-4），未在本票修改                                                                                                                          |
| 5   | 生成中打开另一会话触发 `session/resume`（同连接）→ 在途 POST 提前 EOF / 停在 preparing                                                                                                      | 已记录（§8.5-1），未在本票修改；表现满足「不谎报成功、不重发」                                                                                          |
| 6   | 拒绝审批后上游不再推进该轮（停留 waiting）                                                                                                                                                  | 上游边界，已记录                                                                                                                                        |
| 7   | 刷新后不自动恢复当前选中的会话（侧栏有后台标记）                                                                                                                                            | 既有行为，已记录                                                                                                                                        |

## 9. 未实测项

- 仅浏览器断网（CDP `Network.emulateNetworkConditions{offline:true}`，真实浏览器 + 真实运行实例 `indicator1v1`，测试专用 `buildServer` 独立端口，对接运行中实例）：已做真实实验（2026-12-23）。托管发送长任务（`tool_executing` 期间）后仅对浏览器注入离线并保持约 45 秒，期间页面对 `/api` 的 fetch 失败、`navigator.onLine=false`；恢复在线后 `navigator.onLine=true`，页面无需刷新自动续传，服务端轮次状态保持 `running`（`tool_executing`）且继续推进，页面在恢复后显示了离线期间产出的工具记录与已用时间（`29 秒`）；随后点击「停止生成」，本地立即显示「已中断 · 等待远端确认」、按钮消失不重复发送，服务端 `session/cancel` 到达后状态收敛为 `cancelled`。上游 GET 断开、上游 POST 断开的单独网络故障注入仍未在真实实例上人为断网（本次以服务端可控测试 `server.dual-stream.test.ts` / `server.resource-governance.test.ts` 等模拟代替）；浏览器页面级 SSE 的游标续传边界由前端单测（`useStoryAgentSession.test.ts`）覆盖。
- 停止生成后远端未确认（失败）分支的真实触发（需让上游 cancel 失败）未在真实实例上构造，由自动化测试覆盖。
- 其余历史上游侧异常场景由自动化测试覆盖。
