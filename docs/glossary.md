# 术语表（全站单一可信源）

> 需求来源：逐菜单 UX 评审 §19 **X1**（术语四套混用，P0）+ §1 N5 + §4 I6 + §7 Q8 + §8 G3 + §9 H6 + §15 D2x；
> 落地任务：**T02475（wiki三期 M9 / 9.1 术语表建设与全站替换）**。
>
> 约束口径：**菜单名 = 页标题 = 帮助条目名 = 提示语里的路径名**。任何界面文案、toast、tooltip、
> 引导气泡、帮助文档提到某个功能时，必须用本表「用户可见名」列的词。
> 新增或改名时**先改本表与对应单一来源文件**，再改文案；`frontend/test/terminology-single-source.test.ts`
> 会在 CI/本地 vitest 里守住禁用别名，命中即失败。

## 1. 代码侧单一来源（改这些文件，不要复制字面量）

| 对象 | 单一来源文件 | 说明 |
|---|---|---|
| 16 个一级菜单实名 | `frontend/src/config/menu.ts`（`menuItems` / `menuGroupDefs`） | 侧栏、面包屑、提示语路径都取这里 |
| 12 个配置 tab 实名与分组 | `frontend/src/utils/configTabs.ts`（`CONFIG_TAB_GROUPS`） | 「配置中心 → X」的 X 必须来自这里 |
| 清理类页标题 | `frontend/src/utils/cleanupPresentation.ts`（`CLEANUP_PAGE_TITLE`） | 缓存与日志清理 |
| 编译阶段中文标签 | `frontend/src/stores/compile.ts`（`STEP_LABEL`，经 `store.stepLabel()` 消费） | 阶段数亦由此推导（PRD P4） |
| 运行/步骤状态中文 | `frontend/src/utils/status.ts`（`stepStatusLabel`） | running/done/error → 运行中/完成/失败 |
| 追问引导语 | `frontend/src/utils/labels.ts`（`FOLLOWUP_LABEL`） | 全站统一「你可能想问：」 |
| 加载/空/失败三态 | `frontend/src/components/StateBlock.vue`（`state` + `loading-text` / `empty-*` / `error-text`） | 三态文案与空态模板的唯一出口，视图不再自写 `<div>加载中…</div>` |

## 2. 核心对象词

| 用户可见名 | 指什么 | 禁用别名 | 备注 |
|---|---|---|---|
| **页面** | 知识库内的产物（`concepts/`、`entities/` 等目录下的 Markdown 页） | 笔记、文档（指代知识库产物时）、条目 | 图谱节点、清洗列表、浏览树、批量进度一律用「页面」；量词用「个页面」 |
| **资料** | 尚未进入知识库的**外部输入**（上传文件、URL、文本、QQ 记录） | 素材、内容 | 「投递资料」是菜单名，也是这一层的统称 |
| **草稿** | 编译产出但尚未发布的页面 | 待发布文档 | 审核/发布动作作用于草稿，发布后称页面 |
| **知识库页面** | 「页面」的完整说法，用于首次出现的提示语 | 知识库文档 | |
| **外部文档** | 用户自己电脑上的 docx/pdf/网页等 | —— | 允许保留「技术文档 / Obsidian 笔记 / 记事本」等外部语境 |

豁免（可继续写「文档/笔记」的语境）：菜单名「帮助文档」；帮助页自述「本文档」；
来源类型标签「文档」（指上传的 Office/PDF 文件本身）；「Obsidian 笔记」「粘贴到记事本」等外部工具语境。

## 3. 功能名（菜单名 = 页标题 = 帮助条目名）

| 用户可见名 | 禁用别名 | 动作词 |
|---|---|---|
| 投递资料 | 资料投递 | —— |
| 编译进度 | 进度页 | —— |
| 发布工作台 | 发布页、发布中心 | 发布快照 |
| 知识浏览 | 浏览 | —— |
| 知识图谱 | 图谱（正文首次出现须写全） | —— |
| **体检中心** | 知识库体检、健康体检、健康检查（作功能名时） | 体检（动作）；按钮实名「重新体检」，不写「执行体检」 |
| 缓存与日志清理 | 系统清理 | 清理 |
| 页面质量清洗 | 数据清洗 | 清洗 |
| **配置中心** | 配置、配置页 | —— |
| 内网穿透 | 隧道（作功能名时） | 启动/停止隧道 |
| 技能管理 / 用户管理 / 帮助文档 / 关于 / 知识问答 | —— | —— |

提示语里的路径写法固定为 **`配置中心 → <tab 实名>`**，例如 `配置中心 → AI 服务`、`配置中心 → 共享 AI`。
「批量编译」不是 tab 实名（它在「系统配置」内），文档中不得作为入口名出现。

### 3.1 移动端底部 Tab（5 个）

移动端没有桌面侧栏，底部 Tab 用空间受限的短标签；短标签**只在底部导航出现**，不替代桌面菜单实名与页标题。
名单的代码单一来源是 `frontend/src/config/mobileTabs.ts`（`MOBILE_TABS`），守护用例直接引用它。

| 移动端 Tab | 对应桌面功能名 | 性质 |
|---|---|---|
| 问答 | 知识问答 | 短标签 |
| 浏览 | 知识浏览 | 短标签（「浏览」作桌面功能名时仍是禁用别名） |
| 投递 | 投递资料 | 短标签；移动页标题同为「投递资料」 |
| 聆听 | —— | 移动端专属：知识库朗读页，桌面无同名菜单 |
| 我的 | —— | 移动端专属：账户 / 主题 / AI 服务入口，桌面无同名菜单 |

## 4. 配置 tab 实名（来源 `configTabs.ts`，注意空格）

分组：个人偏好（朗读设置 / 界面主题 / 数据备份）· AI 服务（**AI 服务** / **共享 AI** / Prompt IDE）· 系统（系统配置 / SCHEMA 规范 / MCP 接口 / 工具配置 / QQ 导入 / 数据迁移）。

| 用户可见名 | 禁用别名 |
|---|---|
| 共享 AI | 共享AI（无空格）、共享大模型、公共 AI |
| AI 服务 | 生图视频服务（该 tab 不存在）、模型设置 |
| SCHEMA 规范 | schema、规范文件（作 tab 名时） |
| 系统配置 | 配置项、批量编译（作 tab 名时） |

## 5. 动词与阶段名（编译链路）

编译阶段的**唯一中文来源是 `STEP_LABEL`**：
`存档原始资料 → 读取结构规范 → 抽取要点 → 生成页面 → 更新索引 → 记录日志 → 收尾`。

| 用户可见词 | 禁用别名 | 说明 |
|---|---|---|
| **抽取** | 提取（编译阶段语境） | LLM 从资料里取要点的动作；帮助文档描述阶段时必须用 STEP_LABEL 的原词 |
| **编译** | 转换、生成（指整条链路时） | 从资料到页面的全过程 |
| **发布** | 上线 | 草稿 → 页面 |
| **URL** | URI | 一律大写 URL |
| 生成页面 | 产出页面 | |
| 读取结构规范 | 读取结构、读取 SCHEMA | 面向用户不出现内部标识符（`read_schema` 等，PRD D3x） |

## 6. 状态与反馈词

| 场景 | 用户可见词 | 禁用 |
|---|---|---|
| 步骤/运行状态 | 完成 / 失败 / 运行中 | 裸枚举 `done`/`error`/`running` |
| 体检总态 | 系统状态良好 / 发现 N 个问题 · 需要处理 | ALL CLEAR / NEEDS ATTENTION |
| 加载中 | 「正在×××…」说清在加载什么对象（正在加载页面列表…），一律经 `StateBlock` 出口 | 裸「加载中…」、`LOADING...`、`SEARCHING...`、`// ×××中…` 装饰前缀 |
| 空态 | 一句现状 + 一句原因 + 一个主按钮（X8，`StateBlock state="empty"`） | 「暂无数据」后无下一步的死胡同 |
| 未保存标记 | 未保存 | `CHANGED` |
| 追问引导 | 你可能想问： | 追问：、猜猜你想问： |
| 移动端三态 | 与桌面端同一套文案口径，实现走 `StateBlock variant="mobile"`（同一组件的第二层皮肤，只换配色/间距/按钮形状） | `mb-hint`、`ml-hint`、`mq-empty-list`（T02720 已退役并纳入守护 DEAD 名单） |
| 窄屏空态下一步 | 页面级空态：一句现状 + 一句原因 + 一个胶囊主按钮；按钮动作只能是「本页可自足」的——切 Tab（`emit('open-ingest')` 由 MobileShell 接）或本页动作（清除筛选 / 开始新会话） | 「点击右下角按钮」这类只指路不给动作的死胡同短句 |

**两层加载语义（T02721 裁决）**：站内有两种「正在等待」，按「内容现在有没有」分层，不合并：

| 层级 | 判定 | 实现 | 允许落点 |
|---|---|---|---|
| 首载 | 内容区尚无内容可看（首次进页、弹窗首次取数） | `StateBlock state="loading"` 替换内容区 | 默认：所有页面与弹窗 |
| 重载 | 已有内容（表单默认值 / 占位数值）正被新数据替换，需防止用户在旧值上操作 | Element Plus `v-loading` 遮罩叠在已渲染内容上 | 仅登记站点：`views/Config.vue`（QQ 配置重新拉取）、`views/Health.vue`（批量修复估算等待） |

边界：
- 遮罩不负责「说明在加载什么」——首载必须用 `StateBlock` 的 `loading-text`；重载站点要有就地文案或按钮态兜底。
- `AppModal` 不再提供 `loading` prop（无调用方，且会造成「外层蒙层 + 内层骨架」双层描述同一块内容）；弹窗内的等待由内容自己选上面两层之一。
- 新增 `v-loading` 站点必须登记进 `test/loading-empty-dialect.test.ts` 的白名单并写明理由，否则守护失败；
  `components/AppModal.vue` 与 `views/Tunnel.vue` 由该用例反向锁定，不得回退成整块遮罩。

窄屏三态的两处**刻意不组件化**（T02720 裁决，不是漏网）：

1. `mq-dots`「正在思考…」是**流式反馈**（模型正在输出），不是数据加载态——它跟 `store.isLoading` 的流式生命周期绑定，
   换成 StateBlock 会把「气泡内打字指示器」变成「整块遮罩式加载提示」，语义反而错。守护只认 StateBlock 用法，不扩到流式指示器。
2. 播放器按钮的 pending（原 `{{ loading ? '…' : '▶' }}`）是**按钮内反馈**：改法是转圈图标 + `aria-busy` + 中文 `title`，
   不接 StateBlock。判定口径：三态描述的是「一块内容现在有没有」，按钮 pending 描述的是「我这个动作还在处理」。

另：`mq-empty`（问答首屏招呼语 + 建议问题）不是空态，是带可点动作的功能性起始界面，保留自写样式。

已裁决豁免：`stepStatusLabel` 对**未知**枚举原样返回（T02459，便于定位脏数据）；
`store.stepLabel()` 对未知 key 返回原 key 同理。新枚举应在映射里补中文，而不是依赖兜底。

## 7. 技术词降级规则（PRD X10）

`token`、`maxSteps`、`tokenBudget`、`BYOK`、`frontmatter`、`config.json`、`OAuth`、`cert.pem`、
`SHA-256`、`JSONL`、`resume`、`[[链接]]` 一律**不得**作为主语出现在用户文案里：
正文写人话（如「元信息」代替 frontmatter、「上下文用量」代替 tokenBudget），原词进 tooltip 或「高级」折叠区。

## 8. 守护口径（可执行）

禁用别名清单的**机器可读版本**是 `docs/terminology-bans.json`（`term` / `why` / `exempt`），
前后端两个守护用例共用这一份，不允许各自再抄一份清单——两抄必分叉。新增禁用词：先改本表分组，
再往 JSON 的 `bans` 里加一条，两侧即刻生效。

- `frontend/test/terminology-single-source.test.ts`（T02475）扫描 `frontend/src` 全部 `.vue/.ts`；
- `api/test/terminology-bans.test.ts`（T02705）扫描 `api/src` 全部 `.ts`——后端的接口 `message` /
  `detail`、启动失败原因、修复日志条目会被前端原样 toast，属于用户可见文案，同样在术语表管辖内。

两侧共同遵守的口径：

- **只扫用户可见文案**：以 `//`、`/*`、`*`、`<!--` 开头的整行注释豁免——修复说明必须能点名旧词
  （如「已把『知识库体检』改为『体检中心』」），否则本表会自缚。
- **反向用例锁死有效性**：用例里断言「知识库文档 / 共享AI 写在文案行必须被抓到、写在注释里不抓」，
  防止禁用清单退化成空跑。
- **一致性断言**：菜单实名（`config/menu.ts`）与帮助条目名（`views/Help.vue`）同词；
  提示语「配置中心 → X」的 X 必须是 `configTabs.ts` 里存在的标签页实名（前后端两侧都验）。
- **豁免按侧生效**：`exempt` 的键是 `frontend` / `api`，前端的豁免不会漏给后端。
- **豁免分两级，默认用行级**（T02790）：`exempt.<side>.lines` 是行级——`{ file, contains, reason }`，
  `contains` 必须在目标文件里**唯一命中一行**且该行真的含该禁用词，`reason` 必填；只放过声明的那一行，
  同文件其他行照旧受守护。`exempt.<side>.files` 是整文件豁免（`{ file, reason }`），理由必填且只留给
  「整篇都是外部语境」的文档型文件——把它当单行放行手段，等于让该文件其余用户可见文案一起失去守护。
  两侧守护用例会做登记自审（键合法、理由非空、文件存在、片段唯一命中）与回退锁
  （「笔记」在 `views/Help.vue` 已收窄为行级，整文件通道不得再指向它）。
- 新增术语冲突时：先改本表 → 再改 `terminology-bans.json` → 最后全站替换，不要只改一处文案。

三态口径另有两条可执行守护（T02476，同扫 `frontend/src` 全部 `.vue`）：

- `test/loading-empty-dialect.test.ts`：`<StateBlock>` 必须声明四态之一且真的被 import；
  `state="loading"` 必须带「正在………」场景文案；`state="empty"` 必须给主按钮或显式 `compact`
  （主从选择型空态进白名单，不许造假按钮）；退役方言类名（`.tree-empty`/`.content-loading`/
  `.progress-empty`/`.empty-dots` 等）与可见文案里的 ASCII `...` 一旦复活即失败；
  「加载中…」只允许出现在 `StateBlock.vue`。
- `test/state-block.test.ts`：锁组件契约（`role=status`/`aria-live`、骨架屏 vs 转圈、
  空态不渲染空 `.state-action`、失败态 `@retry` 恰好一次、`ready` 透传默认插槽）。

## 9. 变更记录

- 2026-10-19 T02475：本表建立并做首轮全站替换 —— Graph.vue「笔记」→「页面」9 处；
  Ingest/Browse/DataClean/BatchProgressBar「文档」→「页面」；`URI`→`URL`；`提取流程`→`抽取流程`；
  `STEP_LABEL` 的「读取 SCHEMA / 提取要点」→「读取结构规范 / 抽取要点」（Help 阶段描述同步，
  `test/step-label-single-source.test.ts`、`test/help-doc-path-align.test.ts` 随之更新）；
  `共享AI`→`共享 AI`；幽灵路径「配置中心 → 生图视频服务」→「配置中心 → AI 服务」；
  `ALL CLEAR / NEEDS ATTENTION / SEARCHING... / CHANGED` 中文化；Help「执行体检」→「重新体检」、
  「批量编译」不再是入口名、 guides「资料投递」→「投递资料」。
- 页标题口径：视图若有页头主标题（`.head-title` / `hero-title` / `intro-title`），必须以菜单实名开头
  （「关于 Karpathy Wiki」这类带产品名后缀的允许）；编译进度页头原把四态运行文案（准备就绪/编译完成…）
  当标题，已改回「编译进度」+ 状态徽标；投递页头原写死「投递第一篇资料」（库内已有页面时失实，I2），
  改为菜单实名；帮助页主标题由「Karpathy Wiki 使用文档」改为「帮助文档」，产品名降为正文首句。
  仪表盘（首页英雄卡用产品名）、知识问答（无页头标题，主区是对话流）不设页标题，属口径外。
- 2026-10-19 T02476（9.2）：加载态与空态组件化收口。新增 `components/StateBlock.vue`
  作为三态唯一出口，替换 5 套方言（Health 骨架屏保留为参考实现、Graph/Health 的
  `// ×××中…` 装饰前缀、Browse 6 处「加载中…」、Dashboard/Progress 的 `LOADING...`、
  Browse 的 `SEARCHING...`）；空态按 X8 模板补「一句现状 + 一句原因 + 一个主按钮」，
  Progress/Tunnel/Graph/Dashboard 的死胡同空态改为经 `utils/nav.ts` 的 `gotoView()` 直达投递页；
  顺带修掉两处「用空列表冒充加载中」的同类缺陷（PRD R4：Browse 章节视图、MobileListen 可朗读列表）。
  `// ` 前缀口径澄清：Config 各分区 `.section-desc` 的 `// ` 属霓虹装饰风格、非状态文案，保留。
- 留给后续：DataClean/Cleanup 分区内的短空态、移动端 `mb-hint`/`ml-hint` 方言并入 StateBlock
  另建派生子任务；后端 `api/src` 注释里的「笔记」不影响用户可见文案，暂不入守卫。
- 2026-10-20 T02479（10.2 验收文档与发布）：本表口径反向修正发布材料——
  `docs/getting-started.md` 重写为「15 个菜单 4 组」并统一用菜单实名（原写「顶部导航栏 8 个功能模块」、
  `services\api\.env` 等已不存在的旧路径）；新增 `docs/evidence/releases/wiki-phase-3-release-record.md`、
  `06-发布说明.md`。帮助页「内网穿透」条目补上 T02469 的前置条件自检（三态词固定为
  已满足 / 未满足 / 待确认，取自 `utils/tunnelDiagnostics.ts`），此前它只写了 3 种隧道方案、漏掉了新入口。
- 2026-10-22 T02706：补 §3.1 移动端底部 Tab 映射。390×844 实测 5 个 Tab（问答/浏览/聆听/投递/我的）
  均可达、界面文案无禁用词；补齐短标签与桌面功能名的对应关系，并标注「聆听/我的」为移动端专属。
  移动投递页标题由「投递入库」改回菜单实名「投递资料」（「投递入库」保留为提交按钮动作词）。
  Tab 名单收口到 `config/mobileTabs.ts`，`test/terminology-single-source.test.ts` 新增
  「移动端主控件名 ∈ 术语表」断言。
  发布材料一律称「页面」，不使用「文档/笔记」指代知识库产物；「批量编译」不作为入口名出现。
- 2026-10-21 T02720（9.2 移动端收尾）：`mb-hint` / `ml-hint` / `mq-empty-list` 三套窄屏方言退役，
  移动端三态改走 `StateBlock variant="mobile"`（同一组件的第二层皮肤，不是第二个组件，避免又起一套实现）；
  MobileBrowse 的 list/search/detail、MobileListen 的 preview/search/可朗读列表、MobileQuery 的历史会话空态全部接三态链。
  窄屏空态「下一步」口径定稿（见 §6）：页面级空态用 `emit('open-ingest')` 让 MobileShell 切到「投递」，
  行内二级空态（搜索无结果、正文为空）显式 `compact`；`mq-dots` 流式指示器与播放器按钮 pending
  经裁决**不属三态**，保留自写形态并纳入 §6 说明。守护同步：`test/loading-empty-dialect.test.ts`
  DEAD 名单加这三类名，并新增「移动端用法必须显式 variant="mobile"」与「窄屏空态给得出下一步」两条用例。

- 2026-10-22 T02721：加载态第二层语义定稿。首载（内容尚不存在）一律 `StateBlock state="loading"`；
  「已有内容上重载」保留 Element Plus `v-loading` 遮罩，但只允许登记站点（`views/Config.vue` QQ 配置重拉、
  `views/Health.vue` 批量修复估算等待）。`views/Tunnel.vue` 的整页遮罩属首载误用，改为页头 + StateBlock；
  `components/AppModal.vue` 的 `loading` prop 全仓无调用方，连同两处遮罩一并删除，避免外层蒙层与内层骨架
  同时描述一块内容。守护：`test/loading-empty-dialect.test.ts` 新增白名单用例（新增 `v-loading` 必须登记理由，
  Tunnel/AppModal 反向锁定不得回退）。
