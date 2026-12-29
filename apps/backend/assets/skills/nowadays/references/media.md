# 语音、绘影和外观

全局连接由用户在「设置 → 模型服务 → 语音 / 生图」维护。单个角色在「角色配置 → 模型 → 语音 / 生图」选择服务、保存配置或试用。试用直接走下方预览。需要调整配置时，主角色用 `app_media_services_list` 查已登记服务，按需用 `app_role_records_query` 传 `roleId` 和 `kind=voice` 或 `scene_image` 查现有设置。

## 素材与试用

桌面主角色直聊用 `app_media` 传 `roleId`，按 `action` 操作。

- `catalog` 查服饰、主页立绘、表情数量、服饰参考图和语音参考目录。可传 `limit`（1～10，默认 5）、`offset`，按 `nextOffset` 翻页。查到编号后再核对用途。用户在「角色配置 → 外观」按套管理素材，删除前核对引用与在途任务。
- `scene_task` 传已有的过场图任务编号 `taskId`，非主窗口另传 `windowId`，核对状态、尝试次数、错误码与产物。普通对话任务号不可代用。已开始的任务可能仍使用旧参考。
- `voice_preview` 传 `text`（1～1000 字符）。`image_preview` 传 `prompt`（1～2000 字符），可选 `layer`，默认 full_scene，可带已查到的 `outfitId`。纯背景用 background，不能带服饰。
- 两种试用都只用已保存的服务与角色配置。指定服饰须有有效提示词或可用参考图。试用会实际生成，所用文本或参考可能外发、计费。先按[确认办理](operations.md)展示完整摘要，用户确认后再派发。`staged=true` 表示试听的 WAV 或试画图片已暂存为确认轮回复附件，随原窗口消息实际提交后再核实交付。

## 语音

- 受托探测时用 `app_settings` 的 `voice_probe` 传 `roleId` 和服务 `resourceId`。看 `ready`、引擎和可用音色。
- 给普通角色保存语音用 `voice_save` 传 `roleId`、`config`，核对 `serviceId`、`ttsEngine`、`voiceSource`、`language`、`speed` 等。选择已核实的 preset 音色或已有 `referenceAssetId`。全局地址与密钥不放在角色设置里。
- 只切换已有配置用 `app_role_voice_toggle` 传 `roleId` 和 `enabled`，主角色自己也适用。保存后回读开关与音源，缺服务或参考时先补相应项目。真实试听另走试用流程。

## 生图与画风

- 区分 OpenAI 兼容的云端生图（`openai-images`）与 ComfyUI 工作流。按服务核对模型、触发条件、冷却、基础描述、当前服饰和提示词。用 `app_role_scene_image_set` 传 `roleId` 与变动字段，首次设置需要 `serviceId`、`modelType`。角色画风、样图提取和共用画面导演在生图页调整。
- [世界书](worldbook.md)的关联图片先核对当前版本和授权。仅查看（display）、允许本机（local）、允许本机和云端（cloud）分别处理。选中图片、提取画风与允许发送原图是不同决定，不能擅自扩大权限。
- 受托探测时用 `app_settings` 的 `image_probe`，传 `roleId`、`resourceId`。按协议检查 `reachable`、`probe.models` 或工作流状态。目录可读、节点检查通过和实际生成分别报告。
- 云端 `openai-images` 使用 `modelType=text2img`，显式指定经核对的云端型号 `modelPath` 和支持的尺寸。不能沿用本地模型文件名。从 ComfyUI 切换时先说明影响，经用户同意再同时传 `workflow=null`、`workflows=null`、`outputNodeId=null` 清除旧绑定。

## 仅 ComfyUI

1. 用 `app_settings` 的 `image_workflows` 传已登记的 `resourceId` 查目录。`config.offset` 翻页，`config.id` 读指定工作流的 `hash`、输出节点和建议映射。目录不提供完整图和私密路径。
2. 用 `app_role_scene_image_set` 修改 `workflows` 中的 person、background 或 reference。每项传目录 `id`、`hash`、`output`、`mapping` 和 `negativeMode`（keep、append 或 replace）。正向提示词指定 `mapping.prompt`，参考图另传 `mapping.image`。沿用已绑定图时省略 id，使用角色回读的 hash。保留未提交用途，单项传 null 解绑。切回旧图要显式传 `workflows` 为 null。核对 `mode`、`modeChanged` 与各用途映射。
3. `image_probe` 默认检查全部已绑定用途，`config.kind` 可指定一种。按 `probe.workflowChecks` 分别报告用途、工作流名称、版本摘要 `digest`、输出节点、缺失节点和状态。ready 表示检查通过，invalid 表示需修正，unbound 表示未绑定，unchecked 表示未检查或还要试画确认。单项通过仅说明所查用途。
