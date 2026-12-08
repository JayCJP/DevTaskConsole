# SQLite 迁移切换说明

本控制台的结构化状态与三类派生缓存已统一迁入单个本地 SQLite 文件 `devtask.db`。本版本采用**空库起步**：不导入旧 JSON 数据，旧文件只做备份留档。

## 数据目录新形态

数据目录（默认 `%LOCALAPPDATA%/DevTaskConsole`，可由 `DEVTASK_DATA_DIR` 覆盖）内只保留：

| 文件                            | 作用                                                                                                                |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `devtask.db`（含 WAL 伴随文件） | 唯一的业务状态与缓存存储：审计、工作区绑定、应用映射、cron 映射与派发、实例注册表、工作区初始化任务与日志、三类缓存 |
| `console-settings.json`         | 自举配置文件（源根目录、缓存目录设置、TAPD 处理人）                                                                 |
| `control-panel-token`           | 控制面板访问令牌                                                                                                    |

旧的十种 JSON 状态文件（`audit-log.json`、`story-services.json`、`cron-mappings.json`、`cron-dispatches.json`、`workspace-bindings.json`、`application-mappings.json`、`workspace-initialization-jobs.json`、`board-cache.json`、`snapshot-cache.json`、`repository-candidates-cache.json`）在本版本中不再被读写。

## 自举顺序

固定为：**settings 文件 → 数据目录 → 数据库文件**。

1. 读取 `console-settings.json`（与令牌文件一样，必须在数据目录解析前可用，因此保持文件形式）。
2. 解析并创建数据目录；读取/创建 `control-panel-token`。
3. `initializeStorage()` 先备份并改名旧 JSON，再打开 `devtask.db` 并幂等建表。
4. 之后才实例化各 store。
5. 启动时在日志中输出 `backedUpLegacyFiles`，记录本次实际备份的文件名。重复启动幂等：旧文件已改名，不会再次产生备份；数据库单例复用。

## 空库起步会消失的数据

以下数据不会从旧 JSON 导入，升级后需要人工处理：

- **工作区绑定**：需逐个重新绑定。特别注意：绑定表为空后，**未自行声明 TAPD ID 的需求不再能通过工作区名匹配自动关联**；请为这些需求显式声明 TAPD ID，或重新建立绑定。
- **审计流水**：历史审计记录不再可见。
- **实例注册表**：正在运行的本地服务记录丢失；启动时恢复逻辑不会再次接管旧服务实例，需要重新启动服务。
- **cron 映射**：定时巡检任务需重新创建/绑定。
- 工作区初始化任务与日志、应用映射同样从空表开始。

缓存（`board` / `snapshot` / `repository-candidates`）属于派生数据，会按原有版本、工作区根校验和 generation 语义自动重建；缓存目录设置项仍保留在 `console-settings.json` 中，但缓存不再写入该目录。

## 旧 JSON 备份位置与恢复方式

启动时，`initializeStorage()` 会把存在的旧 JSON 文件：

1. 复制到 `<数据目录>/backup/<时间戳>/<原文件名>`（时间戳形如 `2026-12-08_18-18-31`）；
2. 将原文件改名为 `<原文件名>.switched`，留在数据目录内。

两个自举文件不参与备份与改名。没有旧文件时不会留下空备份目录。

如需人工恢复：从备份目录取回所需文件内容，对照 `.switched` 文件确认版本后，手工整理为新的配置/绑定等操作；本版本**不提供自动数据导入**，请勿把旧 JSON 直接复制回数据目录覆盖新状态（那不会生效，也不建议与 SQLite 并存）。

## API 契约

本次迁移未改变任何路由 URL、请求体、响应体或错误码。路由清单与迁移前完全一致：按「路径 × 方法」口径共 68 条（含 `GET /api/v1/health` 与 `POST /api/auth/login`；业务口径 66 条），迁移前后完整集合 diff 为空；`apps/server/src/routes/` 与共享契约包在迁移过程中零改动。
