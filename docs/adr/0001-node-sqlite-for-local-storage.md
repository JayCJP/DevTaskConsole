# 用 node:sqlite 作为本地持久化层

后端原本把状态分散在 11 个 JSON 文件里，全部采用「读全量 → 改对象 → 原子写全量」模式，导致 `workspace-initialization-jobs.json` 膨胀到 400 KB 级、数据目录堆积几十个 `.tmp` 孤儿文件，且并发冲突只能靠进程内队列与应用层 CAS 处理。我们决定把这些结构化 store 迁到 Node 22 内置的 `node:sqlite`（`DatabaseSync`），并把 `engines.node` 下限提升到 `>=22.5.0`。

## Considered Options

- **better-sqlite3**：API 几乎一致，但需原生编译，Windows + pnpm + Node 22 的预编译包匹配有构建风险；作为兜底方案，换它只需替换 DB 适配层。
- **sql.js**：WASM 内存库，需手动序列化落盘，复杂度反高于现状，否决。
- **继续 JSON 文件**：已实测产生孤儿文件与一致性隐患，否决。

## Consequences

- 启动时会出现 `(node:...) ExperimentalWarning: SQLite is an experimental feature`；`DatabaseSync` API 在 22.x 小版本间仍可能微调，故只在 `storage/database.ts` 一处 import，隔离风险。
- 跨进程并发由 SQLite 文件锁 + WAL + `busy_timeout` 承担，store public 方法仍保持 async 签名以兼容调用方。
- 不迁移旧数据（见 ADR-0003），旧文件仅备份留档。
