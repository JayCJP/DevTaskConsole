# 02: 需求上下文卡实时聚合接口与共享契约

**What to build:** 开发者与小熊 Agent 可以通过统一的只读实时接口获取全部可引用的**需求上下文卡**列表（以及供服务端发送消息时按 ID 批量拉取最新实时快照的能力）。每张卡片完整呈现 5 个维度（**TAPD 需求源数据**、**工作区**本地路径与项目分支、本地**需求**阶段与 Harness 状态、**实例**状态/端口/活跃 Job 数、**定时巡检**条数与启停状态），覆盖全部 4 种绑定形态，并保证**父需求**与**子需求**可独立引用。

**Blocked by:** None (can start immediately)

**Status:** resolved

- [x] 共享包定义并导出 `StoryContextCard`、`CardBindingKind`（`full_story | tapd_unbound | workspace_only | bound_no_story`）与卡片列表响应的 Zod Schema 及类型（遵循 `.scratch/bear-agent/spec.md` 中经原型定稿的 5 维结构）
- [x] 后端实时聚合服务按每次请求实时组装数据（遵循 ADR-0006 不设派生缓存），合并 `tapd_source`、`workspaces`、`stories`、`story_services`、定时巡检与本地 Harness 状态，为每张卡片生成稳定的逻辑 `cardId`（`tapd:<tapdStoryId>` / `story:<storyId>` / `ws:<workspaceName>`）与 `snapshotAt`
- [x] 正确覆盖 4 种形态：未建工作区的 **TAPD 需求源数据**（`tapd_unbound`）、已绑定但无 `story-info.json` 的工作区（`bound_no_story`）、未绑定 TAPD 的纯本地工作区（`workspace_only`）、完整**需求**（`full_story`）；缺失维度以明确空态呈现
- [x] **父需求**与**子需求**均作为独立卡片输出，且**父需求**卡片附带其**子需求**摘要（`childrenSummary`），**子需求**卡片标明 `parentTapdStoryId`；工作区字段包含绝对本地路径 `localPath`、项目及分支列表与缺失项目列表
- [x] 暴露鉴权接口 `GET /api/v1/agent/cards`（及供服务端内部按 `cardIds` 批量实时拉取快照的函数），并通过 `buildServer` + 临时 `node:sqlite` 集成测试覆盖全部 4 种形态与父子结构

## Comments

- Resolved on branch `integration/bear-agent` (verified via TDD suites, two-axis /code-review + fixes, and live @tencent-ai/agent-sdk smoke test).
