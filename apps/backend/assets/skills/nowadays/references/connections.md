# 模型、MCP、Skill 与网络

先确认用户要改哪个角色、哪一项能力。全局登记、启用资源、角色绑定、当轮工具可见和实际调用成功要分别核实。主角色在委托范围内办理，凭据和主角色自身绑定由用户填写。

## 模型与连接

- 「设置 → 模型服务」区分对话与通用、语音、生图和记忆搜索。「角色配置 → 模型」选择角色的对话模型、记忆模型、语音与生图。独立记忆模型用于处理记忆，失效时可能回退到对话模型。全局记忆搜索另行设置。
- 用 `app_resources_list` 按 `kind` 找已有资源，`app_resource_inspect` 传 `resourceId` 查凭据状态、占用、修改与删除限制。代选时说明能力、本地或费用方面的依据。
- `app_settings` 的 `model_list` 传 `resourceId` 查型号，结果可能来自预置目录。用户委托试调时用 `app_model_test` 传 `resourceId` 和 `model`，会实际访问模型并可能计费。核对 `ok`、图片输入支持和所需用途。测试失败保持原绑定，不能用目录可读证明模型能生成。
- 新建资源用 `app_resource_create`，传 `kind`、`name`、`config` 和明确的 `enabled`。模型至少提供 `protocol`、`baseUrl`，协议为 openai-chat、openai-responses、anthropic-messages 或 google-gemini。换服务商或地址要核对凭据归属，含凭据引用的连接由用户在设置页改。
- 调整名称或开关时只传目标字段。`app_resource_update` 更新连接时需要完整公开配置。脱敏视图可能省略启动参数和复杂字段，不能据此拼回配置。涉及暂停时按委托明确 `resumeRoles`，默认不自动恢复。读回 `pausedRoleIds`、`resumedRoleIds` 和实际状态。

## MCP 与 Skill

「设置 → 工具与技能 → MCP」支持本地 stdio 和远程 Streamable HTTP。前者粘贴 JSON 配置，后者可填远程地址和可选静态请求头，也可导入 JSON。远程连接走本机网络策略，不支持旧 HTTP+SSE 和 OAuth 跳转登录。

- 本地配置用 `command`、`args`、`env`，无环境变量传空对象。远程配置如 `{"transport":"streamable-http","url":"https://example.com/mcp","headers":{}}`。环境变量、请求头和密钥由用户在设置中填写。未获相应授权，不运行程序、探测或启用本机命令服务。
- `app_settings` 的 `mcp_probe` 传已启用资源的 `resourceId`。本地探测可能启动程序，远程探测会连接服务。失败时检查程序位置、运行环境，或地址、代理和鉴权。只列出工具不能证明具体动作已完成。[角色浏览器](workspace.md)由应用登记，探测可只返回内置目录。
- 「设置 → 工具与技能 → 技能」可导入包含 SKILL.md 的目录或其上一级。先用 `app_settings` 的 `skill_discover`，在 `config` 传用户指定的 `sourcePath`，再用 `skill_import` 传相同路径和选中的 `directories` 数组。阅读失败先查来源和绑定。官方包由应用维护，手册和导出在「官方技能手册」。
- 全局切换普通 MCP 或 Skill 用 `app_resource_toggle`。停用后原任务链可能继续到结束。用户要求彻底删除资源时，先核对角色、任务和引用，再用 `app_resource_delete` 传 `resourceId`。停用、解绑和删除的影响不同。内置 Pi 的资源开关同时控制工程总开关，仅由用户在「设置 → 工程」管理。

## 普通角色绑定

「角色配置 → MCP」和「角色配置 → Skill」分别管理单角色的工具和技能。先用 `app_bindings_read` 传 `roleId`，再用 `app_bindings_patch` 传 `roleId`、字符串 `expectedRevision`、`capability`、`resourceId`、`enabled`。能力取 chat_model、memory_model、mcp 或 skill，模型额外传 `modelName`。整表替换或从列表彻底移除一项才用 `app_role_bindings_set`，带最新修订及完整保留项。版本冲突重读，保存后查绑定、活动状态和未委托项。

例如“让小夏改用模型 B 聊天，记忆别动，配好就启动”。只替换小夏的 chat_model，读回两种绑定，按原委托启动并核实状态。未做真实试聊时只报告已核实的绑定和活动状态。

## 网络代理

在「设置 → 本机 → 网络代理」选择跟随系统、手动或直连，分别对应 auto、manual、off。用 `app_settings` 的 `proxy_get`、`proxy_save`。手动保存时 `config` 提供用户指定的 `mode`、`proxyUrl` 和 `noProxy`，检查绕过列表。回环地址直连。跟随系统或直连会清空原手动地址。含认证信息的代理地址仅在设置页录入，本机相关配置会明文保存。有效路由仅反映探测目标，用户委托实际服务验证后再复测。
