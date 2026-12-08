import {
  buildManualDialoguePreset,
  defaultBuiltinGroupsForMode,
  type ImportedDialoguePreset,
  type ManualDialoguePresetInput,
} from "./dialogue-preset.js";

const RECOMMENDATIONS: readonly {
  id: string;
  input: ManualDialoguePresetInput;
}[] = [
  {
    id: "33b9f1aa-6922-4fae-96d7-6c8ccd332ee1",
    input: {
      name: "日常陪伴",
      description: "以自然交流和当下回应为主，适合面对面与手机聊天。",
      defaultDialogueMode: "chat",
      defaultStoryAutoContinue: false,
      defaultGuardrailsEnabled: true,
      defaultBuiltinGroups: defaultBuiltinGroupsForMode("chat"),
      items: [{
        id: "daily-dialogue",
        title: "日常交流",
        kind: "prompt",
        text: "先接住对方刚说的话，按角色自己的个性回应。对方分享心情时，具体回应他提到的事；需要追问时，每次问一个自然的问题。",
        enabled: true,
        channelScope: "all",
      }],
    },
  },
  {
    id: "1876a41f-020f-4aab-ad4a-2b361474321e",
    input: {
      name: "沉浸故事",
      description: "开启故事模式与场景记录，围绕人物选择发展情节。",
      defaultDialogueMode: "story",
      defaultStoryAutoContinue: true,
      defaultGuardrailsEnabled: true,
      defaultBuiltinGroups: defaultBuiltinGroupsForMode("story"),
      items: [{
        id: "story-beat",
        title: "情节承接",
        kind: "prompt",
        text: "沿用作者确立的文风与人物视角，从上一轮尚未完成的动作或话题承接。让本段的细节服务当下的情节变化，并给对方留下接续空间。",
        enabled: true,
        channelScope: "scene",
      }],
    },
  },
  {
    id: "9b2e7771-cde1-447e-a640-3bb22c7d34ff",
    input: {
      name: "冒险与跑团",
      description: "开启故事模式与场景记录，连续追踪位置、线索与目标。",
      defaultDialogueMode: "story",
      defaultStoryAutoContinue: false,
      defaultGuardrailsEnabled: true,
      defaultBuiltinGroups: defaultBuiltinGroupsForMode("story"),
      items: [
        {
          id: "adventure-options",
          title: "行动与后果",
          kind: "prompt",
          text: "从当前地点、在场者和已知线索出发，描述可感知的变化和具体行动后果；保留有意义的选择给对方。",
          enabled: true,
          channelScope: "scene",
        },
        {
          id: "adventure-reminder",
          title: "当前选择",
          kind: "recency",
          text: "如果本轮来到岔路，让眼前可见的机会与风险落到具体事物上。",
          enabled: true,
          channelScope: "scene",
        },
      ],
    },
  },
];

export function listRecommendedDialoguePresets(): ImportedDialoguePreset[] {
  return RECOMMENDATIONS.map(({ id, input }) =>
    buildManualDialoguePreset(input, { id, now: "", sourceKind: "recommended" }),
  );
}

export function loadRecommendedDialoguePreset(id: string): ImportedDialoguePreset | null {
  const entry = RECOMMENDATIONS.find((item) => item.id === id);
  return entry === undefined ? null :
    buildManualDialoguePreset(entry.input, { id, now: "", sourceKind: "recommended" });
}
