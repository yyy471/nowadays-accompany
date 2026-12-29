# 记录、用量和自主活动

先分清用户在问“说过什么”“为什么记成这样”“最近做了什么”还是“花了多少”。查阅别人的窗口须有明确委托，只摘取相关事实，保留来源和时间，不当成亲历，不转发私聊。

## 原话与记忆

- 核对本人原话用 `history_lookup`。用户原话查 `scope=user_quote`，自己的公开回复查 `scope=spoken`。有消息编号后可用 `id`、`nearby` 和 `includeCorrections` 看上下文和后续更正。核对说话人、对象与渠道。
- 回忆经历用 `memory_query`。先依据已有编号查事件、摘要和证据，缺线索再检索。记忆可能来自转述、整理或后来更正。本人写日记用 `memory_write` 的 `diary`，纠正事件或日摘要分别用 `correct_event`、`correct_summary` 并携带 `expectedVersion`。不代写他人经历。
- 主角色用 `app_role_records_query` 传 `roleId` 和 `kind`。查 `messages` 默认主窗口，其他窗口指定 `windowId`。可用 `batchId` 定位实际处理的批次，或 `upToSeq` 限制消息范围。有其一时可按 `nextAfter` 续传 `afterSeq`。记录包含 `provenance` 和 `consultedAt`，正文可能被截断。
- 查 `tasks` 看近期任务，用 `task` 和 `taskId` 看单项。用 `memories` 和 `query` 查记忆，`diaries` 看日记。其他查询有 `budget`、`wakes`、`worldbooks`、`voice` 和 `scene_image`。要核对设定原文请读[角色材料](apply.md)或[世界书](worldbook.md)。
- 用户要求立即整理时，用 `app_role_memory_trigger` 传 `roleId`，再查处理进展。接收整理请求后可能还在排队。

## 用量、动态与手机

桌面主角色直聊用 `app_diagnostics`，按 `action` 查询。支持分页的动作可传 `limit`（1～10，默认 5）和 `offset`，按返回的 `nextOffset` 续页。

| 用户目标 | 操作 |
| --- | --- |
| 「设置 → 用量」统计 | `usage` 的 `range` 用 today、7d（默认）、30d 或 all，`group` 用 role（默认）、model、category 或 day。可按 `roleKey`、`modelKey`、`category` 筛选。说明统计范围、单位与缺失项，不把估算当账单 |
| 「更多 → 动态」查看近期行为 | `feed` 传 `roleId`，`source` 用 dialogue（默认）或 autonomy。指定渠道再核对时间、任务与状态 |
| 「关系」页排查记忆整理 | `memory` 传 `roleId`。据回执区分待处理、失败和已完成，查原文再用上面的记录工具 |
| 「设置 → 手机连接」 | `mobile` 只查概况，不传其他参数。配对、撤销和登录交给用户，不要求提供配对码 |

## 额度、唤醒与角色互聊

- 「角色配置 → 额度」管理每日自主额度。用 `app_role_autonomy_set` 传 `roleId` 和 `unlimited`，指定限额时传 `dailyLimit`。主角色也能调整自己。读回 `budget` 核对。
- 替普通角色安排唤醒用 `app_role_wake_manage`，传 `roleId`。先 `list` 查重，`schedule` 提供带时区的未来 ISO 时间 `wakeAt` 和 `intent`，续接原任务时才加 `taskId`。取消用 `cancel` 和 `wakeId`。本人可用 `autonomy_schedule` 安排自己。核对实际入队时间，不承诺准时通知。桌面来信提示在「设置 → 本机 → 来信通知」单独管理。
- 自主活动中，工具允许时可用 `autonomy_share` 向主窗口分享。写具体话题和期限。`scheduled` 仅表示已安排，`delivered` 才是已送达，失效或取消后不要追发。
- 用户委托去和另一角色交流时，用 `app_role_chat_start` 传 `targetRoleId`、`topic`、`opening`，可指定 `maxTurns`（2～12，默认 6）。只向对方说明获准分享的内容。发起成功后等实际答复，不能凭发起回执转述对方意见。建群或让群成员发言见[群聊](rooms-stories.md)。
