# 角色设定材料制作手册

用户与 Agent 可按本页制作一份可复用的角色设定。如何组合设定和经历模块、怎样把已有角色搬到另一台设备，见[角色导入与导出手册](./role-import-export.md)。

## 1. 创建目录与清单

可从仓库里的[示例根清单](../../apps/backend/examples/role-materials/nowadays-files/manifest.json)开始，把同目录的角色卡、世界书、预设和服装替换成自己的材料。

每份发行目录固定命名为 `nowadays-files`，根清单使用 `nowadays.files/v2`，在 `modules` 中列出选中的材料。需要保存多份作品时，可放入不同的父目录，例如 `study-host/nowadays-files/`。以下是含可选媒体的完整布局，仓库样包采用其中四种材料。

```text
nowadays-files/
  manifest.json
  card/card.json
  worldbooks/district.json
  presets/quiet-scene.json
  outfits/everyday/
    outfit.json
    home.webp
    sprites/smile.png
    prompt.txt
    reference.webp
  voice/reference.wav
```

根清单示例：

```json
{
  "spec": "nowadays.files/v2",
  "id": "study-host",
  "revision": 1,
  "modules": {
    "card": "card/card.json",
    "worldbooks": ["district"],
    "presets": { "items": ["quiet-scene"], "default": "quiet-scene" },
    "outfits": { "items": ["everyday"], "default": "everyday" }
  }
}
```

每份包至少选一个模块。只做角色卡时，`modules` 里只写 `card`；只做服装时，只写 `outfits`，目录中可以没有角色卡。材料键决定文件路径与顺序，可选的 `default` 指向同一列表内的条目。若所选模块无材料，写 `null`。名称取自各材料的正文，改显示名可以沿用原键。

**版本规则。** `spec` 锁定整包契约。v2 用稳定模块键扩展。增加可选模块时登记它的清单值和子格式。旧读取器遇到未知模块应提示升级；改变既有字段或路径含义时升级相应协议。正整数 `revision` 是作者作品的修订序号，初次为 1，同一作品改稿时递增。子材料沿用各自的文件协议版本。应用版本、SQLite 版本、角色保存冲突用的 revision 和预设模板修订均独立于作品版本。未知整包版本在写入前拒绝并报出收到的版本。

**文件约定。** JSON 与文本使用 UTF-8，输出采用两空格缩进和 LF。清单键、服饰标识和差分标识最长 64 字符，使用小写 ASCII 字母开头、字母数字及单个连字符，避开 Windows 设备保留名。同类型键唯一。这里的键指作品 id、三个材料数组里的值和差分 id，JSON 字段名仍按示例保留大小写。展示名、正文、设定和台词保留作者语言。引用只指向根目录内的实际普通文件，分隔符为 `/`。发行目录只放声明的材料，工作底稿另存；请使用实际文件并省去链接。校验器按清单推导相对路径，检查符号链接及未登记文件。

## 2. 子材料的固定写法

桌面将每份自动导出视为修订号为 1 的独立初稿。同一个角色在相同勾选和相同文件内容下重导，作品键保持稳定。作者要发布连续稿次时，沿用自己的作品键并递增修订号。

| 材料 | v2 模块目录采用的写法 | 当前兼容入口和导出边界 |
| --- | --- | --- |
| 角色卡 | 单文件 `card/card.json`，`spec: "nowadays.stage-card-bundle/v1"`。单阶段也写入 `stages`。 | 角色卡解析支持 Nowadays JSON、酒馆 V2/V3 JSON/PNG、结构化 Markdown/TXT 阶段组及普通文本；在「设置 → 角色状态 → 导出」勾选角色卡，可取出已保存的 Nowadays JSON。 |
| 世界书 | 每本一个文件。普通条目使用 `nowadays-worldbook-v1`，含地点的书使用 `nowadays-worldbook-v2`。 | 在角色状态勾选世界书后，每本书各有一份 JSON，可单独分享。世界书页面可单本导入，也接收酒馆 entries 字典、数组及卡片内的 character_book。独立书与角色卡内嵌书的输入形态不同。作者目录统一把书放入 worldbooks。 |
| 对话预设 | 每个模板一个原生 `version: 2` JSON。 | 模板库识别原生 v1/v2 和酒馆 prompts/prompt_order。桌面导出当前角色生效的预设和条目覆盖；没有可携带模板条目时记空。 |
| 服饰 | 每套一个目录，`outfit.json` 使用服饰清单。主页图、差分、提示词、参考图分别声明。 | 统一导入按清单将图片和提示词保存到目标角色，可选择一套作为当前服装。角色和外观入口均识别标准套装集合、单套、`standees/` 与 `expressions/` 及旧式 `outfits/` 目录。 |
| 语音参考 | 单个参考音频，上限 8 MiB。制作材料可使用 PCM WAV，角色当前绑定的 WAV、FLAC、OGG、MP3 可按实际格式写出。 | 现有角色语音接口上传、列出及删除参考。文件头检查能识别 WAV/FLAC/OGG/MP3，具体引擎另有解码要求；语音服务、凭据与服务内置音色在目标安装选择。 |

### 角色卡

给已有角色补阶段时，可以只交付一份阶段 Markdown，或让用户从一张完整的 Nowadays JSON 中勾选阶段。建议保留原有 `stageId`，给新阶段分配新的稳定标识。流转可引用目标角色已经拥有的标识，或这次一同交付的阶段；作为整卡独立发行时，所有流转目标都应在卡内。批量散件可把每个角色的阶段文件放入独立目录。完整交换仍采用上方的版本化清单。

必填 `name`、`defaultStageId`、`stages` 及协议标识。每阶段提供 `stageId/order/title/profile`；生成时明确写出 `examples` 和 `transitions`，无内容时为空数组。最多 20 个阶段。开场白放 `greetings`，默认阶段、开场白阶段和转移目标均须存在。示例保留原文与顺序；简单问答用 `user/assistant`，多轮用 `turns` 并把这两个字符串置空。转移规则写“已发生的事实”，可用 `exclude` 描述容易混淆的情形。现有解析器还支持外貌、行为、边界、文风、短信声线等字段。[角色卡样例](../../apps/backend/examples/role-materials/nowadays-files/card/card.json) · [字段和限制](../../apps/backend/src/domain/stage-card.ts)

### 世界书

外层为 `{format, book}`，内部为 `{name, enabled, entries}`。每条显式提供 `title/keywords/content/enabled/visibility`；知情范围为 `known` 或 `author_only`。每角色最多 16 本，每条 1～16 个关键词，正文最多 1,800 字符。地点使用 `place.aliases`、`place.category` 和可选 `place.image`。类别取 indoor、street、outdoor、cafe、neutral；专属图沿用 v2 的 `{mediaType,data}`，其中 data 为原始文件的标准 base64，单张最多 2 MiB。图片可用 PNG、JPEG、WebP。按 Base64 文本长度累计，单本配图上限为 8 × 1024² 个字符，角色所有书合计 16 × 1024² 个字符。单本 JSON 文件上限为 10 MiB。作者文件省去实例内生成的书与条目 ID。[地点样例](../../apps/backend/examples/role-materials/nowadays-files/worldbooks/district.json) · [模块导出器](../../apps/backend/src/application/transfer/role-module-export-content.ts)

制作地点时，`keywords` 用于知识检索，舞台用条目标题和 `place.aliases` 匹配地点。希望「白鹭」触发「白鹭咖啡馆」的专属背景，就把「白鹭」写进别名。书和条目都应启用，且条目的知情范围为 `known`。多个地点共同使用同一别名而无法唯一定位时，舞台使用通用背景。`author_only` 控制角色知情范围，拿到设定包的人仍能阅读条目正文。[地点匹配规则](../../apps/backend/src/domain/scene-background.ts)

### 对话预设

根字段为 `version/name/items`，可提供 `description/defaultDialogueMode/defaultStoryAutoContinue/defaultGuardrailsEnabled/defaultBuiltinGroups/defaultSampling`。每个条目用稳定的 `id/title/kind/text/enabled`。普通提示用 `prompt`，近端提醒用 `recency`，静态提示省略 `channelScope` 时只在现场 `scene` 生效。要同时影响现场和手机，请显式写 `all`；只用于手机则写 `phone`。自定义账本字段用 `custom_scene` 加 `customSchema:{key,valueKind,description?}`，valueKind 取 text、kv 或 list；标签抓取用 `tag_capture` 加 `captureTags:{open,close}`。导入器校验系统保留键、标签和近端提醒预算。模型地址及密钥由安装配置管理。[模板样例](../../apps/backend/examples/role-materials/nowadays-files/presets/quiet-scene.json) · [模板协议](../../apps/backend/src/domain/dialogue-preset.ts)

### 服饰与参考媒体

```json
{
  "name": "日常常服",
  "description": "角色日常穿着。",
  "home": "home.webp",
  "sprites": [{"id": "smile", "name": "微笑", "ext": "png"}],
  "prompt": "prompt.txt",
  "reference": "reference.webp"
}
```

一套可发布服饰提供一张主页图与一个有序差分数组，可以只有主页图。图像后缀使用 png、jpg、webp，与实际格式一致。差分文件按 `sprites/<id>.<ext>` 查找；中文表情名写入 name。主页与差分每张最多 32 MiB，专用生图参考最多 8 MiB。参考图与主页图用途分别绑定。可选提示词文件提供非空正文，最多 1,000 字符。现有目录识别和内置播种的同名文件仍按原有语义解析。[实体服饰](../../apps/backend/examples/role-materials/nowadays-files/outfits/everyday/outfit.json) · [目录识别](../../apps/backend/src/application/transfer/role-outfit-discovery.ts) · [服饰读写](../../apps/backend/src/http/appearance-routes.ts) · [生图参考](../../apps/backend/src/http/image-service-routes.ts)

## 3. 生成与自检

1. 选作品键和修订号，仅生成委托要求的模块。生成某套服装或一本世界书时，可直接从该模块开始。
2. 从已有子格式读取模板。普通服饰图片必须存在并能解码；所选模块没有可用素材时按根清单规则记空。地点图和生图参考等材料内部的可选字段可省略。用户明确要求且缺失的材料作为待补项告知。
3. 在 `apps/backend` 目录使用仓库的 Node 24 运行以下命令。参数也可换成其他角色目录的绝对路径。

```powershell
../../.tools/node-v24/node.exe --import tsx scripts/verify/check-role-materials.mjs examples/role-materials/nowadays-files
../../.tools/node-v24/node.exe --import tsx scripts/verify/check-role-materials.mjs --schema
../../.tools/node-v24/node.exe --import tsx scripts/verify/check-role-materials.mjs --outfit-schema
```

`--schema` 输出 v2 模块清单的 JSON Schema，`--outfit-schema` 输出服饰清单的 Schema。校验目录时才会读取实际文件、解析子材料、解码图片并核对默认项引用。`PASS` 表示通过这些检查。部分子解析器会忽略未识别的字段，例如拼错的可选角色卡字段；交付前请对照样例核对想保留的字段，也要复核自由文本和素材是否适合分享。
