---
Status: ready-for-agent
Type: task
Blocked by: 01, 03
---

# T04 初始化页 UI、路由守卫与设置页回退

新增 `/setup` 页面，App 挂载时按 setup-status 守卫；ToolsView 增加重新初始化入口与重启提示横幅；前端配置 hook 切到新接口。

## Acceptance Criteria

- 新增 `apps/web/src/views/SetupView.vue`：8 字段表单（密码/mcp.json 路径/TAPD 项目 id/工作区根目录/Git workfile 候选根目录/TAPD 处理人/缓存目录选填/进程托管方式默认 app-hc），底部「测试全部连通性」按钮复用 `/api/v1/channels` 展示结果，完成后 POST /api/v1/setup 并跳转主界面（`?from=settings` 时回设置页）。
- `apps/web/src/router/index.ts` 新增 `/setup` 路由（`ConsoleShell` 之外独立布局）。
- `apps/web/src/App.vue`：挂载时先拉 `GET /api/v1/setup-status`，未初始化则 `router.replace('/setup')`；登录流程在新体系下调整（已初始化用密码登录）。
- `apps/web/src/views/ToolsView.vue`：增加「重新初始化」按钮跳 `/setup?from=settings`；改密码入口（校验当前密码）；当启动期字段被修改且未重启时，页面顶部显示持续横幅「以下配置需重启服务后生效：xxx」。
- `apps/web/src/composables/useConsoleSettings.ts`（或新 hook）切换到 `/api/v1/setup-config` 与 `/api/v1/change-password`，不再读 `/api/v1/settings`。
- 前端单测覆盖：路由守卫、表单校验、设置页回退；`pnpm --filter @devtask/web test`、`pnpm typecheck`、`pnpm lint` 通过。

## Notes

- 必填非空即可完成，连通性失败也允许保存并标黄（Q9）。
- 遵循编码规范：template 中 if 条件超过 2 个改用计算属性；自定义 hook 以 use 开头；JSDoc 注释；await/async 加 try/catch。
