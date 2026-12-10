---
Status: resolved
Type: task
Blocked by: 02, 04
---

# T05 重置脚本、测试适配与浏览器验收

提供忘记密码重置脚本；适配现有测试；ego-browser 端到端验收完整初始化流程。

## Acceptance Criteria

- 新增 `scripts/reset-password.mjs`（Node 脚本）：直接操作 devtask.db 的 app_settings 表，删除 password 与 initialized 行，打印成功提示；支持 `DEVTASK_DATA_DIR` 覆盖数据目录；带 JSDoc/使用说明。
- 现有后端测试中依赖 `control-panel-token` 文件生成或 `ServerOptions.token` 的用例全部通过；必要时补充 T02 引入的注入兼容。
- 全量 `pnpm test`、`pnpm typecheck`、`pnpm lint` 通过。
- ego-browser 验收（清空数据后）：
  1. 首次启动跳 /setup；
  2. 填完 8 字段 + 连通性测试后点完成，进入主界面；
  3. 刷新页面不再进 /setup；
  4. 退出后用自设密码能登录；
  5. 设置页「重新初始化」回 /setup?from=settings，改配置保存回设置页；
  6. 改启动期字段后出现重启提示横幅；
  7. 运行 reset-password.mjs 后再次进入 /setup。
- 验收结果写入 `.scratch/initial-setup/issues/05-reset-and-e2e.md` 的 `## Verification Result` 段（截图路径 + 关键观察）。

## Notes

- 重置脚本不清空 stories/workspaces（Q16=B 不删库）。
- 不跳过 pre-commit 钩子。

## Verification Result

验证日期：2026-12-10。浏览器：ego-browser（taskSpace 21），前端 `http://127.0.0.1:5443`，后端 `http://127.0.0.1:7788`。
截图目录（worktree 外）：`C:/Users/Intel/ego/initial-setup-e2e/`。

### 脚本与静态校验

- `scripts/reset-password.mjs`：3 个 vitest 用例通过（删 password/initialized、保留 stories/workspaces 与其它配置、幂等、DB 不存在不建文件）；CLI 实测两种场景输出正确；`DEVTASK_DATA_DIR` 覆盖生效。
- `pnpm test`：T05 实现完成时全量为 57 文件 / 411 passed、1 skipped（含新增 3 个脚本用例 + web 新增用例）；提交前复跑时 `apps/server/src/aggregator/snapshot.test.ts` 中「passes force to the TAPD segment so a manual refresh goes back to MCP」因真实 TAPD 接口请求失败/超时而 flaky（410 passed、1 failed、1 skipped）。该文件与 T05 无关且未被改动；单独重跑同样失败，错误为 `TAPD get_stories_or_tasks request failed` / 5s 超时，属既有外部依赖不稳定。
- `pnpm typecheck`：shared / server / web 全部通过。
- `pnpm lint`：0 error，仅既有 `InstancesView.vue:604` 的 `vue/no-v-html` warning。

### ego-browser 端到端（7 步全通过，均为修复后重跑）

| 步骤                                     | 结果                                                                                                                       | 截图                                                       |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| 1. 首次启动跳 /setup                     | DB 未初始化，访问 `/inbox` 被重定向到 `/setup`                                                                             | `redo-01-first-launch-setup.png`                           |
| 2. 填 8 字段 + 连通性测试 + 完成         | 6 通道均显示「连接正常」；点完成后 URL 到 `/inbox` 且直接进入主界面（无登录页）                                            | `redo-02-connectivity.png`、`redo-03-after-setup-main.png` |
| 3. 刷新不再进 /setup                     | 刷新后仍停留 `/inbox`，主界面正常渲染                                                                                      | `redo-04-refresh-stays-main.png`                           |
| 4. 退出后用自设密码登录                  | 退出显示登录页，输入 `E2ePass456!` 解锁成功返回主界面                                                                      | `redo-05-logout-login.png`                                 |
| 5. 设置页「重新初始化」                  | `/tools` 点「重新初始化」进入 `/setup?from=settings`；除密码外字段均预填；改配置保存后回到 `/tools` 且值已更新             | `redo-06-reinit-prefilled.png`                             |
| 6. 启动期字段改动出现重启横幅            | 修改「工作区根目录」后回设置页显示横幅「以下配置需重启服务后生效：工作区根目录。」；整页刷新后横幅消失（符合会话快照语义） | `redo-08-restart-banner.png`                               |
| 7. 运行 reset-password.mjs 后再进 /setup | 重置后 `setup-status` 为 `{"initialized":false}`，浏览器访问应用再次跳 `/setup`；stories=12、workspaces=10 保持不变        | `redo-09-after-reset-setup.png`                            |

### 验收中发现并修复的两个阻塞问题（均已获授权在 T05 内修复）

1. **初始化完成后落到登录页**：`App.vue` 的 `guardSetup()` 首次未初始化时提前 return，未调用 `validateSession()`；`SetupView` 保存 token 后跳业务页时 `authenticated` 仍为 false。修复：App.vue 增加路由 watch，从 `/setup` 离开进入业务页时重新校验本地会话（幂等）。新增 `utils/setup-session.ts` 及 3 个单测。
2. **重启提示横幅永不出现**：`useConsoleSettings.parseConfig()` 每次 load/update 都同时覆盖 `config` 与 `savedConfig`，二者恒等，`startupFieldsChanged` 永远返回空。修复：启动快照改为模块级、同一次页面会话只捕获一次（空响应不捕获），整页刷新后随模块重载重新捕获；新增/改写 `useConsoleSettings.test.ts` 共 8 个用例覆盖二次 load/update、组件重建与空响应场景。

### 数据目录处理

- 真实数据目录 `C:/Users/Intel/AppData/Local/DevTaskConsole/`（12 stories / 10 workspaces，含 WAL）已**完整备份**到 `C:/Users/Intel/AppData/Local/DevTaskConsole-backup/pre-initial-setup-20261210-084216/`。
- 验收全程未使用真实目录：服务以 `DEVTASK_DATA_DIR=C:/Users/Intel/ego/initial-setup-e2e/data` 启动，该临时目录初始化前后均只有验收数据；真实数据未被删除或改写。
