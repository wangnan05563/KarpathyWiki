# KarpathyWiki 项目文档

本目录是仓库唯一的项目文档库。需求、设计、开发指南、调研、评审、验收和发布档案均在此维护，不再使用 `karpathy-wiki/docs/`。

## 阅读入口

- [快速上手](getting-started.md)
- [系统架构](architecture/system-architecture.md)
- [术语表](glossary.md)
- [MCP 接口](reference/mcp-interface.md)
- [媒体生成配置](guides/media-generation-config.md)

## 需求规格

| 文档 | 范围 |
| --- | --- |
| [V2.2 需求](requirements/karpathy-wiki-v2-2-requirements.md) | 初始产品需求基线 |
| [V3.0 需求](requirements/karpathy-wiki-v3-0-requirements.md) | 竞品调研后的需求基线 |
| [V3.1 修订补丁](requirements/karpathy-wiki-v3-1-requirements-patch.md) | V3.1 修订与完成情况追溯 |
| [V4.0 需求](requirements/karpathy-wiki-v4-0-requirements.md) | V4.0 产品需求 |
| [V5.0 需求](requirements/karpathy-wiki-v5-0-requirements.md) | 体验与主题优化 |
| [Publishing 3.1 PRD](requirements/publishing-3-1-prd.md) | GitHub Wiki 与发布工作台 |
| [数据清洗 SRS](requirements/data-cleaning-srs.md) | 数据清洗子系统 |
| [QQ 导入 SRS](requirements/qq-ingest-srs.md) | QQ 聊天记录导入 |
| [问答流 V2 需求](requirements/query-conversation-v2-requirements.md) | 知识库问答与对话流 |
| [移动端需求](requirements/mobile-requirements.md) | 移动端适配 |
| [账户与数据隔离](requirements/user-registration-and-data-isolation.md) | 注册、鉴权与数据隔离 |
| [UX 优化需求](requirements/ux-improvement-requirements-v1-0.md) | 2026-10 UX 优化 |

## 设计

- [概要设计](design/karpathy-wiki-high-level-design.md)
- [上下文治理](design/context-governance-design.md)
- [线程记忆与本地持久化](design/thread-memory-and-local-persistence.md)
- [数据清洗 HLD](design/data-cleaning-hld.md)
- [编译重试与幂等](design/compile-retry-idempotency.md)
- [图谱渲染评估](design/graph-rendering-evaluation.md)
- [RBAC 权限设计](design/rbac-design.md)
- [流式消息气泡](design/streaming-chat-bubbles.md)
- [问答流概要设计](design/query-conversation-high-level-design.md)
- [问答流详细设计](design/query-conversation-detailed-design.md)
- [Publishing 3.1 数据模型与 Manifest](design/publishing-3-1-data-model-and-manifest.md)

## 开发与运维指南

- [开发规范](guides/development.md)
- [前端代码审查](guides/frontend-code-review.md)
- [后端代码审查](guides/backend-code-review.md)
- [自动化测试](guides/automated-testing.md)
- [数据清洗管理](guides/data-cleaning-admin.md)
- [Linux 部署](guides/linux-deployment.md)
- [媒体生成配置](guides/media-generation-config.md)

## 计划与调研

- [V4.0 P0 实施计划](plans/v4-p0-implementation-plan.md)
- [问答流 V2 实施计划](plans/query-conversation-v2-implementation-plan.md)
- [DeepSeek Harness 调研](research/deepseek-harness-evaluation.md)
- [wiki-harness 升级调研](research/wiki-harness-upgrade-research.md)
- [竞品调研与优化需求](research/competitor-product-research-2026-10.md)
- [竞品对标建议](research/competitor-benchmark-recommendations-2026-08-31.md)

## 评审与验收

[评审归档索引](reviews/README.md) 汇总需求评审、设计评审、代码走查和页面验收。历史评审是时点证据，不代表当前实现状态；当前行为以源码、测试和对应版本的正式规格为准。

## 交付与质量证据

- [Publishing 3.1 验收报告](evidence/publishing-3.1/acceptance-report.md)
- [Publishing 3.1 需求追溯](evidence/publishing-3.1/traceability.md)
- [Wiki 三期发布档案](evidence/releases/wiki-phase-3-release-record.md)
- [V2 交付档案](evidence/delivery/karpathy-wiki-delivery-v2.md)
- [SonarQube 质量基线](evidence/quality/2026-11-27/sonar-baseline.md)
- [SonarQube 修复验证](evidence/quality/2026-11-27/sonar-fix-verification.md)

Publishing 原始测试输出、性能记录、axe JSON 和验收截图与其报告保存在同一目录。

## 资产、原型与机器契约

- [品牌配置](assets/brand/karpathywiki-brand.json)
- [产品介绍](assets/product/karpathy-wiki-product-intro.docx)
- [使用培训](assets/presentations/karpathy-wiki-training.pptx)
- [移动端原型](prototypes/mobile-prototype.html)
- [发布工作台 Demo](prototypes/publishing-workbench-demo.html)
- [术语禁用清单](terminology-bans.json)
- [前后端镜像类型契约](mirror-types.json)

## 命名约定

- 目录使用小写英文；Markdown 使用 kebab-case，`README.md` 除外。
- 版本写作 `v3-0`、`publishing-3-1`，日期写作 `2026-11-27`。
- 同一主题的需求、设计、评审和验收分别归档，保持追溯关系，不按主题粗暴合并。
- 原始扫描日志、临时脚本、一次性提示词和过时状态快照不进入长期文档目录。
