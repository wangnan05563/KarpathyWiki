# KarpathyWiki 四期 2026-12-08 核验证据

本目录记录 T08596 / T08599（桌面托盘）与 v20261206-2 UI 功能点用例的本轮实测证据。

## 1. 托盘右键菜单（T08596 / T08599）

- 产物：`release/app/karpathy-wiki/KarpathyWikiTray.exe`（静默宿主）+ `karpathy-wiki.exe`（端口 3000 服务端）。
- 托盘图标位于 Windows 11 通知区溢出浮层：`NotifyIconOverflowWindow` = (1110,780,300,240)，图标项 `Karpathy Wiki` = (1230,960,60,60)。
- 右键菜单三项：`打开 Karpathy Wiki`（加粗）/ `打开日志目录` / `退出`，见 `tray-menu.png`。
- 「打开」：`tray.log` 2026-12-08 02:37:58.952 `已打开主界面：http://localhost:3000/`；Edge 打开 `Karpathy AI 知识库 / 请登录以继续`，服务端 `GET /` 200、`/wiki/assets/*` 200、`/wiki/api/auth/bootstrap` 200；截图 `tray-open-browser.jpg`。
- 「打开日志目录」：资源管理器窗口标题 `logs`（`CabinetWClass`），截图 `tray-open-logdir.jpg`。
- 「退出」：2026-12-08 02:40:58.906 `收到退出请求，开始结束服务进程树。` → `结束服务进程 PID=76584` → 02:41:03.029 `退出清理完成，结束 1 个服务进程。`；复核两个进程均不存在、TCP 3000 CLOSED。
- 推送：`git push origin main` 成功（`30bbf41..02a92c2`），远端 main = `02a92c2`；已在 T08596/T08599 关联 git commit。

## 2. UI 功能点用例（v20261206-2）

- 隔离实例：`LOCALAPPDATA=C:\pyfix_tmp\kw_ui` + SEA `karpathy-wiki.exe`（端口 3100，用户/数据为副本，不触生产），Edge headless 1600×1000，admin 登录。
- 覆盖：16 个页面（仪表盘/知识浏览/知识问答/知识图谱/投递资料/编译进度/发布工作台/体检中心/页面质量清洗/缓存与日志清理/配置中心/内网穿透/用户管理/技能管理/帮助文档/关于）逐页枚举可见控件；对 84 条功能点尝试定位并执行点击/录入。
- 结果：22 条取得可观测通过（13 条表单填写：正向录入 + 空值/300 字符/重复写入；9 条导航/视图切换/关闭弹窗），已在 MTask 标 `done+verified`。
- 其余 242 条保持 `done+verified=false`：控件依赖前置弹窗/数据（如发布空间创建后的操作、体检修复队列、批量清洗）或属破坏性/外部副作用操作，按 GUI 交互类规则留人工抽查，任务 `handle_result` 已追加本轮“GUI 点击巡检/断言”节。
- 说明：本轮未改动产品代码；个别“保存/测试”类按钮点击后仅确认无运行时错误，未观测服务端持久化结果，故未据此标 verified。
