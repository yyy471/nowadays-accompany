# 世界书

独立创作先确定世界规则与角色视角。配套创作核对各阶段事实与用户选择。增量创作按书和条目 ID 取得原文与修订，只改指定内容，保留其他条目、开关、顺序、知情范围与配图。

按题材选用世界背景、人物关系、地点场景、组织势力、世界规则、物品与概念、事件与历史、秘密与伏笔。每条写独立事实、适用范围和例外。容易混淆的同名人物给出完整称谓。检查重复、冲突、共同关键词与过早揭露。

## 独立书格式

参照[独立书](../examples/bookshop/nowadays-files/worldbooks/town.json)。任一条目含 `place` 或 `visuals` 就用 `nowadays-worldbook-v2`，包括仅有关联图片的书。两者都没有时用 `nowadays-worldbook-v1`。每角色最多 16 本。发行文件省去书和条目的实例 ID，书与条目显式写 `enabled`。书名与标题最多 80 字符，正文 1～1800 字符，1～16 个关键词，每个最多 64 字符。

- 每条指定 `visibility`。known 代表该角色知道的设定。author_only 仅作者可见，文件中仍有原文，分享前提醒。不要把作者秘密写进早期卡、触发摘要、背景或角色记忆。发生剧情不会自动切换知情范围。后期所知放入对应阶段，亲历循个人记忆记录。
- 地点 `place.category` 取 indoor、street、outdoor、cafe 或 neutral。抵达位置用标题和 `place.aliases` 匹配，聊天触发写 `keywords`。需要两种作用的别名两处都写。地点专属图 `place.image` 提供 `mediaType` 和标准 Base64 `data`，支持 PNG、JPEG、WebP，单图上限 2 MiB，正式解码以应用为准。
- `visuals` 是关联图片列表。每条最多 6 张，每张保留不同的 UUID `id`、`kind`（person、place、creature、item、faction 或 other）、`version`、`origin`、`current`、`permission` 和与地点图同格式的 `image`。最多一张 `current=true`。display 仅查看，local 允许本机，cloud 允许本机和云端。导入独立书时重置为仅查看。当前版本和地点配图都不自动授予生图权限。

## 触发与验证

- `channels` 用 scene、phone 限制现场或短信，省略时两者可用。`activation` 可选。`matchMode` 取 substring 子串、token 分词边界、exact 整段匹配。`requireAll` 要求额外词全部满足，`excludeAny` 命中任一项即排除。泛词会挤占每轮最多 6 条、4000 字符的注入空间。
- `delayTurns` 延迟生效，`stickyTurns` 持续，`cooldownTurns` 冷却，均按轮计。`recursion` 用 disabled 或 bounded，后者允许有限的关联触发。设置联动后要检查意外连锁和剧透。
- 每条写一个命中输入和一个易误中反例。在 [project.json](../examples/bookshop/project.json) 的 `checks` 里，`message` 配 `titles` 要求命中的标题集合与预期一致，空数组表示不命中。默认只检查现场首轮。短信、持续、延迟和冷却要按对应渠道和轮次另验。`location` 配 `category`，可加 `subLocation` 验证具体地点。
- 书店样例里“白鹭”只命中咖啡馆，作者专用的旧档不能出现。“老店”在对话中不触发资料，抵达老店时仍能识别咖啡馆场景。遇到关键词或地点重名的警告，核实是否有意让多条设定同时出现。

## 主角色修改已有角色的书

1. 先用 `app_material_read` 传 `roleId` 和 `kind=worldbooks` 读书目，指定 `bookId` 读目录，再带 `entryId` 读完整条目。续页传 `offset=nextOffset` 和 `expectedRevision`，取本次读取的整数 `revision`。
2. 局部改动用 `app_worldbook_patch` 传 `roleId`、整数 `expectedRevision`、`bookId`、`action` 和 `changes`。修改用 edit 并指定 `entryId`，例如只提交 `{"content":"周二店休。"}`。改 `activation` 或 `place` 时保留对象内其他文本字段。新增用 add，提供完整条目并省去 id。仅改书名或开关用 book。
3. 仅在明确要求替换整份列表时用 `app_role_worldbooks_set`，传 `roleId`、数字字符串 `expectedRevision` 和完整 `books`，保留仍需使用的书与条目 ID。两种工具都必须省略 `place.image` 和 `visuals`，不能传空数组清图。原书同一条目的图由系统保留，改图去桌面「角色配置 → 世界书」。
4. 核对条目标识、可见性、关键词、地点和新版本。版本冲突先重读。若还要求交付文件，按最新完整快照制作独立书。拿不到原图正文时，指引用户在「设置 → 角色管理 → 导出」选择世界书，保留图片和激活规则。导出的关联图片权限重置为仅展示。
