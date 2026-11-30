# Vertex 连接与过场图失败排查记录

记录日期：2026-11-30。两项临时补丁已经按用户要求回滚，以下为待开发排查依据。

## Vertex 请求间歇失败

- 2026-11-28 晚，角色使用 `gemini-4-hydrogen` 对话时，部分请求成功，部分在约 10 秒后失败。失败记录为 `MODEL_REQUEST_FAILED`，诊断原因是 `TypeError`，无 HTTP 状态，也无模型用量。模型为 `gemini-3.8-flash` 的自主调用出现过相似现象。
- 对 Google Vertex 官方域名的无密钥对照中，Node.js 直连 5 次均约 10.7 秒后返回 `UND_ERR_CONNECT_TIMEOUT`。通过当时 Windows 系统配置的本地 HTTP 代理，5 次并发及 3 次顺序请求均得到 Google HTTP 401。请求没有携带密钥，401 表示这些请求到达了 Google。
- 桌面托管后端从 Electron 启动进程继承环境变量。模型请求使用 Node.js `fetch`，代码没有主动读取 Windows 系统代理。系统代理与进程代理环境变量的配置可能不同。
- 基于失败耗时与对照结果，连接路径是值得优先检查的原因。业务失败记录只包含 `TypeError`，没有保存底层 `cause.code`，因此尚不能证明每次失败均为直连超时。部分 3.8 Flash 请求已返回用量后失败，其流式中断原因也未查明。
- 涉及代码：桌面后端启动在 [main.cjs](../../../apps/desktop/electron/main.cjs)，模型连接在 [protocols.ts](../../../apps/backend/src/model/protocols.ts)，流读取在 [sse-reader.ts](../../../apps/backend/src/model/sse-reader.ts)。此前补充的对话错误分类记录仍保留。

## Gemini 4 过场图方案被截断

- 2026-11-29 凌晨，角色使用 `gemini-4-hydrogen` 生成过场图时，连续七次任务失败，错误为 `SCENE_IMAGE_PLAN_INVALID`，摘要为“规划模型调用未完成”。
- 对应模型调用均记录 `INCOMPLETE_RESPONSE`，Google 返回 `MAX_TOKENS`，输出用量均为 1,800 Token。最近一次上游用量包含 1,797 个思考 Token 和 3 个候选输出 Token。任务在画面规划阶段终止，尚未进入 ComfyUI 生图。
- 当时对话模型的 Vertex 安全阈值配置为“关闭”。画面规划复用对话模型，序列化路径会带入对应安全设置。上述失败记录的终止原因为 `MAX_TOKENS`，未显示安全过滤拦截。ComfyUI 的图像生成属于独立服务，使用其自身配置。
- 当前 [model-planner.ts](../../../apps/backend/src/scene/model-planner.ts) 的默认输出上限为 900 Token，带文本锚点且非背景模式时为 1,800 Token。曾针对 Gemini 4 临时提高到 8,192 Token，定向离线回归通过，但真实生图未验证；该调整已经回滚。

上述观察不能保证更换代理或增加输出额度后所有调用都能成功。后续可根据实际请求、模型思考预算和服务端终止原因设计修复，并分别验证网络链路、规划输出和 ComfyUI 生成。

## 2026-11-30 补查与实施范围

### Vertex 请求与响应独立排查

在本地开发数据中，Gemini 4 的三次主对话请求失败用时 10.32～10.64 秒，均无 HTTP 状态与用量，持久事件标为 `TypeError`。同一时间窗内，Gemini 3.8 Flash 的另三次主对话失败已有用量，用时 7.66～19.92 秒，原记录无可辨别的中断原因。前一组与连接超时对照的时间吻合。后一组至少已收到上游的一部分响应。

使用当前 [HttpModelAdapter](../../../apps/backend/src/model/protocols.ts) 和离线传输桩做故障注入。模拟响应头前抛出带 `UND_ERR_CONNECT_TIMEOUT` 的 `TypeError`，以及接收 HTTP 200 和用量帧后抛出带 `UND_ERR_SOCKET` 的 `TypeError`。两者都变成 `MODEL_REQUEST_FAILED`，错误详情均只剩 `TypeError`，`cause.code` 丢失。第二种路径已发布 `usage`，错误详情仍缺少已收到的 HTTP 200。当前代码能证明诊断信息丢失，真实请求底层失败码仍需重跑确认。

| 步骤 | 排查与验收 |
| --- | --- |
| 固定请求与入口 | 使用桌面托管后端的实际 Node 版本和模型绑定路径，按模型核对 Express／global／手选地区及测试连接保存的入口。记录官方主机、地区和代理是否启用。用无密钥请求从直连和获准使用的代理分别验证应答。 |
| 补齐分阶段诊断 | 在响应头、SSE 读取与模型终止处记录安全的结构化信息。包含连接及读流阶段、白名单 `cause.code`、HTTP 状态、首包时间、是否收到正文和用量、终止原因及耗时。凭据、请求正文、完整敏感 URL 和原始异常文本留在日志字段之外。 |
| 同配置对照 | 使用同模型、入口和输入做最小流与较长流，先用离线桩覆盖 DNS／连接超时、HTTP 错误、收到用量后断流和正常结束，再用桌面真实请求复核。代理和地区是否需要改动，以诊断结果决定。验证主对话和自主调用，保留可关联但脱敏的结果。 |

完成标准是能对复现的失败区分响应头前、响应头后及模型正常或异常结束，并用运行记录验证修复方向。该项独立评价，与过场图输出额度分别验收。

### 过场图规划输出预算 16k

用户确认将过场图模型的输出上限提高到 16k。按项目现有十进制 Token 口径，`16k` 落为 `maxOutputTokens: 16_000`。调整在 [ModelSceneImagePlanner](../../../apps/backend/src/scene/model-planner.ts) 的文本规划请求生效，覆盖手动与自动、纯背景和人物场景。使用现有模型能力约束判断实际可用额度。原有明确传入的覆盖值用于定向测试或调用者显式配置。ComfyUI 继续接收经校验的画面规划与既有生图配置。产品决定见 [DL-207](../../161-digital-life-direction-decisions.md#dl-207-过场图模型规划的输出上限提高到-16k)。

1. 离线回归验证默认值在场景分支及协议序列化中正确到达上游。保留对 `MAX_TOKENS`、不完整 JSON、取消及维护状态的结算。
2. 真实 Vertex 对照使用同模型和相同场景规划输入，分别记录思考与候选输出用量、终止原因和 JSON 校验结果。只有规划完成后才检查 ComfyUI 任务提交、图片返回和舞台显示。
3. 分别记录离线验证、真实服务结果及独立复核。

### 2026-11-30 阶段实施与复验

- 过场图文本规划默认预算已调整为 16,000 Token，显式覆盖和绑定模型上限继续生效。过场图规划 22 项离线测试通过。本次尚未调用真实 Vertex 或 ComfyUI。
- 底层 HTTP 与 SSE 已增加阶段、HTTP 状态和白名单 `causeCode`，通过响应头前与流正文断开的离线测试。运行任务的诊断持久化与桌面真实复验继续推进。
- 对话失败事件现可保存安全的请求阶段、HTTP 状态和白名单原因码。单元与离线集成注入覆盖响应头前、HTTP 错误、已接收响应头但无正文、部分正文后断流及输出截断。未回填历史记录。真实桌面托管后端对照仍待复验。
- 使用仓库 Node 24.22.2 发出无凭据根路径探测，当前进程未配置环境代理。Vertex global 和 us-central1 官方主机分别在 1,980 ms、1,823 ms 返回 HTTP 404，确认本次请求建立连接并收到 HTTP 响应。该探测未运行模型或读取 SSE。早期失败的具体原因仍待同配置复现。

### 2026-11-30 晚 运行库证据与本地复现

本节基于本地开发数据（`apps/backend/.nowadays-desktop/data/roles/*/business.sqlite`）与同机网络抽样，只记录事实，尚未改动代码。

- **失败原因已可确认**。角色窗口 2026-11-30 21:54（本地）连续四次 `MODEL_REQUEST_FAILED` 的 `execution_failed` 事件现在带有 `modelErrorReason: "fetch:TypeError:UND_ERR_CONNECT_TIMEOUT"`，即响应头之前的连接阶段失败，此前“只剩 TypeError、`cause.code` 丢失”的问题在新增诊断后已不再复现。四次 `model_calls` 均无 HTTP 状态、无用量。
- **耗时与 undici 缺省连接超时一致**。四次失败用时 10.56、16.30、10.56、10.56 秒，`DEFAULT_STREAM_HEADER_TIMEOUT_MS` 为 90 秒且未触发，说明命中的是 Node 内置 fetch（undici）自带的 10 秒 connect 超时，不是应用配置的超时。16.30 秒那次带部分用量，属于已连上但流中断的另一条路径。
- **不是 Vertex 专有**。同一台机器上 DeepSeek 记忆维护调用在 2026-11-28 16:14:59、16:15:40、16:17:51 与 Gemini 请求同一秒失败，表现为 `MEMORY_MODEL_FAILED` 且同样约 10.5 秒、无用量。出问题是整条出站链路，而不是某一个厂商。
- **本地冷连接抽样可复现**。以 undici 新建 dispatcher 模拟连接池为空的首次请求，对 `aiplatform.googleapis.com` 8 次失败 1 次，对 `api.deepseek.com` 8 次失败 3 次，失败样本耗时均为 10,504～10,513 ms 并返回 `UND_ERR_CONNECT_TIMEOUT`；成功样本的握手也要 1.7～5.8 秒。即直连路径本身慢且抖动，超出 10 秒即被判死。
- **走本机代理的同一批请求未出现超时**。Windows 系统代理为 `127.0.0.1:10808`（已启用），同一批端点经该代理 8 次全部返回 HTTP（404/401），无连接超时，仅延迟偏高（0.3～11 秒）。
- **应用侧没有任何代理支持**。`apps/backend/src` 与 `apps/desktop` 源码中不存在 `ProxyAgent`、`setGlobalDispatcher` 或读取 `HTTP_PROXY` 的代码，模型请求一律直连。后端由 Electron 启动，继承的是进程环境变量而非 Windows 系统代理设置，因此系统代理只对浏览器类程序生效。
- **“总是超时”的观感来自连续补答**。21:54:18 一次成功（13.7 秒）之后，同一用户消息在 21:54:32、21:54:46、21:55:08、21:55:27 又被连续重答四次，间隔 14～19 秒，等于一次网络抖动被放大成连续四次同样的 10 秒超时。

待决定的方向（未实施）：为模型出站请求提供代理支持并在连接阶段设置可控超时；或在客户端侧固定使用代理／TUN 模式。两者都需要真实桌面托管后端复验后再定。

### 2026-11-30 晚 DL-209 实施结论

- 用户确认按三档策略实施（跟随系统代理为默认、可手动、可强制直连），连接上限 30 秒，并提供设置页界面。规范见 [模型出站网络与代理规范](../../specs/outbound-network.md)。
- 新增 `apps/backend/src/model/outbound-network.ts`：策略解析为纯函数，代理分派器按「直连／代理地址」缓存，设置变更时优雅关闭旧分派器。模型请求经 `HttpModelAdapter` 统一注入 `dispatcher`；记忆向量检索与工程模型转发复用同一策略。
- 关键实现细节：走代理时 undici 把「连代理」与「经隧道对目标 TLS 握手」拆成两段超时，只放宽 `connect` 仍会在 10 秒处失败。实测 `connect=30s` 依旧 `UND_ERR_CONNECT_TIMEOUT@10640ms`，补上 `requestTls=30s` 后同一请求 3.7 秒返回 HTTP 404。三段超时已统一由 `outboundDispatcherTimeouts` 产出并有单测守。
- 本机真实链路对照（无凭据请求 Vertex 官方主机，均为到达 Google 的 HTTP 404）：经 `127.0.0.1:10808` 12.8 秒、强制直连 2.7 秒；改造前同一台机器直连冷连接抽样中 1/8～3/8 在 10.5 秒被判死。
- 失败诊断在 `modelErrorReason` 末尾追加 `via=direct|proxy:<来源>`，并把 `route`／`routeSource` 写入安全详情。历史记录未回填。
- 未验证范围：桌面托管后端的真实对话复验（含系统代理注册表读取路径，本次因沙箱屏蔽 `reg.exe`，注册表解析用固定文本单测覆盖）；独立复核尚未进行。

### 2026-11-30 晚 参照 SillyTavern 的两项补强

用户指出同机 SillyTavern 1.19.0 的代理"非常稳定"，对照其实现（`src/request-proxy.js`：写 `all_proxy`／`no_proxy` 后把 `http.globalAgent`／`https.globalAgent` 换成 `proxy-agent` 的 ProxyAgent，全站走 `node-fetch`）后补两项：

- **SOCKS4／SOCKS5 支持**。原先只接受 http/https，`socks5://` 会被拒绝并退回直连——而多数代理客户端的 SOCKS 端口就是这么给的。现在由 `socksConnector` 先建 SOCKS 隧道，HTTPS 再在隧道上做 TLS（显式 ALPN `http/1.1`）。实测：最小 SOCKS5 服务转发真实流量，`aiplatform.googleapis.com:443` 完成握手并返回 HTTP 404（2,269 ms）。踩坑：undici 传入 connector 的 `port` 是 WHATWG URL 字符串，443/80 会变成空串，未补齐时会向代理请求 `host:0`，已由 `connectorTargetPort` 修正并加单测。
- **唯一出站出口**。酒馆的结构性优势是"不可能漏传代理"，我们改为全仓只允许 `src/model/outbound-fetch.ts` 调用 `fetch`，其余一律 `outboundFetch`；`tests/unit/outbound-fetch-choke-point.test.ts` 扫描 `src/**/*.ts`，发现裸 `fetch(` 即失败（已用临时文件反向验证会拦下并指出文件名）。ComfyUI、TTS 与 CLI 客户端一并接入，指向本机时按回环地址自动直连。

未照搬的部分：酒馆不做系统代理探测（配置必须显式 enabled+url），我们保留自动探测，桌面用户无需配置即可修好默认场景；酒馆整体换 `node-fetch` 是为了绕开 undici 的 10 秒缺省值，我们用 30 秒分派器达到了同样效果，不需要重写 SSE 读流层。
