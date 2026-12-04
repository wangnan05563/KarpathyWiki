# 快速上手指南

Karpathy-AI + Obsidian 知识库 —— 从安装到跑通第一次问答，以及管理员日常维护。

> 本指南面向 Windows 用户（PowerShell）。macOS/Linux 可参照 `scripts/install.ps1` 的逻辑手动执行。
> 界面用词以《[术语表](glossary.md)》为准：**菜单名 = 页标题 = 帮助文档条目名**。
> 三期变更总览见《[wiki三期 发布说明](evidence/releases/wiki-phase-3-release-record.md)》。

---

## 1. 环境要求

| 依赖 | 版本 | 说明 |
| --- | --- | --- |
| Node.js | >= 18 | https://nodejs.org ；发布脚本会用 `scripts/config.json` 里配置的 node 路径 |
| 包管理器 | pnpm 或 npm | 未装 pnpm 时脚本自动回退 npm |
| LLM API Key | — | DeepSeek / 智谱 GLM / 通义千问 等任选其一，按模型厂商要求填写 |

引擎为内置 `@wiki/harness`（LLM + 工具循环 + 预算 + 重试 + 状态持久化），无需外部 CLI。

## 2. 安装与初始化

```powershell
cd karpathy-wiki
.\scripts\install.ps1
```

脚本依次完成：检查 Node 版本 → 安装根目录 / `@wiki/harness` / 前后端依赖 → 初始化知识库目录 → 向导式配置。

向导结束后落两份文件，职责不同（这是本项目的安全基线，见 §6）：

| 文件 | 存什么 |
| --- | --- |
| `api/config.json` | 模型、知识库路径、预算、端口等配置（**不含** API Key 明文） |
| `api/.env` | 实际的 API Key（已被 `.gitignore` 忽略，不入仓库） |

知识库目录在 **`data/vault/`**（相对 `api/` 为 `../data/vault`）：

```
data/vault/
├── entities/  concepts/  comparisons/  queries/  qa/  solutions/   ← 计入「页面总数」的 6 个目录
├── drafts/     编译产出但尚未发布的中间状态（不计入页面总数）
├── raw/        投递进来的原始资料备份（不是页面）
├── SCHEMA.md   结构规范，编译时按它抽取
├── index.md    索引   log.md  操作日志
```

> 只有上面 6 个目录里的 `.md` 算「页面」；`test-*.md`、`proxy-test*.md` 这类联调遗留文件会被自动排除。
> 页面质量清洗、仪表盘、知识图谱三处的数字都来自这一份口径。

## 3. 启动

### 开发模式

```powershell
.\scripts\start.ps1        # 前后端各开一个终端
# 或分开：pnpm dev:api  /  pnpm dev:web   （未装 pnpm 用 npm run dev:api / npm run dev:web）
```

| 服务 | 地址 |
| --- | --- |
| 前端 | **http://localhost:5173/wiki/** （注意带 `/wiki/` 前缀，直接开 5173 根路径是空的） |
| 后端 API | http://localhost:3000 |
| 健康检查 | http://localhost:3000/health |

### 生产/发布模式

前端构建成 SPA、部署后由后端一并在 **http://localhost:3000/wiki/** 提供。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\publish-wiki.ps1 -DryRun   # 先看要执行什么
scripts\一键发布.bat                                                                    # 按需打包 → 门禁 → 构建 → 部署 → 重启 → 健康检查 → 发布 Release
```

安装包缺失时会**自动联动** `scripts\build-exe.ps1` 打好最新包再发布（build-exe 会 bump patch 版本号，
脚本打完会重新读版本号继续）；发布说明缺失时自动生成草稿（`release-notes-<版本>.md`，可覆盖后重发）。
想保持「缺件即阻断」的旧行为：加 `-NoAutoBuild`（不打）或 `-StrictNotes`（不写草稿）。
本轮已独立跑过双侧门禁时，加 `-SkipGate` 可跳过发布门禁；该开关会**同步透传**给自动打包的
`build-exe.ps1`，否则打包内部仍会把两侧 gate 再跑一遍。

生产服务的启动命令由 `scripts/config.json` 的 `publish.prod_start` 配置：默认用解析到的
`node.exe` 直接执行 `api/node_modules/tsx/dist/cli.mjs src/index.ts`（工作目录 `api`）。
不再走 `pnpm --filter @karpathy-wiki/api exec -- tsx`——步骤 5/7 在隐藏 `cmd.exe` 中启动时，
pnpm recursive exec 不会把 `api/node_modules/.bin` 注入 PATH，会报
`'tsx' 不是内部或外部命令` 并让端口 3000 永远等不到就绪。日志见 `logs/publish-prod.log`。

发布前后的核对项（含「重启后页面总数两处一致」）见《[验收报告与发布检查清单](evidence/releases/wiki-phase-3-release-record.md)》。

## 4. 界面导航

左侧菜单分 4 组、共 15 项。没有权限的项不会显示，因此普通用户看到的组会更少。

| 组 | 菜单 |
| --- | --- |
| 知识 | 仪表盘 · 知识浏览 · 知识问答 · 知识图谱 |
| 生产 | 投递资料 · 编译进度 |
| 运维 | 体检中心 · 缓存与日志清理 · 页面质量清洗 |
| 系统 | 配置中心 · 内网穿透 · 用户管理 · 技能管理 · 帮助文档 · 关于 |

登录口令由部署时预置的管理员账号提供，**首次登录会被强制修改**；未改密前页面顶部会持续显示告警。
忘记密码没有自助重置入口，请联系管理员在「用户管理」里重置。

## 5. 第一次跑通（约 15 分钟）

1. **配置模型**：配置中心 → `AI 服务`，选预设、填 API Key、保存。该页会标出这一项是「即时生效 / 热加载 / 需重启」，需重启时按页顶提示处理。
2. **投递资料**：投递资料页，拖入 `.md` 或粘贴 URL / 纯文本 → 点「开始编译」（悬停说明会写清这次编译哪些内容、多少个页面）。
3. **看进度**：编译进度页按中文阶段显示：存档原始资料 → 读取结构规范 → 抽取要点 → 生成页面 → 更新索引 → 记录日志 → 收尾。
4. **提问**：知识问答页输入问题，回答基于本地页面并带 `[[页面名]]` 引用；输入框上方常驻显示当前使用的模型。
5. **回看结构**：知识浏览看页面树，知识图谱看关联网络（默认取连接度最高的若干页面，可搜索定位）。

## 6. 管理员日常

| 要做的事 | 去哪 | 注意 |
| --- | --- | --- |
| 查知识库结构问题并批量修 | 体检中心 | 问题可搜索/多选/分页；批量修复是后台作业，能暂停、继续、取消，中断不丢进度 |
| 清运行产生的缓存与日志 | 缓存与日志清理 | 页顶「仅预览（不实际执行）」默认开启；关掉才会真删，且仍会二次确认 |
| 处理页面质量（缺元信息、标题重复、无出链、字数过短、读取失败） | 页面质量清洗 | 只动知识库页面内容，与上面那页职责不同 |
| 管账户 | 用户管理 | 不能删除自己、不能禁用最后一个管理员 |
| 让外部访问本机 | 内网穿透 | 先跑「前置条件自检」，按「已满足 / 未满足 / 待确认」处理后再启动；失败原因直接显示在页面上 |

## 7. 常见问题

**Q1：改了代码/配置，页面却还是老样子？**
后端进程不会热载已启动实例里的模块改动。重启服务后再看——尤其是页面总数、口径类改动。

**Q2：仪表盘和页面质量清洗显示的页面数不一样？**
两边同源，正常情况下必然一致。若不一致，先按 Q1 重启；重启后仍不同请附上截图与版本号提交问题。

**Q3：打开 http://localhost:5173 是空白？**
少了 `/wiki/` 前缀，正确地址是 http://localhost:5173/wiki/ 。

**Q4：问答报 401 / Key 无效？**
检查 `api/.env` 里对应变量名的 Key（`api/config.json` 的 `llm.apiKeyRef` 指定变量名），改完重启后端。

**Q5：编译完成但没生成页面？**
多为 LLM 调用失败。看后端日志与编译进度页的错误摘要，确认 Key 有效、有配额。

**Q6：想重置知识库？**
先备份 `data/vault/`，删除后重启后端，`VaultService.init()` 会重建目录与默认 `SCHEMA.md`。

**Q7：PowerShell 拦住了脚本？**
```powershell
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass
```

**Q8：升级后关于页一直显示「未启用检查更新」？**
升级安装会原样保留旧 `config.json`，其中 `update.enabled=false` 不会被新版默认值覆盖（也不会静默替你开启外网请求）。打开 `api/config.json`（安装版为 `%LOCALAPPDATA%\KarpathyWiki\config.json`），把 `update` 段改为：
```json
{ "enabled": true, "githubRepo": "wangnan05563/KarpathyWiki" }
```
重启服务后关于页会重新查询 GitHub Releases。若显示「未配置更新通道」，说明已启用但 `githubRepo` 与 `manifestUrl` 都为空；若显示「检查失败」，则是远端不可达，可稍后重试。

## 8. 项目结构

```
karpathy-wiki/
├── frontend/          前端（Vue 3 + Vite + Element Plus），base = /wiki/
├── api/               后端（Fastify）
│   ├── src/routes/        REST 路由
│   ├── src/workflows/     编译 / 问答 / 批量修复作业
│   ├── src/vault/         知识库文件服务（page-scope.ts 是页面口径的单一来源）
│   ├── src/auth/          账户与权限
│   ├── config.json        配置（不含 Key）
│   └── .env               API Key（不入仓库）
├── data/vault/        知识库内容（页面、草稿、原始资料）
├── release/spa/       前端构建产物（发布时部署）
├── scripts/           安装 / 启动 / 构建 / 发布 / 版本号
```

项目文档统一存放在仓库根目录的 `docs/`。

## 9. 延伸阅读

- 每个菜单能做什么、怎么用：应用内「帮助文档」（与页面逐项对照，比本文更细）
- 术语与命名口径：《[术语表](glossary.md)》
- 三期改了什么：《[发布说明](evidence/releases/wiki-phase-3-release-record.md)》
- 交付与架构：《[DELIVERY.md](evidence/delivery/karpathy-wiki-delivery-v2.md)》
