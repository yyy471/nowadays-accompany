# Nowadays 后端服务与原型说明

新增或修改功能前先看[后端开发规范](../../docs/specs/backend-development.md)。其中列出业务入口、持久化边界、故障恢复和相应的回归测试。

内置 Pi 工程助手随桌面分发，首次引入时自动为主角色启用。开发、工程集成测试与桌面构建前，在仓库根目录用 Node 24 执行 `.tools/node-v24/npm.cmd ci --prefix apps/pi-mcp`，独立安装 Pi SDK 子包。宿主默认使用同级 `pi-mcp`，可用 `NOWADAYS_PI_MCP_ROOT` 指定包含 `src/server.mjs` 和其运行依赖的子包根目录。在「设置 → 工程」配置独立模型池，或通过 GET、PUT `/v1/engineering/settings` 查看和保存。空池时主角色不加载工程工具。工程模型支持 OpenAI Chat Completions、Responses、Anthropic Messages、Gemini 及 Vertex。运行中可通过 `GET /v1/engineering/jobs` 查询，独立 SSE 入口为 `GET /v1/engineering/events`。`POST /v1/engineering/jobs/:jobId/cancel` 取消单项工程。[工程 MCP 接入与扩展点](../../docs/specs/role-config-and-activity.md#36-受托管工程-mcpdl-195)

这是新主线的 TypeScript 后端源码，对话与自主活动共用 Nowadays 节点执行循环，使用独立的 `backend` 依赖、CLI 和本机 HTTP／SSE API。最新功能进展与待办见 [当前状态看板](../../docs/STATUS.md)，首轮后端原型阶段收口记录见 [193 开发文档](../../docs/archive/01-backend-prototype/p5-prototype-delivery-guide.md)、[194 交付记录](../../docs/archive/01-backend-prototype/p5-prototype-delivery-record.md) 与 [195 整体独立复核](../../docs/archive/01-backend-prototype/p5-independent-review.md)。

在首轮 P5 原型之后，后端已补充角色活动状态控制（新建默认 `stopped`、同页停用与恢复）、模型／MCP／Skill 影响扫描与维护窗口协调、角色外观衣柜、对话自然句段与表情标注、语音统一协议及启停（`DL-149`）、ComfyUI 生图适配（`DL-150`）、消息接收与等待原因等能力；远程 MCP（`DL-115`）、真实外部模型／语音／生图服务联调与干净安装验证仍按记录单列。

## 1. 环境与安装

在 backend 目录操作。package.json 要求 Node.js >=24；当前实际验证为 Windows x64、Node 24.22.2，依赖版本固定在 package-lock.json。不要使用旧项目根目录的 node_modules。

```powershell
Set-Location D:\app\nowadays\accompany\apps\backend
node --version
npm ci
npm run typecheck
npm run build
```

`better-sqlite3` 为原生依赖，需与当前 Node ABI 匹配；本次使用已安装且实际运行通过的独立依赖，未宣称上述安装已在干净机器验证。开发入口通过 `tsx` 运行，需要开发依赖；桌面生产包使用编译后的 `dist` 和隔离的生产依赖，不依赖运行时 `tsx`。

`npm run build` 将 TypeScript 编译到 `dist`，并原样复制运行所需的 `application/extensions/runner.mjs` 和 `infra/process-launcher.mjs`。编译后可用 `node dist/main.js --app-root <目录> --preset-assets-dir <素材目录> --port 0` 启动；本地 MCP 入口是 `node dist/mcp/local-server.js`，需要设置 `NOWADAYS_WORKSPACE`。

桌面 Windows x64 交付在 `apps/desktop` 执行 `npm run package:win`。它先运行 `prepare:win`，将后端编译产物、生产依赖、Pi 子包、预置素材和校验后的 Node 运行时放入 `build-staging`，再运行[脱仓离线冒烟](../desktop/tests/packaging/packaged-backend-smoke.test.cjs)，通过后构建便携包。单独复核已有暂存时用 `npm run test:packaged`。测试将完整暂存复制到仓外含空格的临时路径，清理 Node 环境覆盖，使用包内 Node 启动后端。缺少暂存或平台不符会失败。便携 EXE 和干净 Windows 仍需单独验收。

本工作区可临时使用 P0 下载的独立 Node；这不是交付时必须依赖的目录：

```powershell
$nodeDir = (Resolve-Path '..\..\.tools\node-v24').Path
$env:PATH = "$nodeDir;$env:PATH"
node --version
```

## 2. 启动、检查与停止

选择 Nowadays 目录下的专用运行文件夹，下面的 `.nowadays` 被 Git 忽略。app-root 是运行根目录，实际数据在其 data/ 下；也可通过 NOWADAYS_APP_ROOT 设置。示例显式指定 app-root，防止操作其他数据。

```powershell
npm run dev -- --app-root .\.nowadays --port 3210
```

后端打印 `listening` JSON，固定监听 127.0.0.1。`--port 0` 由系统分配端口，取日志中的实际值。另开终端，在同一 backend 目录执行：

```powershell
npm run cli -- health
node --import tsx src/cli.ts --base-url http://127.0.0.1:3210 health
```

需要解析 CLI JSON 时使用第二种 node 直接调用形式，避免 npm 的命令提示文字。前台 Ctrl+C 请求停止；关闭后用同一个 app-root 启动以恢复原数据。客户端断开时后端仍运行，已有任务继续；显式退出后没有另设常驻服务。不要同时启动两个后端共用一个运行目录，完整多后端并发尚未验证。

## 3. 创建角色并配置模型

```powershell
$role = node --import tsx src/cli.ts role create --name 小今 --definition '@examples/role.md' | ConvertFrom-Json
$roleId = $role.roleId
$windowId = $role.defaultWindowId
node --import tsx src/cli.ts role get --role $roleId
```

用 `user-profile get` 读取「我的资料」，加 `--role <id>` 读取该角色的「我的身份」。用 `user-profile put --json @文件` 写入同一范围，角色级写入也要加 `--role <id>`。请求字段与修订冲突处理见[用户资料规范](../../docs/specs/role-config-and-activity.md#241-用户资料与角色使用方式)。

角色创建即获得默认窗口，初始活动状态为 `stopped`（`GET /v1/roles/:roleId/activity` 可查）。修改角色设定、绑定、语音、生图、外观与额度等角色级配置前，目标角色须处于 `stopped`（可用 `activity stop --role $roleId` / `activity resume --role $roleId` 启停）；设定修订使用 `role update --role <id> --definition @文件 --expected-revision <当前版本>`，身份和已有记录保留。

从 examples/model-anthropic.json、model-openai-chat.json、model-openai-responses.json 或 model-google-gemini.json 复制一份到 `.nowadays/model.json`，按实际服务修改 baseUrl；样例地址故意不可用。baseUrl 只接受 http/https，不能内嵌账号、查询串或片段，末尾斜杠会统一去掉；适配层按协议拼接 messages、chat/completions、responses 或 models/{model}:streamGenerateContent?alt=sse。google-gemini 同时支持 Vertex AI Express（`https://aiplatform.googleapis.com/v1/publishers/google`）、Google AI Studio（`https://generativelanguage.googleapis.com/v1beta`）与带项目路径的 Vertex AI；API Key 走 `x-goog-api-key` 请求头，也支持填 Google 服务账号 JSON 自动换取 Bearer 令牌。credentialRef 可为 `env:NOWADAYS_MODEL_API_KEY` 或 `file:<密钥文件绝对路径>`。环境引用应在启动后端前设置，后端进程才能读到；密钥不要放入样例或提交。

也可以在 `POST /v1/resources` 或 `PATCH /v1/resources/:id` 时直接提交 `secret`（只写）。创建时资源与密钥在同一事务落库；更新时省略 `secret` 保留、`null` 清除、字符串替换。直填密钥与 `credentialRef` 二选一，同时提供返回 `RESOURCE_CREDENTIAL_CONFLICT`。已存密钥只在同一服务内沿用：协议或 origin 变化时，省略 `secret` 会返回 `RESOURCE_CREDENTIAL_STALE`，需要重新填写密钥或显式清除；同站点换路径仍可保留。读接口只返回 `credential.status`（`stored` 已保存、`reference` 引用、`missing` 未配置、`unavailable` 不可解密）和 `resolvable`，不回明文。密钥用应用目录下的主密钥加密后存于 app 库；这是原型阶段的本地静态加密，同账户进程仍可读取主密钥，桌面打包与跨重启验证后再决定是否改用系统密钥链。

已保存服务可直接按资源探测：`POST /v1/resources/:resourceId/models` 列模型，`POST /v1/resources/:resourceId/model-test`（body `{ "model": "..." }`）测试连接。测试记录带资源归属和配置指纹；密钥替换后旧结果在资源视图中标为 `lastTest.stale=true`，地址或协议变化会清空该资源的旧测试。新建服务仍可用 `POST /v1/model-services/models` 与 `/test` 临时探测，候选 `secret` 只用于本次请求、不落库。列模型请求 20 秒超时、连接测试 60 秒超时，均拒绝跟随重定向；列表响应不是 `{ "data": [...] }` 时返回 `MODEL_LIST_INCOMPATIBLE`，与空列表区分。

```powershell
Copy-Item examples/model-anthropic.json .nowadays/model.json
# 编辑 .nowadays/model.json 后继续。
$model = node --import tsx src/cli.ts resource create --kind model --json '@.nowadays/model.json' | ConvertFrom-Json
$modelId = '填写服务实际模型ID'
$service = (Get-Content .nowadays/model.json -Raw | ConvertFrom-Json).config
$service | ConvertTo-Json -Depth 10 | Set-Content .nowadays/model-service.json -Encoding utf8NoBOM
node --import tsx src/cli.ts model models --json '@.nowadays/model-service.json'
node --import tsx src/cli.ts model test --json '@.nowadays/model-service.json' --model $modelId
```

以上获取列表、测试连接会实际请求所配服务，测试连接会调用模型；不属于离线验收。列表端点不受服务支持时，可手动填写模型 ID。历史真实证据只覆盖 DeepSeek Anthropic Messages，其他协议只有离线／本地模拟证据。

用角色绑定指定对话模型和后台记忆模型；`binding put` 替换整个绑定列表（支持 `expectedRevision` 并发保护），修改时保留已有 MCP／Skill 条目；开始对话与自主活动前别忘了调用 `activity resume --role $roleId` 恢复角色活动：

```powershell
@{ bindings = @(
  @{ capability='chat_model'; resourceId=$model.resourceId; modelName=$modelId; enabled=$true },
  @{ capability='memory_model'; resourceId=$model.resourceId; modelName=$modelId; enabled=$true }
) } | ConvertTo-Json -Depth 10 | Set-Content .nowadays/bindings.json -Encoding utf8NoBOM
node --import tsx src/cli.ts binding put --role $roleId --json '@.nowadays/bindings.json'
node --import tsx src/cli.ts activity resume --role $roleId
```

上述写文件命令使用 PowerShell 7 的 utf8NoBOM，避免 JSON 文首 BOM；也可使用编辑器保存为无 BOM UTF-8。

## 4. 本地 MCP 和通用 Skill

内置 `nowadays-browser` 使用本机 Chrome 或 Edge，首次全局启用，需在角色配置里单独开启。设置 → MCP 可查看自动检测、指定浏览器程序并为活动角色打开登录窗口。各角色使用独立的 `roles/<roleId>/browser/`。本机专属接口与错误处理见[角色配置和资源规范](../../docs/specs/role-config-and-activity.md)。

复制 examples/mcp-local.json，替换绝对路径占位符。command 是实际 node.exe 路径；tsx loader 使用绝对 file URL，使工具在角色 workspace 工作目录中也能加载后端依赖。角色 workspace 为 `.nowadays/data/roles/<roleId>/workspace`，由创建角色自动建立。

```powershell
$mcp = Get-Content examples/mcp-local.json -Raw | ConvertFrom-Json
$mcp.config.command = (Get-Command node).Source
$mcp.config.args = @('--import', ([Uri](Join-Path $PWD 'node_modules/tsx/dist/loader.mjs')).AbsoluteUri, (Join-Path $PWD 'src/mcp/local-server.ts'))
$mcp.config.env = @{}
$mcp | ConvertTo-Json -Depth 10 | Set-Content .nowadays/mcp.json -Encoding utf8NoBOM
$mcpResource = node --import tsx src/cli.ts resource create --kind mcp --json '@.nowadays/mcp.json' | ConvertFrom-Json
$skill = Get-Content examples/skill.json -Raw | ConvertFrom-Json
$skill.config.sourcePath = (Resolve-Path examples/skills).Path
$skill | ConvertTo-Json -Depth 10 | Set-Content .nowadays/skill.json -Encoding utf8NoBOM
$skillResource = node --import tsx src/cli.ts resource create --kind skill --json '@.nowadays/skill.json' | ConvertFrom-Json
$bindings = Get-Content .nowadays/bindings.json -Raw | ConvertFrom-Json
$bindings.bindings += @{ capability='mcp'; resourceId=$mcpResource.resourceId; enabled=$true }
$bindings.bindings += @{ capability='skill'; resourceId=$skillResource.resourceId; enabled=$true }
$bindings | ConvertTo-Json -Depth 10 | Set-Content .nowadays/bindings.json -Encoding utf8NoBOM
node --import tsx src/cli.ts binding put --role $roleId --json '@.nowadays/bindings.json'
```

上例只启用工作空间工具。已有本地 MCP 资源继续使用原入口，无参数或传入 `--mode workspace` 均只提供 `workspace_read`、`workspace_write`、`workspace_search`。需要本机命令时，单独创建使用同一启动程序与脚本的资源，在参数末尾追加 `--mode`、`command`。该模式只提供 `command_run`，以当前用户权限执行命令，可访问工作空间外的文件。两个模式的握手名均为 `nowadays-local-tools`。角色按资源分别启停，已执行的原任务链保留资源至链结束。

普通 MCP 连接只传资源显式配置的环境与 SDK 平台默认项。角色调用自动写入实际 `NOWADAYS_WORKSPACE`，连接探测使用临时目录。直接在后端目录运行 `npm run mcp:local` 或 `npm run mcp:local:command` 时，需先将 `NOWADAYS_WORKSPACE` 指向已存在的目录。命令子进程只获取解析后的工作空间、前置当前 Node 目录的 `PATH`，以及平台可用项（Windows 的 `SystemRoot`、`ComSpec`、`PATHEXT`、`TEMP`、`TMP`，其他平台的 `HOME`、`TMPDIR`、`LANG`）。

Skill 使用通用 `目录名/SKILL.md`，正文按需加载。请将包与角色工作区或当前工程目录放在互不包含的目录中。普通角色与 Pi 的脚本通过 Node `--permission` 读取包内资源、读写本次工作空间，禁止派生子进程。启动时显式传入的环境项为 `NOWADAYS_SKILL_DIR`、`NOWADAYS_WORKSPACE` 和 Windows 上存在的 `SystemRoot`。

[阅读书架示例](./examples/reading-shelf.mjs)也是本地 stdio MCP。将资源的 `command` 设为 Node 24 可执行文件，`args` 设为该示例文件的绝对路径，并在资源环境变量 `NOWADAYS_READING_SHELF` 中填入书目的 JSON 数组。例如 `[{"title":"信鸽协议","url":"https://www.rfc-editor.org/rfc/rfc1149.txt"}]`。书架从指定的 HTTPS 纯文本或 Markdown 原站读取，角色可选篇、选段和续读。另绑定工作空间工具即可由角色自行写笔记。角色库登记模型实际收到的原文、页面版本及 UTF-16 区间。书目与 MCP 配置无需模型密钥。

## 5. 对话与查询

```powershell
$submissionId = [guid]::NewGuid().ToString()
node --import tsx src/cli.ts message send --role $roleId --window $windowId --content '你好，请记住我们今天开始共同生活。' --submission-id $submissionId
node --import tsx src/cli.ts message list --role $roleId --window $windowId
node --import tsx src/cli.ts task list --role $roleId
node --import tsx src/cli.ts memory status --role $roleId
node --import tsx src/cli.ts autonomy status --role $roleId
```

send 只登记输入并返回执行关联，不等待完整答复；稍后查询历史或订阅 SSE。重试同一发送使用同一 submissionId；新的消息使用新编号。HTTP 路由及请求体分别见 [routes.ts](./src/http/routes.ts)、[schemas.ts](./src/http/schemas.ts)，CLI 参数见 [commands.ts](./src/cli/commands.ts)。事件流使用 `events --role <id> --window <id> --after <游标>`，首次订阅可省略 after；正常聊天、输入状态和新消息中断仍按已有契约执行。

- 消息列表默认返回窗口最近一页，`before` 向历史翻页，`after` 保持向前续读；响应同时返回本页句段、未完成回复快照和与读取同一快照边界的 `cursor`，进入窗口后用 `after=cursor` 建立 SSE 即可续接终态与晚到媒体。断线重连同时带 `after` 与 `Last-Event-ID` 时从较新的游标继续，不重放已收到的事件。
- `segments` 为 `message_segments` 表中的自然段（含稳定 `segmentId`、原文范围、台词／旁白类型、回复时服饰及已标注差分），`activeReply` 在回复生成中给出 `messageId`、`executionId` 与已产生的文字；生成期间句段不提前发布，桌面先显示一个进行中的气泡。单条消息及句段可用 `GET /v1/roles/:roleId/windows/:windowId/messages/:messageId` 读取；流事件新增 `message_segments`（正文句段确定）与 `segment_annotations`（表情差分晚到），两者均按游标重放。
- 角色当前服饰有差分时，回复提交后会异步调用同一对话模型为句段选择差分；调用计入 `model_calls`／`call_metering`，用户对话不扣自主点数，自主任务先过额度，适配器与凭据初始化在扣点之前，初始化失败不计调用；扣点与调用登记在同一事务内完成，登记失败不消耗额度。没有服饰、没有差分、额度不足或标注失败时只保留文字和句段。[213 方案](../../docs/archive/03-appearance-and-performance/conversation-performance-backend-plan.md) · [217 复核修复](../../docs/archive/03-appearance-and-performance/conversation-performance-review-fixes.md)

### 音色与语音合成

- **配置与开关**：音色服务支持旧 IndexTTS 路径协议和 `nowadays-tts-v1` 统一协议。`GET/PUT /v1/roles/:roleId/voice` 读取或保存 `enabled`、`baseUrl`、`protocol`、`voiceSource`（`reference` 参考音频或 `preset` 预置音色）、`capabilities`、`language`、`speed`、`emoAlpha`；`PUT /v1/roles/:roleId/voice/enabled` 单独切换角色语音启停（停用保留现有配置，`DL-149`）；旧请求的 `referenceAssetId` 保持原含义。`POST /v1/roles/:roleId/voice/probe` 读取 `{baseUrl}/health` 的能力与就绪状态，就绪且声明预置音色时返回 `{baseUrl}/voices` 列表。
- **参考音频与试听／合成**：`POST /v1/roles/:roleId/voice/reference` 用 `multipart/form-data` 的 `file` 字段导入 WAV／MP3／FLAC／OGG 参考音频（≤32 MiB），返回受管 `assetId`；`GET /v1/roles/:roleId/voice/references` 列出已导入音频并标记当前引用，`DELETE /v1/roles/:roleId/voice/references/:assetId` 删除未使用的音频（正在使用时返回 409 `VOICE_REFERENCE_IN_USE`，文件清理失败返回 `fileRemoved=false` 供重试）。`POST /voice/preview` 用 `text` 和可选候选 `config`（或兼容平铺字段）试听且不落库；`POST /windows/:windowId/segments/:segmentId/speech` 为台词句段返回音频，旁白返回 400 `VOICE_SEGMENT_NOT_SPEAKABLE`（语音已停用时返回 `VOICE_DISABLED`）。
- **统一协议与旧协议边界**：统一协议调用 multipart `/tts`（克隆上传受管参考音频与可选原文，预置传 `voice_id`），语言按服务声明传递，语速在 0.1–10 内按声明收敛且声明须包含 1.0；统一协议请求不跟随重定向，3xx 返回 502。上游返回 404 且带 `code: VOICE_NOT_FOUND`／`PRESET_VOICE_NOT_FOUND` 时映射为 409 `TTS_VOICE_UNAVAILABLE`，单纯 404 按通用失败处理；切服务后参考模式未确认前试听和合成返回 `VOICE_REFERENCE_MODE_REQUIRED`。旧协议调用 `POST {baseUrl}/tts` JSON（`lang` 限 `zh`／`en`／`ja`／`es`／`ar`，语速 `duration_factor` 限 0.5–2）。
- **校验与错误映射**：`baseUrl` 允许路径前缀，拒绝查询串、片段和账号信息。响应须为完整 PCM WAV（校验 RIFF 块边界、格式字段与数据帧对齐），单次响应上限 16 MiB，拒绝非 WAV 时关闭上游连接；服务错误映射 502，连不上 503，超时 504，调用取消 499。[218 记录](../../docs/archive/03-appearance-and-performance/tts-implementation-record.md) · [221 统一接入记录](../../docs/archive/03-appearance-and-performance/tts-unified-implementation.md) · [246 语音启停](../../docs/archive/04-role-settings-and-media/role-voice-toggle.md)

### 生成过场图

- **服务与任务接口**：生图服务配置与角色生图参数分别由 `/v1/image-services`（列表/创建/修改/`probe`）与 `/v1/roles/:roleId/scene-image`（读取/保存/`probe`/`preview`）管理，首版支持 ComfyUI 适配（[248 适配记录](../../docs/archive/04-role-settings-and-media/comfyui-adaptation.md)）。过场图任务从已保存回复发起，`POST /v1/roles/:roleId/windows/:windowId/messages/:messageId/scene-images` 接受 `idempotencyKey` 与可选 `layerMode`（`background`／`full_scene`），同幂等键复用返回 200、新建返回 201。状态流为 `queued → planning → generating → succeeded`（失败为 `failed`），`GET .../scene-images/:taskId` 与 `GET .../scene-images/assets/:assetId` 校验角色/窗口/文件归属；消息分页与详情返回 `sceneImages`，状态变化通过 `scene_image_task` 流事件按游标重放，重启会把未完成任务结算为 `SCENE_IMAGE_INTERRUPTED`。
- **规划、锚点与安全落盘**：规划默认用角色对话模型（无绑定或初始化失败回退固定规划器，非法句段区间或冲突图层直接拒绝 `SCENE_IMAGE_PLAN_INVALID`）。接收任务时锁定服务快照、超时与锚点，站点变更时以 `SCENE_IMAGE_SERVICE_CHANGED` 失败；`full_scene` 拼接服饰 `home` 参考图与基础/服饰锚点，`background` 不传参考图。生成上限取服务 `timeoutMs`（默认 180 秒，超时记 `SCENE_IMAGE_GENERATION_TIMEOUT`），写盘排他创建、失败清理并复查取消；未配生图服务走本地假生成器，配置 ComfyUI 时走真实适配器，真实联调与自动触发规则仍待验证。

## 6. 数据布局与验收

```text
<app-root>/data/app.sqlite
<app-root>/secrets/master.key
<app-root>/data/roles/<roleId>/business.sqlite
<app-root>/data/roles/<roleId>/execution.sqlite
<app-root>/data/roles/<roleId>/workspace/
<app-root>/data/roles/<roleId>/voice/
<app-root>/data/roles/<roleId>/scene-images/
```

业务库保存正式身份、状态、消息、记忆、任务和调用事实；execution.sqlite 为图检查点，不替代正式业务数据。`secrets/master.key` 是模型服务直填密钥的本地加密主密钥，首次保存密钥时生成；备份时应保留整个 app-root（至少 `data/` 与 `secrets/`），丢失主密钥后已保存密钥会显示为不可解密，需要重新填写。备份时先停止后端，不要只复制其中一个 SQLite 文件。

```powershell
npm run accept:offline
```

统一离线入口在 Node 24 下运行，也可执行 `npm run accept:offline`。测试按 `tests/{unit,integration,acceptance,fixtures}/` 分层组织，工程脚本按 `scripts/{verify,eval}/` 分类；入口依次运行类型检查、交付回归、当前正式测试（递归收集并校验最低文件与用例数）、真实进程／CLI 重启冒烟，以及 P2～P5 定向场景。每次运行在仓库根目录 `test-results/backend-acceptance/p5-.../` 下保存 summary.json、源码哈希、逐步日志和业务报告。失败、报告缺失或用例数量不完整均返回非零退出码。

命令使用本机回环 HTTP、子进程和临时数据。最新报告见[当前状态看板](../../docs/STATUS.md)，首轮交付与既往复验见 [194](../../docs/archive/01-backend-prototype/p5-prototype-delivery-record.md) 和 [283 第 26 节](../../docs/archive/06-workflow-simplification/workflow-simplification-independent-review.md#26-306-补修独立复验)。

### RP 离线对照与上线门禁

在 `apps/backend/` 用 Node 24 运行。命令只处理本地文件与离线样例。运行计划不发起模型请求，真实采样、人工评分与供应商计量需单独留证。

```powershell
node --import tsx scripts/eval/rp-phase7.mjs plan
node --import tsx scripts/eval/rp-phase7.mjs redlines
node --import tsx scripts/eval/rp-phase7.mjs blind samples.json ../../test-results/rp-blind
node --import tsx scripts/eval/rp-phase7.mjs gate evidence.json
node --import tsx scripts/eval/rp-phase7.mjs prefix
```

1. `plan` 可选传入 JSON 文件。先冻结 `design` 的三档 `models`、`resources`、`samples` 和 `margin`，后续命令使用相同设计。默认 144 个单元各采样三次，五分制非劣效界值为 0.2。默认的离线模型名仅供制表。
2. `redlines` 执行十二套固定剧本及历史反例，输出 `fixed`、`history`、执行明细和红线结论。漏跑、跳过和意外失败均阻断通过。报告仅证明本次运行所覆盖的路径。
3. `blind` 接收 `{ design, records }`。每条记录提供计划中的 `runId`、实际 `controls`、实际 `armConfig` 和用户可见的 `performance` 数组，每行至少有 `text`。完整四组产生 648 对。只分发 `packet.json`，另存 `private-key.json` 和原始评分。每份评分含匿名任务 `id`、`reviewer`、`left` 和 `right` 两份八项整数评分，可用 `breaks` 数组标注 `side`、`position`、`reason`。非群聊双方的 `group` 可填 `null`。
4. `gate` 接收 `{ design, key, ratings, evidence }`，其中 `key` 为解盲键内容。各档证据含 `tier`、`designId`、`modelVersion`、`config` 及各组测量，候选组另附同条件 `redLines`。完整字段与边界样例见 [门禁测试](./scripts/eval/rp-gates.test.mjs)。同一配对先合并复评，再按剧本等权计算 95% 置信区间。供应商读缓存 token 与可缓存字符数分列。没有任何档位准入时命令非零退出。按档读取 `decision`，程序不改线上配置。
5. `prefix` 默认关闭。传入含 `{"enabled":true}` 的文件可比较离线样例，也可传入 `trial` 复核独立请求快照、换人顺序及实测数据。报告只输出汇总与停止原因。结构复用收益不能证明真实命中或成本收益。

可选语音会话由 `VoiceService.createPublishedSpeechStreamer` 按窗口创建。传入发布锚点与递增的 `generationId`，实际开声时通知 `audioStarted`，跳句或退出时调用 `cancel`。现有桥接均沿用整段 WAV 接口，支持输入流、音频流和取消的适配器才可开启流式会话。

## 7. 单角色迁移

在 `apps/backend/` 使用 Node 24。分别停止源端和目标端对应的后端进程。先在源安装导出，将生成的 JSON 文件带到目标安装，然后做一次预检。下列 PowerShell 示例中的目录和角色编号需换成实际值，导出目录应已存在。

```powershell
$sourceRoot = 'D:\Nowadays-Source'
$targetRoot = 'D:\Nowadays-Target'
$roleId = '<角色实例 ID>'
$packageFile = 'D:\Transfer\role.json'
npm --silent run role:transfer -- export --app-root $sourceRoot --role $roleId --out $packageFile
$preview = npm --silent run role:transfer -- preflight --app-root $targetRoot --in $packageFile | ConvertFrom-Json
$preview | Select-Object roleId, relation, requiresChoice
$preview.bindings | Format-Table key, capability, sourceResourceId, modelName, enabled
```

若要重新绑定服务，创建 UTF-8 编码的 `mapping.json`。键是预检中该用途的完整 `bindings[].key`，值是目标安装已有的服务 ID。例如 `{"chat_model:<预检给出的摘要>":"<目标模型服务 ID>"}`。模型、MCP、Skill、语音与生图按类别检查。源端的模型或工具密钥由目标安装自行配置。省略映射的绑定在预检的 `unresolved` 中可见，导入后可在角色配置中补齐。

```powershell
$mapFile = 'D:\Transfer\mapping.json'
$preview = npm --silent run role:transfer -- preflight --app-root $targetRoot --in $packageFile --map $mapFile | ConvertFrom-Json
$preview | Select-Object relation, requiresChoice, unresolved
npm --silent run role:transfer -- apply --app-root $targetRoot --in $packageFile --map $mapFile --token $preview.token
```

`new` 表示目标没有该角色，`same` 表示经历相同，`package-ahead`、`local-ahead` 表示可核验的单向发展。分化为 `diverged`，无法证明关系为 `unknown`。当 `requiresChoice` 为真时，阅读预检后在最后一条命令末尾加 `--choice local` 以沿用本机，或加 `--choice package` 以采用包中整条时间线。若不使用映射文件，预检和应用都省略 `--map`。

预检后包、角色数据或映射服务发生变化会返回 `ROLE_TRANSFER_PREFLIGHT_STALE`，重新预检即可获得对应版本的确认令牌。`INSTALLATION_BUSY` 表示该安装的后端或另一条维护命令持有锁。导入角色保留原身份、窗口历史、笔记和受管素材，初始状态为停止。恢复活动后使用目标端绑定。已执行的调用和任务用量可查，在途执行按中断归档。发布意外中断后，下次启动或维护命令会按日志完成恢复。[设计与独立复核](../../docs/archive/09-role-runtime-and-transfer/role-runtime-and-transfer.md)
