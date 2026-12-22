# Ticket 01 实测记录：普通主会话 ACP 长对话断线行为

时间：2026-12-22 · 环境：web :5432 → server :7788 → 运行中实例 `indicator1v1`（:60208）· 已登录浏览器
工具：ego-browser v2.3.1 + 服务端只读 API（带 token）。仅记录事件、归属、时序与结论，不含正文全文与凭据。

## 实测方法

1. 在运行中实例打开「新对话」，注入 fetch 拦截器记录 `/acp` 请求（不改业务逻辑）。
2. 发送一条只读消息（不修改文件），观察前端发出的 ACP 请求序列。
3. 在流输出期间**关闭浏览器页面**，模拟用户离开。
4. 稍后用服务端只读 API 查询会话列表、活会话、回放，判断会话是否继续执行、输出是否落库。

## 关键事实

**F1 — 发送路径**：前端先发 `session/new`（id=3，携带 cwd），再发 `session/prompt`（id=4，携带 sessionId + prompt）。两者都是 `POST /api/v1/stories/:storyId/acp`，SSE 响应。会话 id `01a29cb9-5695-7fd6-87f5-cee30785207f`。

**F2 — 浏览器断开后会话继续执行**：关闭页面前 prompt 于 t=1797925722645 发出；页面关闭后，会话 `updatedAt=1797925781263`（约 58 秒后仍在更新），`messageCount=4`。会话名自动生成「简要总结 README.md 的作用」。证明**浏览器断开不会中止上游 Session 执行**，输出继续产生。

**F3 — 输出完整落库**：回放共 7 个事件，类型分布 `session_info_update×3`、`user_message_chunk×1`、`tool_call×1`、`tool_call_update×1`、`agent_message_chunk×1`。最终 `agent_message_chunk` 含完整总结正文。证明**浏览器断开期间产生的正文与工具结果被写入回放缓存**，重新打开可见。

**F4 — 轮次终态**：查询时 `status=pending`、`writerOccupied=false`，说明轮次已结束、writer 已释放。回放末尾有 `session_info_update`（stage/idle 类）。

**F5 — 前端渲染稳定性问题**：长时间高频 SSE 输出期间，浏览器页面 renderer 两次挂起（`page.evaluate` 15s 超时、页面无响应）。这是本次观察中出现的真实卡顿，佐证 spec 中「高频更新导致重渲染/主线程压力」的问题，需由帧合并/服务端归并缓解。

**F6 — 通知流观察**：fetch 拦截器只记录到 POST `/acp`（session/new、session/prompt）；GET `/acp` 通知订阅在拦截器注入前已建立，本轮未捕获其建立与断开时序。上游 GET 是否持续广播正文未取得直接证据，需后续专项验证（不阻塞当前结论）。

## 对后续工单的结论

**上游原生提供（可依赖）**：

- 浏览器断开后 Session 继续执行（F2）。
- 输出与工具结果写入回放，重新打开可完整恢复（F3）。
- `session/new` / `session/prompt` 标准 JSON-RPC over SSE（F1）。

**控制台必须自行保障（不能依赖上游）**：

- 前端高频流渲染的稳定性（F5）——由 Node 归并、帧合并、慢订阅者隔离解决。
- 浏览器断开后的无缝续看：当前靠用户重新打开 + 回放，缺少「停留原视图自动补齐」体验，正是工单 03/07/08 要解决的。
- POST 与 GET 双推去重、执行阶段细分、精确取消、审批恢复——上游未在本轮证明，按 spec 由 Node 层实现。

**待专项验证（非阻塞）**：GET `/acp` 是否持续广播正文、是否支持按事件位置续传（`Last-Event-ID`）。当前方案不依赖这两点。

## 附注

本轮发送的只读消息在独立会话 `indicator1v1` 中执行，未修改任何工作区代码。浏览器 task space `acp-live-probe-20261222` 已按规范收尾。
