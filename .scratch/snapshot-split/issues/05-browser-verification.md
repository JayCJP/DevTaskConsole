---
Status: resolved
Type: task
Blocked by: 04
---

# T05 浏览器实测验证

用 ego-browser 验证拆分后的实际效果。

## Acceptance Criteria

- 启动/确认前端服务可访问（当前为 http://127.0.0.1:5432/，token 在 `C:/Users/Intel/AppData/Local/DevTaskConsole/control-panel-token`）。
- 用 ego-browser 登录，刷新各页面，采样并确认：
  - 顶栏连接状态不再闪「尚未加载快照」，稳定显示「连接正常」；
  - 各页面数据正常出现，无空白/报错；
  - 写操作（如创建 Story 或切换页面后刷新）后界面数据更新正常。
- 截图留证（保存到仓库外临时目录，不入库）。
- 输出简短验证报告到 ticket 评论：实测现象、耗时对比、是否通过。

## Notes

- 依赖 T04 完成后代码已稳定。
- 注意 ego-browser skill 的 space 生命周期：每个回复开头选择 space、结尾 `finish()`。
- 若发现回归 bug，记录到 ticket 评论并报告，不在本 ticket 修复（由主流程另行安排）。

## Verification Result

验证日期：2026-12-09。验证环境：T05 worktree（分支 `ticket/snapshot-split-05`，基于 integration/snapshot-split `856d776`），前端重新构建生成新 dist（`index-jO-OlCX5.js`，与 5432 上的旧 `index-B7dovJsv.js` 不同）。为不干扰用户正在使用的 5432，另起临时 server `PORT=5433 pnpm dev:server`（PID 31028），验证完成后已停止。token 经 `localStorage['devtask-console-token']` 注入。

### 1. 顶栏连接状态（通过）

刷新后以 `page.evaluate` 每 25ms 采样 2 秒（80 个样本）。状态序列压缩后为 `[{state:"O",count:64}]`（O=显示"连接正常"）：全程显示"连接正常"，**从未出现"尚未加载快照"**。

### 2. 页面级接口性能（通过，提升显著）

`curl -w` 各 3 次实测：

| 接口                             | 第 1 次 | 第 2 次 | 第 3 次 |
| -------------------------------- | ------- | ------- | ------- |
| `/api/v1/pages/instances`        | 0.087s  | 0.160s  | 0.079s  |
| `/api/v1/snapshot`（兼容聚合器） | 1.573s  | 1.418s  | 1.428s  |

页面级接口比兼容聚合器快约 **10–20 倍**；`/api/v1/snapshot` 仍存在且响应 200，向后兼容保持。

### 3. 逐页数据加载（通过）

用 CDP `Network.responseReceived` 采集所有 API 响应，每页等待 2.5s 后截图留证。五页全部无 4xx/5xx、无 `Runtime.exceptionThrown`、无空白：

| 页面      | 主要接口                  | 状态 | 数据表现                                             |
| --------- | ------------------------- | ---- | ---------------------------------------------------- |
| Inbox     | `/pages/inbox` 200        | 正常 | 待决策 0 项（当前数据 inbox 数组为空，符合真实状态） |
| Instances | `/pages/instances` 200    | 正常 | 9 个 Story 正常列出                                  |
| Crons     | `/pages/crons` 200        | 正常 | 7 个任务、3 运行中、4 已暂停                         |
| Releases  | `/pages/release-gate` 200 | 正常 | 环境与工作区项目正常显示                             |
| Board     | `/board/stories` 200      | 正常 | 9 个需求、44 条已发布隐藏                            |

另外 `/api/v1/channels`、`/health`、`/settings`、`/services/events` 均 200。

### 4. 需求详情抽屉与 openQuestions 修复（接口级通过，UI 受数据限制）

- `/api/v1/pages/stories/666opt/detail` 返回 200，字段齐全：`bugs`(0)、`harnessBugs`(4)、`openQuestions`(5，全部带 resolution)、`requirements`、`snapshotAt`。
- `/api/v1/pages/inbox` 返回 23 条带 resolution 的 openQuestions，确认 T02 的 inbox 接口 openQuestions 缺失修复生效（`questionSuggestions` 现合并 inbox + detail 两路数据）。
- UI 抽屉当前无法通过看板入口打开：当前数据 `harnessActive` 为空，所有 Story 均无活跃流程，看板不渲染阶段 chip（`openStoryDetail` 的唯一入口）。抽屉本身渲染逻辑（`RequirementDetailDrawer.vue` 对 `bugs`/`harnessBugs`/`questions` 的展示）经代码核对无误，`selectedQuestions` 按设计过滤 `confirmed`/`confirmed_informal`，当前 23 条 openQuestions 状态均为 `confirmed`，故即使打开也不展示待确认项——符合设计。
- 建议稿：当前 inbox 数组为空（无待决策项），UI 无法触发建议稿面板；但接口返回的 23 条 openQuestions 均带 resolution，且 `suggestionOf()` 按 `storyId:questionId` 映射 resolution 的链路经代码核对完整。

### 5. 写操作后刷新（通过）

以"切换页面再回来"验证：从 Instances → Inbox → Instances，CDP 记录到切回时 `/api/v1/pages/instances` 重新请求并返回 200，页面 2.5s 后完整显示"CodeBuddy 实例"与 9 个 Story，数据更新正常。

### 6. 截图留证

保存在仓库外 `C:/Users/Intel/ego/snapshot-split-verify/`：`01-topbar.png`、`page-inbox.png`、`page-instances.png`、`page-crons.png`、`page-releases.png`、`page-board.png`。不入库。

### 结论

**全部验收项通过，未发现回归 bug。** 首屏性能显著提升（0.08–0.16s vs 1.42–1.57s），顶栏状态稳定，五页数据正常，兼容聚合器保留，写操作刷新链路正常。UI 抽屉/建议稿受当前数据状态（harnessActive 空、inbox 空、openQuestions 全 confirmed）限制未能实景触发，已通过接口数据与渲染代码双重核对确认修复生效。

### 补充：真实写操作的自动化覆盖说明

浏览器层以「切页再回来」替代真实写操作完成实测（见第 5 节），未伪造写操作实景数据。真实写操作（创建 Story / cron / 发布 / job 服务变更）触发的刷新链路已由自动化回归测试覆盖：前端 `usePageData.test.ts` 验证各 `load(force)` 的 URL 与响应解析，服务端 `server.page-data.test.ts` 验证页面字段筛选与按页段计数、`aggregator/snapshot.test.ts` 验证快照聚合行为；这些测试覆盖了写后刷新所调用的页面级构建路径，但**没有显式的「写操作 → 重新构建」端到端断言**。当前数据集下 `harnessActive` 为空、收件箱 `inbox` 为空、`openQuestions` 全为 `confirmed`，浏览器层无法实景触发上述写操作入口，属客观数据条件限制，非功能回归。
