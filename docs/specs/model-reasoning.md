# 对话与互动故事的思考等级

本页记录 2026-12-26 核对的接口规则和产品行为。适用范围是角色发言和独立互动故事。工程助手、群聊导演、记忆整理、辅助场记与阶段复核各有独立任务配置。

## 用户选择

- 在「角色配置 → 模型 → 对话模型」单独保存档位。现场、手机、群聊发言共用该角色的设置。更改档位不重绑模型，也不提交其他预设草稿。
- 预设详情展示当前档位，可跳转到模型页。全局模板可跨型号复用，因此允许指定任一具体档位，也可移除该字段。应用前显示变化，未指定的字段保留角色原值。
- 互动故事按作品保存。正文档控制开篇和续写。规划与分析档控制执笔模型的构思、审读、灵感、编年史及兼任的导演任务。独立剧情导演和画面导演各自选档。创作草稿自动保存，阅读中的设置需点保存。
- 下拉菜单只列具体档位。「请选择档位」仅提示未选择。旧记录中缺省或 `default` 均不指定思考参数。独立导演没有单独选档时也不指定。省略参数时服务商仍可能进行推理。
- 换型号后不兼容的值保留并标记为暂不生效，不按相近档位转换。模型无法关闭时不显示「关闭」。`minimal` 显示为「极低」，`xhigh` 为「超高」，`max` 为「最高」。只有纯开关模型显示「开启」。

## 目录同步与请求

在模型服务中「获取可用型号」会更新支持目录查询的服务缓存。缓存按服务连接、凭据和精确型号区分。设置页读取已有目录，打开页面不会发起外部模型请求。Vertex 预置列表走本地规则。未提供档位声明的动态目录也要靠已核对的协议、厂商和型号规则。

1. [解析目录](../../apps/backend/src/domain/model-capabilities.ts)读取具名档位、Claude 分项能力和 Ollama 本机详情。明确不支持、空名单和仅含无法识别的值均停用。原生枚举协议支持用目录更新档位。预算、开关和存在别名的兼容接口还需按可发送字段筛选。
2. [可选档位](../../apps/backend/src/domain/reasoning.ts)和[请求转换](../../apps/backend/src/domain/model-sampling.ts)供前端预览、预算计算及后端请求共用。原生预算接口使用 1,024、4,096、8,192 个 token 作为低、中、高的上限，至少为正文预留 1,024 个 token，合并重复预算并显示数值。规划组根据最短任务的上限筛选。
3. 用户明确选择关闭且协议确实发送关停参数后，Chat 工具续轮才会省去对应的推理历史。未识别的兼容服务不能据此丢弃签名。
4. 厂商若只有布尔能力、没有档位且无法从型号确定参数，页面会提示暂无法确认。不根据接口地址推测第三方代理实际支持的型号。目录未披露的信息无法自动获知，官方变更时需复核内置规则和离线样例。

## 主要型号对照

表中是当前接入协议可表达的选项。具体变体、日期后缀和协议限制见[完整规则](../../apps/backend/src/domain/reasoning.ts)。目录可进一步更新这些选项。

| 服务和型号 | 可选档位或请求字段 | 接口依据 |
| --- | --- | --- |
| Gemini 4 Neon、Hydrogen | 低、中、高、超高 | [Google 思考等级](https://aistudio.google.com/docs/thinking) |
| Gemini Helium | 极低、低、中、高、超高 | [Google 思考等级](https://aistudio.google.com/docs/thinking) |
| Gemini 4 Carbon、4 Argon、3.8 Flash、3.1 Pro Preview | 低、中、高 | [Google 思考等级](https://aistudio.google.com/docs/thinking)、[Cloud Argon](https://docs.cloud.google.com/gemini/platform/models/gemini/4-argon?hl=en) |
| Gemini 3.5 Flash、3 Flash Preview、3.5 和 3.1 Flash Lite | 极低、低、中、高 | [Cloud 3.5 Flash](https://docs.cloud.google.com/gemini/platform/models/guides/gemini-3-5-flash)、[Google 思考等级](https://aistudio.google.com/docs/thinking) |
| Gemini 2.5 | 按预算，Flash 和 Flash Lite 可关闭，Pro 不提供关闭 | [Google 思考预算](https://aistudio.google.com/docs/thinking) |
| GPT-5、Mini、Nano | 极低、低、中、高。Pro 只提供高档且仅 Responses | [GPT-5](https://developers.openai.com/api/docs/models/gpt-5)、[GPT-5 Pro](https://developers.openai.com/api/docs/models/gpt-5-pro) |
| GPT-5.1、5.2、5.4、5.5 | 5.1 提供关闭、低、中、高，其余三款增加超高。后三款的 Pro 版仅 Responses，提供中、高、超高 | [GPT-5.1](https://developers.openai.com/api/docs/models/gpt-5.1)、[GPT-5.2 Pro](https://developers.openai.com/api/docs/models/gpt-5.2-pro)、[GPT-5.4 Mini](https://developers.openai.com/api/docs/models/gpt-5.4-mini) |
| GPT-6 Sol、6.1 和 6.2 Sol、6.3 Astra | 低、中、高、超高、最高，6 Sol 另可关闭 | [GPT-6 Sol](https://developers.openai.com/api/docs/models/gpt-6-sol)、[GPT-6.3 Astra](https://developers.openai.com/api/docs/models/gpt-6.3-astra) |
| Claude | 旧版按预算。4.6 自适应提供低、中、高、最高。后续型号按具体版本识别超高和关闭权限 | [Effort](https://platform.claude.com/docs/en/build-with-claude/effort)、[关闭思考](https://platform.claude.com/docs/en/build-with-claude/thinking/turn-off)、[型号能力](https://platform.claude.com/docs/en/api/models/retrieve) |
| DeepSeek 直连 Flash、V4 Flash、V4 Pro | 关闭、低、高、最高。省去映射到同一实际强度的别名 | [思考控制](https://api-docs.deepseek.com/guides/thinking_mode/)、[当前型号](https://api-docs.deepseek.com/quick_start/pricing/) |
| 百炼 | Qwen3-8B 仅开关，Qwen3.8 Max 关闭、低、中、超高，Qwen4 Max 关闭、低、高、超高。DeepSeek V4 Pro 基础型号关闭、高、最高，日期版另行识别 | [百炼 Chat 接口及型号差异](https://help.aliyun.com/zh/model-studio/qwen-api-via-openai-chat-completions)、[深度思考](https://help.aliyun.com/zh/model-studio/deep-thinking) |
| Z.AI | GLM-4.6、4.7、5、5.1 仅开关，5.2 关闭、高、最高，5.3 和 5.4 低、高、最高 | [Thinking](https://docs.z.ai/guides/capabilities/thinking) |
| xAI | Grok 4.3 关闭、低、中，4.5 低、中、高，4.6 和 4.7 增加超高 | [Grok 推理](https://docs.grok.com/developers/model-capabilities/text/reasoning) |
| MiMo、硅基流动、混元 | MiMo V2.6、硅基的 DeepSeek V3.2 等以及混元 A13B 使用各自的开关字段 | [MiMo](https://mimo.mi.com/docs/en-US/quick-start/usage-guide/other/deep-thinking)、[硅基流动](https://docs.siliconflow.cn/docs/userguide/capabilities/reasoning)、[混元](https://cloud.tencent.com/document/api/1729/105701) |
| 火山方舟 | Seed 2.0 和 2.1 的已知快照提供关闭、低、中、高。2.2 Turbo 和 Evolving 改为关闭、低、高、最高。GLM、Kimi、DeepSeek 按方舟快照分别识别 | [方舟各型号与等效档位](https://docs.volcengine.com/docs/ark/deep-thinking?lang=zh) |
| Ollama | 本机详情区分开关与具名档位。GPT-OSS 使用低、中、高 | [Ollama](https://docs.ollama.com/capabilities/thinking)、[兼容层](https://github.com/ollama/ollama/blob/main/openai/openai.go) |
| OpenRouter、OpenCode Go | OpenRouter 对已识别的具名档位使用 reasoning.effort。OpenCode Go 未能确认具体档位时保持停用 | [OpenRouter](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens)、[OpenCode 目录](https://opencode.ai/docs/console/api/models/) |

## 离线回归

- [协议矩阵](../../apps/backend/tests/unit/model-reasoning.test.ts)逐档比较界面规则和最终请求体，检查全部 11 个 Vertex 预置型号，拒绝把多个选项映射成同一请求。
- [目录回归](../../apps/backend/tests/integration/provider-catalog.test.ts)模拟服务商更新、空目录声明和凭据轮换。测试不需要真实密钥。
- `node scripts/verify.mjs fast` 执行回归。使用 `node scripts/verify.mjs e2e --filter settings-real-backend --filter interactive-story` 复核角色、模板及作品的保存、恢复、切换和窗口布局。

离线验证覆盖请求内容。具体账号的授权范围、第三方实际路由、推理消耗和计费需要由相应服务确认。
