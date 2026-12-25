# 03: 实例文件抽屉组件与实例页面入口

**What to build:** 新增 `apps/web/src/components/InstanceFilesDrawer.vue` 实现左右结构（左 32% 文件树 + 右 68% 文件内容预览）的只读抽屉，并在 `apps/web/src/views/InstancesView.vue` 的 `.ac-head-actions` 运行态操作区增加「文件目录」入口。

**Blocked by:** 01, 02

**Status:** resolved

- [x] `el-drawer` 宽度 `min(1080px, 96vw)`；顶部显示当前目录路径与刷新按钮；右侧顶部显示选中文件路径与类型；template 中超过 2 个条件改用计算属性。
- [x] 左侧 `el-tree` 使用 `lazy` + `load` 逐层加载，目录排在文件前，不过滤隐藏文件，节点 tooltip 显示绝对路径与修改时间，文件旁显示格式化大小；目录点击只展开/收起。
- [x] 右侧按扩展名做轻量语法高亮（不引入新依赖、不用 Monaco），图片内联，其余二进制与超过 2MB 文件显示提示与下载按钮；下载走 `intent=preview` 的 Blob 保存，不调用 `intent=download`；空态与错误态明确提示。
- [x] 严格只读，不提供新建/删除/重命名/上传；服务离线时不显示「文件目录」入口，不改动 `InstanceStoryCard.vue` 结构。
- [x] 组件交互与 `InstancesView` 测试覆盖左右结构、入口仅运行态显示、空态/超大/错误提示、懒加载与选中预览；`pnpm --filter @devtask/web typecheck` 与相关测试通过。

## Comments

- 已于集成分支 `integ/instance-files-drawer` 落地：`apps/web/src/components/InstanceFilesDrawer.vue`、`apps/web/src/views/InstancesView.vue` 及对应测试；按代码审查修复了刷新时根层懒加载回调竞态、`expandedPaths` 同步与 `:default-expanded-keys`、按扩展名启用 `#` 注释高亮。入口按钮文案按 spec 保留「文件目录」，概念命名遵循 `GLOSSARY.md` 的「实例文件树」。全量回归通过。
