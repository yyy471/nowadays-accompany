# 语音、过场图和外观

先用 app_media_services_list 查可用服务。app_role_records_query 的 voice、scene_image 分别返回角色配置。全局媒体服务增删改走设置页。服务探测、角色启用和最终生成分别报告。

- 语音先核实服务与引擎，再查角色开关、参考音频、文本或预设和语言。用角色语音页试听实际短句。app_role_voice_toggle 可切换已有配置，缺少服务或参考时先准备对应项。删除引用前核实正在使用的角色与任务。
- 生图先核实服务、模型及当前服饰参考，再查触发条件、基础描述和提示词。用角色过场图设置试画，按需用 app_role_scene_image_set 修改。已开始的任务可能仍使用旧参考，回读下一次请求。试画会实际调用服务。
- 通过 `app_settings` 的 `image_workflows` 传已登记的 ComfyUI 服务编号 resourceId 查目录。用 config.offset 翻页，用 config.id 读取指定工作流的 hash、输出节点和建议映射。目录不提供完整图和私密路径。
- 用 `app_role_scene_image_set` 修改 workflows 中的 person、background 或 reference。每项传目录 id、hash、output、mapping 和 negativeMode（keep、append 或 replace）。正向提示词指定 mapping.prompt，参考图另传 mapping.image。沿用已绑定图时省略 id，使用角色回读的 hash。未提交的用途保留，单项传 null 解绑。切回旧图要显式传 workflows 为 null。回读 mode、modeChanged 与各用途映射。
- `image_probe` 默认检查全部已绑定用途，也可用 config.kind 指定一种。按 probe.workflowChecks 分别报告用途、工作流名称、实际版本摘要 digest、输出节点、缺失节点和状态。ready 表示检查通过，invalid 表示需修正，unbound 表示未绑定，unchecked 表示未检查或还要试画确认。单项通过只证明所查用途。不要把连通、读取目录或节点检查当成试画成功。
- 在角色配置 → 外观按套管理主页立绘、表情、参考图。导入前预览用途，文件名不能代替用户选定的位置。新传图片与删除受引用素材的活动限制不同。

主角色使用 `app_settings` 的 voice_probe 或 image_probe 时传 roleId、resourceId，后者为已保存服务编号。语音看 ready、引擎和可用音色，生图核对 reachable、workflowReady、missingNodes 和 models。给普通角色保存语音时用 voice_save，传 roleId、config，保留 serviceId、ttsEngine、voiceSource、language、speed 等现有字段。音源可以选已核实的 preset 音色，或选择角色已有的 referenceAssetId。全局连接地址与密钥不放在角色设置里。保存后回读并区分服务可用、角色启用与真实试听结果。
