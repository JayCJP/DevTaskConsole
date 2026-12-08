# 缓存也存放进 SQLite

后端有三类派生数据缓存（board / snapshot / repository-candidates），原本各自以 JSON 文件形式落在可配置缓存目录。用户明确要求「本地 SQLite DB 就不要缓存了」，因此我们决定把缓存统一收进一张 `cache_entries(namespace, key, value_json, version, context, updated_at)` 表，`version` 与 `context` 两列用于保留 snapshot 的版本校验与工作区根目录校验语义。

## Considered Options

- **缓存保持 JSON 文件**：方案原推荐（派生数据 + 整块失效，文件语义自然），但用户希望本地只保留一个 DB、消除文件形态缓存，故否决。
- **三张专用表**：语义更清晰但表更多；统一表 + 两列额外字段已能覆盖校验需求，故选统一表。

## Consequences

- 缓存读保持同步：`node:sqlite` 的同步 API 恰好替换 `readFileSync`，三个 provider 的单飞与命中逻辑不动。
- 各缓存类的 zod 校验仍在应用层进行，DB 只当存储，不承担校验职责。
- 缓存是派生数据，清空不影响正确性，下次自动重建。
