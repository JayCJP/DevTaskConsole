---
Status: ready-for-agent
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
