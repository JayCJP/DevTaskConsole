# 01: 小熊 Agent 配置存储、API Key 脱敏与 agent 通道健康状态

**What to build:** 开发者可以在「连接与配置」（`/tools`）页面配置小熊 Agent 所需的 `CODEBUDDY_API_KEY`、网络环境标识（默认国内版 `'internal'`，可清空切换海外版）、默认模型与最大轮数（缺省回退服务端环境变量），且已保存的 API Key 永不以明文回传前端；同时 `/api/v1/channels` 新增第 7 个 `agent` 通道，让顶栏连接状态与配置页都能实时反映小熊 Agent 是否已就绪及当前生效模型。

**Blocked by:** None (can start immediately)

**Status:** resolved

- [x] `app_settings` 支持存储与读取 `agentApiKey`、`agentInternetEnv`（默认 `'internal'`）、`agentModel`、`agentMaxTurns`；未配置时服务端解析自动回退读取环境变量 `CODEBUDDY_API_KEY` 与 `CODEBUDDY_INTERNET_ENVIRONMENT`
- [x] 配置读取接口永不返回 `agentApiKey` 明文，仅返回 `hasAgentApiKey` 与脱敏摘要（如前/后缀掩码或来源标记）；保存空值以外的新 Key 可覆盖更新，支持显式清除已存 Key
- [x] `GET /api/v1/channels` 返回包含第 7 通道 `agent` 的通道集合，标明是否已配置可用 Key、来源及当前生效模型；通道探测兼容既有 6 通道测试约定并同步更新相关契约
- [x] 前端 `/tools` 页面提供「小熊 Agent」配置区（API Key 密码框、网络环境、默认模型、最大轮数、脱敏状态提示与保存反馈），且 `useChannelStatus` 与顶栏通道提示正确识别第 7 通道 `agent`
- [x] 通过 `buildServer` + 临时 `node:sqlite` 集成测试与前端 Vitest composable 测试覆盖上述全部外部行为，且 `pnpm typecheck` 与测试套件全绿

## Comments

- Resolved on branch `integration/bear-agent` (verified via TDD suites, two-axis /code-review + fixes, and live @tencent-ai/agent-sdk smoke test).
