# 11: 模型、权限模式与配置项操作托管

**What to build:** 用户切换模型、权限模式、思考强度等配置时由 Node 代为执行 ACP 操作，前端不再直接管理 ACP 连接。布尔配置项用开关呈现，配置失败回滚，斜杠命令与现有附件交互不受影响。

**Blocked by:** 02 Node 常驻 ACP 连接与会话生命周期管理

**Status:** resolved

**实现：** 合并提交 `7d35361`。抽取共享 `parseConfigOptions`（顶层 `string|boolean|number`，非法子项按配置标识跳过记录不丢整项），新增 `POST /sessions/:id/settings`（action: set_model/set_mode/set_config_option，经 connectionOwner 转发、成功后按归属广播 `turn.settings`、失败返回不广播），能力探测新增 `managedSettings`；前端 `setModel/setMode/setConfigOption` 改走托管接口、失败回滚提示、迟到结果不串会话、配置布尔项用 `el-switch` 且类型保留；附件/审批/现有交互无改动。验证：lint 0 error、typecheck 通过、server 97 files/890 tests、web 52 files/436 tests 全绿。

- [ ] 模型、权限模式、会话配置的修改由 Node 调用对应 ACP 方法执行
- [ ] 顶层配置值保留字符串、布尔值与数值，布尔项用开关、字符串用下拉
- [ ] 子选项仅接受字符串值，非法项单独跳过并记录配置标识，不丢弃整个配置
- [ ] 配置提交失败回滚并提示，迟到结果不写入其他会话
- [ ] 可用命令、模型、模式、配置变化通过实时事件同步到前端
- [ ] 现有附件上传、粘贴图片与文件路径引用行为无回归
- [ ] 集成测试覆盖布尔与数值类型、非法子项、失败回滚、事件同步
