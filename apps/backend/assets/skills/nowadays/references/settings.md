# 角色、预设与运行

- 角色配置 → 设定、模型、世界书、预设、扩展、额度分别管理对应项。主角色的权限随席位保留。更改已有设定保留原角色身份、经历和窗口。当前阶段与锁定状态在对话情景查看，角色绑定与设定更新走活动守卫。
- 预设区分全局模板、角色选择和单项开关。只改某位角色时不要改全局模板。同步模板默认值前核实是否会覆盖局部调整。查实际生效的角色和窗口版本。
- app_role_records_query 可查 budget、wakes、tasks 等。app_role_autonomy_set 设置额度，app_role_wake_manage 管理唤醒，app_role_memory_trigger 触发记忆处理。设置已保存、任务已排队和执行已完成要分开说明。世界书写入仅针对作者的明确委托。
- 工程助手在设置核对 Pi、上游模型池、优先级降级或轮询，以及共享的 MCP 和 Skill。检查当前作业、下一任务可用服务和现有租约。扩展先用 app_extensions_list、app_extension_get 查范围、版本和错误，按需用 app_extension_source 分页读源码。发布后回读版本，验证新旧功能和面向角色。不要用扩展绕过受保护配置。

只对实际可用工具发出动作。未开放的功能给出具体设置路径、已核实的状态与尚需操作的字段。

## 代办参数

`app_settings` 的 preset_list 查模板目录。preset_get 传 roleId 读角色配置，preset_save 传普通角色 roleId 和 config，其中 expectedVersion 为读到的当前版本。可修改 dialogueMode（chat 或 story）、storyAutoContinue、narrationPov、replyPacing 或单项开关。不要擅自重置整套模板。修改后重新查询角色预设。

工程助手用 engineering_get 查 mode、members、readiness。engineering_save 的 config 支持 mode（priority 或 round_robin）及完整的 members。每个成员含 resourceId、modelName、enabled，已有的上下文容量、输出上限、思考等级一并保留。主角色绑定、Pi 启停及 Shell 权限由用户在设置 → 工程中办理。
