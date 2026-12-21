# 01: 定时巡检页完整返回需求（R07）

**What to build:** 定时巡检页接口返回同一次构建的 `requirements`，不再按是否存在定时巡检筛掉本地需求；没有巡检但有本地需求时仍返回需求，本地确实无需求才返回空数组；流水线、巡检与时间戳来自同一次组装，前端无需额外补查。

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] `GET /api/v1/pages/crons` 响应包含同一次构建的 `crons`、`workspacePipelines`、`requirements`、`snapshotAt`
- [ ] 输入 `S1` 且零条巡检时，`requirements[0].storyId === 'S1'` 且 `crons.length === 0`
- [ ] 多条需求仅一条巡检时全部需求保留；零需求时返回空数组
- [ ] 现有定时页加载逻辑直接消费，无额外收件箱请求
- [ ] 补齐 A07 自动化用例（聚合器 + HTTP 路由），普通读与 `refresh=1` 均通过
