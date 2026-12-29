# 前端设计参考

> 这是前端规范精简前的资料快照，按需查阅。下文的强制措辞、控件选型、布局、尺寸和验收步骤仅反映当时的实现和决策。当前开发以[前端设计规范](./frontend-design-system.md)、本次需求和对应代码为准。新页面或改版无需延续旧构图，也无需同步更新这份快照。
>
> 原编号 307（2026-11-12）。以下保留原有标题和引用，方便追溯。
> 这份旧规范曾取代 [278 §6](../archive/06-workflow-simplification/project-workflow-simplification-fix-plan.md#6-前端设计约束)（含原 `--cfg-*` 建议）以及 [200](../archive/02-desktop-ui-and-relations/desktop-frontend-development-plan.md)、[205](../archive/02-desktop-ui-and-relations/luminary-study-theater-frontend-plan.md)、[206](../archive/02-desktop-ui-and-relations/desktop-home-scene-and-role-visual-plan.md)、[207](../archive/02-desktop-ui-and-relations/desktop-four-page-rebuild.md)、[225](../archive/03-appearance-and-performance/conversation-desktop-development-guide.md)、[253](../archive/04-role-settings-and-media/role-config-settings-frontend-plan.md) 中的旧版界面样式描述。

当时桌面渲染层（`apps/desktop/renderer/src`）按 [DL-249](../digital-life-direction-decisions.md#dl-249-桌面前端共用组件布局样板与动效) 维护令牌、共享组件、布局和动效。第 11 节说明 `lint:styles` 和 `lint:ui` 各自检查的范围。

## 0. 先读这里

- **先用令牌，再用组件，最后才写样式。** 字体、间距、圆角、阴影、时长、曲线、颜色都有令牌；按钮、输入框、菜单、弹窗、开关、折叠区都有现成组件（第 8 节）。页面可以排布组件，不重写组件外观。
- **令牌的唯一来源是 [`design/character-studio/tokens.json`](../design/character-studio/tokens.json)**。`ui/character-tokens.css` 由 `npm run tokens`（`apps/desktop/scripts/generate-character-theme.mjs`）生成，不手改；`npm run tokens:check` 检查二者是否同步。
- **样式里禁止直接写**字体栈、`cubic-bezier()`、`ms`/`s` 时长、十六进制与 `rgb()`/`hsl()` 颜色、带模糊的 `box-shadow`、`border-radius` 的 px 字面量（第 11 节）。确需例外，写带原因的豁免注释。
- 先写清主操作、字段类型、最接近的样板和窄窗变化。在 `apps/desktop/renderer/` 运行 `npm run ui:lab`，对照[可运行样例](../../apps/desktop/renderer/src/ui-lab/samples.tsx)选组件。样例只用内存数据，支持昼夜、完整或减少动效、宽窄容器。它有单独的 Vite 开发入口，生产入口不加载它。
- 在同一目录运行 `npm run check`，检查令牌同步、样式、UI 增量和类型。交付时列出实际验证的窗口尺寸、昼夜、键盘操作、未覆盖项和例外。

## 我的资料与角色配置中的我的身份

「设置 → 我的资料」沿用本机设置的分组阅读布局。「角色配置 → 设定」用 `ServiceRow` 展示「我的身份」的来源、知情范围和称呼。两处共用 `ServiceSheet` 编辑，`Field` 搭配 `Input` 和 `Textarea` 填写称呼与设定，角色的固定选项用 `Select`。选用独立资料才显示独立字段，关闭后隐藏知情范围。窄窗在纸笺正文内滚动，保持底部操作可用。保存、放弃、Esc 退出与焦点返回沿用纸笺行为。读写范围和冲突处理见[用户资料规范](./role-config-and-activity.md#241-用户资料与角色使用方式)。

## 模型服务与故事的创作设置

按 [DL-335](../digital-life-direction-decisions.md#dl-335-共用模型服务与故事内配置)，「设置 → 模型服务」的目录按标题、分类、服务列表排列。文字服务的「模型」和生图服务的「默认模型」编辑纸笺，在型号输入框前提供「管理可选型号」，避免自动展开的候选遮挡入口。每次只编辑该服务的型号和参考图能力。陪伴角色在生图配置中启用并指定共用画面导演。

互动故事的「创作设置」、企划和阅读设置共用「本部模型」。用四个单列的 `Field` 和 `Select` 选择执笔、剧情导演、绘影和画面导演。通过「管理模型服务」补充服务后，返回原面板刷新候选，保留草稿和焦点。窄窗沿用弹窗内纵向滚动。

## 设置页的 MCP 分区

按 DL-268、DL-274，添加 MCP 的纸笺通过 `Field` + `Select` 切换「粘贴 MCP JSON 配置（支持本地 stdio 与远程 Streamable HTTP）」和「填写远程服务地址（Streamable HTTP）」。本地项保留名称、用途、待补环境变量和工具探测，目录与详情不显示启动命令和参数，编辑环境变量时原样保留已导入的命令和参数。远程项提供服务地址、可选静态请求头 JSON 与工具探测，目录副标题与详情页头显示「远程 MCP · 主机名」，详情通过 `ServiceRow` 展示和编辑「服务地址」与「请求头」（读回脱敏为 `***`，更换不同站点时须重新填写密钥），窄窗沿用 `ServiceSheet` 堆叠布局。全局开关、角色占用和删除沿用服务详情。

内置角色浏览器详情优先展示检测结果，异常或自定义时再显示路径。用 Tab 到「编辑浏览器路径」并按 Enter 打开紧凑纸笺，使用 `Field`、`Input`、`Button` 修改或清空后保存。取消或 Esc 沿用纸笺草稿保护和焦点恢复。检测和登录状态轮询不能覆盖路径草稿。角色名和登录操作在窄窗可分行，窗口打开中或用户正在操作时禁止重复打开。用户在「角色配置 → MCP」中为角色添加浏览器。仅在已添加、全局可用且角色处于活动状态时提供「网站登录与验证」，打开独立窗口前需用户确认。

## 角色配置的 MCP、Skill 和预设

「设置 → 工具与技能」统一维护 MCP 和 Skill 的资源、连接及全局可用性。角色配置的「MCP」和「Skill」各自列出当前角色已添加的项目。点击「添加」只列出同类、全局可用且未添加的资源，允许多选并一次提交。保存前若有选中项被停用，整批不写入，核对后可保留其余可用项。角色页确认「移除」仅解除这个角色的绑定。在设置里从多个角色移除前会确认影响人数。旧版关闭的项目不会自动添加，全局停用但仍被角色使用的项目标明「暂不可用」并允许移除。

预设模板和规则列表默认使用透明背景，指针经过时使用主题的行悬停色。当前模板由左侧短线和「当前使用」标识，键盘焦点使用独立轮廓。浏览模板不改变当前选择。

## 动态日常与全部记录

「日常」显示公开结果、角色往来、分享和需要处理的异常。同一角色的安排与结果去重，首次活动、正常系统状态和纯维护记录留在「全部记录」。后端读取历史状态时只将已知的公开字段转成日常文案，未知字段不展示键名和值。点击正文或用键盘打开详情弹窗，可查看本次行动和穿搭说明。关闭弹窗后焦点回到原记录。同一轮内穿搭或近况多次变化时，摘要取最后一条可读内容。短信动态只显示占位，服务端不返回同轮行动详情。

## 设置页的工程分区

设置页的分区导航固定在左端，目录放在分区和正文之间。宽窗内图标和名称并排，窄窗上下排列。用量、角色管理、我的资料与工程收起中间目录。切换分区保留导航位置，方向键、Home 和 End 移动焦点，Enter 进入分区。

「工程」的标题行并列就绪状态和总开关。正文可用宽度超过 820px 时，左栏放调度方式与有序模型池，右栏放默认执行器与各执行器详情。小于等于 820px 时依次排列，高级权限在两组设置之后。默认项用 `Field` 和 `Select`，各产品用 `Disclosure` 展开授权和本机检测，`Switch` 独立控制启停。窄窗内字段堆叠，程序路径输入与保存分开，服务端不回显真实路径。成员用纸笺选择模型服务与型号，提供键盘可操作的上移、下移、启停与移除。可见时刷新状态与冷却倒计时，保留未提交的本地编辑。普通 MCP 目录与角色的可添加列表隐藏内置工程服务，保存角色绑定时保留其原值。

角色配置左页统一使用透明底胸像、角色名和活动状态。服饰名、整身图和当前穿着标记放在右页衣柜。切换普通标签按 DL-211 抽取主页立绘，同一标签刷新时保留仍可用的图。外观页点选服饰或差分时更新左侧预览，实际穿着不变。新图解码后再切换，淡出中的图保留原取景。昼夜切换、打开纸笺时保留人物色彩和位置，遵循减少动效偏好。

衣柜保留一个导入入口。编辑服饰在同一张纸笺中使用 `ListDetailLayout`，分开服饰资料、主页立绘和表情差分。差分使用单一可选清单，超过六张提供名称检索。图片操作只作用于选中项，并注明即时生效。切换条目保留未保存的文字与动作，校验失败时展开并聚焦出错项。单栏使用组件自带的「返回清单」恢复焦点。

角色配置书脊按「设定、外观、模型、世界书、预设、扩展、额度、完成」排列。预设页在正文先列名称，再列条目及单开关。条目正文由配置书的紧凑纸笺承载，纸笺在右页垂直居中，窄窗也沿用右侧滑入。关闭后回到打开该条目的控件。世界书随正文可用宽度切换并列或单页布局，地点缩略图与详情图区保持原图比例，原图用共用弹窗查看。两个标签的草稿状态分别反馈在书脊，保存使用配置书页脚（DL-245）。

关系页「经历」在「搜索全部记忆」后提供「相处偏好」（DL-271）。使用 `Disclosure` 展开列表和原始记录，沿用 `EvidenceList` 核对原话。锁定、取消锁定和删除使用 `Button`。删除使用共享 `Modal`，说明删除抑制及角色原稿只读，初始焦点在取消，Esc 返回原按钮，确认后焦点移到操作结果。版本冲突只刷新，用户核对后再操作。窄窗时操作区换至正文下方，昼夜均沿用关系页令牌。

关系页「经历」按已保存的 `experienceDate` 倒序分组（DL-262）。概况和经历可以独自成组，主观感受与证据跟随原经历展开。只有同日才显示「同日日记」，仅日记的 `eventIds` 明确包含该经历才显示「关联日记」。同日多篇按标题区分，跳到既有日记页并按编号保持选中。日期、入口和正文在窄窗换行，未知日期不和其他资料配对。禁止将当前服饰、阶段或整理时间填回历史。

关系首页的藏书票翻到正面后展示胸像，图片取景和画框尺寸尚未就绪时不显示临时裁切。减少动效时，胸像取景完成后直接呈现。

## 角色模块导出

角色模块导出（DL-243）使用一个多选框与「导出」按钮。首次勾选角色卡、世界书、预设和服装，均可取消。点击「导出」只展示预计写出的目录树，确认后选择保存位置并写出。可返回修改选择；已选空项仅在树中标记。模块说明及文件契约见[项目手册](../handbook/role-import-export.md)。

### 导入入口和反馈

- 同一用途只留一个导入按钮。点击或按 Enter 打开系统窗口。Windows 使用带 PerMonitorV2 清单的系统文件选择器。初次显示时，按主窗口所在屏幕的可用工作区与缩放比例居中，避开任务栏。进入下级目录时保留手动调整的尺寸与位置。选文件点「打开」，选一个目录点「导入选中文件夹」，进入目录并清空选择后点「导入当前文件夹」。选择文件或多项时禁用目录操作。系统不支持组合选择时，在同一入口内选择来源类型。取消后留在原页，选择期间触发按钮保持原位置和样式。确认写入前可以取消或改选。
- 用 `fileDropProps` 给导入按钮、用途明确的页面或预览内容区接入系统文件拖放。拖入和点击共用 `pickImport`，复用格式筛选、校验与错误反馈。只响应系统文件，不从文本或链接读取路径。页面存在追加和替换等不同操作时，只接受拖到对应按钮的文件。忙碌、禁用和确认写入时不切换来源。
- 角色状态的「导入角色」、新建角色和阶段页共用 `RoleSourceButton`。文件选择器筛选 JSON、PNG、Markdown、TXT 及参考音频，多个阶段文档可一起选。选择包根目录或 `manifest.json` 都能读取整包。清单损坏时明确报错。角色状态按内容分为单卡预览、模块选择或完整迁移预检。新角色与已有角色仍有不同的写入限制，迁移保留时间线选择和资源映射。
- 材料导入使用 `ImportWorkspace` 组合 `ListDetailLayout`。左侧列出目标、名字与勾选项，点击名称只浏览，勾选框控制写入。模块全选仅影响可选项，部分选中显示半选。切换到已有角色时取消整卡、语音、经历及预设和穿着绑定。多卡只选一张，内嵌书标明来源。
- 右侧通过 `StageCardPreview` 或 `MaterialContents` 与 `ReadingArea` 阅读原文。窄窗、长阶段名或超过五个阶段时改用 `Field` + `Select` 和前后按钮，浏览不改变起始阶段。新角色摘要由 `Disclosure` 收起，未选卡时展示手填设定。只在主动浏览时取出语音或经历节选。窄窗进入核对步骤时回到改动清单，反馈与操作固定在页脚。
- 阶段页的「添加阶段」和「导入替换角色卡」写入范围不同。追加预览列出目标、已选阶段数、同标识冲突和缺少的流转入口。世界书、预设和服饰可选单文件或目录，固定当前角色与模块。保留预览、草稿、同名书处理及绑定选择。添加 Skill 时选择 `SKILL.md` 或目录后自动识别，MCP 沿用粘贴配置。
- 衣柜导入目录只传来源路径。纯旧素材保留按套改名、选择主页、归并与提示词冲突处理。缩略图预留尺寸，进入可视区域才请求。详情用 `Field` + `Select` 切换主页、参考图或指定差分，显示语气、微动作和提示词。逐套处理中可停止，已完成项、单套失败原因与剩余勾选分开展示。
- 选择器自身失败或素材目录没有可用内容时使用配置通知。预览弹窗里的文件错误和读取状态共用底部固定反馈区，保留按钮位置，长消息可滚动。输入框只在当前选项需要时出现，切换时清掉过期校验。代理手填项、每日额度数值和自定义试听情绪分别由当前策略、额度开关和情绪选项控制。

## 桌面启动与离窗

打开桌面时先显示静态书房封面。封面从本机保存的昼夜预设读取画布与纸面令牌，原生窗口在显示前使用同一画布底色。后端健康检查、独立扩展协议和主帧签名就绪后才装载业务页及其订阅。失败原因与「重新连接」留在封面上，恢复后沿用原有冷启动选角流程。

封面与 React 挂载点并列。首帧显示书徽，两侧细线与选角标题呼应。标题、等待时间和失败操作向下排布，不推移书徽。三枚墨点分别对应原生首帧「点灯」、连接本机服务「研墨」、挂载工作区「翻开」。文字延迟 300ms 显示，等待超过一秒时显示经过的秒数。工作区首次绘制后，纸页绕左侧书脊翻开，封面同步淡出，360ms 后移除。冷启动由封面承接过渡，书架与进入按钮不再逐项等待。减少动效时同帧移除。

配置有未保存修改时，关窗与托盘退出使用同一套全局确认纸笺，默认焦点在「继续编辑」。关窗确认「保留草稿并隐藏」，重开时回到原输入。退出确认「放弃修改并退出」，主进程直接关闭已确认的窗口。无草稿直接执行。每次只处理一个请求，等待用户期间保持心跳，主帧失联才由原生对话框接手。

启动画布使用不透明的语义画布色。灯光以视口横向 50%、纵向 38% 为中心向外亮起，标题与进度直接叠放在灯光上。翻页透视距离为 1600px，书页转出时透明度随之降为零。

## 扩展槽位（DL-188）

Dock 的「全部菜单 → 扩展」提供启停开关、微页选择和挂件区。跨页浮层与通知位于左下角，宿主提供关闭按钮，各角色的主动来信纸笺位于右下角。停用或删除扩展立即卸载其槽位。

带 `ui[].coplay` 的槽位由宿主在 iframe 上方放置 `Select` 与 `Button`。陪玩角色默认选主角色，按钮以「动作 · 让角色名回应」显示当前点名对象。宿主收到可信原生点击才派发共玩，子页接收来自 parent 的 `{type:'ext:coplay-result',action,ok,data?,error?}` 更新画面。导航或卸载后丢弃旧文档的回包。角色实际分享后，右下角纸签显示发送者和现场摘要，短信只提示「收到新短信」。

工程工签与扩展浮层共享左下列，层级 60，距左 24px、距底 104px，对话隐藏 Dock 时距底 24px。整列宽至多 320px、高至多 192px。720×540 默认显示 40px 高的工程摘要，展开后可滚动到每项取消按钮。工签显示真实运行任务和本地计时，更新时保持输入焦点。

右下分享纸笺与左列同高定位，宽至多 320px、高至多 144px。长摘要在正文区滚动，关闭和查看按钮始终可见。720×540 时两列满宽净距为 32px。配置回执从顶部 66px 处居中展开，最多 420×80px。对话反馈位距当前工具条 8px，宽至多为 320px 与栏宽减 32px 中的较小值，高至多 64px。普通提示透传指针，长错误可在反馈位内滚动。全局弹窗打开时，背景分享保留至关闭后处理。

宽屏扩展目录与台面并列。窄屏的「台面 / 已安装」在同一组槽位上切换。邀请笺只在本次连接收到成功空快照时出现。目录按启用态和工具的角色声明筛选，故障和无工具条目始终可查。交修按目标窗口、扩展与完整故障指纹保留在途请求、提交号和送达回执，权威快照确认变化后清理。

「一起玩的角色」席签只使用已读取的图片。预设裁切以素材的 `isPreset` 为准，自定义图完整显示，缺图或载入失败显示姓名首字。共玩按钮的忙态止于该次请求返回。由扩展页分享进入对话可依书签回到原视图、扩展与文件，返回时采用当前启用版本。

每个 `manifest.ui` 项用 `slot` 与 `file` 声明。独立微页用 `page`、挂件用 `widget`、浮层用 `overlay`。这些入口指向 `ui/` 下的 HTML，需要引用的 CSS、JS 等逐个用 `asset` 声明。桌面通过 `nd-ext://<extId>/ui/<文件>?v=<版本>` 载入，升级时重新挂载。Electron 只代理该扩展的受控资产出口。子页响应 CSP 限制脚本、样式和图片来源，禁止连接网络、加载嵌套框架、对象及提交表单。

iframe 使用 `sandbox="allow-scripts"`。宿主按当前元素的 `contentWindow` 识别消息。子页可发送 `{type:'ext:ready'}` 请求当前主题、`{type:'ext:resize',height:数值}` 请求有界高度，或发送 `{type:'ext:dismiss'}` 关闭自身浮层。宿主在加载、收到 ready 和昼夜切换时向该窗口发送 `{type:'host:theme',preset,tokens}`。子页先检查 `event.source === parent`，再将 `tokens` 中的 `--nd-semantic-*` 计算值应用到自己的样式。

交互按钮向父页发送 `{type:'ext:action',id,action,payload}`。每个在途请求使用独立的字符串 id，长度 1～64，允许 ASCII 字母、数字、点、横线、下划线。动作名使用同一字符集并以字母开头。payload 为 UTF-8 序列化后至多 16 KiB 的 JSON，无参数传 `null`。父页按发送窗口匹配槽位，从挂载记录取得扩展标识与版本，只派发一次。子页检查消息来自 parent，按 id 读取 `{type:'host:action-result',id,ok:true,data}` 或 `{type:'host:action-result',id,ok:false,error}`，其中 error 为英文错误码。卸载、换版和 iframe 重新加载使旧回包失效。有副作用的动作由用户再次操作后发起。

## 1. 字体

### 1.1 字体角色（`--nd-semantic-font-*`）

| 角色 | 令牌 | 用在哪里 | 字体栈（取自 tokens.json） |
| --- | --- | --- | --- |
| 正文 | `--nd-semantic-font-body` | 界面文字、按钮、输入框、说明 | Segoe UI Variable Text → Microsoft YaHei UI → … → 无衬线 |
| 标题 | `--nd-semantic-font-heading` | 页面与分区标题（目前与正文同栈，保留角色以便分开调整） | 同正文 |
| 展示 | `--nd-semantic-font-display` | 首页大标题、品牌展示 | Segoe UI Variable Display → … |
| 等宽 | `--nd-semantic-font-code` | 编号、时间、代码、手账里的小号标签 | Cascadia Mono → Consolas → … |
| 手写 | `--nd-semantic-font-hand` | 手账/藏书票里的署名、批注、手写感短句 | WJ Hand → KaiTi → STKaiti → … |
| 书名 | `--nd-semantic-font-title` | 藏书票、手账的书名式标题 | WJ Title → SimSun → Songti SC → serif |

- 项目字体 WJ Hand / WJ Title 的 `@font-face` 目前在 `ui/fonts.css`（字体文件在 `assets/relationship-journal/`），页面只引用令牌，**不得再写 `"WJ Hand"` 之类的字体名**，也不得在页面里另起 `--hand`、`--title`、`--f-mono`、`--mono`、`--sans` 这类别名（旧别名已全部移除，检查会拦截字体栈写在自定义属性里）。
- 手写/书名只用于装饰性短文本，不用于长段正文、表单和按钮。
- 按钮与输入框的字体已由 `--nd-component-button-font` / `--nd-component-input-font` 指向正文；其余表单控件写 `font-family: inherit`。

### 1.2 字号与行高（`--nd-semantic-type-*`）

| 档位 | 字号 / 行高 | 用法 |
| --- | --- | --- |
| hero | 44 / 54 | 首页主标题 |
| page | 32 / 40 | 页面标题（`.studio-page-heading h1`） |
| section | 20 / 28 | 分区标题 |
| subtitle | 16 / 24 | 小节标题、突出说明 |
| body | 14 / 22 | 正文、列表、说明（默认） |
| control | 13 / 20 | 按钮、输入框、菜单项 |
| caption | 12 / 18 | 辅助说明、时间、状态 |

字重只用 `type-regular`（400）、`type-emphasis`（600）、`type-heading`（700）。时间、日期、计数等数字用 `font-variant-numeric: tabular-nums`，避免跳动。图标线宽现为 1.7（`Icon`），动效规范建议 1.5 与 400 字重对齐，尚未采纳。中文正文行高不低于 1.6；长文本阅读区（对话、日记）按页面需要放宽，但要写成该页面的组件令牌，不在页面里临时试数。**12px（`caption`）是可见文字的下限**；更小的字号只允许用于藏书票英文眉题、票号等纯装饰拉丁小字，并须按 11.3 写带原因的块级豁免，其余由 `npm run lint:styles` 的 `ds/font-size` 拦截。

## 2. 间距网格

间距以 4px 为基本单位，`--nd-primitive-space-*`：4 / 8 / 12 / 16 / 20 / 24 / 32 / 40 / 48 / 64。语义别名：

| 令牌 | 值 | 用法 |
| --- | --- | --- |
| `space-icon-label` / `space-label-field` | 8 | 图标与文字、标签与输入框 |
| `space-field-hint` | 4 | 输入框与提示 |
| `space-field-group` | 16 | 表单字段之间 |
| `space-panel-inset` | 24 | 面板/弹窗内边距 |
| `space-section` | 32 | 分区之间 |
| `space-page-inset` / `-compact` / `-narrow` | 32 / 20 / 16 | 页面左右留白（常规 / 窄 / 更窄） |

新代码的 `padding` / `margin` / `gap` 取网格值；确需 2px、6px、10px 这类半步值时，只限图标内部微调和装饰元件，并写清用途。当前页面样式里仍有大量历史间距字面量，检查规则暂不覆盖间距（见第 12 节）。

### 2.1 主页面壳层

七个主页面由 `styles/shell.css` 统一读取 `--nd-semantic-size-shell-*` 尺寸。按 CSS 视口宽度选择一组尺寸。选角入口沿用相同的顶栏高度与品牌位置，底部只给书架和进入书签留位。

| 视口宽度 | 顶栏 | 底栏 | Dock |
| --- | ---: | ---: | ---: |
| ≥960px | 58px | 68px | 60px |
| ≤959px | 44px | 54px | 48px |

720×540 的对话在底栏可见、角色已停止时，消息区至少留出 160px。

## 3. 圆角

| 令牌 | 值 | 用法 |
| --- | --- | --- |
| `radius-tick` | 2px | 刻度、胶带、细条、纸角 |
| `radius-chip` | 4px | 标签、小块、纸片 |
| `radius-action` | 8px | 按钮、列表项、小控件 |
| `radius-field` / `radius-surface` | 12px | 输入框、面板、卡片、菜单、弹窗 |
| `radius-card` | 16px | 大卡片、图片框 |
| `radius-navigation` | 24px | Dock、大面板 |
| `radius-round` | 999px | 胶囊、圆形头像 |

百分比（`50%`）、`0` 与 `var()`/`calc()` 不受限制。组件级令牌（`--nd-component-button-radius` 等）已指向上表，页面优先用组件令牌。本规范把原来混用的 2/3/4/5/6/7/8/9/10/11/12/13/14/15/16/17/18/20/22/24px 收敛到上表 7 档（9px 与 10px 归入 8px，13px 归入 12px，14px 归入 12px，15～18px 归入 16px，20～24px 归入 24px）。

## 4. 阴影与层级

### 4.1 阴影（`--nd-semantic-shadow-*`，白天与晚风各一套）

| 令牌 | 用法 |
| --- | --- |
| `shadow-rest` | 静止的纸张/卡片：近处实、远处虚的双层阴影 |
| `shadow-hover` | 可点击卡片悬停、粘性操作条 |
| `shadow-raised` | 菜单、下拉、浮层（`--nd-component-menu-shadow`） |
| `shadow-overlay` | 弹窗、设置对话框（`--nd-component-modal-shadow`） |
| `shadow-focus-halo` | 焦点外圈光晕，叠在 `outline` 之外（`--nd-component-focus-halo`） |

- 夜间由 `presets.nightwave.primitive.shadow` 提供同名的一套（纯黑底色、不透明度更高）。`box-shadow: var(--nd-semantic-shadow-rest)` 在两个预置下都不需要再写覆盖。
- 无模糊的描边环（`0 0 0 2px var(--…)`、`inset 0 0 0 1px …`）和 `none` 不受限制，可以直接写。
- 带模糊的阴影必须用上表令牌；手账、藏书票、配置书里按「每件纸」调校的纸感阴影属于历史豁免（第 11.4 节）。

### 4.2 层级（`--nd-semantic-layer-*`）

`base 0 → scene 1 → shell 10 → popover 20 → sheet 60 → modal 1000 → nested-modal 1010 → notice 1020 → tooltip 1030 → theme-transition 2000`。`z-index` 只用层级令牌。纸笺与主题副本分别使用 `--nd-semantic-layer-sheet`、`--nd-semantic-layer-theme-transition`。

## 5. 颜色

- **只用语义色**：`--nd-semantic-color-*`（canvas / surface / text / text-muted / line-decorative / line-control / selection / accent-decorative / commit / entry / focus / success / warning / danger 及各自的 surface、hover、depth / disabled-* / backdrop）。页面里不写十六进制与 `rgb()`；需要半透明用 `color-mix(in srgb, var(--nd-semantic-color-…) 40%, transparent)`。
- **昼夜规则**
  - 昼夜由 `data-ui-preset="daylight|nightwave"` 切换，所有语义色在两个预置下各有取值；页面不要用 `@media (prefers-color-scheme)` 或自己的 `.dark` 类。
  - **图片不随主题重新着色**：立绘、角色图、场景图不加 `filter`/`mix-blend-mode` 去适配昼夜；只调整它们周围的纸、边框、阴影。品牌符号按预置选 `fold-light.svg` / `fold-dark.svg`（`BrandMark`），这是换图，不是着色。
  - 设置页角色状态卡按活动状态处理立绘。后端确认已停止后，以 220ms 转为灰度，进入恢复中时以 220ms 恢复色彩。减少动效时直接切换。日夜切换期间，活动卡和停止卡各自保留原有画框内部像素。
  - **切换结束时不闪**：昼夜切换由 `ui/theme-transition.ts` 的视图过渡完成，结束帧必须与新主题静止帧一致。不要给根节点或页面容器加只在过渡里存在的背景，不要在切换结束后再追加一次颜色过渡。
  - 页面内部自带局部昼夜（如藏书票的 `data-theme`）时，局部色与全局预置要成对翻转，不能只改一半。
- **减少动效 = 瞬时**：见 6.5。
- 状态色只表达状态（成功/警告/危险），不作装饰；装饰用 `accent-decorative`、`selection`。
- 颜色对比：正文与背景至少 4.5:1，辅助文字至少 3:1；强制颜色模式（`forced-colors`）下边框与焦点环已有兜底，新组件需照做。

## 6. 动效

本节合并了动效与细节规范：三档时长、进入慢出退出快收、只用位移加淡入、一次只动一处、减少动效即瞬时、材质靠阴影不靠变色。所有取值由 `--nd-semantic-motion-*` 承载，取舍见 6.6。

### 6.1 三档时长 + 退出档（`--nd-semantic-motion-*`）

| 档位 | 进入 | 退出（约 0.75×） | 用法 |
| --- | --- | --- | --- |
| 微交互 | `micro` 120ms | `micro-exit` 90ms | 悬停、按下、焦点环、图标转向 |
| 组件 | `component` 220ms | `component-exit` 160ms | 展开/收起、菜单、筛选切换、弹出层 |
| 页面 | `page` 360ms | `page-exit` 260ms | 页面切换、共享元素过渡 |
| 补充 | `linger` 600ms | — | 非交互的状态淡出（如「新」标记看过后） |
| 补充 | `decay` 1400ms | — | 数据刷新高亮褪去 |
| 场景 | `scene` 900ms / `scene-long` 1800ms | — | 手账翻页、藏书票等编排型场景（只用于有编排的页面） |
| 常驻 | `ambient` 12s | — | 呼吸、漂浮等环境循环（周期 ≥10s，且必须能被 reduced 关掉） |
| 错峰 | `stagger` 35ms / `stagger-fine` 16ms | — | 逐项延迟的步长（首屏错峰最多 6 项，总长 ≤300ms） |
| 主题 | `theme-reveal` 400ms / `theme-total` 550ms | — | 首页晚风从右上扫向左下，白昼从左下揭向右上。自点击至清理 ≤550ms。关系页折页 800～900ms |

主题风扫使用连续柔边遮罩。首页三片错峰翻转的叶子和白昼暖光限定在窗景画幅内，独立于页面遮罩收尾。已预热的窗景随主题提交同帧换画，立绘与操作区保持原位。减少动效、强制颜色或窗口隐藏时直接落到目标主题（DL-221）。

旧名 `feedback`（=micro）、`control`（=component-exit）、`disclosure`（=component）保留为别名，新代码用档位名。

**规则**：

- 新增动效先在三档里选；退出用对应退出档，退出比进入快。选不到才考虑补充档/场景档，且要写明理由。
- 不写 `120ms` 这类字面量，也不写 `0.3s`；时长通过令牌引用，才能被减少动效统一归零。
- 编排型动画里的 `animation-delay` 用 `calc(var(--i) * var(--nd-semantic-motion-stagger))`，不手写毫秒。
- 与 TS 定时器耦合的时长（如关闭动画结束后卸载节点）必须在 TS 里用 `readMotionTime(element, '--nd-component-motion-…', 兜底值)` 读同一个令牌，不要 CSS 写一个数、TS 再写一个数。

### 6.2 曲线（`--nd-semantic-motion-ease-*`）

| 令牌 | 值 | 用法 |
| --- | --- | --- |
| `ease-out`（别名 `ease`） | cubic-bezier(0.2, 0.8, 0.2, 1) | **进入**：先快后慢。默认曲线 |
| `ease-in` | cubic-bezier(0.4, 0, 1, 1) | **退出**：先慢后快 |
| `ease-standard` | cubic-bezier(0.4, 0, 0.2, 1) | 位置在两端来回移动（滑块、双向滑动） |
| `ease-overshoot` | cubic-bezier(0.3, 1.3, 0.5, 1) | **有意回弹**：仅书签、印章等需要落定感的元件；新页面不用 |

没有第五种曲线。不要写 `cubic-bezier()`；线性循环（旋转、扫光）用 `linear`。

### 6.3 位移与克制

对话页在导航时立即挂载。进入工作区后，空闲时预解码一张对话底图，其他页按当前主题准备，对话中预热另一主题。首帧按分栏或 AVG 的最终尺寸铺好舞台和阅读区。当前角色与会话就绪前只显示底图，完整动效下等待 `micro-exit`（90ms）再显现加载提示。首次进入时，仅消息区以 `component`（220ms）原位淡入。点击或按键立即结束，不阻挡输入。返回已记住的对话、从动态定位消息、切换主题期间以及减少动效、强制颜色和隐藏窗口时均跳过淡入。

历史面板以 `component` 展开，`component-exit` 收起，只改变裁切范围。书页布局覆盖阅读栏，窄窗、低窗和 AVG 覆盖舞台与对话栏，底层布局固定且暂停交互。打开时聚焦搜索框，Esc 返回原入口。日期轴按需生成。

其他主页面导航先以 `micro-exit`（90ms）淡出旧正文，再以 `page`（360ms）将新正文从全透明淡入。顶栏和底栏保持就位。角色配置与设置之间沿用配置书的分区动效。减少动效或文档隐藏时直接显示目标页。

昼夜切换保留四种表现。桌面使用窗景日光与落叶，关系页使用书页刻度折叠，对话以舞台上部为中心，切到白昼向外亮起，切到夜间向内收光。其余页面统一纵向过渡，白昼自下而上，夜间自上而下。复用 `ui/theme-transition.ts` 的取消与清理流程。

除关系折页外，用 Chromium 原生视图过渡保存旧画面。快照就绪后预留 `stagger-fine`（16ms）准备首帧，平移静态柔边并对旧画面做等距反向补偿，保持文字和立绘位置不动。连续选择时沿用当前进度反向播放，首帧前撤回则直接结束。配置立绘独立取景，画板对齐书页外沿。左页底纸、角色名和状态与正文同步过渡。保留真实表单、滚动位置和微页实例。过渡收束时才将最终主题同步到系统标题栏与窗口底色。切页、缩放、隐藏窗口或启用减少动效时立即收束。原生快照不可用或超时，直接应用所选主题。

- 位移 4–8px + 淡入即可；不用缩放弹跳。`--nd-semantic-motion-detail-*` 里有现成的位移量（`page-offset`、`press-offset`、`modal-offset-x/y`、`modal-scale`、`drawer-offset` 等），引用它们。
- 唯一用到 `scale` 的是按钮按下（只压不弹，≈0.98）和弹窗进入（`modal-scale`）。
- 首屏错峰：每项 35ms、最多 6 项、单项 120ms，总计不超过 300ms。
- **同屏同时只有一处在动**：首屏错峰、「新」标记淡出、刷新高亮这类非用户触发的动效排队一个接一个；用户直接触发的交互（悬停、按下、展开、跳转）永远立即响应、不排队。常驻环境动效周期 ≥10s（`ambient`），通道忙时暂停。
- 动画尽量只改 `opacity` 和 `transform`（及项目已有的 `translate` 属性），不动画 `width`/`height`/`top`/`left`。折叠区布局在开合时直接落定，`Disclosure` 仅对展开内容做短暂的位移和淡入。
- 共享元素过渡用 View Transition（`document.startViewTransition()`），同名组使用 `page` 档 + `ease-out`；不支持或减少动效时直接切换。
- 不要用动效传达唯一信息（关闭动效后信息必须仍然完整）；不要给图片加滤镜或随明暗切换变色。

### 6.4 JS 动画

普通悬停、按下等状态变化优先使用 CSS 令牌。需要按当前画面中断、反向或等待退出时，使用 [ui/motion.tsx](../../apps/desktop/renderer/src/ui/motion.tsx)。菜单和弹窗用 `component`，配置纸笺用 `page`。纸笺的两层遮罩按 `component` 淡入，随纸笺按 `page` 淡出。微交互用 `micro`。进入和退出分别取各档的时长和曲线。

1. 组件实例用 `useState(createMotionScope)` 持有作用域。用 `readMotionTiming(element, tier, 'enter' | 'exit')` 读时长和曲线。菜单、弹窗位移用 `readMotionOffset`，其他参数按需用 `readMotionValue / readMotionPx`。
2. 调用 `scope.transition(element, frames, { ...timing, slot, reduced })`。同一元素同一用途复用同一个 `slot`。反向时先读当前绘制帧，再替换旧动画。旧回调不得关闭重新打开的浮层。
3. 减少动效、文档已隐藏或时长为零时返回 `null`，调用方立即执行终态。播放途中偏好改变或窗口隐藏，也要取消进入或完成退出，保留焦点、回执和业务状态。卸载时 `scope.cancelAll()`。有正向填充的动画保留到替换或清理。
4. 新增单个效果时先写出触发、终态、打断和无动效表现。页面专属构图只在本场景定义关键帧。可复用的交互放入共享组件，补样例及正常、快速反向、减少动效和卸载的专项测试。缺少通用参数时才按第 10 节加令牌。

浮层关闭时保留表单内容和退出动画的透明终帧，等浮层卸载后再清理动画；依赖退出完成的表单重置使用 `onExited`。

### 6.5 减少动效 = 瞬时

动效偏好统一在「设置 → 本机 → 外观与动效」选择（DL-220）。首次打开时 `system` 随系统设置变化。设置保存「跟随系统」「减少动效」或「完整动效」，全局立即生效。

- 判定：`html[data-motion="reduced"]`，或系统请求减少动效且 `html` 未显式设为 `full`（`ui/motion.tsx`）。
- 实现：`ui/motion-reduced.css` 在这两种条件下把全部「档位」令牌（micro…scene-long、stagger、旧别名）归零；因此用令牌写的 `transition`/`animation` 自动瞬时。`ambient` 与 `theme-*` 不归零：环境循环由各组件在 reduced 下自行停止，主题切换由 `theme-transition.ts` 单独判断。
- 瞬时的意思是**没有位移、没有淡入淡出、没有延迟**，不是缩短。除了时长归零，位移类写法（`translate`、`transform`）要配 reduced 下的「不移动」覆盖，参考 `ui/dock-notebook.css`、`ui/character-theme.css` 的 reduced 段。
- 检查脚本允许 `0.01ms` 这类 ≤1ms 的值，用于全局兜底（`animation-duration: .01ms !important`）。

### 6.6 与原始动效演示稿的取舍

- 时长、退出档、`linger`、`decay`、`ease-out`、`ease-in`、错峰步长 35ms 与演示稿一致；原演示稿的 `--md-*` 变量不再单独存在，由上表令牌承载。
- 页面档由旧的 280ms 改为 360ms；旧 `control`（160ms）并入退出档（`component-exit`），旧 `feedback`（120ms）= `micro`。
- 页面位移量仍是仓库现有的 4px（`motion-detail-page-offset`），演示稿建议的 8px 尚未采纳。
- 演示稿主张「没有 y>1 的曲线」；仓库里书签、印章等有意回弹的元件保留，收敛为唯一的 `ease-overshoot`，并限定用途。
- 演示稿的 `--md-hairline`、`--md-skeleton-*`、`--md-flash` 未入令牌。

### 6.7 阅读、媒体与配置反馈

世界书编辑弹窗可将条目标为地点，编辑别名与通用类别并选择、更换或移除专属图；图片预览随草稿显示，确认条目并保存世界书后生效。现场舞台只在换场句段揭示时显示新地点，提前解码后续图片时保持当前画面。缺少可用专属图时采用室内、街道、户外、咖啡馆或中性背景（DL-242）。

| 场景 | 使用约定 |
| --- | --- |
| 图片等待与解码 | 调用方持有真实请求和解码状态，用 `PhotoDevelopment` 呈现等待、显影或失败原因。可重试的失败保留原入口；重画期间可以查看已有成功图片。 |
| 展开过场图 | 舞台右上角仅保留展开图标（随悬停或键盘聚焦显示）；收起过场图由对话消息末尾对应的查看切换图标承担（DL-228 修订 DL-215）。同一张图从舞台展开到中央透明浮层，按原比例定格，关闭时回到舞台。展开期间暂时收起左侧舞台，减少动效时直接切换。关闭图标置于放大浮层角落，Esc 或点击图片外部返回对话（DL-215）。 |
| 连接测试 | `ProbeFeedback` 原位显示进行状态、该次响应给出的指标或错误；重复测试重新触发成功反馈。 |
| 声音合成与播放 | `VoiceWave` 随真实合成和播放器状态切换。文字与可操作的停止按钮使状态在减少动效时仍然明确。 |
| 写入和刷新 | 忙碌控件拦截重复触发。配置回执纸签在顶栏下方水平居中，为主题切换、返回和关闭按钮留出空间。关闭编辑纸笺后才显示的回执由收起结束触发。常规轮询保持安静。 |
| 表单保存校验（DL-205，待落地） | 缺填及无效值在对应输入项内用简短文字提示，使用 `Field` 和 `aria-invalid`。保存区域只简短概括存在错误或遗漏。无法归到字段的写入失败和等待状态就近说明。 |
| 控件触感 | 指针悬停、按下与键盘聚焦各有反馈。忙碌中保留焦点，减少动效时可依靠文字、焦点环与选中状态操作。 |
| 复合搜索框 | 输入区获得键盘焦点时，焦点环沿整条搜索框的圆角绘制；清除按钮获得焦点时使用自己的焦点环。 |
| 返回与定位 | 历史命中、动态返回卡和关系证据落位后同步恢复焦点；正常动效短暂突出目标，减少动效使用静态标记。 |

## 7. 交互状态

适用于所有可交互元素，沿用 `ui/character-theme.css` 的现行实现：

| 状态 | 规则 | 令牌/实现 |
| --- | --- | --- |
| 默认 | 纸面 + 1px 描边 | `color-surface`、`color-line-control` |
| 悬停 | 卡片/纸签：**不改颜色**，阴影从 `shadow-rest` 加深到 `shadow-hover` 并抬起 1–2px；离开用退出档 + `ease-in`。现有 `Button` 等控件悬停变底色，沿用现状。只在有悬停能力的设备生效（`@media (hover: hover)`） | 进入 `micro` + `ease-out`，离开 `micro-exit` + `ease-in` |
| 按下 | 现有控件向下压 1px（`translateY`，`--nd-semantic-motion-detail-press-offset`），主按钮的深色底边收窄；新的卡片/按钮可用 `scale(0.98)` 轻压，松开回到 1，只压不弹；不放大 | `micro` 档 |
| 键盘焦点 | **只在 `:focus-visible` 显示**：`outline: var(--nd-component-focus-width) solid var(--nd-component-focus-color); outline-offset: var(--nd-component-focus-offset)`（2px 实线、偏移 2px）；需要更醒目时再叠 `box-shadow: var(--nd-component-focus-halo)` | 强制颜色模式下改用 `Highlight` |
| 配置书文本框及全局下拉框 | 常态使用 `input-border`、`input-radius`、`input-background` 组件令牌；全部 `<Select>` 与角色切换 `<select>` 通过 `appearance: base-select` 与 `::picker(select)` 统一呈现纸墨下拉菜单与选中态（DL-228），`forced-colors` 模式回退系统原生样式。聚焦时使用 `focus-color` 与 `focus-halo`，键盘焦点环偏移 −1px，与控件边框重合。 | v6 开发规范 §6.5，其他控件沿用通用焦点环 |
| 禁用 | 底色 `color-disabled-surface`、文字 `color-disabled-text`、`cursor: not-allowed`，**不用降低 opacity** 表示禁用；`aria-disabled` 与 `disabled` 同样处理 | |
| 忙碌 | 保留可聚焦，`aria-busy`；立即拦截重复触发并锁住最小宽度，`Button` 持续忙碌 300ms 后才显示 spinner | `Button busy`、`Switch busy` |
| 选中 | `color-selection` 底；菜单/导航用 `--nd-component-menu-selected-background`、`--nd-component-dock-selected-*` | |
| 错误 / 成功 | 错误用 `danger` + `danger-surface`；成功用 `success` + `success-surface`；同时有图标或文字，不只靠颜色 | `Button feedback` |

不要用 `outline: none` 去掉焦点环；点击的 `:focus` 不显示环，键盘的 `:focus-visible` 必须显示。

## 8. 组件目录

下表列出 `apps/desktop/renderer/src/ui/` 的核心导出（`import { … } from '../ui'`）与选用约束，**完整 Props 签名与 `IconName` 枚举以 `renderer/src/ui/` 源码与 TypeScript 导出为准**；组件的「夏澄」外观需要放在 `UiThemeScope`（或 `UiThemeProvider`）内才启用，旧页面不在其内时保持旧样式。

| 组件 | 文件 | 选用与关键约束 |
| --- | --- | --- |
| `Button` | `foundation.tsx` | `variant: 'default' \| 'primary' \| 'danger' \| 'ghost' \| 'entry'`；业务动作一律用它；支持 `busy` 与 `feedback`/`feedbackKey` 防重放；`entry` 为带书签箭头的入口按钮 |
| `ConfirmButton` / `CancelButton` | `actions.tsx` | 默认文案「确认」(primary) / 「取消」(default)，其余同 `Button` |
| `IconButton` | `actions.tsx` | 必填 `icon`、`label`（成为 `aria-label` 与 `title`），`size` 默认 17。已有底色的工具栏可用 `variant="ghost"` |
| `ControlButton` | `controls.tsx` | 无外观的按钮原语（`type="button"`），用于导航/折叠触发；业务动作不用它 |
| `Input` / `Checkbox` / `Select` / `Textarea` | `controls.tsx` | 在 `Field` 内自动取得 `id`、`aria-describedby`、`aria-invalid`。回复栏已有底色且需要限高时用 `Textarea variant="inline"`，显示一至两行。共创长输入用 `Textarea variant="manuscript"`，随版面字体显示两至四行，更多内容在框内滚动 |
| `Field` | `controls.tsx` | `label`（必填）、`hint`、`error`、`id`；错误态自动加 `field-invalid` 并置 `aria-invalid` |
| `SettingRow` | `controls.tsx` | 适合标签和单个控件横排的设置项，沿用 `Field` 的标签、提示和错误关联 |
| `EditableCombobox` | `editable-combobox.tsx` | 接受任意输入及候选。传 `value`、`onChange`、`options`、`listLabel`，有专属筛选规则时传 `filterOptions` |
| `SearchInput` | `controls.tsx` | 必填 `label`（`aria-label`），内置搜索图标。受控输入可传 `clear={{ label, onClear }}`。清空由调用方更新值，组件恢复输入焦点。只读、禁用或空值时隐藏清除按钮 |
| `Switch` | `switch.tsx` | 受控开关（`role="switch"`）；`busy` 时显示「更新中…」并拦截重复触发 |
| `Disclosure` | `disclosure.tsx` | 折叠时内容保持挂载并设为 `inert`，焦点回到触发器。居中布局需要固定触发位置时可用 `reserveSpace` 按内容实际高度留位，普通折叠区默认回收空间 |
| `DropdownMenu` | `menu.tsx` | 就地操作菜单。紧凑位置用 `triggerLayout="icon"`，提供 `label` 和明确的触发名称。账号选择和页面导航另用对应组件 |
| `Modal` / `ModalLayerProvider` | `modal.tsx` / `modal-layers.tsx` | 应用级持有弹窗栈，自带背景 `inert` 隔离、焦点陷阱、Esc、焦点恢复与进退场 |
| `ConfirmProvider` + `useConfirm()` | `confirm.tsx` | 异步并发排队的确认对话框，必须在 `ConfirmProvider` 内。取消后默认回到入口。需要返回编辑时可传 `cancelFocus`，宿主解除隔离后再取当前可见的目标控件 |
| `Card` / `Empty` / `ErrorNote` / `StatePill` / `Tag` | `foundation.tsx` | 卡片、空态、错误提醒（`role="alert"`）、实例状态胶囊与标签 |
| `AsyncBoundary` / `LoadingNote` | `async-state.tsx` | 只有「成功且确认无数据」才显示空态；有旧数据时错误显示在内容上方 |
| `StatusDot` | `status-dot.tsx` | 配置书共用的 7px 状态点。正常摘要用 `bare` 保留读屏名称与悬停说明，停用、未保存或错误时配可见文字。 |
| `LiveAnnouncer` / `announceLive` | `live-announcer.tsx` | 配置工作区常驻一个礼貌播报区。保存、删除、恢复、连接测试和昼夜切换落定后播报结果。 |
| `Icon` | `icons.tsx` | 描边 1.7、`currentColor`；图标不够用先补进 `icons.tsx` 的 `IconName`，不要内联 SVG |
| `BrandMark` | `brand-mark.tsx` | 折信符号，按预置选亮/暗图，34×36 |
| `UiThemeScope` / `UiThemeProvider` | `appearance.tsx` | 作用域节点（`data-ui-theme`、`data-motion`、`data-ui-preset`）；`reduced` 为不可解除的下限 |
| `useThemePreset` / `ThemePresetProvider` | `presets.tsx` | 昼夜预置 `daylight \| nightwave` 读取与切换，可注册页面切换演出 |
| `motion.tsx` / `focus.ts` | `motion.tsx` / `focus.ts` | 动效令牌读取（`readMotionTime` 等）、`createMotionScope()` 与焦点陷阱辅助 |
| 壳层组件 | `components/shell/` | `PageDock`、`MoreMenu`、`ThemeSwitcher` |

### 8.1 按用户动作选组件

| 用户动作 | 默认组合 | 边界 |
| --- | --- | --- |
| 从固定值中选一个 | `Field` 或 `SettingRow` + `Select` | 服务等长名称使用 `truncateLabel`，收起时单行省略，展开可读全文。保留原生键盘和高对比模式。DL-228 已有角色切换框继续沿用原生实现 |
| 可以手填，也可选候选 | `Field` + `EditableCombobox` | 外层负责数据源、刷新和校验。组件负责聚焦、筛选、方向键、确认、失焦和候选定位 |
| 输入或筛选 | `Field` + `Input` / `Textarea`，检索用 `SearchInput` | 每个字段容器只关联一个控件，提交错误时展示说明并聚焦第一个错误字段 |
| 勾选随表单提交的值 | `Checkbox` | 即时生效的开关用 `Switch`。已有演出设置的勾选语义沿用 `SettingRow` + `Checkbox` |
| 执行动作 | `Button` / `IconButton`，一组就地操作用 `DropdownMenu` | 菜单动作与字段选值分开，忙碌时防止重复执行 |
| 查看详情、要求决策、编辑配置书 | `Modal`、`useConfirm()`、配置书已有的 `Sheet` | 复用宿主的焦点管理。输入法、展开的候选、操作菜单或原生下拉框优先处理 Esc，下一次才能关闭外层 |

### 8.2 新组件和变体

先在[公开导出](../../apps/desktop/renderer/src/ui/index.ts)和样例中找同一行为。只差排版就组合现有组件，页面只设宽度、对齐和间距。相同行为需要另一种密度或强调级别时，在原组件增加有明确用途的具名变体。颜色、字体、圆角、阴影和交互状态由 `ui/` 的主题样式和令牌提供。

通用行为缺失时，在 `ui/` 定义最小接口并从公开入口导出，同步补选用说明、可操作样例和专项测试。验证默认、空态、错误、忙碌或禁用、键盘和焦点恢复等适用状态。只有特定业务才懂的数据映射与校验留在业务组件，例如文本和图像型号选择器各自准备候选，共用同一个输入与选取过程。

## 9. 页面布局原则

- **一级页面（主页、关系、对话等）以留白为主，适度装饰。** 一个视口里只有一个视觉重心；装饰（纸感、胶带、手写字、淡色渐变）服务于重心，不堆叠。装饰元件放在页面自己的样式里，用令牌取色，不引入新色板。
- **窗口尺寸**：桌面程序默认 1440×840，最小 720×540，常用验收尺寸 **1440×840 / 1280×800 / 720×540**，新页面三种尺寸都要看过（昼夜各一遍）。窄屏断点沿用 `styles/shell.css` 的 1199 / 959 / 599 / 高度 600。
- **外壳结构**：`.studio-shell` 三行网格（页头 / 内容 / 底部 Dock）。内容区左右留白用 `space-page-inset`（≥1200 常规 32px，窄屏用 `-compact`/`-narrow`），首页最大宽度 1560px，其他页面内容容器自己限制最大宽度。
- **Dock 与浮层**按第 2.1 节的 `size-shell-*` 计算。常规底栏与 Dock 高度分别为 68px、60px，窄窗为 54px、48px。旧 `size-dock`（72px、64px）与 `size-dock-zone` 不用于主壳层预留。菜单用 `layer-popover`，弹窗用 `layer-modal`。
- **文字区**：正文行宽约 36–42 个汉字，长文本不满铺容器；标题 `page` 档，正文 `body` 档，辅助 `caption` 档。
- **不发明内容**：角色台词、旁白、占位文案都不得自行编写，缺内容用 `Empty` 的真实空态文案。
- **图片**：立绘与场景图保持原色和比例（`object-fit`），不随主题改色；只给图片外的容器换纸与边框。
- **留余量**：三种尺寸下文字不得被截断到不可读，必要时折行或换成两行布局，而不是缩小到小于 `caption`（12px）。

### 9.1 先判断内容结构

| 内容结构 | 共享样板 | 页面负责 |
| --- | --- | --- |
| 多组字段共用一个保存动作 | `GroupedEditorLayout` + `EditorGroup` | 提供标题、分组、页头操作、页脚、草稿和校验。给外层明确的可用高度，让正文独立滚动 |
| 从清单选择，再查看或编辑 | `ListDetailLayout` | 持有选中项和稳定的 `detail.key`。点击条目时一并调用 `openDetail(event.currentTarget)`。传入清单工具、详情、空态和操作 |
| 阅读原文、历史和静态说明 | `ReadingArea` | 传入标题、来源和正文。语义元素为 `article`，正文最大行宽 40em，可嵌入详情 |
| 首页、藏书票、剧场 | 保留专属构图 | 单独说明画面重心、素材比例和窄窗取舍，仍复用控件、焦点规则和动效偏好 |

清单详情按**容器**可用宽度切换，至少 640px 双栏，更窄时从清单进入详情。窄版进入时聚焦详情标题，返回时恢复原条目和清单滚动位置，条目已移除则回到清单标题。切换详情时正文从顶部读起。需要切换整份清单时传入稳定的 `listKey`，键变化会回到清单顶部，同时保留 `detail.key` 未变的详情组件。样板只处理排版与导航，数据、保存、错误恢复由业务层掌管。

### 9.2 核心页面的首屏与选择状态

- 720×540 下，关系页的角色名牌、近况与三张藏页入口在同一屏。翻开后保留返回和目录，正文在阅读区滚动。分栏对话右栏顶部保留「单聊」，立绘层保留完整画面。手机按本地日期分组，检索不改变草稿。短信发送被接收后回到最新记录，可恢复原检索条件。
- 对话缺少可用模型时显示配置入口，保留历史和消息输入。自定义开场白尚未写入时，发送首句或推进故事先提供返回编辑与跳过的选择。历史页优先展示原文与定位操作。窄窗收起分栏画幅，日期轴按需展开，搜索、分类和日期定位可以组合使用。
- 配置书的八个设置书签（含「我的资料」）与八个角色书签按可用高度排布。目录保留唯一的添加按钮，空态提示操作位置。关闭纸笺后焦点回到实际入口。用量筛选沿用三个带标签的选择器，720×540 下保留一排。用量明细保留当前日期和筛选条件，空记录显示一句说明。扩展窄窗切换台面与目录时保留当前微页实例，扩展页的通知区与正文各自滚动。
- 「配置检查」优先指出对话缺项，其他能力收在明细里，按能力直达对应纸笺。绑定时临时进入服务目录，使用配置书的 `suspend` 保留字段。直接唤起新增服务后，成功或取消都返回原入口。手动从目录新增仍停留在服务详情。新建服务与保存角色绑定是两个独立操作。服饰的过场图描述定位到同一套服饰，关闭后恢复原编辑位置。工程、用量、对话与扩展按进入来源返回。
- 本机目录随滚动更新，切换分区后恢复上次所在组和未保存的代理输入。语音配置首屏给出选择音色、试听入口，语言和语速等细调按需展开。关系页的记忆更正在底栏保留角色、原记录、已选及拟撤下线索数量。
- 对话窗口列表与消息、动态、关系藏页、扩展目录在首次读取期间显示静态纸纹骨架。已有数据继续留在原位。空态、读取错误和断线重连各自使用对应的状态文本。
- 关系藏页的白昼来信和晚风刻度共用页眉右对齐线，白昼装饰条与外侧红书签留出间距。角色创建日期在「角色介绍」页脚以本机日期显示（DL-222）。
- 动态书页与关系页使用同量级的画布宽度和页面留白。动态使用后端专用展示字段与结构化行为投影，绝不展示系统内部提示词、任务目标（`goal`）或执行摘要（`summary`）。明确登记的安排显示原有意图，首次活动和额度续接使用系统文案。自主活动（含反思、共玩、跨角色观察等）除已验证的主动分享外，包含具体可见行为（如写日记、换装／更新状态、工作空间、技能／扩展、外部工具等）时同样上屏并附结构化 `origin` 与 `actions` 列表；角色在直接对话中执行的具体行为（不含 `state_update` 状态／近况／穿搭更新）另以「对话行动」卡片展示并支持跳转回原对话。仅调用 `autonomy_schedule` 而无其他具体行动或分享的记录由「安排」卡承接不重复展示；活动与对话行动详情使用状态、时间、语义化行为清单（`<ul>`）及可见来源。动态错误栏使用可重试的用户提示。
- 动态角色筛选用 `Field` 和 `Select`，详情按钮常显。宽度达到 1100px 时「接下来」在右栏默认展开，小于该宽度时收为时间线上方的摘要，显示最近时间、内容和项数。读取成功且当前筛选下没有安排时收起整栏。同日多条停止记录合并，待回复的动态可直接打开回复框。有安排时可展开书签，数量与列表采用同一角色筛选，安排按预定时间排列，展开与收起时保留时间线的阅读位置。往来合笺并列显示双方当前姓名及轮数，已不可读取的角色使用会话存档姓名，话题独占一行。详情沿墨线按轮序显示原始发言，改名时标注会话时姓名，关闭后焦点回到原卡。
- 选角书架是横向单选列表。每张藏书票用 `aria-selected` 标示选中，键盘焦点使用独立外环。方向键和 Home / End 选人，Enter 或双击进入桌面。选中票下使用 `Button` 的 `entry` 变体。只有书架溢出时才展示上一位、下一位 `IconButton`。按展开尺寸为每人留位，选人时相邻票不移位，窄窗只在书架内部横滚。
- 冷启动选角复用工作区首次读取的当前角色外观。立绘解码前保留姓名首字，缺图和坏图继续显示首字。未选中时等比显示全身，选中时用同一张已解码图片测量胸像，以底边中心为原点变换取景。快速反向可从当前位置接续，减少动效时直接到达终态。静态资源协议须支持内置书名体使用的 WOFF2。
- 动态时间线、安排与扩展共玩席签共享 `RoleFace` 的素材识别和缺图处理。进入桌面后优先解码当前主题原画，另一主题在空闲时预热。
- 主页左侧保留水彩画幅、当前角色立绘和昼夜演出。未配置立绘时在画幅下沿提供「配置外观」，图片加载失败时就地重试。右侧书名体角色名按实际栏宽排版，长名优先使用 hero、page 字级，最多两行，截断时可悬停或键盘聚焦查看全名。
- 角色名下显示活动状态。主页主按钮只给当前一步。缺服务或绑定时直达当前角色的模型配置，已停用的服务先定位原服务。已配置且停止时显示「恢复活动」，收尾时等待。活动中且绑定可用时显示「开始对话」。本地配置不代表服务在线。未就绪也可查看历史。
- 可从桌面选角和进入群聊。书页对白和剧场均可在「演出设置」中切换对话角色。底栏「更多」保留稳定名称，在菜单中标明当前位置。隐藏底栏时左上品牌带返回提示，窄窗保留箭头。
- 从主页「切换角色」回到选角页时保持画布底色与左上品牌静止，内容与壳层控件按退出档淡出，书架选中当前角色。按「返回桌面」或 Esc 后聚焦「切换角色」，确认进入后聚焦主按钮。正文只做一层页面档淡入，减少动效时瞬时切换并照常还焦。

### 9.3 单人和群聊剧场

- 剧场用 `TheaterLine` 排版说话人、旁白与当前句，`TheaterReply` 承接手动输入。保留全幅背景和等比立绘，托住文字的半透明纸面跟随昼夜主题。只柔化人物下缘，保留面部与服饰原色。
- 名牌与本句操作同排，正文逐字显示时预留完整句的行宽，长句在正文区内滚动。普通草稿与引用在底栏原位切换，保持当前句和人物位置。文件预览可另占一行，多个文件横向滚动。
- 手动打开后聚焦文本框，Esc 收起、保留草稿并返回入口。输入法选字时不接管 Esc。只对编辑区做短淡入，收起、快速反向或卸载时由浏览器取消过渡，减少动效时直接切换。
- 群聊以席签区分当前发言人和已点名的下一位。720×540 最多显示两位立绘，保留全部席签。人物脸肩和席签只点名，点空白舞台或正文仍推进台词。布局切换沿用同一段阅读与语音状态（DL-246、DL-247）。
- [群聊房间](../../apps/desktop/renderer/src/conversation/RoomDirectory.tsx)支持按房间名或成员名搜索。宽窗左侧默认只排创建日期、房间名、可选的故事起点与进入按钮，搜索时回到首项，预览随列表悬停或键盘焦点切换。新建时或通过房间操作可上传群头像。支持拖动、滚轮及滑杆取景，可恢复默认取景。选图失败后重新选择或明确保留上次取景。确认后保存本地缩略图，预览、列表与房间标题同步显示。移除后恢复默认排版。窄窗可直接从列表进入房间。
- [新建群聊](../../apps/desktop/renderer/src/conversation/RoomPage.tsx)先选角色和起始渠道，可补充故事起点与共同世界书。创建后可自己开口、点名或让角色开场。两个渠道共用故事，每边单独留稿、选择参与人。临时离开现场仍可在手机里接话，加入后不会补收过去缺席的对话。
- [群消息和回看](../../apps/desktop/renderer/src/conversation/RoomTranscript.tsx)标明发言人、渠道与记录时间。上翻消息时停在阅读处，切回现场可查看刚才的群消息。只切换界面不触发推进。现场输入中用「（心声：……）」写给自己的想法。手机消息按原文发出，检测到心声标记时先提示，取消后保留草稿。
- [故事手记](../../apps/desktop/renderer/src/conversation/RoomStory.tsx)汇集起点、上次现场和最近互动，可更换共同世界书。建群和查看手记时会提示，每位角色都可能想起自己和玩家的单聊，是否提起由角色根据性格、关系和场合判断。手记不读取单聊原文。

### 9.4 互动故事（DL-300～315、DL-329、DL-334～335）

- 从扩展进入时只演一次纸飞机揭幕，遮罩不拦点击。纸页、墨色、主操作使用主题的画布、表面、正文与入口色，海报和剧场保持固定深底与暖白字幕。标题与正文分别复用标题字体和故事印刷字体。动效沿用已有时长，减少动效时直接呈现终态。
- 选书按部计数。空书架为序幕，单部全幅且隐藏切换和计数，两部固定左右顺序并按约 75% 与 25% 斜切，三部起居中展开，左右各露一部。片名、题材与「继续阅读」留在封面上。切换只预览，支持相邻海报、滚轮、滑动、左右键。右键、Shift+F10 或更多按钮打开 `DropdownMenu`。
- 共创左边交谈，右边核对构想、画风与制作摘要，窄窗折入「查看构想并生成」。企划以本部封面和摘要开头，预览和采纳分别操作。分区导航与底部确认保持可达。选值、编辑、折叠使用 `Field`、`Select`、`Textarea` 和 `Disclosure`。人物与世界书使用 `ListDetailLayout`，阅读中查世界书按分类、条目、正文分栏，窄窗用选框切分类。
- 剧场保留人景合一的构图和左对齐字幕。按实际栏宽、字形和说话人占高分页。窄窗操作另占一行。隐藏界面、放大参考图和画册大图均展示完整画幅。小说与历史使用 `ReadingArea`。专属构图使用 `ControlButton`，弹窗、确认与焦点恢复复用公共组件。
- 小说和历史共用本卷首屏，每页最多 12 轮，玩家原话和同轮分镜一起显示。上翻到顶部或点击「加载更早的正文」补一页，保持原段落的位置。回看与阅读进度分离，跨卷和脉络定位按需取页，接回当前页时复用已读内容。自动播放在跨页时等待正文载入，读取失败后暂停。脉络按人物筛选后分页。
- 720×540 时阅读工具保留可访问名称，隐藏次要文字。封面和共创插画使用本地资源，进入模式不触发绘影。单人及群聊按 §9.3。详见[轮播与图文复审](../archive/05-model-settings-and-dialogue/interactive-story-mode-backend-design.md#斜切轮播与故事页面复审)。

## 10. 令牌命名与新增流程

### 10.1 三层结构

`tokens.json`（格式 `nowadays.design-tokens/1`）分三层，生成 CSS 变量 `--nd-<层>-<路径 kebab>`：

1. **primitive**：原始值（色板、字体栈、像素、时长、阴影）。只有这一层写字面量。
2. **semantic**：语义名，**必须以 `@primitive.x.y` 整值引用 primitive**（如 `semantic.radius.action → @primitive.radius.action`）。页面和组件样式引用这一层。
3. **component**：组件私有名，**必须引用 semantic**（如 `component.menu.shadow → @semantic.shadow.raised`）。

**令牌的有效范围**：`--nd-*` 只在主题作用域（`[data-ui-theme="xiacheng"]`、`.ui-modal-backdrop` 及其后代）里有值；例外是字体与圆角令牌（不随昼夜变化），生成器另在 `:root` 输出一份，供 `body`、`:root` 级自定义属性（如 `--control-radius`）与作用域之外的节点使用。作用域外的元素引用其他令牌会得到浏览器初始值（`box-shadow` 消失、`transition` 无时长），所以 `body`/`html`/`#root` 与未包进 `UiThemeScope` 的节点不要引用字体、圆角以外的令牌。

`presets.nightwave.primitive.*` 覆盖夜间取值；昼夜只在 primitive 分别给值，semantic 与 component 不分昼夜。引用只支持整值 `@a.b.c`，不支持拼接；命名用驼峰（生成时转 kebab），按「用途」命名，不按「数值」命名（反例：`duration420`、`c0002`）。

### 10.2 新增或修改令牌的步骤

1. 先查现有令牌能否满足；能用就用。
2. 在 `tokens.json` 的 primitive 加原始值（夜间不同则同时写 `presets.nightwave.primitive`），在 semantic 加语义引用；组件才需要的再在 component 加。
3. 在 `apps/desktop/renderer` 运行 `npm run tokens` 重新生成 `ui/character-tokens.css`，**不要手改生成文件**；`npm run tokens:check` 应通过。
4. 同一个 PR 里用到它，并更新本文对应表格。没有使用者的令牌不新增。
5. 值取舍需要设计确认的（新档位、新曲线、新阴影），在 PR 说明里写明与现有档位的差异，不要悄悄新增近似值。
6. 删除令牌前确认 CSS/TS（含 `readMotionTime(…, '--nd-…')` 这类字符串引用）没有使用。

### 10.3 遗留令牌

`relationshipJournal.*` 里有按值命名的颜色令牌（`c000`、`cfff`、`c6b5fb5`…）和 5 个历史时长令牌（`duration1`、`duration180`、`duration380`、`duration900`、`duration1500`）。它们是手账页面的历史产物：不要新增同类令牌，新颜色走语义色，新时长走第 6 节的档位；这些遗留令牌暂时保留。

## 11. 样式检查

### 11.1 运行方式

```bash
cd apps/desktop/renderer
npm run lint:styles                 # 只跑样式检查
npm run lint:ui                     # 增量检查业务控件和视觉样式
npm run check                       # tokens:check + lint:styles + lint:ui + typecheck
node ../scripts/check-design-tokens.mjs --list-allow
node ../scripts/check-design-tokens.mjs --json
npm run lint:ui -- --json --list-baseline
```

`apps/desktop` 的 `npm test` 里的 `tests/unit/design-tokens.test.cjs` 同样会跑（含规则单元测试与仓库当前状态）。

**选型说明**：自写脚本 `apps/desktop/scripts/check-design-tokens.mjs`（复用 renderer 里已有的 `postcss` 解析器）覆盖仓库专属令牌规则、豁免棘轮上限与生成文件白名单；若后续需要通用 CSS 属性顺序等规则，再评估引入 stylelint 并行。

### 11.2 规则

| 规则 | 禁止 | 允许 |
| --- | --- | --- |
| `ds/font-family` | `font-family`、`font` 简写、名字含 font/hand/title/mono/sans/display 的自定义属性里写字体栈 | `inherit`、`var(--nd-…)`；`@font-face` 声明本身 |
| `ds/cubic-bezier` | 任何 `cubic-bezier(…)` | `var(--nd-semantic-motion-ease-*)`、`ease`/`linear` 等关键字 |
| `ds/duration` | 非自定义属性值里的 `ms`/`s` 时长与延迟 | `0`、≤1ms（reduced 兜底）、`var(--nd-…)`；`font`/`src` 里的数字不算 |
| `ds/color` | `#rgb[a]`、`rgb()/rgba()/hsl()/hsla()/hwb()/lab()/lch()/oklab()/oklch()` 里写字面量 | `var(--…)`、`rgba(var(--x-rgb), .5)`（只含变量的写法）、`currentColor`、`transparent`；`url()` 与字符串里的 `#` 不算 |
| `ds/shadow` | 带模糊半径（第 3 个长度 >0）的 `box-shadow` 层 | `none`、`var(--nd-…shadow…)`、零模糊的描边环 |
| `ds/radius` | `border-radius` 及单角圆角里的非 0 的 px 字面量 | `0`、百分比、`var()`、`calc()` |
| `ds/font-size` | `font-size` 与 `font` 简写里低于 12px 的 `px`/`rem` 字面量 | `var(--nd-semantic-type-*)`、≥12px、单位无关的 `0`；装饰性小字写带原因的块级豁免 |

`lint:styles` 扫描 `renderer/src` 下所有 `.css`，跳过生成物 `ui/character-tokens.css`。TSX 内联样式由下述增量检查负责。

`ds/font-size` 只判断可静态折算的 `px` 与 `rem`（`rem` 按 16px 根字号估算）；`em`/`%` 依赖上下文，不作静态判定。`font` 简写只读取第一个 `/` 之前的字号，行高不参与下限判断。

### 11.3 UI 增量检查

[`check-ui.mjs`](../../apps/desktop/scripts/check-ui.mjs) 使用 TypeScript 语法树和 PostCSS 扫描 `src/ui/` 以外的 TSX 和 CSS，包含开发样例。

- **阻断新增**普通原生 `input`、`select`、`textarea`，可静态识别的内联颜色、字体、时长、阴影和圆角，以及页面选择器直接命中共享控件类的换肤声明。文件、隐藏、范围、单选和颜色输入保留专用语义。
- **提示复核**原生按钮、自建 `listbox`、`combobox` 或 `menu`、部分动态内联样式、页面关键帧。说明共享组件为何不适用、交互和减少动效如何验证。提示不自动阻断。
- 历史记录按文件、规则、代码位置特征和次数匹配，移动行号无需更新。删除旧用法后在渲染器目录执行 `npm run lint:ui -- --prune-baseline` 并审阅差异。该命令只能移除失效记录。新增违规须修改实现，禁止扩大基线或整页跳过。CSS 令牌豁免独立管理。

### 11.4 样式令牌豁免

两种写法，**都必须写原因**（`—` 之后，至少 4 个字符），未知规则名也会报错：

```css
/* 块级：只豁免紧随其后的那一条声明（或那一条规则里的声明） */
a { /* ds-allow: ds/color — 品牌色与主题无关 */ color: #fff; }

/* 文件级：写在文件第一行；必须给出现有数量上限，超出即报错（只减不增） */
/* ds-allow-file: ds/color=74, ds/shadow=2 — 旧版琥珀调板整体迁移前保留 */
```

文件级的数量上限是「棘轮」：收敛后应同步调低数字；新增的字面量会让检查失败，从而避免历史豁免继续膨胀。新增豁免需要在 PR 说明里写原因。

### 11.5 历史豁免分类（实时清单以脚本为准）

**不要在文档中手抄逐文件豁免计数**（避免样式收敛后文档数字过期）。执行以下命令获取实时豁免汇总与文件级棘轮上限：

```bash
node apps/desktop/scripts/check-design-tokens.mjs --list-allow
```

当前历史豁免主要覆盖以下场景：

- **旧版琥珀调板与基础色阶**（`styles/legacy/`、`ui/theme.css`）：与 `xiacheng` 语义色不同值，待设计确认后整体迁移。
- **独立页面艺术色与光效**（`styles/settings-workspace.css`、`styles/relations-exlibris.css`、`styles/conversation.css`、`styles/appearance.css`、`styles/voice.css`）：如配置书封面/丝带（`--cfg-*`）、藏书票页内独立 `data-theme`、对话页昼夜提示线。
- **逐件调校的纸感投影**（`styles/settings-workspace.css`、`styles/relations-exlibris.css`、`ui/dock-notebook.css`、`styles/legacy/`、`styles/conversation.css`）：负扩散与偏移逐件调校，暂未并入层级阴影令牌。
- **字号下限**（`styles/legacy/`、`styles/settings-workspace.css`、`styles/settings-catalog.css` 的文件级棘轮，以及 `styles/relations-exlibris.css` 的块级豁免）：旧设置页 9–11.5px 的编号和页脚辅助字维持冻结上限，逐页迁移到 `caption` 档。藏书票的英文眉题、票号与角色序号使用带原因的局部豁免。

## 12. 未覆盖与后续

- **颜色未收敛**：旧版琥珀调板与配置书/藏书票/对话页的昼夜艺术色，建议后续逐页建「页面级语义令牌」（如 `--nd-component-config-book-cover`）再替换。
- **纸感阴影未收敛**：手账、配置书、藏书票等逐件调校的阴影，待设计确认是否并入 `rest/hover/raised/overlay`。
- **间距与 `z-index`**暂无检查规则；`font-size` 已由 `ds/font-size` 守住 12px 可见下限，但尚未强制使用字号档位令牌；历史样式里仍有大量 px 字面量，后续可按本文第 1、2、4 节增加规则。
- **静态检查的边界**包括跨文件计算值、运行时拼接的样式和任意自定义类名。布局重心、可读性、焦点与动画中断仍需在真实界面复核。第五阶段逐页确认视觉基准。
- 焦点光晕 `shadow-focus-halo` 已作为令牌提供，尚未在全部控件上启用。
