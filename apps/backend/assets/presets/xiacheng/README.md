# 夏澄系统预置服饰资源位置

本目录为主角色席位（`builtin_key = "xiacheng"`）提供夏澄的初始外观。后端通过配置 `presetAssetsDir`（环境变量 `NOWADAYS_PRESET_ASSETS_DIR` / 启动参数 `--preset-assets-dir`，默认指向本目录的上级 `backend/assets/presets`）读取播种素材。

## 当前已配置套系

```text
backend/assets/presets/xiacheng/
├── README.md
└── outfits/
    ├── catalog.json            # 按顺序声明随包预置套装
    └── default/                # 默认激活套系：「日常常服」
        ├── manifest.json       # 服饰名称、说明与 spriteNames 中文展示名映射
        ├── home.png            # 主页立绘（支持 home.png / home.jpg / home.jpeg / home.webp）
        └── sprites/            # 19 张 1024×1536 透明 PNG 差分（英文文件名 + manifest.json 映射中文展示名）
```

## 说明

1. 首次播种按 `catalog.json` 的 `outfits` 顺序加载预置服饰，当前未选服饰时自动穿上第一套。每套的显示名和说明来自自己的 `manifest.json`。
2. 已安装服饰以有效的随包清单核对系统预置。清单外的未定制服饰退役，历史引用继续读取受管素材。有用户上传的素材、参考图或服饰提示词时，沿用原 ID 转为自定义服饰。缺少清单的自带素材覆盖目录仍按原目录约定播种。主角色库异常时记录退役失败并留待重试。
3. 用户可在角色配置的「外观」分区维护预置和自添服饰、立绘与差分。`isPreset` 标记素材来源。删除服饰须至少保留一套，历史句段引用的图片保留供回放。
