# KarpathyWiki 三期增强 PRD：从 AI 知识库到可发布 Wiki 工作台

| 字段 | 值 |
|---|---|
| 任务 | T06660 · GitHub Wiki 竞品调研、PRD 编写及单文件 HTML DEMO |
| 文档版本 | v1.0 |
| 编制日期 | 2026-11-28 |
| 产品基线 | KarpathyWiki 三期已交付版本（本地 Markdown 知识库 + AI 检索 + 图谱 + 多主题 + 移动壳） |
| 本 PRD 定位 | 三期之后的 Publishing 增量，暂称 **Publish 3.1**；不重开三期已交付范围，不替代 V3/V4/V5 SRS |
| 配套 Demo | `T06660-GitHub-Wiki发布工作台DEMO.html`（单文件、无外部依赖） |
| 文档状态 | 方案与原型完成，待产品/研发评审；Demo 仅用于验证信息架构与交互，不代表已实现 |

---

## 0. 执行摘要

KarpathyWiki 已经具备一套完整的本地 AI 知识库能力：Markdown 为唯一内容源、SQLite FTS5 + 向量索引、流式问答与引用溯源、知识图谱、多主题、移动端壳和 Windows 桌面安装包。三期解决的是“把资料编译成可检索的知识”。

下一阶段真正的缺口不在“再做一个 AI 功能”，而在**把个人知识库变成可交付的 Wiki**：

1. 内容可以在本地被 AI 使用，但很难把其中一部分发布给不安装客户端的人阅读。
2. 发布缺少发布单元、发布检查、快照和回滚，容易把草稿、隐私信息和失效链接一起带出去。
3. GitHub 生态的竞品要么足够轻但太原始（GitHub Wiki），要么足够漂亮但依赖 SaaS（GitBook），要么协作强但部署重（Outline / Docmost）。KarpathyWiki 的机会是：**保留本地文件与 AI 能力，增加“可审阅、可回滚、可导出到 Git/静态站点”的发布层**。

本 PRD 定义 8 项 Must、6 项 Should、5 项 Could 需求，核心方案是：

> **把发布当成一次可复现的构建，而不是一次不可逆的上传。**

`vault 页面 → 发布空间选页 → 发布检查 → 快照编译 → 只读公开站点 → 可选 Git 导出`

其中 Git 在 v1 是**下游发布通道**，不是新的内容源；双向同步、实时协作、多租户 SaaS 明确不在本期范围。

---

## 1. 背景与问题定义

### 1.1 已有基础

| 能力 | 现状 | 对本期的价值 |
|---|---|---|
| 内容源 | `data/vault/` 下的 Markdown 文件是唯一可信源，SQLite 仅做索引 | 发布快照可以从文件确定性生成，不引入第二套内容数据库 |
| 后端 | Fastify 4，SPA 与 API 同端口静态托管 | 可直接扩展发布编译与只读站点路由，不新增常驻服务 |
| 检索 | SQLite FTS5 + 向量 BLOB；问答带引用溯源 | 公开站点可以复用检索产物，但默认不带 AI 调用 |
| 前端 | Vue 3 + Pinia + Element Plus，无 vue-router，`currentView + hash` | 新增“发布空间”视图成本低，移动壳已有承载方式 |
| 主题 | 语义 token + 浅色/暗色/多套主题 | 发布站点可复用 token，而不是另造一套 CSS |
| 分发 | Windows 安装包、Linux 自托管、内网穿透 | 公开站点既可以同进程托管，也可以导出静态文件外部署 |

### 1.2 三期之后仍存在的三个断点

**断点 A：内容被“锁”在应用里。**
现有知识库的读者必须登录 KarpathyWiki。对外分享时，没有“只读、无登录、可搜索、移动端可读”的稳定页面。把整个应用暴露出去又会带来权限、AI 成本和攻击面问题。

**断点 B：发布没有质量门。**
哪些页面可以公开、是否包含密钥、是否有失效内链、AI 生成内容是否经过人工确认——目前没有统一的发布前检查，也没有快照概念。一次错误发布很难精确回滚。

**断点 C：GitHub 生态的能力没有被吸收。**
GitHub Wiki 的零成本、GitBook 的发布体验、Wiki.js 的 Git sync、Outline/Docmost 的协作模型都值得借鉴，但它们各自要求用户接受一种基础设施。KarpathyWiki 已有本地文件和索引，缺的是把它们组合成“可发布工作台”的产品层。

### 1.3 本期要回答的产品问题

- 能否在不改变 Markdown 唯一源的前提下，把**被选中的一部分页面**发布成一个独立 Wiki？
- 能否让发布像 CI 一样有检查、有产物、有版本、有回滚？
- 能否让公开读者获得接近 GitBook 的阅读体验，同时不让 AI 调用和私有数据越界？
- 能否在不引入 SaaS 的前提下，把快照导出到 GitHub 分支/Pages，让 Git 成为分发而不是负担？

---

## 2. 竞品调研方法与口径

### 2.1 范围

聚焦 GitHub 生态中与“Wiki / 知识库 / 文档发布”直接相关的 6 个产品，覆盖三种形态：

- **仓库原生**：GitHub Wiki（Gollum）
- **托管文档平台**：GitBook
- **自托管 Wiki 引擎**：Wiki.js、Outline、Docmost
- **GitHub Pages 静态文档**：Docusaurus

### 2.2 方法

- 优先读取官方文档、官方仓库 README、官方 release/changelog。
- 架构信息以源码/官方文档为主；官方未披露的 SaaS 内部实现明确标注“未公开”，不臆造技术栈。
- 用户反馈来自公开文档的“限制/FAQ”、第三方评测与迁移指南；第三方结论标注来源，不作为唯一事实依据。
- Star 数与许可证为 2026-11-28 的 GitHub API/公开页面快照，仅用于活跃度参考，不代表产品质量。

### 2.3 一句话结论

| 产品 | 最适合谁 | 最强能力 | 最大摩擦 |
|---|---|---|---|
| GitHub Wiki | 已托管在 GitHub 的小型开源项目 | 零成本、Git 原生、与仓库同权限 | 结构扁平、检索弱、无审阅流、样式不可控 |
| GitBook | 需要对外发布产品文档的团队 | Git Sync + 可视化编辑 + 托管发布 | SaaS 依赖、复杂同步冲突、内部架构不透明 |
| Wiki.js | 想自托管、又要 Git 备份的团队 | 存储适配器 + 多认证 + 多站点 | 无实时协作、v2/v3 版本过渡、运维门槛 |
| Outline | 需要成熟团队 Wiki 的组织 | 编辑体验、权限、搜索、集成 | 自托管组件多、BSL 许可、重协作而非轻发布 |
| Docmost | 想要 Notion/Confluence 替代的团队 | 实时协作、Space、页面树 | 企业能力分层、PostgreSQL + Redis + WS 运维 |
| Docusaurus | 文档即代码的工程团队 | MDX、版本化、i18n、静态部署 | 无 CMS、无服务端搜索、无权限与在线编辑 |

---

## 3. 竞品对比矩阵

> 说明：“—”表示公开资料未披露或该产品不提供此能力；“部分”表示需插件/企业版/额外服务。

| 维度 | GitHub Wiki | GitBook | Wiki.js | Outline | Docmost | Docusaurus |
|---|---|---|---|---|---|---|
| 形态 | GitHub 仓库内置 | 托管 SaaS | 自托管开源 | 托管 + 自托管 | 自托管开源 | 静态站点生成器 |
| 核心栈 | Ruby / Gollum / Git | 官方未披露内部栈；Git Sync + 托管渲染 | Node.js + Vue；v2 可选多种 DB，v3 以 PostgreSQL 为主 | Node.js + React/TS；PostgreSQL + Redis + S3 | NestJS + React/TS；PostgreSQL + Redis；Yjs/Hocuspocus | React + MDX；构建为静态 HTML/JS |
| 内容存储 | Git 仓库文件 | Git 仓库 + GitBook 内部块模型 | 数据库 + Git/对象存储适配器 | PostgreSQL + 对象存储 | PostgreSQL + 对象存储 | 仓库内 Markdown/MDX |
| Git 同步 | 原生，clone/push | 双向 Git Sync（GitHub/GitLab） | 双向 Git sync（定时/手动） | 以 API/集成和导入导出为主，不是 Git-first | 以导入/导出和 API 为主，不是 Git-first | Git 仓库即源，CI 构建发布 |
| 权限 | 绑定仓库读写权限；公开仓库可公开读 | 站点/空间/角色；企业 SSO | 细粒度页面/分组；OIDC/LDAP/SAML | Collections/组/访客/公开分享；SSO | Space/组成员；页面级权限部分为付费版 | 无应用级权限，取决于托管 |
| 检索 | 基础关键词；无标签/分面 | 内置搜索 + AI 问答 | PostgreSQL 全文检索，标签过滤 | 全文搜索 + AI 问答 + Slack | 全文搜索，过滤器 | 需 Algolia/Typesense/本地搜索插件 |
| 编辑体验 | 基础 Markdown/多标记编辑器 | 块编辑器 + Markdown + 变更请求 | Markdown/可视化/HTML 编辑器 | 块编辑器 + 实时协作 + 评论 | 块编辑器 + 实时协作 + 评论 | 本地 IDE + MDX，无在线编辑 |
| 发布体验 | 仓库 wiki 页面，样式固定 | 一键发布、品牌、自定义域、SEO | 自建站点，主题/多站点 | 团队空间，公开分享 | 团队空间，公开分享 | 构建后部署 Pages/任意静态托管 |
| 扩展性 | 低，受 Gollum/仓库限制 | 集成、API、MCP、CLI | 存储/认证/模块化；2.x GraphQL，v3 REST | API、Webhooks、MCP、20+ 集成 | API（企业版）、集成、导入器 | 插件/swizzling，React 组件 |
| 实时协作 | 无 | 评论/变更请求；实时编辑能力以产品为准 | 无实时共编，编辑锁 | 有，实时协作 | 有，CRDT 实时协作 | 无 |
| 部署成本 | 最低 | 最低（付费 SaaS） | 中（Node + DB + 反代） | 高（DB + Redis + S3 + SMTP） | 中高（App + Collab + DB + Redis） | 低（静态托管） |
| 适合的借鉴点 | Git 即历史 | 发布链路与审阅 | 存储适配器、认证 | 权限与编辑体验 | Spaces + CRDT | 版本化与静态产物 |
| 主要短板 | 扁平、检索弱、无审阅 | 供应商依赖、同步冲突 | 版本过渡、无实时 | 重、自托管复杂、BSL | 付费边界、运维复杂 | 无 CMS/权限/AI 运行时 |

**矩阵解读**

- “Git 原生”与“发布体验”在竞品中通常是二选一：GitHub Wiki 站在 Git 一侧，GitBook 站在体验一侧。
- “协作”与“轻部署”也通常二选一：Outline/Docmost 能力强，但要求 PostgreSQL、Redis、对象存储和 WebSocket；Wiki.js 轻一些但没有实时共编。
- KarpathyWiki 已经拥有本地 Markdown、AI 检索、图谱和主题，这些是竞品没有同时具备的组合。缺的不是又一个编辑器，而是**发布与审阅的中间层**。

---

## 4. 六个竞品的深度拆解

### 4.1 GitHub Wiki（Gollum）

**架构事实**

- GitHub Wiki 由 Gollum 驱动，每个 Wiki 本身是一个 Git 仓库；每个页面是文件，每次修改是 commit。Gollum 是以 Git 为后端的 Ruby Wiki 系统，GitHub 在 2010 年将其接入 Wiki。
- Wiki 权限与源仓库绑定：公开仓库的 Wiki 默认公开可读，编辑权限沿用仓库的写权限；私有仓库仅协作者可访问。
- 支持 Markdown 等多种标记、页面历史、diff、revert、侧边栏/页脚，但没有页面层级模型，导航主要靠手写 `_Sidebar`。

**优势**

- 零额外基础设施，和代码同仓库、同权限、同历史。
- 对开源项目非常自然：clone 后本地编辑，push 即发布。
- Git 历史、diff、revert 是天然的内容审计。

**痛点**

- 页面结构扁平，超过几十页后导航依赖手工维护；没有空间/集合/页树。
- 站内检索能力弱，缺少标签、分面、相关性排序；公开资料普遍反馈“只能靠 Ctrl+F/浏览器搜索”。
- 没有 Pull Request 式的内容审阅；编辑直接进 wiki 仓库，质量门依赖人工约定。
- 样式、导航、SEO、公开范围都受 GitHub 页面约束；不适合品牌化对外文档。
- 无法承载 AI 问答、语义检索、图谱和多端阅读体验。

**可借鉴**

- Git 作为历史与审计底座。
- “页面即文件、发布即提交”的确定性。
- 不把权限从内容系统里剥离：公开范围应与内容单元绑定。

**不照搬**

- 不采用扁平页面列表作为主结构；KarpathyWiki 需要“发布空间 + 页面树 + 可见性”。

### 4.2 GitBook

**架构事实**

- GitBook 是托管文档平台，提供块编辑器、Markdown、GitHub/GitLab 双向 Git Sync、CLI、API、MCP 与站点发布。
- Git Sync 是双向的：GitBook 编辑器中的变更会同步回仓库，仓库提交也会进入 GitBook；分支和变更请求可生成预览。
- 内部服务栈官方未公开；不应假定其具体后端框架。公开能力以“托管渲染 + 内容块模型 + Git 适配器”描述即可。

**优势**

- 对外发布体验最完整：品牌、导航、搜索、SEO、自定义域名、API 参考、AI 问答。
- Git Sync 把“开发者写 Markdown”和“非技术成员可视化编辑”接到同一内容源。
- 变更请求/评论/审阅适合文档团队；CLI/MCP 适合 Agent 工作流。

**痛点**

- 依赖 GitBook 托管；私有部署和供应链可控性弱。
- 双向同步在多人并发下会产生 Git 冲突，且解决冲突的人往往不是写内容的人。
- 完整功能绑定套餐；对“只想把自己本地笔记的一部分公开”的个人用户过重。
- 站点视觉可定制但受平台边界约束；无法把本地 AI、图谱、编译流水线一起带过去。

**可借鉴**

- “发布前预览 + 审阅 + 一键发布”的链路。
- 把 Git 仓库作为协作边界，而不是把所有编辑都锁在平台内。
- 公开站点需要独立的 SEO/分享/搜索产品化，而不是应用页面的附属品。

**不照搬**

- 不在 v1 做双向 Git 同步；先做单向快照导出，避免同步冲突成为发布前置条件。

### 4.3 Wiki.js

**架构事实**

- Wiki.js 是 Node.js + Vue 的自托管 Wiki；官方主页强调 Node.js + PostgreSQL，支持 Docker/Compose、Kubernetes/Helm 与裸机部署。
- v2 支持 PostgreSQL、MySQL/MariaDB、SQL Server、SQLite，推荐 PostgreSQL；v3 转向 PostgreSQL 16+ 与 REST API。
- 存储适配器支持 Git、local disk、S3/Azure/GCS 等；Git 模块支持双向同步、定时同步、手动 force sync，内容保持 Markdown。
- 认证支持 OIDC、LDAP、SAML、本地账号；页面路径自由，支持多站点、全文检索、版本历史。

**优势**

- “自托管 + Git 备份 + 多认证”的组合成熟，适合有运维能力的小团队。
- 存储适配器抽象清晰；内容不锁死在数据库。
- 多站点能力对“多个知识空间”有价值。

**痛点**

- 没有实时协作，编辑以锁/覆盖语义为主；多人同时写体验弱。
- v2 维护、v3 长期未正式替代，版本选择是现实风险。
- 管理面板配置项多，渲染/扩展的文档密度不足，排障依赖 GitHub issues。
- 仍需要 Node 进程、数据库、反向代理与备份体系；对个人用户偏重。
- GraphQL/REST 的 API 学习成本高，简单自动化也要写不少样板。

**可借鉴**

- 存储适配器：把“发布输出”抽象成可切换的 target（本地目录、Git、对象存储）。
- Git 定时/手动同步的产品化入口，以及“强制同步/导入全部”这类可解释的运维动作。
- 页面路径自由 + 多站点，但要用发布空间约束公开边界。

### 4.4 Outline

**架构事实**

- Outline 是团队 Wiki / 知识库，前端 React，后端 Node.js/TypeScript，生产依赖 PostgreSQL、Redis、S3 兼容对象存储、SMTP 与认证配置，Docker 是官方推荐部署方式。
- 支持块编辑器、嵌套文档/Collections、实时协作、评论、@提及、全文搜索、公开分享、API/Webhooks/MCP、SSO。
- 许可证为 BSL 1.1（源码可见，限制将其作为竞争性托管服务）；自托管 Community Edition 有功能边界。

**优势**

- 编辑体验和团队协作成熟，适合内部知识库。
- Collections/组/访客/公开分享形成清晰的权限模型。
- 搜索与 Slack/MCP 集成降低“知识找不到”的摩擦。

**痛点**

- 自托管组件多，运维与升级成本高；对个人/小团队过重。
- 没有 Git-first 的内容工作流；导入导出是辅助，不是发布主路径。
- BSL 不是 OSI 开源许可，商业再分发存在约束。
- 公开分享更偏“单页链接”，不是完整的品牌化文档站点。

**可借鉴**

- Collections/组/访客的分层权限，而不是一个全局“公开/私有”开关。
- 公开分享与内部权限分离；读者不需要登录也能读。
- 评论/审阅与内容状态绑定，发布前有明确责任人。

### 4.5 Docmost

**架构事实**

- Docmost 是开源自托管协作 Wiki，定位 Notion/Confluence 替代；后端 NestJS + Fastify，前端 React/TypeScript；PostgreSQL 持久化，Redis 支撑缓存、队列与协作协调；编辑器 Tiptap + Yjs，协作服务 Hocuspocus 处理 WebSocket/CRDT。
- Docker Compose 典型为 app + PostgreSQL + Redis；实时协作经 WebSocket，反代必须支持升级。
- 开源核心包含实时协作、Spaces、Space 级权限、页面历史、评注、公开分享、导入导出；SSO、AI、页面级权限、API 等部分能力在企业版。

**优势**

- 真正的 CRDT 实时协作和 live cursor，多人同时编辑无覆盖。
- Spaces + 页面树 + 权限，信息架构接近成熟团队 Wiki。
- 页面历史、评论、@提及、导入器齐全。

**痛点**

- 需要 PostgreSQL + Redis + 协作服务，部署和备份复杂度明显高于静态文档。
- 企业能力分层，页面级权限、SSO、AI 等不是开源核心全量提供。
- 内容存储在数据库/块模型，迁移和“文件即内容”的可移植性不如 Markdown 仓库。
- 对“发布给外部读者”的品牌化站点能力有限，更多是公开分享页。

**可借鉴**

- Spaces 作为内容边界；权限作用在 Space/页面，而不是全站。
- 实时协作放到独立协作服务，不阻塞普通页面读取。
- 页面历史与审阅状态是一体化的工作流，不是外挂。

**不照搬**

- v1 不引入 Yjs/Hocuspocus 和常驻协作服务；先做异步审阅和快照发布，实时协作列为 Could/后续独立项目。

### 4.6 Docusaurus

**架构事实**

- Docusaurus 是 Meta 维护的静态站点生成器，React + MDX；构建输出静态 HTML/JS，通常部署到 GitHub Pages、Netlify、Vercel 等。
- 官方支持文档版本化、i18n、客户端路由、SEO；搜索需要 Algolia DocSearch、Typesense 或本地搜索插件。
- 没有应用服务端，因此没有内置权限、在线编辑、评论和服务端搜索。

**优势**

- “文档即代码”最纯粹：Markdown/MDX 在仓库里，CI 构建，Pages 托管。
- 版本化、国际化、SEO 和静态性能好。
- 低成本、易审计、易回滚（构建产物在 Git）。

**痛点**

- 没有 CMS/在线编辑，非技术成员无法参与。
- 没有权限模型；私有文档要靠托管平台或额外网关。
- 没有服务端搜索和 AI 问答；搜索需要外部服务。
- 导航、主题和交互需要研发维护，发布体验偏工程化。

**可借鉴**

- 发布产物应是**可独立部署的静态包**，不依赖应用进程。
- 版本化文档和构建产物回滚。
- 公开站点与工作台解耦：工作台可以本地运行，站点可以只部署 HTML。

---

## 5. 机会判断与产品定位

### 5.1 竞品共同留下的空位

1. **Git 原生但不可发布**：GitHub Wiki 有历史，没有发布体验。
2. **发布漂亮但不本地**：GitBook 有体验，没有本地 AI/私有数据边界。
3. **协作强但太重**：Outline/Docmost 适合团队，不适合“一个人的知识库 + 对外站点”。
4. **静态轻但无工作流**：Docusaurus 能生成站点，但没有选页、检查、审阅、回滚和权限。

### 5.2 产品定位

> **一个以本地 Markdown 为唯一内容源、以快照为发布单元、以引用溯源为 AI 底线的可发布 Wiki 工作台。**

更短的说法：**Local-first knowledge, publish-ready wiki.**

三个不可放弃的边界：

- **文件是源**：发布从 vault 读取，绝不把内容迁入第二套块数据库。
- **发布是构建**：每次发布生成不可变快照，带 manifest、校验和、构建日志。
- **AI 不越界**：公开站点默认不调用模型；AI 答案必须带库内引用；私有页面不进入编译。

### 5.3 差异化

| 对比对象 | KarpathyWiki 的差异 |
|---|---|
| GitHub Wiki | 保留 Git 历史/可导出，但增加发布空间、发布检查、快照、搜索和品牌化只读站点 |
| GitBook | 不依赖 SaaS；本地 AI、图谱、知识编译和发布在同一个工作台；可导出静态站点 |
| Wiki.js | 不要求 Node + DB + 反代的运维栈；本地优先，发布产物是静态文件；但保留 Git 导出 |
| Outline/Docmost | 不要求 PostgreSQL/Redis/S3 才能开始；先服务个人/小团队；协作作为后续可选层 |
| Docusaurus | 有在线工作台、AI 检索、发布检查、审阅和回滚；同时保留静态导出 |

### 5.4 目标用户

| 用户 | 典型场景 | 核心诉求 |
|---|---|---|
| 个人知识创作者 | 把笔记中的一部分整理成公开 Wiki/作品集 | 快速发布、好看、可搜索、可控 |
| 开源项目维护者 | 项目文档需要从本地知识库发布到 GitHub Pages | Git 导出、版本化、Markdown 源、低运维 |
| 小团队文档负责人 | 3-10 人共同维护产品文档 | 发布前审阅、链接/隐私检查、回滚 |
| AI 知识库用户 | 希望读者能引用原文，但不希望公开 AI 成本 | 只读站点、引用可追溯、AI 默认关闭 |
| 移动端读者 | 在地铁/手机上查文档 | 320px 可读、目录、搜索、离线友好 |

---

## 6. 用户故事

### US-01 选择性发布

作为个人知识创作者，我想从 200 篇笔记中勾选 12 篇，发布成一个不暴露其余笔记的公开 Wiki，以便分享我的研究结论而不是整个 vault。

**验收**：未勾选页面不出现在任何快照文件、搜索索引、站点地图或分享链接中；`private` 页面无法被勾选。

### US-02 发布前检查

作为文档负责人，我想在发布前看到失效内链、密钥疑似项、AI 生成标记和缺失摘要，以便在点击发布前修复，而不是发布后才发现。

**验收**：检查项有明确状态（pass/warn/block）；block 项阻止生成快照；warn 项需显式确认后才能继续。

### US-03 一键快照与回滚

作为维护者，我想每次发布都生成不可变快照，并能一键回滚到上一个快照，以便错误发布可以分钟级恢复。

**验收**：快照目录只读；回滚只切换 `current` 指针；旧快照不被覆盖；manifest 可按 SHA-256 校验。

### US-04 Git 导出

作为开源项目维护者，我想把快照导出到 GitHub 仓库的 `gh-pages` 或 `publish/<space>` 分支，以便用现有 CI/Pages 流程托管，而不把 Git 变成新的内容源。

**验收**：导出在一个临时 index 中完成，不污染工作区；提交信息包含快照 ID；失败可重试且不产生半成品提交。

### US-05 公开阅读

作为读者，我想在手机/桌面浏览器打开公开站点，使用目录、搜索、深浅主题和复制 Markdown，不需要登录或安装客户端。

**验收**：320/375/769/1440 宽度无横向溢出；首屏可读；搜索在 1000 页以内 P95 <100ms；无 AI 调用。

### US-06 审阅闭环

作为审阅人，我想看到待发布页面的变更摘要、AI 生成标记和评论，并能批准/退回，以便发布不是“一个人点按钮”。

**验收**：每次发布前可生成审阅任务；批准/退回有操作者与时间；未批准页面不能进入 Must 发布流程（可配置）。

---

## 7. 需求范围与 MoSCoW

### 7.1 Must（MVP，必须）

| ID | 需求 | 说明 | 验收标准 |
|---|---|---|---|
| PUB-M1 | 发布空间 | 创建 space：名称、slug、主题、导航、页面 allowlist、可见性 | 可创建/编辑/删除；slug 唯一；未选页面不可见 |
| PUB-M2 | 页面选择与预览 | 页面树勾选；实时预览公开站点的标题/摘要/导航 | 选页数量/字数/资源体积实时汇总；预览与最终快照同渲染器 |
| PUB-M3 | 发布检查 | 内链、外链、密钥/Token、私密页面、AI 标记、摘要、资源大小 | block 阻止发布；warn 可确认；检查结果写入 manifest |
| PUB-M4 | 快照编译 | 将选中页面编译为独立静态站点（HTML/CSS/JS/搜索索引/资源） | 同一输入两次构建 SHA-256 一致；快照只读；失败不覆盖 current |
| PUB-M5 | 只读公开站点 | 独立公开路由/静态包；导航、目录、搜索、深浅主题、移动适配 | 未登录可读；无写接口；无 AI 调用；320/1440 无溢出 |
| PUB-M6 | 快照历史与回滚 | 快照列表、manifest、回滚、删除旧快照 | 回滚后 URL 不变；旧快照可校验；删除需二次确认 |
| PUB-M7 | 发布可见性 | `public` / `unlisted` / `private` 三档；未列出不进搜索/站点地图 | private 永不编译；unlisted 需 token；public 可索引 |
| PUB-M8 | 基础可访问性 | 键盘、焦点环、对比度、减少动画、语义标签 | WCAG 2.1 AA 关键路径；axe 无 P0/P1；1440/375 键盘可完成阅读 |

### 7.2 Should（本期应该）

| ID | 需求 | 说明 | 验收标准 |
|---|---|---|---|
| PUB-S1 | Git 导出 | 将快照导出到本地 Git 仓库的指定分支；可选 GitHub PR | 临时 index，不污染工作区；commit 含 snapshotId；失败可重试 |
| PUB-S2 | 发布审阅队列 | 页面级 approve/reject、评论、AI 标记确认 | 操作者/时间可追溯；未批准页面受策略控制 |
| PUB-S3 | 分享链接 | 带过期时间/口令的只读链接；可撤销 | token HMAC 校验；过期 401；撤销立即失效 |
| PUB-S4 | SEO/分享元数据 | title/description/OG/JSON-LD/sitemap/robots | 每页唯一 title；公开页 sitemap；unlisted noindex |
| PUB-S5 | 发布差异 | 与上一快照比较新增/修改/删除页面 | 展示页面级 diff 摘要；不泄露未发布页面 |
| PUB-S6 | 发布回执 | 构建日志、耗时、检查结果、文件清单 | 可从 UI 下载 JSON；失败有可读原因 |

### 7.3 Could（后续可选）

| ID | 需求 | 说明 |
|---|---|---|
| PUB-C1 | GitHub PR 模式 | 导出到分支并自动开 PR，把审阅放到 GitHub |
| PUB-C2 | 双向 Git sync | 从 Git 拉取内容并解决冲突；需独立设计，不与 v1 混合 |
| PUB-C3 | 实时协作 | Yjs/Hocuspocus 或等价方案；独立协作服务，不影响只读站点 |
| PUB-C4 | 公开 AI 问答 | 仅在显式开启、限额、只索引公开页面时提供；默认关闭 |
| PUB-C5 | 多站点/自定义域 | 一个实例多个公开站点；域名、证书、CDN 指引 |

### 7.4 明确不做（Out of Scope）

- 多租户 SaaS、计费、组织级配额。
- 公开站点的写入/评论（读者只能读；评论留在工作台审阅队列）。
- 全量 GitHub 权限同步（v1 只做导出，不把 GitHub collaborator 映射成应用角色）。
- 插件市场和任意第三方主题注入（安全边界优先）。
- 实时多人编辑（v1 用异步审阅；实时协作是独立项目）。
- 把所有 vault 页面默认公开；默认必须是“未选即不发布”。

---

## 8. 信息架构与核心流程

### 8.1 工作台信息架构

```text
KarpathyWiki 工作台
├─ 仪表盘（知识库健康 + 最近发布 + 待审阅）
├─ 内容库（页面树 / 搜索 / 阅读器 / AI 引用）
├─ 发布空间（本期新增，核心）
│  ├─ 空间设置（名称、slug、主题、可见性）
│  ├─ 选页与导航
│  ├─ 发布检查
│  ├─ 快照历史
│  └─ Git 导出
├─ 审阅队列（本期新增）
└─ 公开站点预览（只读）
```

### 8.2 核心流程：首次发布

1. 选择“新建发布空间”，输入名称/slug/可见性。
2. 在页面树中勾选页面；系统实时计算字数、资源体积、内链闭包。
3. 点击“运行发布检查”。
4. 修复 block 项；对 warn 项逐条确认。
5. 生成快照；查看预览；下载 manifest。
6. 发布：同进程挂载 `/p/<slug>/`，或导出静态包。

### 8.3 核心流程：增量发布

1. 对比当前 vault 与上一快照的页面 hash。
2. 只重建变更页与依赖它们的导航/搜索索引。
3. 重新运行检查；生成新快照 v2。
4. 保留 v1；`current` 指向 v2；失败自动保持 v1。

### 8.4 核心流程：Git 导出

1. 选择 target：本地仓库路径/远程 URL、分支、提交信息。
2. 在临时 `GIT_INDEX_FILE` 中写入快照文件，创建 tree/commit。
3. 更新分支时使用 fast-forward 检查；非快进则拒绝并提示，不 force push。
4. 可选调用 GitHub API 创建 PR；token 从环境/加密存储读取，不写日志。
5. 记录 commit SHA 到 manifest 与发布回执。

### 8.5 核心流程：回滚

1. 在快照列表选择目标快照。
2. 校验 manifest 和关键文件 SHA-256。
3. 原子切换 `current.json`。
4. 旧快照保持只读；清理策略按 retention 执行。

### 8.6 公开站点信息架构

```text
公开站点
├─ 顶部：品牌、空间名、搜索、主题、GitHub 链接
├─ 左侧：页面树（仅公开页）
├─ 正文：标题、摘要、正文、目录、上一篇/下一篇
├─ 右侧：On this page、复制 Markdown、页面元信息
├─ 底部：版本/快照 ID、更新时间、许可证
└─ 搜索：本地索引，无网络请求
```

---

## 9. UI/UX 设计规范

### 9.1 视觉方向

**关键词：编辑部、可信、轻量、可读。** 不做“炫技型 AI 产品”，而是让内容成为主角：

- 背景：暖白 `#F7F8FA`，正文面 `#FFFFFF`，深色 `#0D1117`。
- 主色：钴蓝 `#1554D1`（与现有品牌语义一致）；辅助：青绿 `#0E9384`、琥珀 `#B54708`、危险 `#B42318`。
- 标题：系统无衬线；长文正文可用系统衬线（如 `Georgia`）提升阅读感，但 UI 控件保持无衬线。
- 圆角：卡片 14-18px；按钮 10px；不使用过度玻璃拟态。
- 阴影：只用于层级抬升，正文卡片以 1px 边框为主。

### 9.2 组件与状态

| 组件 | 状态 | 规范 |
|---|---|---|
| 发布空间卡片 | draft / checking / ready / published / failed | 状态色 + 文本，不只靠颜色 |
| 页面树 | 普通 / hover / selected / disabled / private | 选中用实底浅蓝，不用低对比描边 |
| 发布检查项 | pass / warn / block | 图标 + 文案 + 修复入口 |
| 进度 | idle / compiling / success / error | 确定性进度，失败保留错误摘要 |
| 只读页面 | public / unlisted / expired | 过期页不显示正文，只显示说明与申请入口 |
| 搜索 | empty / loading / results / no-result | 空态与无结果分开 |
| 移动端 | 320 / 375 / 769 | 单列；底部导航；目录折叠 |

### 9.3 桌面发布工作台

- 三栏：左“选页/导航”，中“预览”，右“发布检查”。
- 顶部：空间名 + 可见性 pill + “预览公开站点” + 主按钮“生成快照”。
- 底部固定操作条：已选页数、总字数、预计体积、检查状态、主按钮。
- 检查项右侧常驻，不把错误藏在弹窗；block 项点击直接跳到对应页面/设置。

### 9.4 公开站点

- 阅读优先：正文最大宽度 760px；行高 1.75；段落间距 1em。
- 顶部栏高度 64px；移动端 56px；搜索框可折叠为图标。
- 目录在 1200px 以上常驻右栏；以下折叠到正文顶部。
- 所有页面显示“快照 vX · 更新时间”；页脚提供“查看源 Markdown / 复制 Markdown”。
- 公开站点不显示“编辑/删除/发布”等写操作。

### 9.5 可访问性

- 正文与背景对比度 ≥ 4.5:1；大字号 ≥ 3:1。
- 所有图标按钮有 `aria-label`；焦点环 2px 且不被 `overflow:hidden` 截断。
- 发布检查状态不能只用红/绿；附图标与文字。
- 支持 `prefers-reduced-motion`；所有动画 ≤ 200ms。
- 键盘：Tab 顺序 = 导航 → 搜索 → 选页 → 预览 → 操作；Esc 关闭弹层。

### 9.6 Demo 覆盖

单文件 Demo 覆盖以下页面/交互：

- 仪表盘：发布概览、最近快照、待审阅、知识健康。
- 内容库：页面树、页面卡片、阅读器、目录、AI 引用侧栏。
- 发布空间：页面勾选、实时统计、检查项、确认、快照生成进度、快照历史。
- 审阅队列：批准/退回、计数变化。
- 公开站点预览：只读顶栏、搜索、目录、复制、主题、移动布局。
- 通用：深浅主题、Ctrl/Cmd+K 搜索、Esc、Toast、键盘焦点。

---

## 10. 架构与技术方案

### 10.1 总体架构

```text
┌──────────────────────────────┐
│ Vue 3 工作台                  │
│ 仪表盘 / 内容库 / 发布空间 / 审阅 │
└──────────────┬───────────────┘
               │ REST + SSE
┌──────────────▼───────────────┐
│ Fastify 4 API                 │
│ auth / vault / search / publish│
└───────┬──────────────┬────────┘
        │              │
┌───────▼───────┐ ┌────▼────────────────┐
│ Vault (MD)    │ │ Publish Orchestrator │
│ SQLite index  │ │ check → compile      │
└───────────────┘ │ snapshot → manifest  │
                  └────┬───────────┬─────┘
                       │           │
             ┌─────────▼───┐ ┌─────▼────────┐
             │ Static site  │ │ Git Adapter  │
             │ HTML/JSON    │ │ branch/commit│
             └─────────────┘ └──────────────┘
```

### 10.2 新增模块

| 模块 | 职责 | 关键约束 |
|---|---|---|
| `publish-space` | space 元数据、页面 allowlist、可见性、导航 | 只读发布；space 不复制页面正文 |
| `publish-check` | 内链/外链/密钥/私密页/AI 标记/摘要检查 | block 必须阻断；检查可复现 |
| `snapshot-compiler` | Markdown → HTML、资源复制、导航/搜索索引、manifest | 与阅读器共用渲染器；确定性输出 |
| `public-runtime` | 只读站点路由/静态包、搜索、主题、目录 | 无写 API、无模型调用 |
| `share-token` | HMAC token、过期、撤销 | 不进日志；不暴露 vault 路径 |
| `review-store` | 评论、approve/reject、AI 标记确认 | 与页面版本绑定 |
| `git-exporter` | 临时 index 写 commit、分支更新、可选 PR | 不污染工作区；不 force push |

### 10.3 快照模型

```text
data/publish/
└─ spaces/<spaceId>/
   ├─ space.json                 # 名称、slug、可见性、主题、导航
   ├─ current.json               # 指向最新快照
   └─ snapshots/<snapshotId>/
      ├─ manifest.json           # 版本、时间、页面/资产哈希、检查结果
      ├─ site/                   # 可独立部署的静态站点
      │  ├─ index.html
      │  ├─ pages/<slug>.html
      │  ├─ assets/
      │  └─ search-index.json
      └─ build.log
```

`manifest.json` 最小字段：

```json
{
  "schemaVersion": 1,
  "snapshotId": "20261128-001",
  "spaceId": "research-notes",
  "createdAt": "2026-11-28T12:00:00+08:00",
  "source": {"vaultHash": "sha256:...", "pageCount": 12},
  "pages": [{"path": "notes/a.md", "slug": "a", "hash": "sha256:...", "visibility": "public"}],
  "checks": [{"id": "link-integrity", "status": "pass", "count": 0}],
  "git": {"branch": "publish/research-notes", "commit": "..."}
}
```

### 10.4 渲染一致性

- 发布编译器必须调用与工作台阅读器同一套 Markdown 渲染器/扩展配置；不能维护第二套“发布版 Markdown”。
- 增加黄金样例测试：同一 Markdown 在工作台与公开站点的 HTML 语义树一致（允许站点外壳差异）。
- 禁止在发布链路注入任意 JavaScript；Markdown 中的 HTML 走 allowlist 清洗（标题、链接、图片、表格、代码、callout 等）。
- 外链统一 `rel="noopener noreferrer"`；内链解析为相对路径；断链在检查阶段暴露。

### 10.5 搜索索引

- 快照构建时生成 `search-index.json`：title、summary、path、section、tags、chunks（标题+正文片段）。
- 公开端本地加载索引，支持标题/正文/标签加权、中文子串与拼音首字母（可选）；不调用外部搜索服务。
- 1000 页以内索引目标 < 300KB gzip；查询 P95 < 100ms（桌面 Chrome/Edge，普通 SSD）。
- 私有/未列出页面永远不进入索引。

### 10.6 Git 导出策略

**v1 只做单向导出，不做 pull。**

- 默认 target 为本地仓库；远端 URL 由用户显式配置，token 从环境变量/加密配置读取。
- 在临时 `GIT_INDEX_FILE` 中构建 tree，避免改动当前工作区；提交父节点为 branch 当前 HEAD。
- 分支不存在则创建；存在则 fast-forward 检查；非快进直接拒绝，不 force push。
- 可选 GitHub API 创建 PR（Should/Could），但 PR 只是审阅通道，不是发布前置。
- 提交信息格式：`publish(<space>): snapshot <snapshotId> (<pageCount> pages)`。

### 10.7 权限模型

| 层 | 规则 |
|---|---|
| 本地应用 | 沿用现有 RBAC；只有管理员/空间 owner 能创建发布空间 |
| 页面 | `private` 永不编译；`unlisted` 仅 token 可读；`public` 可被搜索引擎索引 |
| 公开站点 | 只读；无 cookie 写操作；token 只存在 URL/请求头，不进 referrer |
| Git | 分支权限由 Git 托管方决定；应用不把 GitHub collaborator 自动映射为本地角色 |

### 10.8 API 草案

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/api/publish/spaces` | 空间列表 |
| POST | `/api/publish/spaces` | 创建空间 |
| PUT | `/api/publish/spaces/:id` | 修改空间/allowlist |
| POST | `/api/publish/spaces/:id/check` | 运行检查，返回 pass/warn/block |
| POST | `/api/publish/spaces/:id/snapshots` | 生成快照 |
| GET | `/api/publish/spaces/:id/snapshots` | 快照列表 |
| POST | `/api/publish/spaces/:id/rollback` | 切换 current |
| POST | `/api/publish/spaces/:id/git-export` | 导出 Git |
| POST | `/api/publish/spaces/:id/share` | 创建分享 token |
| GET | `/p/:slug/` | 公开站点（只读） |
| GET | `/p/:slug/search-index.json` | 公开搜索索引 |

---

## 11. 安全、隐私与合规

| 风险 | 对策 |
|---|---|
| 私密页面泄露 | 编译前二次过滤；只读取 allowlist；检查阶段扫描 `private` 页面引用 |
| API Key/Token 泄露 | 发布检查正则 + 熵检测；命中 block；日志脱敏 |
| XSS | Markdown HTML allowlist + CSP；公开站点禁止内联脚本（除固定只读 runtime） |
| 路径穿越 | slug 白名单；快照路径规范化；禁止 `..` |
| 分享链接扩散 | HMAC token、过期、撤销、`Referrer-Policy: no-referrer` |
| AI 成本外溢 | 公开站点默认无模型调用；AI 只在登录工作台内使用；公开 AI 为 Could 且需限额 |
| Git 凭据泄露 | 环境变量/加密存储；命令日志脱敏；不把 token 拼进 remote URL |
| 供应链 | 不引入新的运行时服务；发布产物静态化；依赖锁定 |

---

## 12. 非功能需求

| ID | 指标 | 目标 |
|---|---|---|
| NFR-01 | 1000 页快照构建 | 首次 < 60s；增量 < 15s（普通 SSD，单进程） |
| NFR-02 | 公开首屏 | 4G/中端手机 TTI < 2.5s；静态 HTML 可先读正文 |
| NFR-03 | 搜索 | 1000 页 P95 < 100ms；索引 gzip < 300KB |
| NFR-04 | 快照确定性 | 同一输入两次构建 manifest/HTML SHA-256 一致 |
| NFR-05 | 可访问性 | WCAG 2.1 AA 关键路径；320/375/769/1440 无横向溢出 |
| NFR-06 | 回滚 | 切换 < 2s；失败保持 current 不变 |
| NFR-07 | 安全 | 发布检查 block 命中率 100%；私密页零进入快照 |
| NFR-08 | 可观测性 | 每次构建生成 buildId、耗时、页数、体积、检查摘要 |

---

## 13. 路线图

| 阶段 | 范围 | 产出 | 退出条件 |
|---|---|---|---|
| M1 发布模型 | space、allowlist、可见性、导航、manifest | 可保存/加载 space；不生成站点 | 数据模型评审通过 |
| M2 快照编译 | 渲染器复用、资源复制、搜索索引、快照目录 | 本地可打开静态站点 | 黄金样例 + 确定性测试通过 |
| M3 发布检查 | 内链/外链/密钥/AI 标记/摘要 | block/warn UI；检查报告 | 私密页/密钥零漏出 |
| M4 工作台 UI | 发布空间三栏、预览、进度、快照历史 | 可完成首次发布 | 1440/769/375 验收 |
| M5 公开站点 | 只读路由、主题、搜索、移动、分享 token | 无登录可读 | 无 AI 调用、无写接口 |
| M6 审阅与 Git | 审阅队列、Git 导出、回执 | 导出 commit/PR | 导出不污染工作区 |
| M7 打磨 | 回滚、差异、SEO、性能 | 生产可用 | NFR 全部达标 |

### 发布门槛

- M2 前不得对外宣称“可发布”；Demo 只是原型。
- M5 前必须完成安全检查；公开站点默认关闭。
- M6 的 Git 导出必须先通过临时 index 测试，禁止直接 `git add .`。

---

## 14. 验收与测试计划

### 14.1 单元/集成

- 快照确定性：固定 12 页输入，两次构建 HTML/manifest 哈希一致。
- 渲染一致性：同一 Markdown 在工作台/公开站点的语义树一致。
- 发布检查：密钥样例、私密页引用、断链、缺摘要、AI 标记各至少 1 条 fixture。
- 搜索：中文/英文/标签/空结果；1000 页合成索引 P95 < 100ms。
- Git：临时 index 导出、分支 fast-forward、非快进拒绝、无 token 日志。
- 回滚：current 原子切换；损坏快照拒绝。

### 14.2 UI 验收

- Chrome 1440 / 769 / 375 / 320；无横向溢出。
- 键盘：Tab 顺序、Enter/Space 触发、Esc 关闭、焦点环可见。
- 主题：浅色/暗色正文对比度 ≥ 4.5:1；状态不只靠颜色。
- 公开站点：未登录可读；搜索/目录/复制可用；无编辑按钮。
- 移动：底部导航；目录折叠；触控目标 ≥ 44px。

### 14.3 发布验收

- 只发布选中页；未选页在快照文件、搜索索引、sitemap 中零命中。
- block 项阻止生成；warn 项必须显式确认。
- 快照 manifest 可校验；回滚 URL 不变。
- Git 导出生成 commit；工作区 `git status` 无新增改动。

### 14.4 Demo 验收

本任务交付的单文件 Demo 用于验证信息架构和关键交互，不替代上述工程验收。Demo 必须：

- 直接双击 HTML 可运行；无外部 CDN、图片、字体依赖。
- 至少覆盖：发布空间选页、检查项、快照生成、审阅、公开站点预览、搜索、主题切换。
- 1440/769/375 三档可读；无横向溢出；键盘可操作。

---

## 15. 风险与取舍

| 风险 | 影响 | 取舍 |
|---|---|---|
| 发布渲染与阅读器分叉 | 同一 Markdown 两套样式/语义 | 强制共用渲染器；黄金样例门禁 |
| 双向 Git 同步冲突 | 发布被冲突阻塞 | v1 单向导出；双向列 Could |
| 公开 AI 成本/隐私 | 账单和内容越界 | 默认关闭；只索引公开页；限额后置 |
| 实时协作工程量大 | 拖慢 MVP | 先异步审阅；Yjs 独立项目 |
| 静态搜索中文效果 | 找不到内容 | 预构建倒排 + 标题/标签加权；后续可换 Typesense |
| 快照体积膨胀 | 磁盘占用 | 增量资源、内容哈希去重、retention 策略 |

---

## 16. 开放问题

1. 发布空间的导航是自动从页面树生成，还是允许手工排序/分组？建议 MVP 自动生成 + 手工置顶。
2. 快照保留策略默认保留多少个？建议默认 10 个/90 天，可配置。
3. 公开站点是否允许读者评论？建议 v1 不允许，评论只在审阅队列。
4. Git 导出默认分支名 `gh-pages` 还是 `publish/<slug>`？建议默认 `publish/<slug>`，避免覆盖用户现有 Pages 分支。
5. 是否需要“发布到 GitHub Pages”一键向导？建议 Should，作为 Git 导出的一种预设。
6. 公开站点是否展示“AI 生成”标记？建议展示来源/生成方式，但不暴露模型密钥与内部 prompt。

---

## 17. 参考资料

> 访问日期：2026-11-28。Star 数为当日快照，仅作活跃度参考。

### GitHub Wiki / Gollum

- GitHub Blog, “Making GitHub More Open: Git-backed Wikis” — https://github.blog/news-insights/the-library/making-github-more-open-git-backed-wikis/
- GitHub Blog, “Git-powered wikis improved” — https://github.blog/news-insights/git-powered-wikis-improved/
- Gollum README — https://github.com/gollum/gollum
- Gollum Docker 官方镜像说明 — https://hub.docker.com/r/gollumwiki/gollum

### GitBook

- GitBook Docs 中文首页 — https://gitbook.com/docs/documentation/zh
- GitBook 核心概念（Git Sync 双向） — https://gitbook.com/docs/documentation/zh/can-kao/concepts
- GitBook Changelog（CLI/MCP/Git LFS） — https://gitbook.com/docs/changelog/~gitbook/embed/page

### Wiki.js

- Wiki.js 官方主页 — https://js.wiki/
- Wiki.js Git 存储模块 — https://docs.requarks.io/storage/git
- Wiki.js 2.0 Beta Release Notes — https://docs.requarks.io/releases/beta
- 第三方运维评测（版本/实时协作限制） — https://selfhostedguides.com/wikijs-knowledge-base/

### Outline

- Outline 官方主页 — https://www.getoutline.com/
- 第三方架构/部署说明 — https://www.pistack.xyz/posts/outline-self-hosted-notion-alternative-guide/
- 第三方许可证/架构快照 — https://www.exploreai.directory/open-source-alternatives/outline

### Docmost

- Docmost 官方文档 — https://docmost.com/docs/
- DeepWiki 架构拆解（NestJS/Yjs/Hocuspocus/Redis） — https://deepwiki.com/docmost/docmost
- 第三方 Docker 架构说明 — https://contabo.com/blog/de/was-ist-docmost-open-source-alternative-zu-confluence/

### Docusaurus

- Docusaurus 官方介绍 — https://docusaurus.io/docs/3.8.1
- Docusaurus 部署（GitHub Pages） — https://docusaurus.io/docs/3.4.0/deployment

### 项目内基线

- `karpathy-wiki/docs/系统架构设计.md`
- `karpathy-wiki/docs/同款产品调研与优化需求-2026-10.md`
- `karpathy-wiki/docs/requirements/Karpathy-AI+Obsidian知识库V5.0需求规格说明书-体验与主题优化.md`
- `karpathy-wiki/docs/wiki三期/三期发布记录.md`

---

## 18. 本次回写

- 产出本 PRD 与配套单文件 Demo。
- 竞品矩阵覆盖 6 个 GitHub 生态产品；架构信息以官方/源码为主，未披露项已标注。
- 未修改现有业务代码；Demo 仅作交互/视觉验证。
- 后续实施建议拆分为：发布模型与检查、快照编译器、公开站点、审阅/Git 导出四个独立任务，避免单任务过大。
