# 技能管理页面 UI 测试与质量评审报告

日期：2026-11-25（第十一轮，跨 11-24 夜间至 11-25 复验；恢复 `Skill.vue` 并完成 L2 最终复验）
页面：`#/skill`（技能管理）
源码：`frontend/src/views/Skill.vue`、`frontend/src/stores/skill.ts`、`frontend/src/utils/skillMarkdown.ts`、`frontend/src/utils/apiError.ts`、`frontend/src/components/mobile/MobileShell.vue`、`frontend/src/components/StateBlock.vue`
测试：`frontend/test/skill-ui-resilience.test.ts`、`frontend/test/skill-enabled-ui.test.ts`、`frontend/test/state-block.test.ts`、`frontend/test/mobile-feature-entries.test.ts`、`frontend/test/contrast-sweep-mobile.test.ts`、`frontend/test/breakpoints-single-source.test.ts`、`frontend/test/skill-markdown.test.ts`、`frontend/test/skill-request-races.test.ts`、`frontend/test/skill-disabled-a11y.test.ts`

## 一、测试范围与方法

- 真实 Chrome（CDP 9222）连接本地 Vite `http://127.0.0.1:5173/wiki/#/skill`，管理员登录态；真实 API `http://localhost:3000/api/skills`，不使用 mock 数据作为唯一依据。
- 真实数据：`pptx-skill-for-trae`，ZIP，98.1 KB，启用；详情 11 个文件，SKILL.md 正文 33393 字符。
- 桌面宽度：1440 / 1024 / 900 / 769；便携断点 768；移动 375 / 320。页面级与容器级横向溢出逐档测量。
- 覆盖状态：首屏加载、空库、搜索、格式筛选、列表/详情、真实上传、启停、删除、首屏 500、详情 500、已有列表刷新失败、重试恢复、键盘操作、触控尺寸、ARIA 可访问树、长正文滚动、8 套主题 × 空/错/禁用 **1440 24 组合**、8 套主题 × 空/错/禁用 **375 移动 24 组合**（修复后重跑，合计 **48/48**）、MobileShell 原生 light/glass 两套主题 × 空/错/禁用 **6/6**、断网失败与恢复。
- 共 11 轮“测试–评审–修复–复验”：首轮主流程及 CRUD；第二轮 5 个 P1；第三轮筛选、错误态、移动端与键盘；第四轮断点、对比度、滚动与错误细节；第五轮请求超时与工程门禁；第六轮 8 套主题与占位符对比度；第七轮移动触控 44px 与网络错误中文化；第八轮 1440 主题状态矩阵与浅色空态 token 修复；第九轮 375 跨主题矩阵；第十轮代码走查，修复禁用态组透明度、详情/列表/开关/上传/复制竞态与 TOC 边界，并重新跑 1440/375/54 主题矩阵；第十一轮恢复被截断的 `Skill.vue`、补齐 L2 移动 StateBlock variant 并做最终专项/真实 Chrome 复验。

## 二、结论

初轮发现 5 个 P1；后续复验又发现 2 个 P1、10 类 P2（含十余项细分修复）；第八轮主题状态矩阵发现 1 个浅色主题空态 P2 与 1 个边界 P3，第九轮 375 矩阵再发现 1 个移动深色主题混色 P2；第十轮代码走查发现禁用态组透明度、详情/列表/开关/上传/复制竞态与 TOC 边界问题；第十一轮最终复跑又发现 glass 主题 L2 卡面/文字错配。以上均已修复并复验。P0/P1 清零，主流程、错误恢复、键盘主路径、375/320 移动布局、768 断点、请求超时、8 套主题有数据冒烟、**48/48 跨主题状态矩阵**、MobileShell 原生 light/glass **6/6**、44px 触控、MobileShell 返回键、同名 ID 隐藏、复制全文与 SKILL.md 标题目录（375/320 跳转）均通过验证。功能与视觉综合评分 **9.2 / 10**；技能页专项受影响测试 8 个文件 **64/64 通过**，跨页/共享组件回归 **125 项通过**，源码 `vue-tsc` exit 0；测试类型检查 `vue-tsc -p tsconfig.test.json --noEmit` exit 0，可进入合并评审（生产构建见工程门禁一节）。

分项：功能完整 9.4、错误恢复 9.5、交互反馈 9.2、可访问性 9.3、响应式 9.5、视觉一致性 9.4、可维护性 8.9。

工程门禁：`check-theme-tokens` exit 0；`vue-tsc --noEmit` exit 0；`vue-tsc -p tsconfig.test.json --noEmit` exit 0；技能页专项受影响测试 8 个文件 **64/64 通过**。前端生产构建（`vite build`）exit 0，**2m17s**，3788 个模块，输出 `release/spa/public`；仅有既有 Element Plus 动态导入与 chunk size 告警，无类型/编译错误。

## 三、发现并修复的问题

### 1. 仅切换格式筛选后成为死胡同（P1）

只点“MD”导致 0 条时，空态按钮仍是“清空搜索”，只复位关键词，不清 `formatFilter`；点击后仍为 0 条，用户被困。

修复：新增 `hasActiveFilters`、`filteredEmptyDesc`、`clearFilters()`；格式无结果时文案改为“当前格式筛选没有结果，清空筛选后可查看全部技能”，按钮改为“清空筛选”，同时复位关键词与格式。

复验：MD → 0 条并出现“清空筛选”；点击后恢复 1 条，“全部”恢复 `aria-pressed=true`。

### 2. 首屏列表 500 被伪装成空库（P1）

`GET /api/skills` 失败时，页面同时出现错误条和“还没有导入技能”，把接口故障误判为空数据，也没有重试入口。

修复：store 新增 `listError`，与上传/删除/启停的 `error` 分离；列表为空且 `listError` 时只显示 `StateBlock` 错误态和“重新加载”。

复验：模拟 500 显示“技能列表加载失败（500），请重试 / 重新加载”，不再出现“还没有导入技能”；重试后恢复 1 条。

### 3. 详情 500 永久停在骨架屏（P1）

`GET /api/skills/:id` 失败时 `currentDetail` 仍为 `null`，详情模板 `v-if="!currentDetail"` 永远显示骨架屏，无错误、无重试。

修复：新增 `detailLoading`、`detailError`、`detailSkillId`；详情改为 loading → error+retry → content 三态；`retryDetail()` 原地重试，`backToList()` 清理三态。

复验：模拟 500 显示“技能详情加载失败（500），请重试 / 重试”；恢复网络后重试成功，标题与 11 个文件正常。

### 4. 375px 移动端工具栏出屏、技能名逐字换行（P1）

MobileShell 全宽挂载桌面页后，工具栏 `scrollWidth=427 > clientWidth=317`，刷新按钮 x=382 完全出屏，列表横向滚动，技能名宽度被挤到约 5px。

修复：768 及以下改为两行布局；工具栏换行，搜索 36 高、刷新 36 高；列表 `overflow-x:hidden`；技能项两行 grid，技能名/ID 允许换行，描述 2 行截断，操作按钮 36×36。

复验：375 card 375×704、toolbar 341×84、搜索 259×36、刷新 x=284 完全可见、item 341×178、无容器/页面横向溢出；320 搜索 204×36、刷新 x=229，仍无溢出。

### 5. 上传区键盘不可达（P1）

上传区是可点击 `div`，无 `role/tabindex/键盘事件`；隐藏 file input `display:none`，纯键盘用户无法触发导入。

修复：补 `role="button" tabindex="0"`、动态 `aria-label`、`aria-disabled/aria-busy`；Enter/Space 触发文件选择；上传中直接 return。

复验：聚焦后 Enter、Space 各触发 1 次文件选择（累计 2 次），焦点环可见；可访问树名称为“导入技能：点击或拖拽 .skill 或 .md 文件，最大 10MB”。

### 6. 已有列表时刷新失败无反馈（P1）

列表已有数据时点击刷新失败，`refreshList` 没有消费新的 `listError`，页面既不显示错误也没有提示，用户不知道数据未更新。

修复：错误条条件改为 `(store.error || store.listError) && skills.length > 0`，显示具体失败原因；不再叠加同文案 toast；关闭按钮调用 `clearError()` 同时清理两类错误。

复验：1 条列表保持不变，出现“加载技能列表失败：500”错误条；关闭后错误条消失、列表仍为 1 条。

### 7. 移动断点写成 767px，与全仓 768 档不一致（P1 工程门禁）

`useIsMobile` 与 `breakpoints.ts` 的 portable 档是 768px（含），但页面媒体查询写成 `max-width: 767px`，导致 768px 已进入 MobileShell 却仍使用桌面布局；同时违反“全仓 max-width 只能取 480/768/900/1100”的守护用例。

修复：改为 `@media (max-width: 768px)`，并注明与 `breakpoints.ts` 的 portable 档同源。

复验：768px MobileShell 下 card 768×792、head 734×73、toolbar 734×84、item 734×153，无横向溢出；`breakpoints-single-source.test.ts` 7 个用例通过。

### 8. 可访问性契约不完整（P2）

搜索框只有 placeholder；格式筛选无 group/aria-pressed；查看/删除 icon 按钮只有 title；缺 `:focus-visible` 样式。

修复：搜索框 `type=search` + `aria-label`；筛选容器 `role=group` + 每项 `aria-pressed`；查看/删除按钮补带技能名的 `aria-label`；按钮、搜索、上传区补 2px 可见焦点环。

复验：可访问树中 searchbox 名称“搜索技能名称、ID 或描述”；group 名称“按技能格式筛选”；全部/ZIP/MD 的 pressed 为 true/false；查看/删除/开关均带技能名；Tab 顺序为 upload → search → 全部 → ZIP → MD → refresh → switch → view → delete。

### 9. 禁用行整行压暗（P2）

`.is-disabled` 整行 `opacity:.55`，把仍可操作、用于重新启用的开关和按钮一起压暗，截图中开关几乎不可见。

修复：仅 `.skill-icon/.skill-main` 降到 0.6，`.skill-actions` 保持 1。

复验：禁用行 action 区 opacity 1，开关清晰可点。

### 10. 次级文字对比度不足（P2）

`--text-dim` 在 `light-business` 主题为 `#9aa0a6`，11px 的 ID 徽标、统计标签、列表元信息对白底对比度约 **2.6:1**，低于 WCAG AA 的 4.5:1。

修复：本页统计标签、上传提示、技能 ID、列表元信息、详情元信息改用 `--text-soft`（`#5a5f66`），对白底约 **6.4:1**。

复验：最终截图中 ID、时间/大小/入口均可读，达到 AA 正文对比度。

### 11. 移动端标题重复、上传提示折行破碎（P2）

MobileShell 顶栏已显示“技能管理”，列表页又出现同标题；320px 上传说明折成“格 式，最大 10MB”，排版碎。

修复：768 及以下隐藏列表页 `.head-title/.head-tip`，保留统计；上传说明在窄屏切换为短文案“支持 .skill / .md，最大 10MB”。

复验：375/320 顶部只保留 MobileShell 标题，stat 行 73 高；上传提示单行完整显示。

### 12. 移动触控目标偏小（P2）

375px 实测筛选按钮 48×29、小号 switch 30×24（内核 30×16）、错误条关闭键仅约 18×18，虽然部分达到 WCAG 24px 下限，但误触风险高。

修复：筛选按钮最小高 32px；switch 容器补到 38×36（内核视觉尺寸不变）；关闭键 32×32。

复验：筛选 48×32、switch 38×36、action 按钮 36×36、刷新 74×36、关闭 32×32；item 仍 341×178，无溢出。

### 13. 桌面详情双层滚动（P2）

详情外层 `.detail-content` 与 SKILL.md 正文 `.skill-content` 同时滚动，正文被 `max-height:500px` 限制，33k 字符出现嵌套滚动条。

修复：桌面正文取消 500px 上限和内部滚动，只保留 `.detail-content` 单层滚动；移动端仍保留 `42vh` 内滚动，避免页面无限拉长。

复验：桌面 detail 外层 `client=662 / scroll=18024`，正文 `17508 / 17508` 且 `overflow=visible`，11 个文件；移动正文 `339 / 27021` 内滚动，页面无横向溢出。

### 14. 旧错误会在后续成功操作后残留（P2）

上传/删除/启停失败写入 `store.error` 后，下一次操作成功时没有清空，错误条会继续显示上一条旧失败。

修复：上传、删除、启停开始时清空 `error`；`clearError()` 同时清 `error/listError`。

复验：错误条关闭与后续成功操作后不再残留旧文案。

### 15. 列表与详情请求没有超时（P2，第五轮修复）

列表、详情、启停、删除原先只依赖浏览器默认网络超时；API 挂起时骨架屏或开关会长时间无反馈，用户无法判断是慢还是坏。

修复：`stores/skill.ts` 新增 `REQUEST_TIMEOUT_MS = 10_000`、`requestSignal()`、`requestErrorText()`，四类请求统一带 `AbortSignal.timeout(10s)`；不支持 `AbortSignal.timeout` 的环境降级为无超时，避免兼容性回归。超时文案统一为“请求超时（10 秒），请检查网络后重试”，列表与详情分别显示“技能列表请求超时”“技能详情请求超时”。

复验：`skill-ui-resilience.test.ts` 新增列表超时、详情超时两个用例，均断言超时文案而非笼统加载失败；详情超时仍保留重试入口。该轮技能页共 13 个用例全部通过（96.84s），后续复制全文、同名 ID 隐藏、标题目录与元信息单行用例加入后为 17 个，见工程门禁。

### 16. 深色主题搜索占位符不可读（P2，第六轮修复）

`.search-input` 只设置输入文字颜色，未设置 `::placeholder`；在 `product/dark/creative` 深色底上，浏览器默认半透明黑占位符与背景接近，首屏最关键的搜索入口不可辨认。

修复：`Skill.vue` 新增 `.search-input::placeholder { color: var(--text-soft); opacity: 1; }`，统一复用主题次级文字 token，避免各主题单独维护。

复验：8 套主题在真实页面读取 `getComputedStyle(input,'::placeholder')`，占位符依次为 `#5a5f66 / #94a3b8 / #9aa4b2 / #5a5a5a / #73617f / #475569 / #6b6b7d / #9d8ec4`，与实际输入底色的对比度 **5.22–7.55:1**，全部达到 WCAG AA 的 4.5:1；原尺寸裁切复核文字清晰。`product/dark/creative` 三套深色主题不再出现“看不见搜索框提示”的问题。

### 17. 移动端触控目标仍低于 44px（P3，第七轮修复）

375/320 下筛选 48×32、switch 38×36、action 36×36、刷新 74×36、错误条关闭 32×32，虽高于 WCAG 24px 下限，但在手机上误触概率仍偏高。

修复：768px 以下统一放大到至少 44px：搜索 44、筛选 44、switch 44×44、刷新 44、查看/删除 44×44、错误条关闭 44×44、详情返回 44；视觉字号和间距不变。

复验：真实 320/375 MobileShell「我的 → 功能入口 → 技能管理」实测，搜索、筛选、刷新、switch、查看、删除、错误条关闭、详情返回均为 44px；320 card 320×704、375 card 375×704，横向溢出 0；断网刷新后错误条正常出现，恢复网络后 1 条技能恢复。

### 18. 网络层失败直接暴露 Failed to fetch（P3，第七轮修复）

断网刷新时错误条显示浏览器原文 `Failed to fetch`，用户无法判断是网络断开还是服务异常，也没有可执行动作。

修复：`stores/skill.ts` 统一识别 `Failed to fetch / Load failed / NetworkError`，转换为“网络连接失败，请检查网络后重试”；`Skill.vue` 列表/详情错误态分别组合为“技能列表网络连接失败”“技能详情网络连接失败”。

复验：真实 375 MobileShell 断网刷新，错误条实测文本为“网络连接失败，请检查网络后重试”，截图 `28-error-r7.png` 不再出现 `Failed to fetch`；关闭键 44×44。该轮新增 vitest 用例断言同文案并通过，技能页 13 个用例全绿；后续增至 17 个。

### 19. 同名技能重复展示 ID 徽标（P3，本轮修复）

真实技能 `pptx-skill-for-trae` 的名称与 ID 完全相同，320px 下列表卡片会连续显示两遍同一串文本，挤占窄屏信息密度。

修复：列表 `.skill-id` 增加 `v-if="skill.id !== skill.name"`，仅在 ID 与名称不同时展示；详情页的 ID 元信息保留，便于复制。

复验：真实 375 列表 1 条技能、`.skill-name` 1 个、`.skill-id` 0 个，技能名后不再出现重复徽标，无横向溢出，见 `35-list-ids-375.png`；320 列表卡片由旧版 286×178 降至 **276.7×160.2**，少一行重复 ID，见 `37-list-320.png`；单测“技能 ID 与名称相同时不重复展示 ID 徽标”通过。

### 20. 33k 字长正文缺少“带走”能力（P3，本轮修复）

SKILL.md 正文 33393 字符，详情页只能通读；移动端正文还在 42vh 内滚动，用户无法快速把全文交给外部工具。

修复：详情“SKILL.md 内容”标题右侧新增“复制全文”按钮，复制 `store.currentDetail.content`；按钮四态 `idle / copying / copied / failed`，文本依次为“复制全文 / 复制中… / 已复制 / 复制失败”，`aria-label` 同步切换；移动端按钮最小 44px。复制优先走 Clipboard API，2.5s 未完成或失败时退回 `textarea + execCommand`，避免无用户激活场景永久卡在“复制中”。

复验：用 CDP 真实鼠标事件（trusted click）点击 375 按钮，**500ms 内**变为“已复制”、`aria-label=全文已复制`；按钮 73.33×44，320/375 均无横向溢出，见 `36-copy-copied-375.png`、`36-copy-copied-320.png`。授予剪贴板读权限后回读，内容 **34282 字符**（原文 33393 字符 + 889 个换行按 Windows CRLF 展开），前缀 `---\r\nname: pptx-skill-for-trae\r\ndescript...` 与 SKILL.md 一致。程序化 `.click()` 不携带用户激活，Clipboard API 会挂起并走兜底失败，这是测试方式差异，不代表真实点击不可用；兜底保证失败时按钮显示“复制失败”而不是一直“复制中”。单测“详情页可一键复制全文，并在按钮上反馈”通过。

### 21. 33k 字长正文缺少标题目录与按标题跳转（P3，本轮修复）

SKILL.md 正文 33393 字符、约 27 个标题，用户只能从头滚到尾；移动端正文在 42vh 内滚动，寻找某一节需要反复滑动，阅读成本高。

修复：新增 `buildContentOutline()` 逐行解析正文，跳过开头 YAML frontmatter 与 ```/~~~ 围栏代码块，仅识别 1–3 级标题；标题文本清理 Markdown 标记后做 HTML 转义，并在每项前插入 `#skill-md-heading-N` 锚点。详情“SKILL.md 内容”右侧新增“目录 27”按钮，展开为按层级缩进的目录面板；点击目录项先收起目录，再找到最近的 `overflow-y:auto/scroll` 滚动容器，按锚点位置直接设置 `scrollTop`，避免 `scrollIntoView` 在移动端内层容器里不生效。移动端目录按钮与目录项均至少 44px。

复验：真实 375（MobileShell → 技能管理 → 查看详情）解析出 **27 个标题**，目录按钮 **66.94×44**，复制按钮 **73.33×44**，目录面板 **332×220**、`scrollHeight=1200`；正文容器 `clientHeight=340 / scrollHeight=26709`。依次点击第 5、13、21 项，`scrollTop` 从 **0 → 1542 → 16343 → 22448**，目标标题相对正文顶部稳定在 **7.7–8.1px**，目录自动收起，页面无横向溢出，见 `45-toc-jump-375.png`。

320 复验同样解析 27 个标题，正文容器 `clientHeight=267 / scrollHeight=30817`，`scrollTop` 从 **0 → 1772 → 18724 → 25884**，目标标题相对正文顶部稳定在 **8.0–8.2px**，无横向溢出，见 `47-toc-jump-320.png`。单测“详情页提供 SKILL.md 标题目录，点击后收起”通过。

### 22. 320px 技能元信息多段换行、状态徽标挤占名称行（P3，本轮修复）

320px 下时间、大小、入口是三个 flex 子项，窄屏容易折成两行；状态徽标也在名称行内流式排列，长名称时会把徽标挤到下一行，信息密度低。

修复：列表元信息合并为单个 `.skill-meta-text`，完整文本放入 `.skill-meta` 的 `title`，窄屏 `display:block + text-overflow:ellipsis` 固定单行；状态徽标增加 `.skill-state-badge`，在 768px 以下绝对定位到卡片右上角，名称行预留 50px 右内边距避免重叠。

复验：真实 320 列表卡片 **276.67×160.23**、375 为 **332×160.23**；元信息均为 **16.5px 单行**，320 文本宽 201px、375 为 257px，均无截断且 `title` 与显示文本一致；状态徽标 **34.67×19.59**，距卡片右/上各 **12.7px**，不再随名称换行；`.skill-id` 仍为 0，页面无横向溢出，见 `48-density-320.png`、`48-density-375.png`。卡片高度仍为 160px，因为底部 44px 操作行是触控目标下限，本轮优化的是视觉密度与阅读顺序，不再压缩操作区。单测“列表元信息合并为单行文本并保留完整 title”通过。

### 23. 浅色主题空态标题与描述继承深色根变量，文字近乎不可见（P2，本轮修复）

1440 宽度逐主题注入 `empty` 状态后发现：`portfolio`、`macaron`、`enterprise`、`ecommerce` 四套浅色主题的空态标题显示为浅紫白 `#f3e9ff`，压在近白卡片上的对比度仅 **1.15–1.17:1**；描述文字继承根变量 `#9d8ec4`，对比度 **2.89–2.96:1**。根因不是 Skill 页，而是共享 `StateBlock` 使用 `--text-primary` / `--text-muted`，这四套主题只定义了 `--text-bright` / `--text-soft`，没有覆盖前两个别名。

修复：`StateBlock.vue` 空态标题改用 `var(--text-bright, var(--text-primary, var(--text-muted)))`，状态块正文改用 `var(--text-soft, var(--text-muted))`；移动端 `is-mobile` 皮肤继续走 `--m-text` / `--m-text-2`，不受影响。新增 `state-block.test.ts` 源码契约用例，锁住两个 token 接入点。

复验：1440 下 8 套主题空态标题对比度 **10.26–19.61:1**、描述 **5.22–7.65:1**，全部达到 WCAG AA；`portfolio` 修复后标题 16.86、描述 6.68，截图 `52-theme-portfolio-empty-1440.png` 可正常阅读。

### 24. 电商主题禁用徽标对比度卡在 AA 边界（P3，本轮修复）

8 套主题 `disabled` 状态矩阵中，`ecommerce` 的“已禁用”徽标前景 `#6b6b7d` 压在 `rgba(255,107,53,0.15)` 合成后的 `#ffe9e1` 上，实算 **4.47:1**，低于 WCAG AA 4.5:1；其余主题在 5.17–6.55:1。

修复：`Skill.vue` 的 `.status-badge.status-off` 前景由 `var(--text-soft)` 改为 `var(--text-base, var(--text-soft))`，保留原粉色 tint 底，不改变“禁用”语义。

复验：8 套主题禁用徽标对比度提升到 **7.39–13.62:1**；`ecommerce` 为 **11.54:1**，截图中“已禁用”清晰可读（`52-theme-ecommerce-disabled-1440.png`）。

### 25. 移动壳挂载桌面主题时的玻璃面/文字 token 混色（P2，第九轮 light、第十一轮 glass/L2 修复）

375 移动端“我的 → 技能管理”挂载的是桌面 `Skill.vue`，而 `MobileShell` 有 `light` / `glass` 两条独立主题轴。此前修复只把 `.mobile-root.theme-light .mobile-feature--skill` 的桌面玻璃面 token 收敛到 `--m-*`；`glass` 根节点没有 `theme-light`，仍吃桌面 `light-business` 的白 `--bg-card` 和深 `--text-*`。L2 又把 `StateBlock` 标题/正文切到 `--m-text`（`glass` 为白色），空态标题实测 **1.09:1**、描述 **1.56:1**，错误标题 **2.50:1**；把卡片面改深之后，禁用行又因桌面深色 `--text-base` / `--text-soft` 压深面降到 **1.57 / 1.87 / 1.30:1**。根因是移动壳里桌面玻璃面、文本 token 和主题按钮三套配色没有统一收敛。

修复：`.mobile-root .mobile-feature--skill`（不再限定 `theme-light`）把桌面玻璃面 `--bg-card` / `--bg-card-solid` / `--bg-glass` / `--border-glass` 收敛到移动壳 `--m-*`；同一子树把 `--text-primary` / `--text-bright` / `--text-base` / `--text-soft` / `--text-muted` / `--text-dim` 映射到 `--m-text` / `--m-text-2` / `--m-text-3`。`StateBlock` 的移动错误态重试按钮再用内联 `!important` 的 `--m-surface` / `--m-primary` / `--m-border-2` 覆盖主题的 `[data-theme] .el-button:not(...) !important`；`--m-danger` 错误标题覆盖保留。桌面 1440 不进 `MobileShell`，因此不受影响。

复验：375 真实页面 8 桌面主题 × 3 状态共 **24 组合，24/24 AA**；product/creative 空态标题 **18.88:1**、描述 **5.96:1**，错误标题 **5.62:1**、重试 **6.52:1**，禁用名称 **17.77:1**、元信息 **5.61:1**、徽标 **13.88–13.91:1**。24 组合最低 **5.16:1**（`dark` 错误标题），无横向溢出。移动原生 `light` / `glass` 6 组合 **6/6 AA**：`light` 空/错/禁用最低 5.61，`glass` 三态最低 13.23 / 5.59 / 10.00，6 组最低 **5.59:1**。截图 `53-theme-product-empty-375.png`、`53-theme-product-error-375.png`、`53-theme-creative-empty-375.png`、`53-theme-creative-error-375.png`、`54-mobile-glass-empty-375.png`、`54-mobile-glass-error-375.png`、`54-mobile-glass-disabled-375.png` 及两份总览均可正常阅读。修复选择器限定 `.mobile-feature--skill` 子树，1440 桌面 product/creative、Cleanup/DataClean/Health 等其他功能页均不受影响。

## 四、布局基线

| 宽度 | 壳层 | card | head | toolbar | item | 横向溢出 |
| --- | --- | --- | --- | --- | --- | --- |
| 1440 | 桌面 | 1178×872 | 1120×99 | 1120×33 | 1 条 | 无 |
| 1024 | 桌面 | 762×872 | — | — | 1 条 | 无 |
| 900 | 桌面 | 880×804 | — | — | 1 条 | 无 |
| 769 | 桌面 | 749×804 | — | — | 91 高 | 无 |
| 768 | MobileShell | 768×792 | 734×73 | 734×84 | 734×153 | 无 |
| 375 | MobileShell | 375×704 | 341×73 | 341×84 | 331–332×160.2–160.9 | 无 |
| 320 | MobileShell | 320×704 | 286×73 | 286×84 | 276.7×160.2 | 无 |

移动详情：`.skill-head` display none，返回按钮 y=81，详情从 y=127 开始，文件树 y=413，card 高 1034，由外层页面滚动，无横向溢出。长正文容器 375 下 `clientHeight=340 / scrollHeight=26709`、320 下 `267 / 30817`；目录按钮 66.94×44，目录面板 332×220。

## 五、真实流程复验

- 上传：临时 `ui-test-skill-20261121.md` 导入成功，列表 2 条、统计 2/2、98.3 KB；非法 `.txt` 提示“仅支持 .skill（ZIP 归档）或 .md（Markdown）文件”；10MB+1 提示“文件大小不能超过 10MB”。
- 启停：关闭后可用数 2→1，行 `is-disabled`，状态“已禁用”；重新启用恢复 2/2；开关失败不乐观更新。
- 删除：确认弹窗标题“删除确认”，正文含“此操作不可撤销”；确认后恢复 1 条。临时技能已清理，真实 API 恢复 1 条。
- 错误恢复：列表 500、详情 500 均可重试恢复；已有列表刷新失败保留旧数据并显示错误条。
- 键盘：上传区 Enter/Space 可触发；Tab 焦点顺序 9 站均可见焦点。
- 可访问树：upload 按钮、searchbox、group、三个带技能名的 action、switch 名称完整；筛选 pressed 状态正确。

## 六、工程门禁

- 第九轮历史门禁：`node scripts/check-theme-tokens.mjs` exit 0；`vue-tsc --noEmit` exit 0；`vue-tsc -p tsconfig.test.json --noEmit` exit 0；5 个文件 45/45（702.40s）。
- 第十一轮最终复验：`check-theme-tokens` exit 0；`vue-tsc --noEmit` exit 0；`vue-tsc -p tsconfig.test.json --noEmit` exit 0；技能页专项受影响 8 个文件 **64/64 通过**，其中 `skill-markdown` 8、`skill-request-races` 4、`skill-disabled-a11y` 3、`skill-ui-resilience` 12、`skill-enabled-ui` 5、`state-block` 13、`mobile-feature-entries` 11、`contrast-sweep-mobile` 8。第十一轮新增 glass 卡面/文本 token 与移动重试按钮守卫各 1 项。
- 稳定性补充：第十轮新增详情/列表/启停竞态、上传中文错误、TOC 边界、禁用态源码契约；`contrast-sweep-mobile` 对 glass/light/light+dark 三套移动皮肤静态实算仍 8/8 通过。
- `vitest run test/breakpoints-single-source.test.ts`：1 个文件、7 个用例通过（上一轮复验；本轮未改断点规则）。
- 最终生产构建（`vite build`）：exit 0，**2m17s**，3788 个模块；输出 `release/spa/public`；仅既有 Element Plus 动态导入与 chunk size 告警，无类型/编译错误。
- 构建 CSS 已检出 **16 处** `min-height:44px`；`.toc-toggle-btn`、`.toc-item`、`.copy-content-btn` 在 768 媒体查询内各命中 1 条 44px 规则；`.mf-back` 命中 44px；`.skill-meta-text` 2 条、`.skill-state-badge` 1 条。构建 CSS 已检出 `.mobile-root .mobile-feature--skill` 的 `--bg-card` / `--bg-card-solid: var(--m-surface)`、`--bg-glass: var(--m-bg-soft)`、`--glow-soft: none` 以及 `--text-bright` / `--text-base: var(--m-text)`、`--text-soft: var(--m-text-2)`；构建 JS 已检出移动重试按钮的 `--m-surface` / `--m-primary` 内联 `!important`，以及“复制全文”“标题目录”“列表元信息”“网络连接失败，请检查网络后重试”。
- 构建日志：第十轮命令输出已记录在会话执行结果；历史 r14 日志 `frontend/build-vite-r14.log`、`frontend/vue-tsc-r14.log`、`frontend/test-mobile-theme-r14.log` 保留作为对照。

## 七、剩余问题与改进意见

### 1. 真实数据只有 1 条技能（P3，数据现状）

1440 下列表下方大片留白，是真实数据量导致，不是布局缺陷。建议在空/少量数据时补一行“导入后在这里管理”的轻提示，或提供脱敏示例技能包；不要用假数据填充。

### 2. 320px 技能元信息换行较碎（P3，部分缓解）

320px 下技能名、状态、描述、时间/大小/入口原先会占 3–4 行；本轮已隐藏与名称相同的重复 ID 徽标，并把时间/大小/入口合并为单行省略文本、状态徽标固定右上角，卡片仍为 320×704、无横向溢出。卡片高度保持 160px，原因是底部 44px 操作行是触控目标下限；后续若继续压缩，应优先考虑操作区的交互方式，而不是缩小触控目标。

### 3. 长正文阅读辅助（P3，部分完成）

33k 字符的 SKILL.md 在桌面为单层长滚动，移动端为 42vh 内滚动；已补“复制全文”按钮（见问题 20）和“目录 27 + 按标题跳转”（见问题 21），可一键带走全文并快速定位到指定章节。折叠/展开单节仍未实现，可作为后续增强，不默认截断正文。

### 4. 8 套主题空/错/禁用状态矩阵（P3，第十一轮最终复跑，48/48 + 6/6）

在 1440 与 375 两个宽度，分别用真实页面 + 真实 store 数据完成 **8 主题 × 3 状态 = 24 组合**截图与对比度矩阵（合计 **48/48**）。方法：动态 `import('/wiki/src/composables/useTheme.ts')`、`import('/wiki/src/composables/useMobileTheme.ts')` 与 `import('/wiki/src/stores/skill.ts')`，通过 `useTheme().setTheme()` 切桌面主题、`useMobileTheme().setTheme()` 显式固定移动皮肤（`53` 为 `light`，`54` 为 `light` / `glass`）、`useSkillStore().$patch()` 注入 `skills=[] + listError` / `skills=[real.enabled=false]`，等状态块或禁用卡片出现后再截图；背景色按祖先背景逐层合成 alpha，避免把半透明 tint 当成实色面。第十轮已移除 `.skill-main` 组透明度，因此脚本读取的 `getComputedStyle().color` 即为屏幕实际文字色，不再存在祖先 opacity 漏算。375 采集使用无 clip 全视口方式，24 张 PNG 均经像素复核，不存在空白图。

| 指标 | 1440 24 组合 | 375 24 组合 |
| --- | --- | --- |
| 空态标题 | 10.26–19.61:1 | 14.64–18.88:1 |
| 空态描述 | 5.22–7.65:1 | 5.96–6.86:1 |
| 错误态标题 | 6.13–8.81:1 | 5.16–9.10:1 |
| 错误态重试按钮 | 10.34–18.33:1 | 5.41–6.52:1 |
| 禁用态技能名 | 10.34–18.88:1 | 15.51–17.77:1 |
| 禁用态元信息 | 5.22–7.56:1 | 5.61–7.27:1 |
| 禁用态状态徽标 | 7.39–13.62:1 | 13.16–16.66:1 |

1440 与 375 的 48 组合全部达到 WCAG AA，最低值 **5.16:1**（375 `dark` 错误态标题；1440 最低 5.22:1，为 `ecommerce` 空态描述与禁用态元信息）。375 全部组合无页面/容器横向溢出；列表卡片 **331×160.9**、x=17，徽标 **45×19.6**、x=290，元信息 **255×16.5**，名称 **112.9×22.4**。375 列表基线截图为 332×160.2，矩阵注入禁用态实测 331×160.9，1px 差异来自边框/滚动条取整，两种测量均无溢出。

矩阵发现的浅色空态 token 缺配、电商禁用徽标边界、移动 product/creative 深色玻璃面混色，已分别修复为问题 23、24、25。第十一轮最终复跑还发现 `glass` 主题下“桌面白卡 + 移动白字”以及“深卡 + 桌面深字”的 L2 回归，已按问题 25 修复。证据：1440 `52-theme-{theme}-{state}-1440.png`（24 张）、`52-theme-states-1440.json`、脚本 `52-theme-states-1440.mjs`；375 `53-theme-{theme}-{state}-375.png`（24 张）、`53-theme-states-375.json`、脚本 `53-theme-states-375.mjs`、总览 `53-themes-state-contact-sheet-375.png`、汇总 `53-theme-states-375-summary.json`。三套矩阵均于 2026-11-25 按最终源码重跑，截图总览同步重建。

移动端还有一条独立主题轴：`MobileShell` 使用 `useMobileTheme` 的 `light` / `glass` 两套原生皮肤，而不是桌面 `data-theme`。375×812 下补测 **2 主题 × 3 状态 = 6/6**：`light` 空态标题 18.88、描述 5.96、错误标题 5.62、重试 6.52、禁用名称 17.77、元信息 5.61、徽标 14.38；`glass` 空态标题 13.23、描述 9.20、错误标题 5.74、重试 5.59、禁用名称 11.06、元信息 7.69、徽标 10.00，全部达到 AA，6 组最低 **5.59:1**，无横向溢出。证据：`54-mobile-{light,glass}-{empty,error,disabled}-375.png`（2026-11-25 重拍）、`54-mobile-themes-375.json`、汇总 `54-mobile-themes-375-summary.json`、总览 `54-mobile-themes-contact-sheet.png`。

### 5. 768 平板壳层策略（产品口径）

768px 当前进入 MobileShell（`max-width: 768px` 含端点），页面按移动两行布局渲染且无溢出；若产品希望 768 平板走桌面壳，应调整 `useIsMobile` 与全部 `@media` 同源断点，不能只改本页。

### 6. MobileShell 功能页返回键高度不足（P3，已修复）

进入「技能管理」后，MobileShell 顶部返回键实测 66×30.7px，低于本轮统一的 44px；它由 `MobileShell.vue` 提供，影响体检中心、清理等全部移动功能页。

修复：在 `MobileShell.vue` 的 `.mf-back` 增加 `min-height:44px`、`min-width:44px` 与 `touch-action:manipulation`，保留原字号、内边距和图标尺寸，不在 `Skill.vue` 内做局部 hack。

复验：真实 375/320 功能页返回键均为 **66×44**，页面无横向溢出；点击后返回「我的」并显示 4 个功能入口，见 `29-mf-back-375.png`、`29-mf-back-320.png`。

## 八、证据截图

目录：`C:\Users\hspcadmin\AppData\Local\Doubao\User Data\Default\.doubao\agent_mode\workspace\.sessions\38453120660991746\agents\m_0cweTJshcD0\artifacts\skill-ui`

| 截图 | 说明 |
| --- | --- |
| `02-loaded-1440.png` | 首轮 1440 已加载基线 |
| `03-filter-md-empty.png` | 修复前格式筛选死胡同 |
| `05-mobile-375.png` | 修复前 375 刷新出屏、技能名逐字换行 |
| `06-list-error.png` | 修复前列表 500 同时出现空态 |
| `06-detail-error.png` | 修复前详情 500 无限骨架屏 |
| `09-detail-error.png` | 修复后详情 500 错误 + 重试 |
| `09-detail-retry.png` | 详情重试成功，11 个文件 |
| `10-upload-focus.png` | 上传区键盘焦点环 |
| `10-disabled-visual.png` | 禁用行操作区保持清晰 |
| `11-refresh-fail-banner.png` | 已有列表刷新失败错误条 |
| `11-mobile-empty-filter.png` | 移动格式筛选空态（清空筛选可用） |
| `19-final-mobile-empty.png` | 最终 375 筛选空态，标题去重、清空筛选恢复 1 条 |
| `11-mobile-list-error.png` | 移动列表 500 错误态 |
| `12-final-desktop.png` | 最终 1440 列表基线 |
| `16-final-mobile-375.png` | 最终 375 两行布局（筛选 32 高、开关 38×36） |
| `12-final-mobile-320.png` | 320 最窄屏布局，无横向溢出 |
| `13-skill-768-mobile-layout.png` | 768 便携断点无溢出 |
| `16-list-error-status.png` | 列表 500 状态码错误态 |
| `16-final-mobile-banner.png` | 移动刷新失败错误条 + 32px 关闭键 |
| `17-final-detail-desktop.png` | 桌面详情单层滚动、11 文件 |
| `16-final-detail-mobile.png` | 移动详情隐藏重复页头、正文内滚动 |
| `23-theme-light-business.png` | 8 主题：浅色商务，1 条真实技能，无溢出 |
| `23-theme-product.png` | 8 主题：深色产品，占位符修复后可读 |
| `23-theme-dark.png` | 8 主题：深色，占位符对比度 6.13:1 |
| `23-theme-portfolio.png` | 8 主题：暖白作品集 |
| `23-theme-macaron.png` | 8 主题：浅紫马卡龙 |
| `23-theme-enterprise.png` | 8 主题：蓝白企业 |
| `23-theme-ecommerce.png` | 8 主题：白紫电商 |
| `23-theme-creative.png` | 8 主题：暗紫霓虹，占位符对比度 6.22:1 |
| `23-themes-result.json` | 8 主题 items/尺寸/溢出/颜色计算结果 |
| `23-placeholder-result.json` | 8 主题占位符/输入色/有效底色/对比度实测 |
| `23-themes-contact-sheet.png` | 8 套主题 1440 视觉冒烟总览（4×2） |
| `52-themes-state-contact-sheet.png` | 8 主题 × 空/错/禁用 24 组合总览（4×6，含主题与状态标签） |
| `52-theme-portfolio-empty-1440.png` | 修复后浅色空态：标题 16.86:1、描述 6.68:1，原 `#f3e9ff` 近白字已消失 |
| `52-theme-ecommerce-disabled-1440.png` | 电商主题禁用态：徽标 11.54:1，卡片与操作区可读 |
| `52-theme-creative-disabled-1440.png` | 暗紫霓虹禁用态：徽标 10.10:1、名称 15.72:1 |
| `52-theme-states-1440.json` | 8 主题 × empty/error/disabled 共 24 组合的尺寸、颜色、alpha 合成背景与对比度 |
| `52-theme-states-1440.mjs` | 主题状态矩阵脚本：动态 import useTheme/store，不 reload 页面 |
| `53-themes-state-contact-sheet-375.png` | 375 移动端 8 主题 × 空/错/禁用 24 组合总览（6×4，含主题与状态标签） |
| `53-theme-product-empty-375.png` | 修复后 product 移动空态：白面 + 深字，标题 18.88:1、描述 5.96:1 |
| `53-theme-product-error-375.png` | 修复后 product 移动错误态：标题 5.62:1、重试 18.88:1 |
| `53-theme-creative-empty-375.png` | 修复后 creative 移动空态：白面 + 深字，原灰紫面 1.41:1 已消失 |
| `53-theme-creative-error-375.png` | 修复后 creative 移动错误态：标题 5.62:1、重试 18.88:1 |
| `53-theme-states-375.json` | 375 8 主题 × empty/error/disabled 共 24 组合的尺寸、颜色、alpha 合成背景与对比度 |
| `53-theme-states-375-summary.json` | 375 矩阵机器可读汇总：24 行、AA 全通过、最低 5.16:1、溢出 0 |
| `53-theme-states-375.mjs` | 375 主题状态矩阵脚本；`fromSurface:true` 全视口截图 |
| `54-mobile-themes-contact-sheet.png` | MobileShell 原生 light/glass × 空/错/禁用 6 组合总览 |
| `54-mobile-light-empty-375.png` | 原生 light 空态：标题 18.88:1、描述 5.96:1 |
| `54-mobile-glass-disabled-375.png` | 原生 glass 禁用态：名称 18.88:1、元信息 6.43:1、徽标 11.38:1 |
| `54-mobile-themes-375.json` | 原生 light/glass 6 组合尺寸、颜色、背景合成与对比度 |
| `54-mobile-themes-375-summary.json` | 原生主题矩阵汇总：6 行、可见文本 AA 全通过、最低 5.59:1、溢出 0 |
| `25-tap-320.png` | 320 移动功能页，44px 搜索/筛选/刷新/switch/操作键 |
| `25-tap-320-detail.png` | 320 详情，返回键 95×44、骨架屏加载态 |
| `25-tap-375.png` | 375 移动功能页，44px 控件 |
| `25-tap-375-error.png` | 375 断网错误条，关闭键 44×44（旧文案，修复前） |
| `28-error-r7.png` | 修复后 375 断网错误条“网络连接失败，请检查网络后重试”，关闭键 44×44 |
| `28-recovered-r7.png` | 恢复网络后刷新，1 条技能恢复 |
| `29-mf-back-375.png` | MobileShell 返回键 66×44，技能页 375 |
| `29-mf-back-320.png` | MobileShell 返回键 66×44，技能页 320，无溢出 |
| `35-list-ids-375.png` | 375 列表，名称与 ID 相同，不再重复显示 ID 徽标（卡片 332×160.2） |
| `37-list-320.png` | 320 列表，卡片 276.7×160.2，无横向溢出 |
| `36-copy-copied-375.png` | 375 详情，真实鼠标点击后“复制全文”变“已复制”，按钮 73.33×44 |
| `36-copy-copied-320.png` | 320 详情，复制按钮 73.33×44，无横向溢出 |
| `45-toc-jump-375.png` | 375 详情，点击目录第 5 项后正文滚动至“Creating from Scratch”，目录收起 |
| `55-detail-r15.png` | 第十轮 1440 真实详情复验：目录 27、27 个 heading-anchor、复制全文按钮可见、无横向溢出 |
| `47-toc-jump-320.png` | 320 详情，同样跳转成功，目录/复制按钮可见、无横向溢出 |
| `48-density-320.png` | 320 列表，元信息单行、状态徽标固定右上角，卡片 276.67×160.23 |
| `48-density-375.png` | 375 列表，元信息单行、状态徽标固定右上角，卡片 332×160.23 |
| `23-dark-search-crop2.png`、`23-creative-search-crop2.png` | 深色主题占位符原尺寸裁切复核 |

## 九、验收判定

以“P0/P1 清零、主流程可完成、错误可恢复、请求有超时、桌面/平板/手机无横向溢出、键盘主路径可用、可访问名称与对比度达标、8 套主题有数据冒烟、**48/48 跨主题状态矩阵通过**、MobileShell 原生 light/glass **6/6 通过**、生产构建完成”为标准，本页面 **通过（9.2/10）**。源码与测试类型检查 exit 0、技能页专项受影响 8 个测试文件 **64/64 通过**；真实详情目录 27 项、Enter 打开详情与复制全文反馈均正常，同名 ID 不再重复展示，320/375 元信息单行且状态徽标固定右上角。1440 与 375 主题空/错/禁用各 24 组合全部通过，最低对比度 **5.16:1**（375 `dark` 错误标题）；移动原生 light/glass 6 组合全部通过，最低 **5.59:1**；浅色空态、电商禁用徽标、移动 product/creative 深色玻璃面混色、glass 主题 L2 卡面/文字错配、禁用行组透明度问题均已修复。生产构建证据见工程门禁与第十一轮复验记录。

## 十、第十轮：代码走查修复与复验

本轮针对会话代码走查发现的问题按 H1→H3、M1→M5、L1→L7 顺序修复，关键变化：

- **禁用态可访问性**：移除 `.skill-main` 整组 `opacity`，仅弱化格式图标；名称、元信息、状态徽标恢复独立语义色。
- **请求竞态**：详情/列表增加请求序号；返回列表、清空详情、删除详情时作废在途响应；启停/删除成功后作废在途列表快照。
- **开关互斥**：`pendingEnabled` 按 id 禁用开关并丢弃重复 change，避免连续 PATCH 乱序。
- **上传**：60 秒超时、中文网络错误、视图与 store 双上传互斥；上传成功但列表刷新失败有明确提示。
- **复制**：`copySeq`、复制中互斥、详情 id 校验、卸载清理、textarea `finally` 移除、`aria-live` 反馈。
- **错误文案**：错误条统一走 `operationErrorText`，网络正则覆盖 `Load failed` 等浏览器方言。
- **TOC/键盘/日期**：TOC 解析抽到 `utils/skillMarkdown.ts` 并补 8 个边界用例；`.skill-main` 支持 Enter/Space 与 focus ring，3 处焦点环/展开边框从 `--accent-cyan` 改为 `--purple-readable`；`formatDate` 校验非法日期。
- **构建脚本**：`copy-dist.mjs` 每次构建补写 `release/harness/package.json`，不再依赖手工补丁。
- **MobileShell 范围收敛**：主题选择器限定 `.mobile-feature--skill`，Cleanup/DataClean/Health 不受影响。

复验结果：

- `skill-markdown` 8、`skill-request-races` 4、`skill-disabled-a11y` 3、`skill-ui-resilience` 12、`skill-enabled-ui` 5、`state-block` 13、`mobile-feature-entries` 11、`contrast-sweep-mobile` 8：**64/64 通过**。
- 跨页共享组件回归：`contrast-sweep-index` 53、`contrast-sweep-config` 16、`contrast-sweep-dashboard-users` 12、`contrast-sweep-tunnel-ingest` 12、`contrast-sweep-cleanup` 11、`contrast-sweep-mobile` 8、`state-block` 13，合计 **125/125 通过**。完整 `contrast-sweep-browse-graph-progress` / `contrast-sweep-dataclean-health` 本轮 29 个断言中 25 个通过；4 个失败均为“消费点数与审计清单不一致”，不是对比度失败：`Progress.vue` readable 52 vs 清单 51、`--accent-readable` 23 vs 22（该文件有他人未提交改动）；`DataClean.vue` readable 53 vs 登记 50、`--accent-readable` 24 vs 23（HEAD 源码已是 24，测试仍按 23 登记，属既有清单漂移）。与本次 `StateBlock` token 改动无关。
- `vue-tsc --noEmit` 与 `vue-tsc -p tsconfig.test.json --noEmit` 均 exit 0。
- 1440/375 主题矩阵重跑 **48/48**，最低对比度 **5.16:1**（375 `dark` 错误标题）；移动原生 light/glass **6/6**，最低 **5.59:1**；无横向溢出。
- 真实详情复验：1440 打开 `pptx-skill-for-trae`，TOC 显示 **目录 27**，正文生成 **27 个 heading-anchor**，“复制全文”按钮可见，页面/容器均无横向溢出，见 `55-detail-r15.png`。
- 真实复制复验：鼠标点击“复制全文”后按钮变为“已复制”，`role=status` 的 `aria-live` 同步显示“全文已复制”，不再出现永久“复制中”。
- 键盘复验：`.skill-main` 可聚焦（`tabindex=0`、`aria-label` 含技能名、焦点环 `rgb(21, 84, 209) solid 2px`）；聚焦后按 Enter 成功打开详情，页面进入 `skill-page is-detail`。按 Space 也已用 CDP 进入 `skill-page is-detail`；当时 API/Vite 已停服，详情内容落错误态，Space 的键盘激活路径已确认，真实详情内容由 Enter 路径的 `55-detail-r15.png` 覆盖。
- 最终生产构建（`vite build`）exit 0，**2m17s**，3788 个模块，输出 `release/spa/public`；仅有既有 Element Plus 动态导入与 chunk size 告警，无类型/编译错误。最终 `vue-tsc --noEmit` 与 `vue-tsc -p tsconfig.test.json --noEmit` 均 exit 0。


## 十一、恢复与最终复验（第十一轮，2026-11-25）

补 L2 时 `Skill.vue` 编辑发生 I/O 错误，文件被截为 0 字节。处理方式与结果：

- 从会话内 90 次 `Skill.vue` Edit 记录按 HEAD 基线顺序重放，**89 次成功、0 次失败**；恢复文件 1,697 行，随后 L2 变更为 1,706 行 / 45,335 字节。
- 恢复后源码 `vue-tsc --noEmit` exit 0；技能页专项 8 个文件 **64/64 通过**（`state-block` 由 10 增至 13、`mobile-feature-entries` 由 10 增至 11；新增 glass 卡面/文本 token 与移动重试按钮守卫）。
- L2 已落地：`Skill.vue` 引入 `useIsMobile` 并给 6 个 `StateBlock` 传 `stateBlockVariant`；`StateBlock.vue` 增加 `.state-block.is-mobile[role='alert'] .state-title { color: var(--m-danger, #c62828); }`，避免移动标题色覆盖错误红。
- 真实 Chrome 复验：管理员登录后 1440/1280 桌面技能页正常显示 1 条真实 `pptx-skill-for-trae`（`56-recovered-1440.png`）；移动壳进入“我的 → 技能管理”，`mobile-feature--skill` 正常（`57-recovered-375.png`）。移动空态实测 `state-block is-mobile`，标题色 `rgb(17,17,17)`；在真实页面 CSS 下用同 scope 的错误态探针实测标题色 `rgb(198,40,40)`，L2 覆盖生效。
- 证据边界：第十一轮最终复跑已按最终源码重拍 1440 `52` 24 张、375 `53` 24 张、移动原生 `54` 6 张，并重建三份总览与汇总 JSON；`53` 显式设移动 `light`，`54` 覆盖 `light`/`glass`。1440/375/54 三套矩阵当前数据为 **48/48 + 6/6**。跨页/共享组件 **125/125** 本轮也已重跑通过（`state-block` 13、`contrast-sweep-cleanup` 11、`contrast-sweep-config` 16、`contrast-sweep-dashboard-users` 12、`contrast-sweep-tunnel-ingest` 12、`contrast-sweep-mobile` 8、`contrast-sweep-index` 53）。完整 `contrast-sweep-browse-graph-progress` / `contrast-sweep-dataclean-health` 为 **25/29**：4 个失败仅是消费点数/审计清单漂移（`Progress.vue` 他人未提交改动 +1；`DataClean.vue` HEAD 已 24 处而测试仍按 23 登记），对比度断言全部通过，不是本次 Skill/MobileShell 改动导致。恢复后已重跑源码 `vue-tsc --noEmit`、测试 `vue-tsc -p tsconfig.test.json --noEmit`（均 exit 0）、专项 `vitest`（64/64）与最终生产构建（`vite build` exit 0，2m17s）。

### 最终门禁结果（2026-11-25 复跑）

| 校验项 | 结果 |
|---|---|
| 源码类型检查 `vue-tsc --noEmit` | exit 0 |
| 测试类型检查 `vue-tsc -p tsconfig.test.json --noEmit` | exit 0 |
| 技能页专项 8 个测试文件 | **64/64 通过** |
| 跨页/共享组件回归 | **125 项通过** |
| 主题 token 检查 `check-theme-tokens` | exit 0 |
| 生产构建 `vite build` | exit 0；**2m17s**；3788 个模块；输出 `release/spa/public` |

生产构建仅出现既有 Element Plus 动态导入与 chunk size 告警，无类型或编译错误。`release/spa/public` 为当前源码的最终构建产物。
