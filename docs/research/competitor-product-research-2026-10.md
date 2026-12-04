# 同款产品调研与优化需求梳理（T01718，2026-10）

> 调研对象：GitHub 上与 karpathy-wiki 同类的知识库产品（本地双链笔记 / AI 知识库 / 协作知识库三类，共 16 个）。
> 目标：从「客户体验提升 / 功能扩展 / UI 升级 / 主题升级」四个维度梳理可落地的优化需求。
> 说明：本调研聚焦**产品层**，与 `docs/research/wiki-harness-upgrade-research.md`（agent 框架层）互补不重叠。star 数与版本号为 2025-2026 第三方快照，可能有偏差，落地前建议核对官方 release 页。

## 一、调研范围与方法

- 三类同款产品并行调研（官方 release notes / changelog / 官网优先）：
  1. **本地优先双链笔记**：Obsidian、Logseq（DB 2.0 Beta）、SiYuan 思源、Joplin、Trilium/TriliumNext
  2. **AI 知识库 / Chat-with-notes**：Khoj、Reor、AnythingLLM、Cherry Studio、Open WebUI（重点 RAG）、LobeChat（重点知识库/TTS/插件）
  3. **协作 / 模块化知识库**：AFFiNE、AppFlowy、Outline、Docmost（Node 技术栈，重点参照）、Anytype
- 本项目现状基线：Vue3 + Element Plus + Pinia / Fastify + TS、本地 SQLite+文件、AI 问答 BYOK 多模型 + 流式可续传、TTS 聆听、移动端 5 Tab、主题（默认/macaron/ecommerce）、mermaid 渲染、QQ 摄取。

## 二、竞品全景速览

| 产品 | Stars(约) | 定位 | 最值得借鉴的一点 |
|---|---|---|---|
| Obsidian | 闭源(生态开源) | 本地双链笔记 | CSS 变量分层主题架构 + 主题市场 + snippet 覆盖 |
| Logseq | 45k | 大纲双链 | 块级引用/嵌入（AI 溯源粒度）；DB 化教训：坚持文件为本 |
| SiYuan 思源 | 46.5k | 本地优先块笔记 | embedding 语义搜索+rerank 的 BYOK 落地；内置 MCP server |
| Joplin | 56.5k | 笔记+同步 | AI 问答稳健性细节（可取消/失败停止重试/历史持久化）；词级冲突 diff |
| TriliumNext | 38k | 层级笔记 | 属性面板（继承/提升+类型化控件）；存储统计+可恢复加密备份 |
| Khoj | 26.5k | AI 第二大脑 | Agent=知识库+人设+模型打包成可分享预设；定时简报 |
| Reor | 9k | 全本地 AI 笔记 | 写作时侧栏实时显示相关笔记（向量联想） |
| AnythingLLM | 50k | 私有 AI 知识库 | 对话内快捷换模型（Cmd+Shift+L）；`<think>` 折叠渲染 |
| Cherry Studio | 50k | 多模型桌面端 | 知识库检索测试面板（上传后立刻验证召回质量）；社区主题生态 |
| Open WebUI | 150k | 自托管 AI 前端 | BM25+向量+RRF 混合检索；引用溯源（内联编号+原文 chunk） |
| LobeChat | 63k | AI 会话平台 | TTS 多音色+倍速；MCP 插件市场一键安装 |
| AFFiNE | 73k | 文档+白板融合 | 暗色模式逐组件对比度校验写进回归清单；大图懒加载 |
| AppFlowy | 77k | Notion 替代 | 评论必须带通知；客户端↔服务端版本兼容矩阵 |
| Outline | 40k | 团队 wiki | `[[` 双链语法；命令菜单带路径面包屑；403 页面内一键申请权限 |
| Docmost | 21.6k | 自托管 wiki(Node) | 斜杠命令按语言模糊搜索；页面版本 diff；模板=type 为 template 的页面 |
| Anytype | 8.8k | 对象中心本地优先 | 过滤视图动态值；Electron 壳多标签页；场景化模板包一键安装 |

## 三、优化需求清单（按四维度，含优先级）

优先级口径：P0=直接提升核心体验/低成本高收益；P1=明显增强但需设计；P2=远期/锦上添花。每条标注来源竞品与本项目落地方式。**以下均为待评审清单项，经派生单评审排期后再逐条建任务。**

### A. 客户体验提升

| # | 需求 | 来源 | 优先级 | 落地方式 |
|---|---|---|---|---|
| A1 | **语义搜索**：搜索框混合关键词+向量结果（embedding+rerank，BYOK），并入快速切换器 | SiYuan / Joplin / Open WebUI | P0 | SQLite FTS5 做 BM25，向量走 BYOK embedding API 存本地，RRF 融合排序 |
| A2 | **命令面板统一入口**：切笔记+插入引用+执行命令合一，带路径面包屑消歧 | SiYuan / Obsidian / Outline | P1 | Vue3 全局浮层，el-autocomplete + 快捷键 Ctrl+K |
| A3 | **AI 问答稳健性**：回答可取消、失败停止自动重试、会话历史持久化 | Joplin | P0 | 复用现有流式续传（CODING-STREAMING-RESUME），补取消/重试语义 |
| A4 | **知识库检索测试面板**：上传/索引后可试查询，预览命中 chunk 与得分 | Cherry Studio | P1 | 后端暴露 search-debug 接口，前端调试页 |
| A5 | **写作联想**：编辑时侧栏实时显示语义相关笔记 | Reor | P1 | 复用 A1 向量索引，编辑防抖后查询 |
| A6 | 存储统计与清理：vault 空间占用可视化 + 孤儿数据清理 + 图片压缩 | TriliumNext | P1 | 后端扫描聚合 + treemap 视图（可选 ECharts） |
| A7 | 可恢复加密备份：备份压缩 + AES-256-GCM，恢复流程可验证 | TriliumNext | P1 | 与 SQLite 敏感字段加密方案（MTask 同款思路）统一设计 |
| A8 | 设置页内搜索 + 键盘导航 | Obsidian | P2 | 设置项注册时带关键词索引 |

### B. 功能扩展

| # | 需求 | 来源 | 优先级 | 落地方式 |
|---|---|---|---|---|
| B1 | **引用溯源**：AI 回答内联引用编号，悬停展示原文 chunk 并高亮 | Open WebUI / Logseq | P0 | 检索层返回 chunk 定位（文件+偏移/块 id），前端编号角标+浮层 |
| B2 | **属性/frontmatter 视图**：笔记 YAML 属性生成表格/看板（类 Bases） | Obsidian / Docmost / Anytype | P1 | 后端解析 frontmatter 入 SQLite，前端集合视图 |
| B3 | 页面模板系统：模板=可复用快照，内置场景化模板包可选装 | Docmost / Anytype | P1 | 数据模型加 type=template |
| B4 | 版本 diff：历史版本词级对比视图 | Docmost / Joplin | P1 | 已有历史版本能力的话直接补 diff UI |
| B5 | 评论 + 通知（评论不带通知无协作价值） | AppFlowy | P2 | 单机优先场景可先做批注 |
| B6 | MCP server 暴露知识库（搜索/读取），让外部 AI 工具接入 | SiYuan / Outline / Trilium | P1 | Fastify 挂 MCP 端点，复用现有 mcp-interface 设计 |
| B7 | 定时任务/简报推送（cron+prompt） | Khoj | P2 | Node scheduler 表 |
| B8 | `[[` 双链语法与反链面板 | Outline / Logseq | P2 | 摄取/编辑层解析，SQLite 反链表 |

### C. UI 升级

| # | 需求 | 来源 | 优先级 | 落地方式 |
|---|---|---|---|---|
| C1 | **`<think>` 思考过程折叠渲染** + Agent/工具调用过程可视化 | AnythingLLM / LobeChat | P0 | 流式解析 thinking 标签，折叠面板组件 |
| C2 | 对话内快捷换模型/Provider（不换屏） | AnythingLLM | P1 | 输入框旁模型选择器，复用 BYOK 配置 |
| C3 | 多模型同题并答（双栏对比） | Cherry Studio | P2 | 并发请求同 prompt，双栏流式渲染 |
| C4 | 分屏对照查看两个文档 | Outline | P2 | 阅读区左右分栏布局 |
| C5 | 桌面壳多标签页浏览 | Anytype | P2 | 依赖桌面壳选型（Electron/Tauri），暂观察 |
| C6 | 移动端分享面板/Widget 等系统能力 | Obsidian | P2 | 移动端 M 系列之后跟进 |
| C7 | 暗色模式逐组件对比度校验写进回归清单 | AFFiNE | P1 | 配合 D1 主题架构，加入测试门禁 |

### D. 主题升级

| # | 需求 | 来源 | 优先级 | 落地方式 |
|---|---|---|---|---|
| D1 | **CSS 变量分层主题架构**：base/surface/accent 语义分层 + 用户 snippet 级覆盖 | Obsidian | P0 | 现有 `--menu-active-fg` 经验推广为完整变量体系（styles/tokens.css） |
| D2 | 暗色模式（全站一键切换，含移动端） | 全体竞品 | P0 | 依赖 D1；沿用「浅色背景激活态须覆盖 --menu-active-fg」的既有教训 |
| D3 | 主题市场/社区主题生态（CSS 注入式） | Obsidian / Cherry Studio / SiYuan | P2 | 先支持本地主题包导入，市场远期 |
| D4 | 主题预览实时生效 + 每主题截图预览 | Obsidian / SiYuan | P1 | 主题切换即改 CSS 变量，无需刷新 |
| D5 | 图标包与主题解耦 | SiYuan | P2 | 图标走独立 sprite/变量 |

## 四、与本项目现状的映射与「不做」清单

- **已有可直接复用的地基**：流式续传（A3）、BYOK 多模型管理（C2）、`--menu-active-fg` 主题变量经验（D1/D2）、移动端 Shell（C6）、mcp-interface 设计（B6）、SQLite 池化（A1 存储层）。
- **坚持的路线**（Logseq DB 化争议的教训）：文件为本 + 索引库辅助，不把 Markdown 迁进专有库。
- **暂不做**：CRDT 多端实时同步（单机优先，等桌面壳定版）、实时协作、白板 Canvas（价值高但工程量大，单独立项）、fork Open WebUI（自定义 License，仅技术参考）。
- **安全红线承接**：A7 备份加密与 API Key 托管（Obsidian Keychain / Trilium keyring 思路）呼应「敏感字段加密」既有决策。

## 五、落地节奏建议

1. **第一批（P0）**：A1 语义搜索、B1 引用溯源、A3 问答稳健性、C1 思考折叠、D1+D2 主题变量架构+暗色模式 —— 全部命中现有地基，性价比最高。
2. **第二批（P1）**：A2 命令面板、A4 检索测试、A5 写作联想、B2 属性视图、B6 MCP server、C2 对话内换模型、D4 主题预览。
3. **第三批（P2 及观察项）**：其余。桌面壳（Electron/Tauri）定版后再评估 C5/C6。

## 六、参考链接

- Obsidian: https://obsidian.md/changelog ｜ Logseq: https://github.com/logseq/logseq/releases
- SiYuan: https://github.com/siyuan-note/siyuan/releases ｜ Joplin: https://joplinapp.org/news
- TriliumNext: https://github.com/TriliumNext/Trilium/releases ｜ Khoj: https://github.com/khoj-ai/khoj
- Reor: https://github.com/reorproject/reor ｜ AnythingLLM: https://github.com/Mintplex-Labs/anything-llm
- Cherry Studio: https://github.com/CherryHQ/cherry-studio ｜ Open WebUI: https://github.com/open-webui/open-webui
- LobeChat: https://github.com/lobehub/lobe-chat ｜ AFFiNE: https://github.com/toeverything/AFFiNE
- AppFlowy: https://github.com/AppFlowy-IO/AppFlowy ｜ Outline: https://github.com/outline/outline
- Docmost: https://github.com/docmost/docmost ｜ Anytype: https://github.com/anyproto/anytype-ts
