# 评审与验收归档

本目录保留需求评审、设计评审、代码走查和页面验收记录，用于追溯当时的结论、修复和门禁结果。

这些文档是**时点证据**，不是当前需求或设计规范；当前行为以源码、测试和 [需求目录](../requirements/)、[设计目录](../design/) 中的正式文档为准。

## 需求与设计评审

| 文档 | 范围 |
| --- | --- |
| [V3.0 需求评审](karpathy-wiki-v3-0-requirements-review.md) | V3.0 需求基线 |
| [V4.0 需求评审](karpathy-wiki-v4-0-requirements-review.md) | V4.0 需求基线 |
| [问答流需求评审](query-conversation-requirements-review.md) | 问答流 V2 |
| [问答流设计评审](query-conversation-design-review.md) | 问答流概要、详细设计与实现约束 |
| [QQ 导入 SRS 评审](qq-ingest-srs-review.md) | QQ 导入需求与 M5 验收快照 |
| [菜单 UX 评审](ux-menu-review-2026-10.md) | 逐菜单 UX 评审与优化建议 |
| [UX 优化评审](ux-optimization-review-2026-10.md) | UX 优化建议逐条裁决 |

## 代码走查与页面验收

| 文档 | 范围 | 结论 |
| --- | --- | --- |
| [技能管理代码走查](skill-code-review-2026-11-24.md) | `Skill.vue`、store、移动壳与相关测试 | 修复对比度测法和详情/开关竞态；专项 64/64、主题矩阵 48/48，复评 9.2/10 |
| [技能管理页面验收](skill-ui-acceptance-2026-11-25.md) | 技能管理页真实 Chrome 验收 | P0/P1 清零；48/48 主题组合、移动原生 6/6 通过；生产构建成功 |
| [Graph 页面验收](graph-ui-acceptance-2026-11-21.md) | 知识图谱页 | 修复 2 个 P0 与 4 个 P1；61 个用例通过，评分 9.2/10 |
| [Progress 页面验收](progress-ui-acceptance-2026-11-20.md) | 编译进度页 | 修复滚动宿主、键盘可达性、取消态和历史列表空态；类型检查、主题校验与生产构建通过 |

原始截图、录屏和逐帧证据已从工作区清理；如需复核，请从对应 Git 提交历史中找回。
