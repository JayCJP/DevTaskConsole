# 02: 实例文件树与预览状态组合式函数

**What to build:** 新增 `apps/web/src/composables/useInstanceFiles.ts` 作为**实例文件树**与**实例文件预览**的唯一状态入口，对接 [spec.md](../spec.md) 定义的两个只读代理端点，管理逐层懒加载、节点缓存、选中文件与预览状态。

**Blocked by:** None (can start immediately)

**Status:** resolved

- [x] 打开抽屉时加载根层条目；展开目录时按节点相对路径请求 `fs-list`，缓存已加载节点；刷新时清空缓存并重新拉取已展开路径与当前预览。
- [x] 目录节点点击只触发展开/收起，不更新选中文件；文件节点点击触发内容预览请求。
- [x] 切换 `storyId` 或关闭抽屉时清空树、缓存与预览，避免串到新实例。
- [x] 依据 `EntryInfo.size` 与扩展名识别可内联预览类型（文本/代码、图片）、二进制与超过 2MB 的提示态；空态、404/403/网络错误均设置明确错误信息。
- [x] 所有异步使用 `async/await` + `try/catch`，函数/参数/返回值按项目规范补充 JSDoc 与函数级注释，自定义 hook 以 `use` 开头。
- [x] composable 级自动化测试覆盖懒加载逐层展开、缓存命中、刷新清空、选中预览、目录点击不预览、切换实例清空、超大/错误态；`pnpm --filter @devtask/web typecheck` 与相关测试通过。

## Comments

- 已于集成分支 `integ/instance-files-drawer` 落地：`apps/web/src/composables/useInstanceFiles.ts` 与 `apps/web/src/composables/useInstanceFiles.test.ts`（含缓存命中清错误、generation 丢弃在途响应、Blob 下载不触发审批端点等断言）。全量回归通过（服务端 1014/1014、前端 563/563）。
