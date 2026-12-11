# 桌面设计系统实施与复核

2026-12-11 · [DL-249](../../digital-life-direction-decisions.md#dl-249-桌面前端共用组件布局样板与动效) · [现行前端设计规范](../../specs/frontend-design-system.md)

本次在 `dev-front` 上沿用既有视觉语言、字体、令牌源和 React 组件。三名 Sol 子代理分别承担检查与动效、共享控件、样例与布局。主进程复核合并后的实现和真实交互。没有增加运行时依赖。

## 一、实施范围

| 阶段 | 改动 | 可复查入口 |
| --- | --- | --- |
| 1. 为新增界面设约束 | 仓库协作指南要求先说明用户动作、复用组件、样板与窄窗变化。渲染器 `check` 纳入 `lint:ui`。纠正主壳层 Dock 尺寸的两处不同口径 | [检查脚本](../../../apps/desktop/scripts/check-ui.mjs) · [历史记录](../../../apps/desktop/scripts/check-ui-baseline.json) |
| 2. 合并重复交互 | 文本与生图型号共用可手填候选输入，调用方保留读取、测试、校验和保存。演出设置复用横排设置项、选值和勾选。弹窗和纸笺将 Esc 留给正在处理输入的内部控件 | [候选输入](../../../apps/desktop/renderer/src/ui/editable-combobox.tsx) · [演出设置](../../../apps/desktop/renderer/src/pages/Conversation.tsx) |
| 3. 提供可操作样例和布局 | 开发样例使用真实组件和内存数据，可切换主题、动效、宽窄容器。分组编辑、清单详情、阅读区从共享入口导出，窄版详情返回时恢复焦点和滚动 | [样例](../../../apps/desktop/renderer/src/ui-lab/samples.tsx) · [布局](../../../apps/desktop/renderer/src/ui/layouts/list-detail-layout.tsx) |
| 4. 统一基础动效 | 按档位和方向读取令牌，同元素同一用途的新动画替换旧动画。菜单、弹窗、纸笺和遮罩处理中断、减少动效、窗口隐藏和卸载。保留专属演出 | [共享动效](../../../apps/desktop/renderer/src/ui/motion.tsx) · [纸笺生命周期](../../../apps/desktop/renderer/src/components/config/sheet/sheet-context.tsx) |

初次登记按文件、规则、代码特征和次数匹配，合并后保留 157 组存量。其中普通原生控件 12 组，直接换肤 45 组，原生按钮 37 组，页面关键帧 61 组，自建菜单和候选列表各 1 组。数量是本次复核快照。新检查支持收紧记录，未提供自动接纳新违规的命令。

## 二、主进程独立复核

实施方先做了控件、布局、动效与检查脚本的自验。下表记录主进程随后在合并工作区执行的离线专项。

| 检查 | 结果 |
| --- | --- |
| 带文件名过滤的根目录 `fast` | 桌面 2 个文件 10 项，渲染器 7 个文件 40 项，全部通过。同期执行文档、仓库结构、类型、令牌同步、样式和 UI 增量检查。新增违规和提示均为 0 |
| Electron 样例与对话 | `ui-lab`、`dialogue-layout` 通过。验证窄窗首行与保存按钮、标签关联、错误聚焦、弹窗内菜单与候选优先退出、清单位置恢复、现场布局持久化及样例不写偏好 |
| Electron 设置与纸笺 | `settings-workspace`、`settings-sheet-focus`、`settings-media-sheet`、`settings-v6-behavior`、`settings-review-fixes` 通过。覆盖候选实际点击、键盘焦点、外观删除取消、纸笺与遮罩时序 |
| Electron 工作流 | `workflow-real-backend-chain` 通过。使用本机后端与离线服务样例，核对模型配置和关联流程 |
| 独立 Chromium 检查 | 分组编辑在 1440×840、1280×800、720×540 的昼夜模式，首行输入与保存按钮均完整可见，无横向溢出。核对高对比模式下原生选值、手填、方向键与回车、合成输入事件、弹窗还焦和窄版返回。菜单退出中重开后保持展开，普通菜单和弹窗实测进入 220ms、退出 160ms，减少动效时没有进退场动画 |
| 构建隔离 | 普通生产构建通过。`dist` 无样例 HTML，生产入口与脚本中未发现样例入口或样例标题 |

### 复核发现和修正

- 原生演出布局选择框曾绕开主题。改用共享 `Select` 后，Electron 实际打开下拉框并验证第一次 Esc 只收起选项。原先生图型号在快速重新聚焦后仍会被旧失焦定时器关闭。修正后文本和生图入口各重复 3 次约 50ms 的离开再聚焦，等待旧定时窗口过去，候选均保持展开。
- 初版最小窗口首屏看不到完整输入框，主题还会把横排设置项改成纵排。已缩减短窗样例留白、修正主题选择器，将几何断言加入 [UI 样例专项](../../../apps/desktop/tests/e2e/ui-lab.e2e.cjs)。
- 合并类型检查发现外观删除确认仍用旧纸笺退出签名。已传入动效偏好，补窗口隐藏时的完成处理，并复核服饰和差分取消后的焦点。

## 三、复跑与边界

从仓库根目录使用 Node 24 执行以下命令。Electron 每次按上一节的单个名称过滤，测试报告位于 `test-results/desktop-e2e/`。本次离线复核的日志和截图放在 `test-results/frontend-design-system/`。

```sh
node scripts/verify.mjs fast -- check-ui.test.cjs design-tokens.test.cjs model-picker.test.ts shell-controls.test.ts ui-layouts.test.ts ui-motion.test.ts dialogue-preset-helpers.test.ts conversation-scene-options.test.ts image-config.test.ts
node scripts/verify.mjs e2e --filter ui-lab
```

本次只运行相关专项。没有进行真实模型或外部服务联调、全量测试和全站截图比对。第五阶段再逐页核定构图、存量例外、昼夜与窄窗视觉基准。

## 四、第五阶段首页

2026-12-11 · [DL-220](../../digital-life-direction-decisions.md#dl-220-首页折角信笺与动效设置入口) · 实施方离线自验，用户已完成人工复核，独立技术复核待进行。保留左右构图、水彩窗景、折角主按钮、立绘视差和昼夜风扫。

| 场景 | 实测与修正 |
| --- | --- |
| 起手三步 | 原版在 720×540、1280×800、1440×840 展开后向上跳 62px，原箭头位置会打开设置。共享 Disclosure 按内容实际高度留位。上述三档加 920×600、1024×640 均核对昼夜下开合前后的坐标，主按钮与触发器位移均为 0px。原位第二次点击只收起引导，折叠内容不可聚焦。 |
| 对话入口 | 配置未齐或角色已停止时显示「进入对话」。实际进入后角色仍为已停止。使用离线测试绑定，主动恢复后显示「开始对话」，引导消失且焦点落到主按钮。单测覆盖绑定服务被停用、另有服务可用等组合。 |
| 姓名和立绘 | 测试名「长名测试角色·春日来信」在宽窗从三行收为两行。按上限 200 字测试键盘查看、滚动和失焦回到开头。无图可进入当前角色的外观页，服饰读取期间无误提示。临时阻断立绘请求，再解除阻断并重试，图片恢复。 |
| 选角与动效 | 书架与首页的品牌图文位置、字形相同。返回书房和 Esc 回到「切换角色」，确认选角后聚焦主按钮。返回只保留一层正文淡入，减少动效下即时还焦。 |

从根目录运行以下专项。实拍与几何记录保存在本机 `test-results/home-optimization/`，尚未冻结为全站截图基准。验证使用隔离数据目录，未请求在线模型，也未执行全量测试。

```sh
node scripts/verify.mjs fast -- onboarding-steps.test.ts pack3-entry.test.ts outfit-display.test.ts shell-controls.test.ts ui-motion.test.ts
node scripts/verify.mjs e2e --filter pack3-entry
node scripts/verify.mjs e2e --filter theme-transition
node scripts/verify.mjs e2e --filter ui-lab
node scripts/verify.mjs e2e --filter dialogue-layout
```

## 五、第五阶段启动与选角

2026-12-11 · DL-147、DL-219、DL-249 · 实施方离线自验，待独立复核。

封面首帧显示书徽，文字沿用 300ms 延迟。快速启动不闪字，慢启动显示阶段和等待时间。启动失败时仍可在原位重新连接。桌面资源协议补上 WOFF2，实窗检查书名体的加载状态。翻页期间取消选角票面上的噪声、叠加投影和多重入场，书签与角色一起出现。

选角书架为每张票保留展开后的宽度。选择时在原图上从全身推近到胸像，复用已解码图片测量人物轮廓。初次加载和缺图保留首字。快速反向时检查图片节点、可见性、相邻席位坐标和最终取景。书签使用共享 `Button`，书架有横向溢出时才显示 `IconButton`。

### 本机对照

用 `aed9c36` 与本轮渲染器构建产物交替启动 Electron，各 3 次。使用独立临时用户目录、同一离线服务和 1280×800 白昼三角色样例，录屏与计时分开。下表时间从测试服务放行健康响应开始计算，不含打开进程和本机后端启动时间。结果仅反映本机本轮测量。

| 观测项 | 改动前 | 改动后 |
| --- | --- | --- |
| 前 1.25 秒内最大帧间隔，3 次取中位数 | 366ms | 55ms |
| 封面移除、首张角色票与进入书签不透明度均至少 90%、立绘可见，3 次取中位数 | 1118ms | 458ms |
| 三张立绘的图片请求总数 | 4 | 3 |

明暗两套主题各核对 1、3、13 角色的 1440×840、1280×800、720×540 窗口。检查首尾滚动、选中票与进入书签完整可见、焦点及减少动效。方向键和 Home / End 选人，Enter 进入。修复列表拦截书签空格键的问题，实测 Tab 到书签后按空格可进入。退场中改为减少动效仍进入所选角色，返回选角后按 Esc 还焦到「切换角色」。模拟立绘延迟和破图，首字保留，其他席位正常显示。

36 项相关单测和 5 个 Electron 专项通过，覆盖启动重连、选角、资料读取失败与重试、首页往返和对话布局。UI 检查移除一个原生按钮与六个页面关键帧的历史记录。未跑全量测试，未使用真实模型、用户角色库或打包安装程序。帧记录与截图留在本机 `test-results/boot-picker/`。

```sh
node scripts/verify.mjs fast -- pack3-entry.test.ts bust-frame.test.ts outfit-display.test.ts ui-motion.test.ts shell-controls.test.ts design-tokens.test.cjs window-intent.test.cjs
node scripts/verify.mjs e2e --filter boot-window-intent
node scripts/verify.mjs e2e --filter theme-transition
node scripts/verify.mjs e2e --filter pack3-entry
node scripts/verify.mjs e2e --filter relations-desktop
node scripts/verify.mjs e2e --filter dialogue-layout
```
