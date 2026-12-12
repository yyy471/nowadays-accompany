# 原文、发行文件和检查

先看[计划](../examples/bookshop/project.json)、[首卡](../examples/bookshop/stages/first.md)、[后续阶段](../examples/bookshop/stages/trust.md)和[单本书](../examples/bookshop/nowadays-files/worldbooks/town.json)。项目键与书键用小写英文开头，后接小写英文、数字或连字符分隔的词。稳定标识跨稿保留，发行号为正整数。

- `project.json` 列作品 id、revision、card、worldbooks。仅写书可省略 card，仅写卡可省略 worldbooks。card 列 name、type、defaultStageId、按顺序的 stages，选填 bio、englishName、defaultPov、greetings 和 group。开场白含 id、title、content，选填 stageId。
- 每阶段单文件 `stages/<stageId>.md`。头部 stageId 和文件名一致，order 从 1 连续递增，title 为当前阶段，transitions 用缩进列表，条件和排除项各占一行，目标必须在计划里。最终无出边用 `transitions: []`。分支按目标逐条写。一级标题写“角色名 —— 阶段标题”。主体使用示例里的二级标题，身份、外貌、门控使用加粗列表。每段示例以 `<START>` 开始，逐轮写 `{{user}}：` 和 `{{char}}：`，完整保留轮次。
- 关系发展必须保留原稿五节和四项门控全称。第三节升级触发器使用加粗列表，正文条件与文件头 trigger 逐字一致。多条条件逐行追加并缩进，排除情形放 exclude。终局写“本阶段即为最终常驻阶段。”。计划 card.phases 以每个阶段 ID 为键，值取 early、breakthrough、settled。群聊设 group 为 true。示例用三级标题区分日常、拉扯、亲密或随境亲密。旁白用一对星号，台词用中文双引号。自动检查后仍须逐条按原稿复核语义。
- 世界书每本存 `nowadays-files/worldbooks/<书键>.json`，计划列出对应键。成套导入选择输出下的 nowadays-files。独立书也可单独取走。

## 应用内

若可用 `material`，用 plan 保存计划。制卡时单独传 brief，写清已确认方向、语言风格、各阶段事实和排除项。brief 随草稿保存，不放进 project.json。按回执的 revision 提交下一次 write。每次写一个完整阶段或一本书。可用 read 翻页取原文，replace 用原文唯一片段定点修改。先 check 再 build，交付回执列出的阶段文件与 JSON。新一稿先用 plan 增加发行号，沿用未改文件。只有附件真正随消息提交才算送达。

区分作品发行号和编辑稿次。`content` 中 project.json 的 revision 是发行号。工具参数里的 revision 是上次保存返回的稿次，每次 plan、write、replace、revise 保存后都加一，包含已保存但退修的稿件。review、check、build、deliver 不增加稿次。参数结构如下，执行时将占位内容换成读到或写出的完整字符串，依次使用真实回执里的稿次。

```json
{"action":"plan","revision":0,"brief":"林夏在书店过自己的日子。慢热，乐于推荐旧书，不因一次邀约改变关系。单阶段。","content":"{\"id\":\"cloud\",\"revision\":1,\"card\":{\"name\":\"林夏\",\"type\":\"日常陪伴\",\"defaultStageId\":\"home\",\"stages\":[\"home\"]}}"}
```

| 接下来的动作 | material 参数和核对项 |
| --- | --- |
| 写第一阶段 | action 取 write，id 为 cloud，revision 为 1，file 为 stages/home.md，content 为带文件头的完整原文。核对 review.pass 和 pending。退修先修当前单元 |
| 交付 | 对 id 和最新 revision 依次调用 check、build、deliver。先处理检查错误，解释影响使用的警告。交付制作计划后，用户点“查看整套作品”可阅读并保存对应版本。整套超过 9 个附件或 96 MiB 时，fullSetViaReader 为真，随消息只发制作计划。说明如何保存全套，用户要单份时可按 file 补发。也可到设置 → Skill → 官方手册与导出 → 已发行作品取回 |
| 续写 | 用 list 找 id，再用 read 取最新计划和稿次。读取单元补上 file，依 nextOffset 翻页。firstLine 是页面开头所在行。审稿中断先核对是否保存，再用 review 续审或补缺失的文件 |
| 修改单句 | 已发行时，先读出 project，仅将其中的发行号加一，用当前稿次 plan。然后 replace 传 id、revision、file、find 和 content。find 须在该文件中唯一，若台词有重复，扩大到该条示例。改完读回原文，再检查、发行和交付 |

读取作品用 `{"action":"read","id":"sunset"}`。`review.stages` 中某文件为 `false` 表示已经退修。已保存的文件若还没有这一项，表示尚未审完。两种情况均可用 `{"action":"review","id":"sunset","revision":3}` 取回当前退修意见或接着上次进度审稿。这里的 3 换成读取到的稿次。续审按作品顺序处理，不传 file。若已齐稿，会继续整卡复核和试演。

多处改动用 revise，传 id、revision、file 和 edits。每项如 `{"first":14,"last":15,"content":"两行替换成这一行。"}`，以最新原文从 1 起算的闭区间为准，空字符串删整行。单次只改一份文件，区间不可重叠。跨文件时要分别取最新稿次。

未定稿时不要提前 build。若同一作品的阶段流转有多条出边，按文件头顺序在触发器首行写第一条，其余每条独占一个缩进行。仅手动切换的阶段保持无入边并向用户说明。

## 外部制作

在包根目录用 Node 24 运行以下命令。输入换成自己的工作目录。脚本只做确定性校验与组装，不发起模型请求。外部 Agent 须另按[精修流程](character/review.md)完成内容复核及试演，如缺少能力应标明未验证项。unit 仅校验选中单元，可在下一阶段还没写时使用。check 不写文件。build 校验通过后把整套作品发布到新目录，同名时更换输出位置或发行号。

```text
node scripts/materials.mjs unit examples/bookshop stages/first.md
node scripts/materials.mjs check examples/bookshop
node scripts/materials.mjs build examples/bookshop --out releases
```

局部改稿从交付的 project.json、阶段源文和独立书开始，保持未选文件不动，增加 revision 并重新生成整卡。仅存整卡 JSON 时保留原件，核对所有原字段能无损映射再组装。不要直接改生成文件后又用旧稿覆盖。无脚本环境时保留原稿并注明未组装。图片解码和正式导入均由应用预检。
