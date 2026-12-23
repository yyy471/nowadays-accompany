# 模型出站网络与代理规范（DL-209）

按需核对出站路由、超时和失败诊断。调整实现时保持统一出站、代理和凭据保护边界。原始决策见 [DL-209](../digital-life-direction-decisions.md#dl-209-模型出站代理策略与-30-秒连接上限)，排查背景见 [Vertex 连接与过场图失败排查记录](../archive/05-model-settings-and-dialogue/vertex-scene-failure-investigation.md)。

## 1. 适用范围

每个后端实例拥有自己的网络对象。协议适配器、工程代理、记忆、语音和生图沿调用链显式传递该对象。实例关闭等待自己使用和换下的分派器释放，不影响同进程其他实例。独立工具没有注入实例时才使用默认直连。

以下调用共用同一条出站策略，且**统一经唯一出口** `apps/backend/src/model/outbound-fetch.ts`：

- 主对话决策、句段标注、自主活动与故事续写；
- 过场图规划（`scene_plan`）与生图提示词生成；
- 记忆语义检索的 `/embeddings`；
- 受托管工程的宿主模型转发（Pi、Codex CLI 与 Claude Code CLI 共用宿主模型代理）。
- ComfyUI 与 TTS 客户端、CLI 客户端（指向本机时按回环地址自动直连）。

全仓只允许 `outbound-fetch.ts` 调用 `fetch`，其余模块一律走 `outboundFetch`。新增调用点若直接写 `fetch`，`tests/unit/outbound-fetch-choke-point.test.ts` 会失败并指出文件。这一条对应 [SillyTavern](https://github.com/SillyTavern/SillyTavern) 替换 `http(s).globalAgent` 的效果：任何新增出站请求都不可能漏掉代理。

### 角色浏览器的连接边界（DL-266～268）

[浏览器出站代理](../../apps/backend/src/mcp/browser/network.ts)仅监听动态回环端口。启动时将该地址交给浏览器，取消隐式回环绕过。浏览器不持有上游代理密码。每个新连接按原网址调用同一实例的 `routeFor`，复用三档策略和绕过规则。直连、HTTP(S) CONNECT 和 SOCKS 上游均使用本地校验后的目标 IP，浏览器保留原域名用于 Host 和 TLS。代理必须支持对应目标端口的隧道，本地无法安全解析的站点拒绝访问。

无头导航和 CDP 请求拦截逐次检查 URL，连接层另验实际目的地址。仅接受无凭据的公网 HTTP(S)，拒绝本机、私网、链路本地、保留和混合解析结果。回环 HTTP 夹具只在显式注入测试来源时按完整 origin 放行。受管窗口关闭即回收该实例的代理和连接。

## 2. 三档策略

| 档位 | 解析顺序 | 适用场景 |
| --- | --- | --- |
| `auto`（默认） | 手动填写的地址 → `HTTPS_PROXY`/`https_proxy` → `ALL_PROXY`/`all_proxy` → `HTTP_PROXY`/`http_proxy` → Windows 系统代理（`ProxyEnable`+`ProxyServer`）→ 直连 | 绝大多数用户；无代理环境下自动直连 |
| `manual` | 只用填写的地址；未填写或地址非法时退回直连 | 代理端口不在系统设置里、或需要固定走某条代理 |
| `off` | 忽略环境变量与系统代理 | 机器上有系统代理但不想让模型走它 |

规则：

- 回环地址（`127.0.0.0/8`、`localhost`、`::1`、`0.0.0.0`）始终直连。
- 绕过列表 = `NO_PROXY`/`no_proxy` + 设置里填写的列表，逗号或空白分隔；`*` 表示全部绕过；前导点与裸域名都按后缀匹配；`host:port` 形式只对同端口生效。
- 代理协议支持 `http://`、`https://`、`socks5://`（含 `socks5h://`、`socks://`）与 `socks4://`（含 `socks4a://`），与酒馆 `--requestProxyUrl`（*HTTP or SOCKS protocols*）对齐；未写协议时按 HTTP 代理处理。
- 地址中的用户名与密码会被保留（HTTP 基本认证与 SOCKS 认证都要用）。注意：该地址保存在 `app_meta` 的明文设置里，含密码时等同于本机明文存储。
- 拒绝路径、查询串与其它协议（如 `ftp://`）；PAC（`AutoConfigURL`）不支持，需要脚本解释器，这类用户改用手动档。

### 2.1 SOCKS 的实现方式

undici 原生只认 HTTP(S) 代理，SOCKS 由 `socksConnector` 自行打隧道：先经 SOCKS 建连，需要 HTTPS 时再在隧道上 `tls.connect`（显式 `ALPNProtocols: ["http/1.1"]`，避免协商 h2 破坏 SSE）。未使用 undici 内置的 `Socks5ProxyAgent`：它只认 `socks5:`、每次启动打一条实验性告警，且不便于统一按 30 秒收口连接阶段。

undici 传入 connector 的 `port` 是 WHATWG URL 的字符串端口，`443`/`80` 会被省成空串，必须按协议补齐（`connectorTargetPort`），否则会向代理请求 `host:0`。

## 3. 超时

| 阶段 | 上限 | 归属 |
| --- | --- | --- |
| TCP 连接（直连） | 30 秒 | `Agent.connect.timeout` |
| 连代理 | 30 秒 | `ProxyAgent.connect.timeout` |
| 经隧道对目标 TLS 握手 | 30 秒 | `ProxyAgent.requestTls.timeout` |
| 代理自身 TLS（https 代理） | 30 秒 | `ProxyAgent.proxyTls.timeout` |
| 响应头 | 90 秒 | 应用层 `DEFAULT_STREAM_HEADER_TIMEOUT_MS` |
| 读流空闲 | 90 秒 | 应用层 `DEFAULT_STREAM_IDLE_TIMEOUT_MS` |

> 走代理时 undici 把「连代理」与「对目标做 TLS 握手」拆成两段，`connect` 只管前者。只放宽 `connect` 时仍会在 10 秒处失败，三段必须同时设置。

## 4. 设置与生效

- 存储：`app.sqlite` 的 `app_meta`，键 `network_proxy_settings`（`mode`／`proxyUrl`／`noProxy`）。
- 接口：`GET /v1/network/proxy-settings` 返回设置、`effective`（当前实际生效路由）与 `systemProxyUrl`（系统代理探测结果）；`PUT` 同路径更新，保存后立即失效旧分派器。
- 在「设置 → 本机 → 网络代理」中默认跟随系统。无代理时显示直连。仅「手动填写」显示代理地址与绕过列表。切换到跟随或直连再保存时，桌面清除显式代理地址，保留上次已保存的绕过列表。未提交的手填字段不参与其他策略的校验和写入。若旧版跟随策略已保存手动地址，在界面提示并允许直接保存清除。
- 分派器缓存按「直连 / 代理地址」键控；策略变更时旧分派器走 `close()` 优雅退出，在途请求不受影响。

## 5. 诊断

- 连接阶段失败写入 `MODEL_REQUEST_FAILED`，详情含 `phase: "headers"`、白名单 `causeCode`（如 `UND_ERR_CONNECT_TIMEOUT`）与 `route`/`routeSource`。
- `modelErrorReason` 形如 `fetch:TypeError:UND_ERR_CONNECT_TIMEOUT:via=proxy:system`，第 3 段之后表示当时走的是直连还是代理，以及来源（`off`／`bypass`／`unresolved`／`manual`／`environment`／`system`）。
- 代理地址、请求正文、凭据与完整 URL 一律不进持久字段。
- 主对话 `model_call_status` 事件以调用编号关联等待、收到响应头、开始显示正文和结算。结算记录 Vertex 入口类型、实际代理路由、各阶段耗时、上游结束原因、HTTP 状态及上游报告的用量。Gemini 思考和正文用量分别保存，汇总输出沿用既有合计口径。缺少的阶段及用量保持缺省。
- 等待响应头和读流空闲超时分别以 `timeout:headers` 与 `timeout:stream` 投影到失败消息。首字前等待只说明客户端尚未收到可见正文。

## 6. 验收

- 单元：策略解析（三档 × 环境变量 × 系统代理 × 绕过列表）、地址规范化（含 SOCKS 与认证保留）、注册表输出解析、超时三元组、默认端口补齐、分派器复用与失效。
- 适配器：注入策略后回环目标仍直连成功；远端目标走代理时以代理端口错误失败，证明分派器真的被使用。
- SOCKS：起一个最小 SOCKS5 服务验证握手、CONNECT 目标与隧道回包；另以真实转发服务对 `aiplatform.googleapis.com:443` 做 HTTPS over SOCKS 对照（应收到 HTTP 404，表示到达 Google）。
- 唯一出口：静态扫描 `src/**/*.ts`，除 `outbound-fetch.ts` 外出现裸 `fetch(` 即失败。
- 真实链路：同机对 `aiplatform.googleapis.com` 分别以「经代理」「强制直连」发无凭据请求，均应收到 HTTP 响应（401/404 表示到达 Google）。记录耗时与路由来源，不用自验替代独立复核。
