# SonarQube 基线扫描报告（修复前）

- 生成时间：2026-11-27 00:5x（本地 UTC+8）
- 扫描对象：`D:\code\otherProjects\KarpathyWiki`（monorepo：api / frontend / wiki-harness）
- SonarQube：Community Build 26.1.0.118079，`http://127.0.0.1:9000`
- Scanner：`D:\code\sonar\sonar-scanner-8.0.1.6346-windows-x64\bin\sonar-scanner.bat`
- 执行方式：无 MCP 工具可用（tool_search 未命中）→ 降级为 sonar-scanner CLI + Sonar HTTP API 匿名读；分析令牌仅含 provisioning + scan 权限，`/api/issues/*` 写操作 403，故 issue 状态流转在 Web 端完成/由本项目报告披露
- 质量政策基线：沿用仓库既有 `sonar-project.properties`（历史技术债口径），仅做功能性修正（见修复报告）

## 一、总体指标（首次扫描，修复前）

| 指标 | api (`karpathy_wiki_api`) | web (`karpathy_wiki_web`) | harness (`karpathy_wiki_harness`) |
|---|---|---|---|
| ncloc | 29550 | 58942 | 1620 |
| files | 143 | 173 | 16 |
| bugs | 2 | 11 | 0 |
| vulnerabilities | 0 | 0 | 0 |
| code_smells | 34 | 34 | 31 |
| security_hotspots (TO_REVIEW) | 61 | 16 | 2 |
| duplicated_lines_density | 2.0% | 1.4% | — |
| complexity | 7357 | 7076 | 335 |
| sqale_index | 271 min | 241 min | 190 min |

## 二、未关闭问题（OPEN / CONFIRMED / REOPENED）

| 项目 | 未清总数 | BLOCKER | CRITICAL | MAJOR | MINOR | INFO |
|---|---|---|---|---|---|---|
| api | 36 | 0 | 10 | 13 | 13 | 0 |
| web | 45 | 0 | 12 | 20 | 13 | 0 |
| harness | 31 | 0 | 5 | 16 | 10 | 0 |

## 三、五维度覆盖口径

| 维度 | 对应 Sonar 类型 | 基线结果摘要 |
|---|---|---|
| 代码规范 | CODE_SMELL（S1xxx/S6xxx/S7xxx） | 三项目共 99 条，集中在 S2933（成员可 readonly）、S3358（嵌套三元）、S3776（认知复杂度过高）、S1121/S1128/S1854/S7735 等 |
| 潜在 Bug | BUG（S19xx/S58xx/S65xx/S77xx） | api 2 条（S1994 循环计数）、web 11 条（S5850 正则、S6582 可选链、S3735 空 void 等） |
| 安全漏洞 | VULNERABILITY | 三项目均 0 条 |
| 安全热点 | SECURITY_HOTSPOT | api 61 / web 16 / harness 2，全部 TO_REVIEW（如 `src/auth/user-store.ts` 潜在硬编码口令）；令牌无权限改状态，逐条复核结论见修复报告 |
| 性能/复杂度 | S3776 认知复杂度、S6606、S7766、S1940 等 | S3776 为最大来源（api 约 12 条、web 约 10 条、harness 2 条），复杂度合计 14768 |

## 四、原始证据

- 原始扫描日志与问题明细导出已作为过程产物清理；本报告保留基线指标、问题分布和修复前结论。
- 备注：`api` 首次扫描曾因 D: 磁盘仅剩 0.69GB 报 `Unable to write messages ... coverages-*.pb`，清理 `.scannerwork` 后重扫；此为环境限制，非代码问题。
