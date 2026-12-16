Status: ready-for-agent

# 验证、文档与图谱刷新（阶段 D）

Blocked by: 03

- 跑相关单测：`server.agent-runtime.test.ts` / `server.agent-mcp.test.ts` 及新增 content_block 测试；web 端 typecheck + lint。
- 组件测试（用户已确认可新增框架）：安装 `@vue/test-utils` + `happy-dom` 到 web devDependencies，配置 Vitest DOM 环境（Vitest 4 已装，缺 DOM 环境）；为 `AgentThoughtChain` / `AgentResultBlock` / `AgentStoryCard` / `AgentApprovalCard` 及 Renderer 输出映射新增挂载测试，断言审批卡 onAction 调用 `submitApprovalDecision`。
- 遵循项目编码规范：函数 JSDoc 注释、Vue 语法/eslint、async 用 try/catch、复杂逻辑加注释、hooks 以 use 开头。
- 执行 `graphify update .` 刷新知识图谱（AST-only，无 API 成本）。
- 核对 ADR-0010 与 spec.md 的实现一致性；术语已入 `GLOSSARY.md`（生成式 UI / OpenUI Lang / 组件白名单）。
- 提交：逐文件核对工作树（存在他人 cron 相关未提交改动），只提交本特性文件，不 `git add -A`，不跳过 pre-commit 钩子。

验证：全部测试 / typecheck / lint 通过；`/agent` 页面无 vue-element-plus-x 残留引用；ADR 与实现一致。
