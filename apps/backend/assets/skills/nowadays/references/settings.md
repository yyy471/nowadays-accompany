# 角色、预设与我的资料

桌面「设置 → 角色管理」可新建、导入、导出和管理角色活动。「角色配置」按角色分为设定、外观、模型、世界书、预设、MCP、Skill、额度和配置检查。切换角色前核对显示名与编号，保留未保存的草稿。

## 主角色代办

- 用 `app_roles_list` 找 `roleId`，`app_role_get` 查状态、绑定、额度与最近任务，`app_activities_list` 看所有角色的活动状态。设定摘要可能截断，不得当完整原稿回写。
- 用户要求直接按给定纯文本建角时，用 `app_role_create` 传 `displayName` 和 `definitionText`，读回编号和初始停止状态。多阶段卡、开场白与配书走[正式材料导入](apply.md)。不要因建角顺便更改模型或启动。
- 只改普通角色昵称时，`app_role_update` 传 `roleId` 和 `displayName` 即可。替换纯文本设定须有完整正文。多阶段卡只能按目标阶段或整卡预览修改。保持原角色、经历和窗口，不用删除重建代替修改。
- 启停普通角色用 `app_role_activity`，传 `roleId` 与 `action=start` 或 `stop`。`active` 表示允许活动，是否正在执行看 `running`。`stopping` 仍在停止中，看到 `stopped` 才算停妥。改人设或绑定时工具可临时停机，默认按原状态恢复。核对回执与最新状态，保留用户主动停止的意图。
- 主角色可改自己的自主额度、语音开关、过场图设置与世界书。主角色自己的设定和名字、绑定、预设、启停，以及正在使用的服务连接须由用户在相应页面处理。角色删除交给用户在界面办理。

## 对话预设

“讲个故事”可以直接回应。“让小夏以后用故事模式说话”改普通角色预设。“接着写书架上的《归途》”使用[互动故事](rooms-stories.md)。三者的对象不同。

主角色用 `app_settings` 的 `preset_list` 看模板目录，`preset_get` 传 `roleId` 查角色当前设置，`preset_save` 传普通角色 `roleId` 与 `config`，其中 `expectedVersion` 取本次读取的 `version`。可按委托修改 `dialogueMode`（chat 或 story）、`storyAutoContinue`、`narrationPov`、`replyPacing` 或 `toggleItem`。改思考等级核实型号支持，保留其他采样参数后设置 `sampling.reasoningEffort`。保存后再查角色实际预设。

只改单个角色时保留全局模板和其他局部调整。不要顺带同步模板默认值。独立文风 `writing` 无法通过 `preset_save` 代办，用户在角色预设页选择。辅助场记使用单独的服务授权。

## 用户专属

用户在「设置 → 我的资料」填写称呼和用户设定。在「角色配置 → 设定 → 我的身份」可沿用全局资料、单独设定或关闭。自然认识只替换称呼，预先知晓会把设定全文随角色卡提供。角色卡、开场白和预设中的 `{{user}}` 与 `((user))` 使用同一称呼，未填写或关闭时用「你」。不通过角色代办工具读取或修改资料。
