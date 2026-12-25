# 05: 实例文件树新增只读搜索

**What to build:** 按 [spec.md](../spec.md) Implementation Decisions 5，在**实例文件树**左侧新增搜索框，复用既有只读白名单 `GET /api/v1/stories/:storyId/fs-search` 覆盖整个**实例**工作目录，支持点击结果预览、清空恢复文件树与明确的空态/错误态。

**Blocked by:** 01, 02, 03

**Status:** resolved

- [x] 左侧搜索框 250ms 防抖，按实例调用 `fs-search?query=...&limit=100`；搜索态以结果列表替代文件树，展示文件名与相对路径。
- [x] 点击搜索结果复用 `selectNode` 预览流程（文本/代码高亮、图片内联、二进制/超大下载入口）；清空搜索、关闭抽屉或切换实例时清空搜索结果并恢复文件树，代次校验丢弃过期响应。
- [x] 空态、搜索失败、加载态明确提示；严格只读，不新增写接口，不调用 `intent=download`。
- [x] composable 与组件单测覆盖查询、点击预览、清空恢复、切换实例、错误态；真实浏览器只读端到端验证通过，全量回归通过。

## Comments

- 已于集成分支 `integ/instance-files-drawer` 落地：`useInstanceFiles.ts` 新增 `searchQuery/searchResults/searchLoading/searchError/searchActive/searchFiles/clearSearch`，`InstanceFilesDrawer.vue` 新增搜索栏与结果列表。
- 同时修复 `web-qa-flow` 实测发现的 `BUG-01`（刷新后已展开目录收起）：修正 `el-tree` 的 `node-expand`/`node-collapse` 事件签名 `(data, node, instance)` 与幂等展开路径记录，刷新改为先刷新数据再重建树并显式回填 `setDefaultExpandedKeys`；`TC-11` 真实浏览器回归 `2/2 PASS`，`OBS-02` loading 正常结束。
- 搜索端到端证据：`C:/Users/Intel/.web-qa-flow/runs/DevTaskConsole/20261225-0810-instance-files-search/evidence/raw/round-01-search.json`（`pass: true`）；BUG-01 回归证据：`C:/Users/Intel/.web-qa-flow/runs/DevTaskConsole/20261225-0755-instance-files-drawer-regression/evidence/execution-log.json`。
- 全量验证：`pnpm typecheck`、`pnpm lint`、`pnpm --filter @devtask/server test`（1014/1014）、`pnpm --filter @devtask/web test`（569/569）全部通过。
