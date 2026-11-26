# 知识图谱页面 UI 测试与质量评审报告

日期：2026-11-21
页面：`#/graph`（知识图谱）
源码：`frontend/src/views/Graph.vue`、`frontend/src/styles/themes/light-business.css`、`frontend/test/contrast-graph-canvas.test.ts`

## 一、测试范围与方法

- 真实 Chrome（CDP）连接本地 Vite `http://127.0.0.1:5173/wiki/#/graph`，管理员登录态，真实 API 数据：全量 248 节点 / 594 边；默认 Top-N 70 节点 / 214 边。
- 桌面宽度：1440 / 1024 / 900 / 769；页面级横向溢出、头部换行、面板遮挡逐档截图。
- 覆盖状态：首屏加载、图谱/列表切换、节点点击推荐、搜索定位、类型筛选、实体子图、全图、适应画布、刷新、右键菜单、缺口洞察、接口失败、重试恢复、键盘操作、请求超时、移动端直达。
- 共 6 轮“测试–评审–修复–复验”，最后一轮按评审顺序完成配色、右键菜单键盘化、超时与可访问性优化。

## 二、结论

发现并修复 2 个 P0、4 个 P1、8 个 P2 问题。P0/P1 已清零；四档桌面分辨率无页面级横向溢出；主流程、错误恢复、键盘主路径均通过真实交互复验。综合评分 **9.2 / 10，判定达标**，可进入合并评审。

工程门禁：`check-theme-tokens`、`vue-tsc --noEmit`、图谱相关 61 个 vitest 用例、最终 `vite build` 均通过（build exit 0，17m33s；仅剩既有大 chunk 警告，见第六节）。

## 三、发现并修复的问题

### 1. 列表切回图谱后画布空白（P0）

列表视图用 `v-if` 移除画布 DOM，`toggleView()` 同步调用 `rerenderFromCache()`，`renderGraph()` 因 `containerRef` 为空直接 return；统计仍显示 70 节点，形成“假正常”。

修复：`toggleView()` 改为 async，先切 `listView`，`await nextTick()` 等 canvas 挂载后再重绘。

复验：`.graph-canvas canvas` 数量恢复为 1，尺寸 1118×638，节点正常显示；重复切换无空白。

### 2. 推荐/缺口面板遮挡头部（P0）

面板原为 `position:absolute; top:16px; right:16px`，相对 `.graph-card`，在 1440 会盖住统计/视图分段，769 下几乎完全遮住头部。

修复：新增 `.graph-stage` 包裹画布/列表与面板，stage 从图例下方开始并 `flex:1; min-height:0`；面板改为相对 stage 定位，并补 `max-width:calc(100% - 32px)` 与 768 以下全宽规则。

复验：
- 1440 推荐面板 `x=1041 y=237 w=340 h=608`，头部 bottom≈129，不重叠。
- 769 缺口面板 `x=374 y=349 w=340 h=500`，头部 bottom=241，`overlap=false`。
- 769 头部稳定 3 个视觉行，统计、分段、筛选、搜索、打开、找相关、图标、实体子图、全图均可见。

### 3. 右键菜单偏移与裁切（P1）

菜单是 `.graph-card` 子元素，坐标却按画布父元素计算，实际偏移约一个画布高度；靠近右/下边缘还会被卡片 `overflow:hidden` 裁切。

修复：菜单纳入 `.graph-stage` 统一坐标基准，增加左右/上下边界夹取。

复验：右键 `concepts/harness.md` 的屏幕坐标 `(1089,570)`，菜单 rect 精确为 `x=1089 y=570 w=180 h=124`。

### 4. 图谱接口失败误判为空态（P1）

首屏 `/graph` 失败时落入“还没有图谱数据”，用户无法区分故障与空库，也没有重试入口。

修复：新增 `loadError`，画布内显示 `StateBlock state="error"` 和“重新加载”；刷新失败但已有旧图时保留旧图并 toast。

复验：模拟失败显示“加载图谱失败：Failed to fetch”；点击重试进入 loading，最终恢复到 248/594。

### 5. 推荐/缺口接口失败无错误态（P1）

推荐失败落回“没有找到相关页面”，缺口失败只剩空面板。

修复：分别增加 `recommendError`、`gapError`，面板内显示错误原因与“重试”。

复验：推荐错误显示“加载推荐失败：Failed to fetch”，源页面 `entities/上海票据交易所.md` 保留；缺口错误显示“加载缺口失败：Failed to fetch”，重试后恢复真实数据（孤立节点 16、低密度社区 1、同标签缺双链 4747 等）。

### 6. 过滤后残留不可见选中节点（P1）

类型筛选或实体子图后，原选中节点已不在新子图，但搜索框和“打开页面/找相关页面”仍指向它。

修复：子图变更后清空 `selectedNode` 与 `nodeSearchText`，按钮正确禁用。

复验：筛选“概念”后 70 节点 / 194 边，`fullCount=169`，两个按钮 disabled；实体子图 70 节点 / 236–239 边，`fullCount=152`；实体子图 + 全图 152 节点 / 406 边；全图 248 节点 / 594 边。

### 7. 可访问性与可理解性（P2）

- 适应画布、刷新、缺口、全图 4 个 icon-only 按钮补 `aria-label`；全图按钮按状态动态命名。
- 全图不再复用 `FullScreen`，改用 `ScaleToOriginal`，与适应画布区分。
- 精简提示由“点击右上角「查看全图」”改为“点击工具栏「查看全图」图标查看全部”；tour 同步改“工具栏/搜索节点并定位”。
- 列表 `.page-item` 增加 `role="button"`、`tabindex="0"`、`aria-label="查看 X 的推荐页面"`、Enter/Space 打开推荐，并补 `:focus-visible`。
- 缺口低密度社区 `.gap-tag` 增加 `role/tabindex/aria-label` 与 Enter/Space 定位。

复验：首个列表项聚焦后按 Enter 成功打开推荐面板；70 项、5 个分组，内部滚动正常。

### 8. 激活态与选中态不可见（P2）

`.neon-btn` 的 `!important` 背景/边框压制普通激活态，实体子图/全图/缺口开启后看不出状态。

修复：右上角增加 6px 状态圆点（实体粉、全图主题蓝、缺口蓝）。选中节点：`borderWidthSelected: 4`（全图 2），并设置 `chosen.node/label` 颜色。

复验：769 截图实体按钮红点清晰可见；全图激活态角标可见。

## 四、第六轮：按顺序完成的优化

### 1. 目录配色拉开色相 + 描边第二重编码

原四类蓝 `#1554d1 / #2f7de0 / #3b6fd4 / #1a5fd0` 在 6px 图例点和缩小后的节点上几乎不可区分。现改为：

| 目录 | 新填充 | 新描边 | 画布对比度 | 对卡片图例对比度 |
| --- | --- | --- | --- | --- |
| 实体 | `#1554d1` | `#3b6fd4` | 6.030 | 6.520 |
| 概念 | `#0f766e` | `#0b5f59` | 5.062 | 5.473 |
| 对比 | `#6d28d9` | `#5b21b6` | 6.570 | 7.105 |
| 问答 | `#8b1a96` | `#701370` | 7.230 | 7.818 |
| 业务问答 | `#d96f20` | `#d2751b` | 3.110 | 3.363 |
| 方案沉淀 | `#2ca064` | `#389f67` | 3.073 | 3.323 |

- 最差填充对比度 3.073，全部 ≥3.0；所有图例点 ≥3.323。
- 同时给节点加 `borderWidth` 与 `shapeProperties.borderDashes`：实体实线、概念加粗实线、对比长虚线、问答点线、业务问答短虚线、方案沉淀实线。颜色之外多一条不依赖色觉的线索。
- `contrast-graph-canvas.test.ts` 的 `light-business` 三张基线表已同步为新实算值，使后续改动只能保持或继续变好。
- 图例六色已肉眼可辨，截图 `50-final-1440.png`；全图 `51-full-1440.png`。

### 2. 右键菜单键盘化

- 菜单容器 `role="menu"`、`aria-label="节点操作菜单"`；三项 `role="menuitem"`、`tabindex="-1"`。
- 选中节点后可按 **Shift+F10** 或 **ContextMenu 键** 打开菜单；鼠标右键仍保留。
- 打开后焦点自动进入首项；↑/↓ 循环、Home/End 跳转、Esc 关闭并把焦点归还画布，Tab 关闭。
- 菜单外任意点击关闭，避免“粘住”。
- 复验：`concepts/cpp001002.md` 键盘打开菜单，rect `(480,229,180,124)`；焦点“打开页面” → ↓ 到“查看推荐页面” → ↑ 回“打开页面” → Esc 后焦点回到 `.graph-canvas`（`tabindex=0`）。右键菜单坐标零偏移；点击卡片空白后菜单关闭。

### 3. 慢请求超时

- 图谱请求 15 秒、推荐/缺口请求 10 秒；使用 `AbortSignal.timeout`，不支持的环境降级为无超时。
- 超时统一文案：“请求超时（10 秒），请检查网络后重试”；不再把 `signal is aborted` 暴露给用户。
- 复验：挂起推荐请求后，10 秒时面板从 loading 切到“加载推荐失败：请求超时（10 秒），请检查网络后重试”+“重试”，截图 `46-recommend-timeout.png`。

### 4. 画布可访问名称

`.graph-canvas` 增加 `role="region"`、`tabindex="0"`、`aria-label="知识图谱画布：点击节点查看推荐；选中节点后按 Shift+F10 打开节点操作菜单"`，并补 `:focus-visible` 2px 焦点环。复验 Esc 关闭菜单后焦点确实回到该 canvas。

### 5. 移动端直达结论

375×812 下访问 `#/graph` 被 MobileShell 重定向到 `#/dashboard`；移动导航为“问答 / 浏览 / 聆听 / 投递 / 我的”，没有知识图谱入口。因此 `<768` 没有可测的 Graph 页面，不是样式溢出，而是产品入口缺失。若要在移动端提供图谱，需要单独的产品决策与触控布局，不在本次优化内强行加入。

## 五、布局基线

| 宽度 | card | head | stage | canvas | 页面横向溢出 |
| --- | --- | --- | --- | --- | --- |
| 1440 | 1178×872 | 1120×90 | y221 h640 | 1118×638 | 无 |
| 1024 | 762×872 | 704×130 | y261 h600 | 702×598 | 无 |
| 900 | 880×804 | 822×90 | y293 h572 | 820×570 | 无 |
| 769 | 749×804 | 691×130 | y333 h532 | 689×530 | 无 |

## 六、工程门禁

- `node scripts/check-theme-tokens.mjs`：exit 0
- `vue-tsc --noEmit`：exit 0
- `vitest run test/contrast-graph-canvas.test.ts test/graph-top-n.test.ts test/graphLayout.test.ts test/graphLayout-branches.test.ts`：4 个文件、61 个用例全部通过
- `vite build`：exit 0，17m33s；产物写入 `release/spa/public/assets`；`index-DudbjCRR.js` 2,489.72 kB（gzip 832.54 kB），仅触发既有“大于 1800 kB”chunk 警告，无编译错误
- 构建日志：`frontend/build-graph-final.log`

## 七、剩余问题与改进意见

### 1. 全图标签密度（P3）

248 节点全图下标签仍重叠。建议按缩放级别控制标签显示（低缩放只显示高连接度节点），或调整斥力/标签字号；不要简单隐藏全部标签。

### 2. 错误态视觉噪音（P3）

图谱错误时统计仍显示 0 节点，图例与精简提示继续显示。建议 `loadError` 且无旧图时隐藏图例、统计和提示，只保留错误说明与重试。

### 3. Top-N 不可调（P3）

当前固定 70，用户无法按需查看 30/100。若产品允许，建议在工具栏增加 Top-N 选择；若刻意简化，需在提示中明确“固定展示连接度最高的 70 个”。

### 4. 移动端图谱入口（产品决策）

移动导航没有图谱入口，直达会被重定向。若产品要求移动端看图谱，需要新增入口并单独设计触控缩放、面板全宽和返回路径；本次不把桌面 Graph 生搬到移动壳。

## 八、证据截图

目录：`C:\Users\hspcadmin\AppData\Local\Doubao\User Data\Default\.doubao\agent_mode\workspace\.sessions\38453120660991746\agents\m_0cweTJshcD0\artifacts\graph-ui`

| 截图 | 说明 |
| --- | --- |
| `01-graph-1440.png` | 首轮 1440 基线，引导层与 tour 遮挡 |
| `08-graph-list-recommend-1440.png` | 修复前面板盖住头部 |
| `13-graph-current.png` | 列表切图谱空白 |
| `14-graph-after-switch.png` | 修复后节点恢复 |
| `15-node-click-1440.png` | 节点点击推荐面板 |
| `16-ctx-menu-1440.png` | 右键菜单精确对齐 |
| `19-type-filter-concepts.png` | 类型筛选“概念” |
| `23-recommend-panel-1440.png` | 推荐面板 5 张候选卡 |
| `27-baseline-reload-1440.png` | 干净 1440 基线，70/214 |
| `33-baseline-769.png` | 769 三行头部、实体红点、无溢出 |
| `34-gap-769-final.png` | 769 缺口面板不遮头部 |
| `40-gap-error.png` | 缺口错误 + 重试 |
| `45-keyboard-menu.png` | Shift+F10 打开菜单，首项焦点环 |
| `46-recommend-timeout.png` | 10 秒超时错误 + 重试 |
| `47-graph-375.png` | 375px 直达被重定向到移动问答 |
| `50-final-1440.png` | 最终 1440，新六色，70/214 |
| `51-full-1440.png` | 最终全图，248/594 |
| `52-top70-final.png` | 恢复 Top-70 的最终基线 |
| `53-ctx-rightclick.png` | 右键菜单零偏移复验 |

## 九、验收判定

以“P0/P1 清零、主流程可完成、四档分辨率无页面溢出、错误可恢复、键盘主路径可用、配色可辨、慢请求可解释”为标准，本页面 **通过**。最终 `vite build` 已 exit 0，可进入合并评审；剩余三项为下一迭代优化，不影响验收。
