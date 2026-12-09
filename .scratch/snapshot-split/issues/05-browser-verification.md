---
Status: ready-for-agent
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
