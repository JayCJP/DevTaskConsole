# TAPD 源数据与绑定关系分层缓存

> **已废弃**：本 ADR 提出的「TAPD 源数据按处理人缓存到 `cache_entries`」已被 `0006-source-oriented-schema-without-caches.md` 取代（取消缓存层、改为实时查询、删除 `cache_entries`）。但「TAPD 源数据与绑定关系分层」这一概念边界仍然有效，见 `GLOSSARY.md` 与 `docs/数据库结构重构方案.md`。

看板原本把 TAPD 需求（远端 MCP 拉取，慢）与本地绑定/工作区关系组装成一整块响应并整体缓存。绑定或解绑会让整块缓存失效，下一次刷新必须重拉 TAPD，导致一次解绑后刷新耗时三十秒。我们决定把数据拆成两层：**TAPD 需求源数据**按处理人缓存到 `cache_entries` 的新 namespace，只由显式 `refresh=1` 穿透；**绑定关系**每次实时从本地读取并组装进响应。绑定与解绑因此完全不触发 TAPD MCP 调用。

## Considered Options

- **进程内内存缓存**：重启即丢失、无需 schema 变更，但用户要求源数据落表、跨重启保留，否决。
- **复用 snapshot 的 TAPD 段**：结构不匹配（snapshot 段是「按本地需求骨架的 enrichment」，看板需要父子聚合行与缺陷计数），强行复用会引入隐式耦合，否决。
- **保留整块缓存、就地改写关系字段**：相当于在服务端复制前端的 applyBindingLocally，多标签页与多 owner key 下容易漏改，否决。
- **取消绑定/解绑时的缓存失效**：其它标签页会永久看到旧绑定（board 缓存无 TTL），否决。

## Consequences

- `BoardCache` 的 generation 失效机制随整块响应缓存一起移除；绑定/解绑不再触碰看板缓存。
- `buildBoard` 拆成「取 TAPD 源数据（可缓存）」与「合并实时关系」两步；`force` 只穿透前者。
- TAPD 源数据缓存无 TTL，只有用户显式刷新才更新；TAPD 通道失败时的降级行为（保留旧数据或标记 ok=false）需在新层明确保留。
- 新增 namespace 沿用 `cache_entries` 表，无需建新表或数据迁移。
