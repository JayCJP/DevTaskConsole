# 03: 小熊 Agent 会话 SQLite 持久化与管理接口

**What to build:** 开发者可以创建、查看列表、读取完整消息历史、重命名、切换模型和删除多个**小熊 Agent** 会话；会话与消息（包含发送时固化的**需求上下文卡**摘要、工具调用与审批记录）持久化在本地 SQLite 中，且服务端启动时自动把上次重启遗留的进行中会话标记为「已中断」，避免幽灵锁死。

**Blocked by:** None (can start immediately)

**Status:** resolved

- [x] 在 `devtask.db` 新增 `agent_sessions` 与 `agent_messages` 两张表（遵循 ADR-0001 与 ADR-0004：消息从属会话级联删除，卡片引用里的 `tapdStoryId` / `storyId` / `workspaceName` 仅以 JSON 逻辑关联，不建跨表物理外键）
- [x] 共享包导出会话、消息、工具调用与审批记录的 Zod Schema 及类型
- [x] 服务端启动时自动执行恢复扫描：将任何残留为 `streaming` 或 `awaiting_approval` 的会话与未完成消息标记为 `aborted`，释放挂起状态并保留可追溯记录
- [x] 暴露鉴权接口：`GET /api/v1/agent/sessions`（按更新时间倒序列表）、`POST /api/v1/agent/sessions`（新建会话，带默认模型）、`GET /api/v1/agent/sessions/:sessionId`（会话详情与有序消息历史）、`PATCH /api/v1/agent/sessions/:sessionId`（重命名或修改模型）、`DELETE /api/v1/agent/sessions/:sessionId`（删除会话及其消息）
- [x] 不存在的会话 ID 返回 `404`，非法入参返回 `400`；通过 `buildServer` + 临时 `node:sqlite` 集成测试覆盖全套 CRUD、级联删除与重启恢复扫描

## Comments

- Resolved on branch `integration/bear-agent` (verified via TDD suites, two-axis /code-review + fixes, and live @tencent-ai/agent-sdk smoke test).
