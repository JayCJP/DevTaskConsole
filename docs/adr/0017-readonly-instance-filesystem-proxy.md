# 实例文件系统的只读白名单代理

上游 CodeBuddy 实例默认拒绝浏览器 Origin 的跨域请求（实测带 `Origin` 时返回 403 `Origin not allowed`，需逐实例配置 `CODEBUDDY_CODE_CORS_ORIGINS` / `settings gateway.corsOrigins`），且浏览器直连 `127.0.0.1:${port}` 在控制台非本机访问时会指向用户机器而非实例所在机器。因此我们决定由 Node 控制台以两个只读白名单端点代理**实例**的目录列举与文件内容读取，服务端解析 `port`/`cwd` 并统一做根内路径校验，不开放上游写端点，也不做通用透传。

## Considered Options

- **前端直连实例接口**：需逐实例维护 CORS 白名单与端口可达性，且 `127.0.0.1` 在远端访问控制台时指向错误主机，否决。
- **通用 `/fs/*` 透传代理**：会把 `fs/mkdir`、`fs/remove`、`fs/move`、`files/upload` 等写操作一并暴露给浏览器，扩大攻击面且超出**实例文件树**与**实例文件预览**的只读定位，否决。
- **控制台绕开实例直接扫盘**：脱离**实例**的工作目录口径与权限边界，可能与上游实际暴露的目录不一致，否决。

## Consequences

- 浏览器始终同源访问控制台；文件内容属二进制/附件语义（上游 `files/download` 即使 `intent=preview` 也返回 `application/octet-stream` 与 `Content-Disposition: attachment`），服务端需做流式透传并按扩展名补齐 `Content-Type`，以支持图片内联预览。
- 上游 `fs/list` 的 `depth` 参数实测无效，且 `EntryInfo` 在 OpenAPI 中未定义（实测含 `name`、`type`、`path`、`size`、`mode`、`permissions`、`owner`、`group`、`modifiedTime`），因此**实例文件树**必须逐层懒加载，服务端须对路径做统一分隔符与大小写不敏感的根内校验。
- 预览与下载统一使用上游 `intent=preview`，避免 `intent=download` 的审批校验（未授权 403）打断只读浏览；超过 2MB 的文件不拉取正文，仅提示下载。
