# WorkBuddy 沿用 HTTP 审批扩展，不桥接标准 ACP 反向请求

WorkBuddy 使用 `interruption_request` 展示审批，由 `_codebuddy.ai/resolveInterruption` 提交决策，不新增标准 `session/request_permission`、`fs/*` 或 `terminal/*` 的反向请求桥接。当前 OpenAPI 的 `POST /api/v1/acp` 和控制台代理都要求 `method`，不能原样回传只有 `id` 与 `result` 或 `error` 的 JSON-RPC 响应；仅放宽代理校验也无法保证上游接收。沿用现有流程可保留审批语义，代价是不支持依赖标准反向调用的客户端能力；待上游明确提供响应通道后再评估。

依据：`docs/codebuddy-openapi.json:8189-8234`、`packages/shared/src/index.ts:555-561`、`apps/server/src/routes/acp.ts:765-790`。
