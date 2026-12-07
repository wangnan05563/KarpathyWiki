# 桌面端托盘与静默启动（T08596）

## 目标

- 发布版从快捷方式启动时**不出现 CMD/终端窗口**；
- 启动后只保留系统托盘图标，主界面按需打开；
- 托盘右键菜单提供「打开 Karpathy Wiki」「打开日志目录」「退出」，双击图标等同「打开」；
- 退出时结束整个服务进程树（含服务端「受控重启」拉起的副本），端口随之释放。

## 形态

桌面端仍是「本地 Fastify 服务 + 浏览器界面」，没有原生窗口。因此：

| 托盘动作 | 实际行为 |
| --- | --- |
| 双击 / 「打开 Karpathy Wiki」 | 确认服务在线（必要时重新拉起），打开默认浏览器到 `http://localhost:<port>/` |
| 「打开日志目录」 | 打开 `%LOCALAPPDATA%\KarpathyWiki\logs` |
| 「退出」 | `taskkill /F /T` 结束同目录 `karpathy-wiki.exe` 的进程树，隐藏托盘图标并退出 |

`port` 从 `%LOCALAPPDATA%\KarpathyWiki\config.json` 的 `server.port` 读取，缺省 3000。

## 静默实现

`KarpathyWikiTray.exe` 是 .NET Framework 4.x 的 **winexe**（GUI 子系统，本身无控制台），由构建脚本用 Windows 自带的 `csc.exe` 编译，不额外分发运行时。

拉起服务端时：

- `UseShellExecute=false` + `CreateNoWindow=true` + 重定向 stdout/stderr；
- 注入环境变量 `KW_NO_OPEN_BROWSER=1`，服务端启动时不再自动弹浏览器；
- 服务端标准输出/错误写入 `%LOCALAPPDATA%\KarpathyWiki\logs\tray.log`（5 MB 轮转，保留 `.1`）。

服务端 `api/src/index.ts` 的 `openBrowser()` 识别 `KW_NO_OPEN_BROWSER=1` 后跳过自动打开，其它启动方式行为不变。

## 构建

`scripts/build-exe.ps1` 新增 `[6b]` 步骤：

- 源码：`desktop/KarpathyWikiTray/Program.cs`
- 输出：`release/app/karpathy-wiki/KarpathyWikiTray.exe`
- 图标：`assets/app.ico`（同时复制到产物目录供托盘运行时读取）
- 编译失败即中止发布，避免产出「有服务端、没托盘」的半成品。

安装器 `installer.iss` 已改为：

- 安装/启动 `KarpathyWikiTray.exe`；
- 开始菜单与桌面快捷方式指向托盘宿主；
- `karpathy-wiki.exe` 仍随包安装，供命令行/排障直接运行。

## 验证清单

1. 资源管理器查看 `KarpathyWikiTray.exe` 属性 → 子系统为「Windows GUI」，双击不弹 CMD。
2. 启动托盘后：任务管理器可见 `KarpathyWikiTray.exe` 与 `karpathy-wiki.exe`，两者 `MainWindowHandle=0`（无可见控制台窗口）。
3. 右键托盘：菜单含「打开 Karpathy Wiki / 打开日志目录 / 退出」；双击图标打开浏览器主界面。
4. 点击「退出」后：两个进程均消失，`Get-NetTCPConnection -LocalPort 3000` 无监听。
5. 重复双击托盘 exe：不产生第二个托盘实例（单实例 Mutex），只触发一次「打开」。
6. `tray.log` 可看到启动、就绪、打开、退出四类记录。

## 排障

- **托盘图标不出现**：查看 `%LOCALAPPDATA%\KarpathyWiki\logs\tray.log` 是否有「托盘宿主启动」；被杀软拦截时需加白名单。
- **提示端口被占用**：说明 3000 被其它程序占用，且不是 Karpathy Wiki 进程；关闭占用程序或改 `config.json` 的 `server.port`。
- **打开是空白/404**：确认 `karpathy-wiki.exe` 与 `public/` 同目录完整；日志中应有「服务已就绪」。
- **退出后端口仍占用**：检查是否有其它安装目录的 `karpathy-wiki.exe` 在跑（托盘只回收同目录实例）。
