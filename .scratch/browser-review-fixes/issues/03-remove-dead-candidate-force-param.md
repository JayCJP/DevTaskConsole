# 03: 清理候选仓库 provider 的死参数

**What to build:** 工作区候选仓库 provider 的接口签名与实际行为一致：不再声明或传递被实现忽略的 `force` 参数。路由、依赖注入签名与注释同步更新，调用方行为不变。

**Blocked by:** None (can start immediately)

**Status:** resolved

- [ ] 工作区路由依赖中的候选 provider 签名不再包含 `force`
- [ ] 候选仓库接口调用处不再传递 `force` 参数
- [ ] 相关注释不再描述「额外参数不影响」的无效行为
- [ ] 类型检查通过，候选仓库接口行为（含 `?refresh=1` 仍实时扫描）不变
- [ ] `pnpm test`、`pnpm typecheck` 通过
