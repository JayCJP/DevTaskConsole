# store 之间只用逻辑关联，不建跨表物理外键

`storyId`（TAPD Story ID / Harness story ID）出现在 workspace_bindings、cron_mappings、cron_dispatches、audit_entries、story_services 五张表中，但各实体数据源不同、生命周期不同——Story 的真源在工作区本地文件，可能先于本库记录消失。因此我们决定只在强从属关系（workspace_job_logs → workspace_jobs）上使用物理外键 + ON DELETE CASCADE，其余用逻辑关联 + 索引，在聚合层内存中组装。

## Considered Options

- **全部建物理外键**：会让删除顺序耦合，且 Story 真源不在本库，外键无法保证有效性，否决。

## Consequences

- 不建跨表 join；查询都是按主键/唯一键点查或有序全表扫描（≤500 条），索引以主键 + 少量 ORDER BY 字段为主。
- 聚合层（`cron-data.ts`、`board.ts`）继续负责把散落实体按 storyId 组装成快照，逻辑不变。
