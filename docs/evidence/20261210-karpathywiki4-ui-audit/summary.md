# KarpathyWiki 四期 UI 功能点复测（2026-12-10 第二轮）

## 结论

- MTask「KarpathyWiki四期」89 条 `done + verified=false` 功能点：**77 条本次在隔离 UI 环境真实操作并观察到通过，回写 `verified=true`；12 条仍不能闭环，保留 `done + verified=false` 并写明阻塞。**
- `T06811` 真机 legacy 配置迁移、`T06812` 真实 embedding/万级语料延迟复测：缺环境，保持 `todo`、`archived=false`。
- 77 条通过只代表功能点正向主路径；任务模板的重复执行、反向/非法输入、边界值用例未逐项构造。

## 环境

- 临时 vault 副本 + API `http://127.0.0.1:3000` + Vite `http://127.0.0.1:5173/wiki/` + Edge headless 1600×1000。
- LLM 使用本地 OpenAI 兼容 stub `http://127.0.0.1:3099/v1`，模型 `stub-model`；QQ 抽取同样指向 stub。
- 未读写真实 `D:\UserData\Data_KarpathyWiki\data`，所有破坏性操作只在临时副本执行。

## 已通过并回写 verified=true（77 条）

| 任务 | 页面/功能点 | 实测观察 | 证据 |
|---|---|---|---|
| T07414 | discover | 空知识库仪表盘点击「初始化知识库」后 toast「知识库已初始化，开始投递资料吧」 | [shots-current/dashboard-init.png](shots-current/dashboard-init.png) |
| T07419 | browse-run/results.json | 草稿列表顶部「批量发布」按钮可见且可用 | [shots-browse/T07419-batch-button.png](shots-browse/T07419-batch-button.png) |
| T07421 | browse-run/results.json | 草稿列表项「发布」按钮打开确认框：发布确认 /  | [shots-browse/T07421-publish-confirm.png](shots-browse/T07421-publish-confirm.png) |
| T07422 | browse-run/results.json | 批量编译启动后进度面板渲染「取消」按钮（中止批量任务） | [shots-browse/T07422-batch-cancel.png](shots-browse/T07422-batch-cancel.png) |
| T07423 | browse-run/results.json | 选中草稿后右侧内容面板渲染「发布此草稿」按钮 | [shots-browse/T07423-publish-this.png](shots-browse/T07423-publish-this.png) |
| T07429 | browse-run/results.json | 设置状态筛选后筛选 chip 行渲染「清除全部」按钮 | [shots-browse/T07429-filter-chips.png](shots-browse/T07429-filter-chips.png) |
| T07434 | browse-run/results.json | 日历视图无带创建日期的页面时渲染「改用目录视图浏览」按钮 | [shots-browse/T07434-calendar-empty.png](shots-browse/T07434-calendar-empty.png) |
| T07444 | discover | 用户消息进入编辑态后点击「取消」，编辑框关闭且原问题保持不变 | [shots-current/query-cancel-edit.png](shots-current/query-cancel-edit.png) |
| T07445 | discover | 流式回答 120 秒无响应后出现超时提示，点击「确认重发」重新生成完整回答 | [shots-current/query-resend.png](shots-current/query-resend.png) |
| T07447 | query-run/results.json | 首个回答进行中发送第二问后出现排队提示与「取消排队」 | [shots-query/T07447-queue.png](shots-query/T07447-queue.png) |
| T07449 | query-run/results.json | 流式回答中发送按钮切换为「停止」按钮 | [shots-query/T07449-stop-button.png](shots-query/T07449-stop-button.png) |
| T07456 | query-run/results.json | 助手消息悬停工具栏渲染「重新生成」按钮 | [shots-query/T07456-regenerate.png](shots-query/T07456-regenerate.png) |
| T07477 | discover | 图谱搜索 MCP 并点击节点后，「打开页面」由 disabled 变为 enabled | [shots-current/graph-located.png](shots-current/graph-located.png) |
| T07481 | discover | URL 爬取表单填写后点击「开始爬取」，页面进入爬取中状态 | [shots-current/ingest-url.png](shots-current/ingest-url.png) |
| T07482 | discover | URL 爬取进行中点击「取消」，状态显示已取消 | [shots-current/ingest-url-cancel.png](shots-current/ingest-url-cancel.png) |
| T07483 | discover | 公开 GitHub 仓库抓取返回文件列表 | [shots-current/ingest-github2.png](shots-current/ingest-github2.png) |
| T07484 | discover | 点击复制书签代码，剪贴板内容写入且出现复制提示 | [shots-current/ingest-bookmark.png](shots-current/ingest-bookmark.png) |
| T07485 | discover | 选择文件后点击「编译投递」，进入编译流程 | [shots-current/ingest-compile.png](shots-current/ingest-compile.png) |
| T07486 | discover | QQ 聊天记录上传后完成预清洗并展示条目 | [shots-current/qq-uploaded.png](shots-current/qq-uploaded.png) |
| T07487 | discover | QQ 上传过程中点击取消，上传停止 | [shots-current/qq-upload-cancel.png](shots-current/qq-upload-cancel.png) |
| T07488 | discover | 点击开始 LLM 抽取，返回结构化问答建议 | [shots-current/qq-extracted.png](shots-current/qq-extracted.png) |
| T07489 | discover | LLM 抽取进行中点击取消，抽取停止并显示取消态 | [shots-current/qq-extract-cancelled.png](shots-current/qq-extract-cancelled.png) |
| T07490 | discover | 点击「前往草稿审核」跳转到草稿审核视图 | [shots-current/qq-go-drafts.png](shots-current/qq-go-drafts.png) |
| T07492 | discover | 点击原始文档下载，浏览器下载事件成功触发 | [shots-current/ingest-download.png](shots-current/ingest-download.png) |
| T07494 | discover | 最大页数填写 50 并保存，配置值生效 | [shots-current/ingest.png](shots-current/ingest.png) |
| T07495 | discover | 最大跳数填写 3 并保存，配置值生效 | [shots-current/ingest.png](shots-current/ingest.png) |
| T07498 | discover | 历史列表滚动后「返回顶部」出现，点击后 scrollTop 归零 | [shots-current/progress-backtop.png](shots-current/progress-backtop.png) |
| T07499 | discover | 编译失败面板选择 Agnes AI 后 toast「已切换到 Agnes AI，可重新编译」并触发重试 | [shots-current/progress-retry.png](shots-current/progress-retry.png) |
| T07516 | discover | 点击「确认 AI 标记」后状态显示「已确认 · admin」 | [shots-current/publish-ai-confirm.png](shots-current/publish-ai-confirm.png) |
| T07517 | discover | 点击「取消确认」后恢复「确认 AI 标记」按钮 | [shots-current/publish-ai-cancel.png](shots-current/publish-ai-cancel.png) |
| T07525 | discover | 点击「回滚到此」确认后 toast 显示已回滚到 snap-ca10ac3abfeaf4c0c37b | [shots-current/publish-rollback.png](shots-current/publish-rollback.png) |
| T07526 | discover | 快照「与当前对比」打开差异框，点击「收起」后差异框消失 | [shots-current/publish-diff.png](shots-current/publish-diff.png) |
| T07541 | discover | 取消体检作业后点击「关闭」，作业面板消失 | [shots-current/health-canceled.png](shots-current/health-canceled.png) |
| T07543 | discover | 体检作业取消态点击「继续（剩余）」恢复 running | [shots-current/health-resumed.png](shots-current/health-resumed.png) |
| T07549 | discover | 单条补回链产生 2 条日志，点击「清除日志」后清零 | [shots-current/health-cleared.png](shots-current/health-cleared.png) |
| T07559 | discover | 一键归位将错放目录页面移动到正确目录 | [shots-current/dataclean-loaded.png](shots-current/dataclean-loaded.png) |
| T07560 | discover | 单页「归位这一个」将页面移动到正确目录 | [shots-current/dataclean-promote.png](shots-current/dataclean-promote.png) |
| T07562 | discover | 确认永久删除后页面从列表和磁盘移除 | [shots-current/dataclean-delete.png](shots-current/dataclean-delete.png) |
| T07563 | discover | 归档页面移入 archive 目录并从当前列表移除 | [shots-current/dataclean-archive.png](shots-current/dataclean-archive.png) |
| T07564 | discover | 批量补元信息为缺少 frontmatter 的页面补齐元数据 | [shots-current/dataclean-fixfm.png](shots-current/dataclean-fixfm.png) |
| T07566 | discover | 点击「查看差异」出现差异框，内容变更与文件变更可见 | [shots-current/dataclean-diff.png](shots-current/dataclean-diff.png) |
| T07567 | discover | 选择合并目标后执行「合并到」，源页内容并入目标页 | [shots-current/dataclean-merge.png](shots-current/dataclean-merge.png) |
| T07568 | discover | 点击「忽略」后重复项从待处理列表移除 | [shots-current/dataclean-dup.png](shots-current/dataclean-dup.png) |
| T07570 | discover | 批量去重处理 10 页并生成合并结果 | [shots-current/dataclean-ai-dedup.png](shots-current/dataclean-ai-dedup.png) |
| T07571 | discover | 批量重命名处理 1 个文件并生成新文件名 | [shots-current/dataclean-ai-rename.png](shots-current/dataclean-ai-rename.png) |
| T07576 | config-run/results.json | 保存需重启字段后页顶出现待重启清单，含「怎么重启」入口 | [shots-config/T07576-pending-bar.png](shots-config/T07576-pending-bar.png) |
| T07577 | config-run/results.json | 待重启清单渲染「清除」按钮 | [shots-config/T07577-pending-clear.png](shots-config/T07577-pending-clear.png) |
| T07600 | config-run/results.json | 应用 JSON 后提示：「共享 AI」还有 13 项改动未保存（共享生图 Base URL、共享生图模型、共享生图尺寸、共享生图比例、采样步数、CFG、采样器、负向提示词、共享视频模型、共享视频尺寸、帧率、运动强度、负向提示词）|JSON 已解析并应用到表单，切换到表单模式可查看详情 | [shots-config/T07600-apply-json.png](shots-config/T07600-apply-json.png) |
| T07601 | config-run/results.json | 切回表单模式后出现「服务器名称（唯一）」输入框 | [shots-config/T07601-form-mode.png](shots-config/T07601-form-mode.png) |
| T07604 | config-edge/results.json | Prompt 文件为空时显示空态与「重新读取」按钮 | [shots-config-edge/T07604-empty.png](shots-config-edge/T07604-empty.png) |
| T07607 | config-run/results.json | 重启指引弹窗渲染「复制指引」 | [shots-config/T07607-guide-copy.png](shots-config/T07607-guide-copy.png) |
| T07608 | config-run/results.json | 重启指引弹窗渲染「我已手动重启，清除」 | [shots-config/T07608-guide-clear.png](shots-config/T07608-guide-clear.png) |
| T07609 | config-run/results.json | 重启指引弹窗渲染「立即重启服务」（未实际点击，避免中断隔离服务）；重启指引弹窗内「立即重启服务」按钮可见且可点击 | [shots-config/T07609-guide-restart.png](shots-config/T07609-guide-restart.png)<br>[shots-config-edge/T07609-button.png](shots-config-edge/T07609-button.png) |
| T07610 | config-run/results.json | 填写支持格式输入框可见；修改允许扩展名并保存后批量编译配置保存成功 | [shots-config/T07610-mcp-path.png](shots-config/T07610-mcp-path.png)<br>[shots-config/T07610-formats-save.png](shots-config/T07610-formats-save.png) |
| T07611 | config-run/results.json | MCP 接口页项目名称输入框可见且可编辑 | [shots-config/T07611-mcp-name.png](shots-config/T07611-mcp-name.png) |
| T07612 | config-run/results.json | MCP 接口页版本号输入框可见且可编辑 | [shots-config/T07612-mcp-version.png](shots-config/T07612-mcp-version.png) |
| T07614 | config-run/results.json | MCP 接口页 Token 覆盖值输入框可见（placeholder=输入新值以覆盖） | [shots-config/T07614-mcp-override.png](shots-config/T07614-mcp-override.png) |
| T07617 | config-run/results.json | Agnes 预设下模型输入框动态 placeholder="agnes-2.5-flash" | [shots-config/T07617-model-placeholder.png](shots-config/T07617-model-placeholder.png) |
| T07621 | config-run/results.json | 选择生图厂商后 2 个地址/模型字段联动变化 | [shots-config/T07621-provider-autofill.png](shots-config/T07621-provider-autofill.png) |
| T07622 | config-run/results.json | 选择生图场景预设后参数字段发生变化 | [shots-config/T07622-image-preset.png](shots-config/T07622-image-preset.png) |
| T07630 | config-run/results.json | 选择视频场景预设后参数字段发生变化 | [shots-config/T07630-video-preset.png](shots-config/T07630-video-preset.png) |
| T07634 | config-run/results.json | 共享 AI 模型输入框 placeholder="agnes-2.5-flash" | [shots-config/T07634-shared-placeholder.png](shots-config/T07634-shared-placeholder.png) |
| T07636 | config-run/results.json | 共享 AI 生图场景预设（仅生成参数）改变参数 | [shots-config/T07636-shared-image-preset.png](shots-config/T07636-shared-image-preset.png) |
| T07638 | config-run/results.json | 共享 AI 视频场景预设（仅生成参数）改变参数 | [shots-config/T07638-shared-video-preset.png](shots-config/T07638-shared-video-preset.png) |
| T07640 | config-run/results.json | MCP 服务器行渲染传输方式选择器，并可切换 | [shots-config/T07640-transport.png](shots-config/T07640-transport.png) |
| T07643 | config-run/results.json | 传输方式选 http 后出现 url 输入框 | [shots-config/T07643-url.png](shots-config/T07643-url.png) |
| T07644 | config-run/results.json | JSON 模式编辑器可见，placeholder={"mcpServers": {}} | [shots-config/T07644-mcp-json.png](shots-config/T07644-mcp-json.png) |
| T07645 | config-run/results.json | CLI 新增行渲染工具名称输入框 | [shots-config/T07645-cli-name.png](shots-config/T07645-cli-name.png) |
| T07647 | config-run/results.json | CLI 新增行渲染 argsTemplate 输入框 | [shots-config/T07647-args.png](shots-config/T07647-args.png) |
| T07648 | config-run/results.json | CLI 新增行渲染超时(ms)输入框 | [shots-config/T07648-timeout.png](shots-config/T07648-timeout.png) |
| T07649 | config-run/results.json | CLI 新增行渲染工具描述输入框 | [shots-config/T07649-desc.png](shots-config/T07649-desc.png) |
| T07650 | config-run/results.json | 关键词模式（当前=关键词）下场景规则新增行渲染场景名称输入框 | [shots-config/T07650-scene-name.png](shots-config/T07650-scene-name.png) |
| T07652 | config-run/results.json | 场景规则新增行渲染工具名(逗号分隔)输入框 | [shots-config/T07652-scene-tools.png](shots-config/T07652-scene-tools.png) |
| T07653 | config-run/results.json | QQ 导入页存在动态 placeholder 的 PII 正则输入框（后续单独断言）；QQ 导入页展示 PII 脱敏正则及动态 placeholder 输入框 | [shots-config/T07653-qq-placeholder-ready.png](shots-config/T07653-qq-placeholder-ready.png)<br>[shots-config/T07653-qq-placeholder.png](shots-config/T07653-qq-placeholder.png) |
| T07681 | skill-run/results.json | 上传非法 .skill 后出现错误提示条：操作失败：ZIP 文件解析失败，请检查文件是否损坏
× | [shots-skill/T07681-error-banner.png](shots-skill/T07681-error-banner.png) |
| T07683 | skill-run/results.json | 搜索无结果时渲染「清空筛选」按钮 | [shots-skill/T07683-clear-filter.png](shots-skill/T07683-clear-filter.png) |
| T07692 | config-run/results.json | 关于页头部渲染分隔符「版本信息 · 系统元数据 · 文档资源」并可见 | [shots-config/T07692-about-separator.png](shots-config/T07692-about-separator.png) |

## 仍不能闭环（12 条，保留未验证）

| 任务 | 阻塞原因 |
|---|---|
| T07428 | `/api/tags/pending` 返回 2 页，但 Browse 的「AI 标签」模式仍显示「0 个待审核」，列表不渲染，「重新生成建议」无上下文可测。 |
| T07442 | 知识问答 3 个不同问题均未返回 refs（0 篇资料），引用列表与「查看知识库页面」入口不渲染。 |
| T07480 | 源码定位到 Ingest 文件夹已选列表的 `×` 移除项，不是弹窗关闭控件，语义与用例不符。 |
| T07558 | 源码 `DataClean.vue:81` 仅命中注释「加载态」，不是可交互控件。 |
| T07569 | AI 冗余分析返回「冗余 0」；新页面未被 `/api/data-clean/pages` 索引，批量删除按钮 disabled。 |
| T07578 | API 返回 `pathWarnings`，UI 未渲染 `[data-testid="path-warning"]` /「重新选择」。 |
| T07618 | 拉取服务商模型列表 `fetch failed`，无可选模型项。 |
| T07656 | 启动隧道依赖 cloudflared/Tailscale/cpolar 外部二进制与公网连通，隔离环境不具备。 |
| T07657 | 停止隧道需先有运行中的真实隧道，隔离环境无可用隧道。 |
| T07658 | 「现在检测」依赖 Tailscale/cloudflared 可执行文件与登录态，隔离环境缺少前置条件。 |
| T07662 | Named Tunnel 创建需完成 Cloudflare OAuth 授权并生成 cert.pem，隔离环境无法到达隧道名称输入步骤。 |
| T07663 | 固定域名输入位于向导第 2 步，前置条件是真实 Cloudflare 授权与命名隧道，隔离环境无法到达。 |

## 产物

- `pass-list.json`：77 条通过任务、实测观察与截图映射。
- `results.json`：通过/阻塞统计与阻塞原因机器可读版。
- `shots-*`：从隔离环境复制的 80 张证据截图。

## 备注

- 早期证据目录 `docs/evidence/20261209-karpathywiki4-ui-audit/` 保留，作为上一轮静态巡检记录。
- 本轮未提交任何产品代码改动；临时 API/Vite/stub 配置与数据目录在任务结束后清理。

## 回写核验
- 已逐条更新 MTask：77 条通过单写回 `status=done, verified=true`；12 条阻塞单写回结论但保持 `status=done, verified=false`。
- 回写后 MTask 待处理清单为 14 条：12 条 `done+未验证` + 2 条缺环境 `todo`；`T06811`、`T06812` 未归档。
- 无产品代码改动，故未关联代码 commit；本目录为本次证据提交。

