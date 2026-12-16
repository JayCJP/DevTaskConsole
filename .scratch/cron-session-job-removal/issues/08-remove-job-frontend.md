# 08: 前端去 Job 与定时页专属会话界面

**What to build:** 删除前端全部 Job 相关状态、页面数据与界面：`instancesJobs` 页面数据与实例页请求、`useConsole` 中 job 状态/操作/轮询（保留模板 prompt 等必要字段）、job 附加 composable 及其测试、job 输出/重启工具及测试、实例页「后台 Job」折叠区、收件箱「运行中实例」统计卡片、Agent 卡片与详情里的活跃 Job 展示。定时页：编辑弹层去掉会话选择，创建成功提示专属会话 ID，任务行展示专属会话（带「专属」徽标、可跳转实例页、缺失时显示「专属会话已丢失，下次操作将自动重建」）。实例页：会话列表给 cron 专属会话加「定时任务」徽标，删除带该徽标的会话前先确认提醒（列出受影响任务）。定时页筛选/分组/计数/编辑状态收进领域 composable，`useConsole` 只留跨页共享（新增/保留 useCronsPage 或等价模块，导出既有行为）。

**Blocked by:** 07

**Status:** resolved

- [x] 前端不再请求 Jobs 相关接口，无 job 相关组件状态残留
- [x] 定时页不再选会话、展示专属会话与缺失提示
- [x] 实例页会话徽标与删除提醒实现
- [x] web 测试全部通过（删除或改写 job 用例，新增徽标/缺失文案/删除提醒单测）
- [x] `pnpm typecheck`、`pnpm lint` 通过

## Comments

- 前端去 Job：删除 JobDetailPanel.vue、useJobExtras(.test).ts、utils job-output-elx/job-output/job-respawn(.test).ts；usePageData 去 instancesJobs/instancesPageSchema；useConsole 去 storyJobs/jobs/jobsByStory/jobDetail/createJob 等（换为 promptTemplateOf 快捷模板与 cronsPage）；InstancesView 去后台 Job 折叠区；InboxView 去运行中实例统计卡；agent-cards/AgentView 去 activeJobs；instance-groups 测试去 jobs 字段。
- 定时页：CronEditorDialog 去会话选择；CronTaskRow 改用 utils/cron-owner.ts（ownerSessionId 唯一真源）展示「专属」徽标/跳转实例页/owner_missing 提示；CronsView 接 @open-session 跳 /instances?storyId&sessionId；useCronsPage 承接筛选/分组/计数/编辑（useCronActions 补导出 notify）。
- 实例页：会话列表按 cron- 前缀/映射给专属会话加「定时任务」徽标；删除专属会话前显示受影响任务数量提醒；支持 route.query storyId/sessionId 自动打开会话。
- WIP 实例页工作台接线：为让 InstancesView 可编译/运行，从主工作树 stash 恢复 useStoryAgentSession/acp-events/session-display/instance-groups 与 routes/acp、routes/codebuddy-sessions 及 shared 的会话/ACP schema 与 codebuddy-api 扩展；删除 session-delete-guard.ts，将其 GET/DELETE 守卫并入 codebuddy-sessions（DELETE 命中专属会话未 confirm 返回 409 CRON_OWNER_SESSION_DELETE_CONFIRM_REQUIRED，confirm 后调 deleteSession 返回 {deleted,sessionId,affectedTasks}），server.ts 注册 codebuddy-sessions + acp 路由；server.sessions-acp.test.ts 更新 DELETE 期望为 200。
- 结果：web typecheck 通过；web 22 文件 126 用例通过；server typecheck 通过；server 72 文件 578 passed/1 skipped；lint 通过。
