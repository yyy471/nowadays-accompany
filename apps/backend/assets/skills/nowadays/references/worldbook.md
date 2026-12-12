# 世界书

独立创作先确定世界规则与角色视角。配套创作先核对各阶段事实与用户选择。增量创作按书和条目 ID 取得原文与修订，只改指定内容，保留其他条目、开关、顺序、知情范围与地点配图。系统内修改旧条目用局部写入，导入单本时要看重名处理。

按题材选用世界背景、人物关系、地点场景、组织势力、世界规则、物品与概念、事件与历史、秘密与伏笔。每条写独立事实、适用范围和例外。容易混淆的同名人物给出完整称谓。检查重复事实、共同关键词、相互冲突与剧情提前揭露。

参照[独立书](../examples/bookshop/nowadays-files/worldbooks/town.json)。无地点用 nowadays-worldbook-v1，有地点用 nowadays-worldbook-v2。每角色最多 16 本。书名与标题最多 80 字符，正文 1～1800 字符，1～16 个关键词，每个最多 64 字符。发行文件省去实例 ID，必须显式写 enabled 和 visibility。每条用一条能命中的消息和一个易误中反例复核。每轮注入最多 6 条、4000 字符，重要设定避免共用泛词。

- known 代表该角色知道的设定。author_only 仅作者可见，文件中仍有原文，分享前提醒。不要把作者秘密写进早期卡、触发摘要、背景或角色记忆。发生剧情不会自动切换知情范围。后期所知可放入对应阶段，亲历循个人记忆记录。
- 地点类别取 indoor、street、outdoor、cafe 或 neutral。抵达位置用标题和 place.aliases 匹配，聊天检索用 keywords。需要两种作用的别名两处都写。专属图为 place.image 的 mediaType 和标准 Base64 data，支持 PNG、JPEG、WebP，单图上限 2 MiB，正式解码以应用为准。

## 怎样验证

在 [project.json](../examples/bookshop/project.json) 的 checks 里写出容易混淆的真实输入。message 配 titles，要求全文匹配后命中的标题集合与预期一致，空数组表示一个都不应命中。location 配 category，可加 subLocation 验证具体地点。书店样例里“白鹭”只命中咖啡馆，作者专用的旧档不能出现。“老店”在对话中不触发资料，抵达老店时仍能识别咖啡馆场景。遇到关键词或地点重名的警告，核实这是不是有意让多条设定同时出现。

## 修改已有角色的书

1. 主角色先用 `app_material_read`，传 roleId 与 kind=worldbooks 读书目，指定 bookId 读目录，再带 entryId 读原条目。用返回的 revision 作为 expectedRevision，长内容按 nextOffset 翻页。
2. 用户明确委托局部改动后，用 `app_worldbook_patch`，传 roleId、整数 expectedRevision、bookId、action、changes。修改现有条目用 edit 并指定 entryId，例如只提交 `{"content":"周二店休。"}`。新增用 add，提供完整条目并省去 id。仅改书名或开关用 book。配图在桌面端修改。
3. 比对回执中的条目标识、可见性、关键词、地点和新版本。版本冲突先重读，保留其他人改动。若还要求交付文件，按最新完整快照制作独立书，去除实例 ID。无法取得原图正文时使用桌面原生世界书导出，不能悄悄省去配图。
