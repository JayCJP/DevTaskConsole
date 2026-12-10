---
Status: ready-for-agent
Type: task
Blocked by: 01
---

# T02 认证改为 DB 密码 + 初始化权限边界

删除 token 文件，服务端 token 改为从配置表读取 password；新增初始化状态白名单与未初始化 503 拦截；兼容现有测试的 token 注入。

## Acceptance Criteria

- `apps/server/src/server.ts`：移除 `loadOrCreateToken` 调用，改为启动时从配置表同步读取 password 作为校验基准；保留 `ServerOptions.token` 注入能力（测试用），注入时以注入值为准。
- onRequest 认证钩子：白名单（`/api/auth/login`、`GET /api/v1/setup-status`、`POST /api/v1/setup`、`/api/v1/health`、`/api/v1/channels`）无需 token；其余 `/api/` 需 `x-devtask-token` 匹配有效密码。
- 未初始化时（配置表 initialized 非 1）：白名单外 API 返回 503「需先完成初始化」；已初始化但密码为空时同样按未初始化处理。
- `POST /api/auth/login` 校验请求 token 等于 DB 密码（或注入 token），返回 `{authenticated:true}`。
- 现有 `token-store.ts` 与 `control-panel-token` 文件可保留代码但不再被服务启动使用（避免破坏引用）；相关测试若依赖文件需调整。
- 后端单测覆盖：白名单放行、未初始化 503、已初始化登录成功/失败、测试注入 token 兼容。
- `pnpm --filter @devtask/server test` 与 `pnpm typecheck` 通过。

## Notes

- 这是自举死锁的关键（Q11/Q12）：没密码时仍能访问 setup-status/setup/login/health/channels。
- 初始化后再次调用 `/setup` 的密码校验在 T03 实现。
- 不要跳过 pre-commit 钩子。
