# 05: 删除缓存、审计撤销与初始化流水

**What to build:** 删除 snapshot/board/candidates 三类缓存（含 `cache_entries` 表、缓存类与 provider 缓存分支），provider 每次实时组装；删除审计 API、写包装器与全部调用点；工作区初始化任务与日志改由文件承载并删除 `workspace_jobs`/`workspace_job_logs` 表与 store。系统其它功能保持正常。

**Blocked by:** 02, 03, 04

**Status:** resolved
<!-- resolved by /implement-spec; triage label was ready-for-agent -->

- [ ] 三类 provider 每次实时组装，无缓存读写分支
- [ ] 审计 API、写包装器、调用点全部移除，无死引用
- [ ] 初始化任务/日志写文件，重启恢复与续跑语义保持（接受 .tmp 风险）
- [ ] cache_entries / audit_entries / workspace_jobs / workspace_job_logs 表与 store 删除
- [x] 相关测试通过或改写

## Comments

- 已完成：三类 provider 实时组装；后端审计 API/写包装器/调用点删除（前端残留由 ticket 06 补齐）；初始化任务/日志改文件持久化；`cache_entries` / `audit_entries` / `workspace_jobs` / `workspace_job_logs` 表与 store 删除；相关测试改写后全绿。（ticket 06 收尾）
