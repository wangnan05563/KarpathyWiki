# KarpathyWiki 四期 UI 功能点复测 · 第二轮

- 日期：2026-12-10
- 范围：`KarpathyWiki四期` 剩余 12 条 `done + verified=false` 功能点
- 结论：9 条取得隔离环境真实 UI 通过证据，3 条保留未验证并记录阻塞
- 环境：临时 vault + 隔离 API `http://127.0.0.1:3100` + 隔离 Vite `http://127.0.0.1:5174/wiki/` + Chromium headless 1600×1000
- 账号：隔离实例 `admin/admin123`
- 说明：`verified=true` 仅代表本轮真实点击与可观察结果的主路径通过；重复、反向/边界未逐项构造的条目在下方单独标注。

## 通过（9 条）

| 任务 | 功能点 | 本轮实测 |
| --- | --- | --- |
| T07428 | 重新生成建议 | AI 标签待审核列表渲染 2 页；点击「重新生成建议」出现确认框；确认后建议 chips 由 1 个变为 4 个；重复执行结果一致 |
| T07442 | 查看知识库页面 | 知识问答发送问题后返回回答与 2 条 VAULT 引用；展开引用可见来源；点击引用跳转知识浏览并打开 `mcp.md`；重复提问仍返回 2 条引用 |
| T07578 | 重新选择 | 配置中心顶部出现路径不存在告警；点击「重新选择」打开弹窗；点击「知道了」关闭；再次点击可重新打开 |
| T07618 | 从服务商可用模型中选取 | 清空 API Base URL 后拉取模型给出错误提示；恢复后拉取到 `stub-main/stub-alt`；选择 `stub-alt` 输入值变化；重复拉取可选回 `stub-main` |
| T07656 | 启动隧道 | 点击「启动隧道」后状态变「运行中」，显示 `https://numerical-labels-marcus-mens.trycloudflare.com`；进程为 `cloudflared tunnel --url http://localhost:3100`；停止后再次启动成功并获得新地址 |
| T07657 | 停止隧道 | 点击「停止隧道」后状态变「已停止」，公网地址消失，`cloudflared` 进程消失；API 返回 `{"status":"stopped","publicUrl":null}` |
| T07658 | 现在检测 | 空态显示前置条件；点击「现在检测」后三条自检项均显示满足；页头「重新检测」可重复执行 |
| T07662 | 填写隧道名称 | Named 向导第 1 步显示隧道名称输入框；空值提示「请输入隧道名称」；连续填写值稳定；点击「创建隧道」真实创建命名隧道并进入第 2 步 |
| T07663 | 填写固定域名 | 第 2 步显示固定域名输入框；空值提示「请输入固定域名」；连续填写值稳定（未触发真实 DNS 路由） |

证据位于本目录：`T07428-*`、`T07442-*`、`T07578-*`、`T07618-*`、`T07658-*`、`T07656-*`、`T07657-*`、`T07662-*`、`T07663-*` 截图及 `T07656_T07657-result.json`、`T07662_T07663-result.json`；结构化结果见 `results.json`。

### 网穿透补充说明

- Quick Tunnel 首次启动后立即访问公网 URL 出现 530，属 Cloudflare quick tunnel 传播延迟；独立 API 启动的 `https://cookie-photograph-isaac-glenn.trycloudflare.com` 在约 15 秒后访问 `/api/auth/bootstrap` 返回 200，证明隧道真实可达。
- 连续创建 quick tunnel 后 Cloudflare 返回 429 限流，`cloudflared` 退出码 1；属于上游限流，不是产品代码缺陷。
- 本轮创建的真实命名隧道 `kw-ui-audit-20261210-152849`（ID `f911ab97-41a4-42cd-aca9-fd18c412b917`）已在测试后通过 Cloudflare API 删除，未遗留测试隧道。

## 保留未验证（3 条）

| 任务 | 功能点 | 阻塞事实 |
| --- | --- | --- |
| T07480 | 关闭弹窗 | `Ingest.vue` 全文件检索 `AppModal`、`el-dialog`、`el-drawer`、`dialog`、`modal`、`popover` 均 0 命中；`#/ingest` 页面没有标题所指的「关闭弹窗」控件。文件夹已选列表的 `×` 只是移除已选目录，不是关闭弹窗，不能作为该功能点的通过证据。 |
| T07558 | 加载项 | 前端全量检索「加载项」0 命中；`DataClean.vue:81` 仅有注释「后台任务进行中的加载态」，页面无可交互的「加载项」控件，无法执行点击与状态断言。 |
| T07569 | 批量删除 | AI 分析判定 `entities/audit-temp.md` 为冗余 1；确认「永久删除」后返回 `{"deleted":["entities/audit-temp.md"],"errors":[]}`，磁盘文件已删除；但紧接着的 `GET /api/data-clean/pages?fields=lean` 仍返回包含该页的旧 2 页列表，页面「页面总数」仍为 2。等待后手动「重新扫描」才变为 1 页。删除动作成功但删除后的自动刷新读到旧缓存，未满足「页面状态正确刷新」。证据：`T07569-after-auto-refresh.png`、`T07569-manual-rescan.png`、`T07569-result.json`。 |

## 缺环境任务（未处理）

- `T06811`、`T06812` 保持 `todo + archived=false`，本轮未修改、未归档。

## 复现要点

- T07569 复现：`D:\code\kw_ui_audit3_20261210\probe_T07569.py`；结果见本目录 `T07569-result.json`。关键时序：DELETE 200 → 立即 GET 旧列表 → 约 2 秒后 GET 新列表。
- T07656/T07657：`probe_T07656_T07657.py`；结果见 `T07656_T07657-result.json`。
- T07662/T07663：`probe_T07662_T07663.py`；结果见 `T07662_T07663-result.json`。
- 上述脚本与临时 vault、浏览器 profile、日志均位于隔离根 `D:\code\kw_ui_audit3_20261210`，任务结束后整体删除，不进入仓库。
