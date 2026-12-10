# 初始化配置页：首次启动引导 + 全局配置表

来源：2026-12-10 的 `/grill-with-doc` 访谈 + 微信逐轮确认（Q1–Q18 全部收敛；Q1/Q6/Q13/Q17 为用户明确选择，其余按推荐）。

## Problem Statement

DevTask Console 现有配置分散且不自举：

1. 登录凭据是服务启动时随机生成、写进 `control-panel-token` 文件的 64 位令牌，用户不能自设密码；
2. 关键运行参数（mcp.json 路径、TAPD 项目 id、工作区根目录、Story 进程托管方式）仍是环境变量/硬编码常量，只能改文件后重启；
3. 仅有的 3 个可编辑配置（devtaskSourceRoot / tapdOwner / cacheDirectory）存在 `console-settings.json`，既不是"配置表"，也不含密码，且与环境变量优先级不清；
4. 首次启动直接进入业务页，没有引导用户一次性填完必要信息，也没有"是否已配置"的判定，导致环境经常处于半配置状态。

目标：新增一个**首次启动初始化页**，把全部必要配置写进一张 **SQLite 配置表**，全局读取；已配置则跳过，设置页可重新进入修改；部分启动期字段重启生效。

## User Stories

- 作为用户，第一次打开控制台时被引导到初始化页，一次填完密码、MCP 路径、TAPD 项目 id、工作区路径、处理人等信息，点完成后直接进入主界面。
- 作为用户，以后再打开控制台时若已初始化，不经过初始化页；若未初始化，直接重定向到初始化页。
- 作为用户，我可以在设置页点"重新初始化"回到初始化页修改配置，改完保存回设置页。
- 作为用户，我可以自设登录密码，忘记时有脚本可重置而不必删库。
- 作为开发者，配置集中在 SQLite 表，读取端统一从配置表取值，环境变量仅作首次预填默认值。
- 作为开发者，未初始化/已初始化两种状态下的接口权限边界清晰，不出现"没密码却读不到密码"的自举死锁。

## Implementation Decisions

1. **配置表**：在 SQLite（devtask.db）新建 `app_settings(key TEXT PRIMARY KEY, value TEXT NOT NULL)`，全局单例读取；`console-settings.json` 废弃。Q17=B 明确忽略旧 json、不迁移，全部重填。
2. **密码存储**：用户自设密码**明文**存配置表（Q13 用户明确选择，覆盖推荐）。删除 token 文件与 `loadOrCreateToken` 逻辑；服务端 token 校验改为比对 DB 中的 password。
3. **自举死锁**：白名单放行 `/api/auth/login`、`GET /api/v1/setup-status`、`POST /api/v1/setup`、`/api/v1/health`、`/api/v1/channels`（Q11/Q12）。未初始化时白名单外 API 返回 503「需先完成初始化」；初始化后再次调用 `/setup` 需校验当前密码。
4. **初始化完成判定**：配置表 `initialized=1`。前端在 App 挂载时拉 `GET /api/v1/setup-status`，未初始化则重定向 `/setup`（Q2）。
5. **配置表优先于环境变量**（Q4）：读取端统一先从配置表取，空则回退环境变量/默认值，环境变量退化为首次预填默认值。
6. **初始化页字段**（Q14）：登录密码 / mcp.json 路径 / TAPD 项目 id(number, Q15) / 工作区根目录 / Git workfile 候选根目录 / TAPD 处理人 / 缓存目录(选填) / 进程托管方式(app-hc|herdr|spawn，默认 app-hc)。
7. **连通性测试**（Q8）：底部「测试全部连通性」按钮，复用 `/api/v1/channels` 展示所有通道结果；必填非空即可完成，连通性失败也允许保存并标黄提示（Q9）。
8. **设置页回退**（Q7）：ToolsView 增加「重新初始化」入口跳转 `/setup?from=settings`，改完保存回设置页；密码修改入口也需校验当前密码。
9. **重置密码**（Q6/Q16）：`scripts/reset-password.mjs` 清配置表 password 与 initialized 字段，下次启动进初始化页；不删库、不丢 stories/workspaces。
10. **重启生效**（Q3/Q18）：mcpConfigPath / workspacesRoot / storyLauncher / cacheDirectory 为启动期读取，改动后页面顶部持续横幅提示「以下配置需重启服务后生效」，直到重启；devtaskSourceRoot / tapdOwner / tapdWorkspaceId 请求期读取，保存即时生效。

## Out of Scope

- 不迁移旧 `console-settings.json`（Q17=B）。
- 不实现密码哈希/加密（Q13 用户明确要明文）。
- 不重做现有 6 通道探测与 8 小时缓存（复用 `/api/v1/channels`）。
- 不修改 HarnessFlow / 业务数据表的既有逻辑。
- 不做配置热重载（Q3=A 统一提示重启）。

## Testing Decisions

- 后端单测：`app_settings` 读写、setup-status 判定、白名单/503 边界、初始化后重复 setup 需密码、登录校验、重置脚本。
- 前端单测：setup 路由守卫、初始化表单校验、设置页回退。
- 保留现有测试的 token 注入能力（大量测试用 `ServerOptions.token` 注入），避免全量测试崩塌；DB 有密码时优先用 DB 密码，测试注入 token 时以注入值为准（兼容开关）。
- 全量 `pnpm test`、`pnpm typecheck`、`pnpm lint` 必须通过。
- 用 ego-browser 实测：清空数据后首次进入是否跳转 /setup、填完保存是否进主界面、刷新是否不再进 /setup、设置页重新初始化回退、重启提示横幅、密码登录与重置脚本。

## Further Notes

- Tickets 是任务图：`T01`(配置表+schema) → `T02`(认证改造+白名单) → `T03`(后端 setup/status 接口)；`T01`+`T03` → `T04`(前端 setup 页+路由守卫+设置页回退+重启提示)；`T02`+`T04` → `T05`(重置脚本+测试适配+浏览器验收)。
- 当前 HEAD `8826ac1`（integration/snapshot-split），工作区干净。先提交本 spec+tickets 作为基线，再开 integration 分支与 worktree。
- 关键事实：`apps/server/src/server.ts:408-432` 为 onRequest 认证钩子与 login 路由；`server.ts:473` 调 `loadOrCreateToken()`；`apps/server/src/settings/settings-store.ts` 为现有 json 配置存储（将废弃）；`packages/shared/src/index.ts:352-356` 为 `consoleSettingsSchema`；`apps/web/src/router/index.ts` 为路由；`apps/web/src/App.vue:89-123` 为登录与会话恢复。
