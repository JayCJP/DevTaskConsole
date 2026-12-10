---
Status: ready-for-agent
Type: task
Blocked by: 01, 02
---

# T03 初始化状态与配置读写接口

新增 `GET /api/v1/setup-status`、`POST /api/v1/setup`、`GET/PUT /api/v1/setup-config`（设置页修改用），替换原有 `/api/v1/settings`。

## Acceptance Criteria

- `GET /api/v1/setup-status`：返回 `{initialized:boolean}`，读配置表 initialized 字段（无表/无字段视为 false）。
- `POST /api/v1/setup`：接收 `setupConfigSchema` 校验的字段，写入配置表全部字段并置 initialized=1；若已初始化则须校验请求头 token 等于当前密码，否则 401。
- `GET /api/v1/setup-config`：返回当前配置（密码字段一律返回掩码或空，不回传明文）；未初始化时返回空配置。
- `PUT /api/v1/setup-config`：合并更新配置字段（不含密码/initialized）；改密码走独立入口（见下）。已初始化时需 token 校验。
- 设置页改密码：`POST /api/v1/change-password`，校验旧 token 后写新 password 到配置表。
- 旧 `GET/PUT /api/v1/settings` 与 `SettingsStore` 路由可删除或改为转发到新接口（避免两套配置并存）；前端切换在 T04。
- 连通性复用现有 `/api/v1/channels`，本 ticket 不新增探测接口。
- 后端单测覆盖：status 判定、setup 首次写入与二次需密码、config 读写、改密码、密码不明文回传。
- `pnpm --filter @devtask/server test` 与 `pnpm typecheck` 通过。

## Notes

- 字段清单见 spec Implementation Decisions 第 6 条。
- 密码明文入库（Q13），但接口不回传明文。
