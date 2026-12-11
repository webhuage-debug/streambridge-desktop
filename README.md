# StreamBridge Desktop 0.1

Windows 开发预览。用于在应用内通过 SSH 连接已经部署的 StreamBridge 后台，登录后读取直播源、直播源转推、服务器资源和近期操作事件。界面沿用已评审的仪表盘流程。

## 桌面安装包

[GitHub Actions 构建](https://github.com/webhuage-debug/streambridge-desktop/actions/workflows/desktop.yml)在各自系统的运行器上生成并校验安装包。登录有仓库权限的 GitHub 账号，打开成功的运行记录，在 **Artifacts** 下载对应平台。

| 系统 | 架构 | 安装包 |
| --- | --- | --- |
| Windows | x64 | NSIS 安装程序 `.exe` |
| macOS | Apple Silicon、Intel | 对应架构的 `.dmg` |
| Linux | x64 | `.AppImage` |

当前产物用于内部试用。Windows 安装包无发行证书签名，macOS 使用临时签名且未进行 Apple 公证。每个包附带 SHA-256。推送 `main` 或手动触发仅生成构建产物。推送与 `package.json` 版本一致的 `v*` 标签时，四个构建全部通过并复核校验值后才创建 GitHub 预发行版。

## 启动

首次准备开发依赖需要 Node.js 22.12 或以上版本。在本项目目录执行：

```powershell
npm.cmd ci --omit=optional
node node_modules/electron/install.js
```

准备完成后双击 [Start-StreamBridge.cmd](./Start-StreamBridge.cmd)，或在项目目录执行 `npm.cmd start`。

## 连接现有后台

1. 在仪表盘内输入 VPS 地址、SSH 端口、服务器用户名和密码，或从本机选择私钥。
2. 填写远端后台端口。现有演示实例使用 `15300`，客户端经 SSH 访问它在 VPS 上的回环地址。
3. 首次连接时核对 SHA-256 指纹，再继续。指纹变化时连接会中止。
4. 使用该服务器的 StreamBridge 管理账号登录。如已启用二步验证，按提示填写验证码。

后台会话驻留在桌面主进程。断开后可在仪表盘查看带时间的最后一次同步数据，重新连接后需要重新登录后台。客户端不需要 Windows OpenSSH 或 FinalShell。

## 已接入的接口

- `/login` 处理后台登录与二步验证。
- `/api/status` 提供直播源和直播源转推数据。
- `/api/server-stats` 提供 CPU、内存、磁盘和 Swap。
- `/api/logs/recent` 提供近期事件。界面显示时间、级别和事件类型。

当前版本的推流统计限于原版状态接口提供的直播源转推。文件任务统计、部署向导、上传和多账号输出属于后续实机开发范围。

## 本机验证

执行 `npm.cmd test`。测试使用回环 SSH 服务和模拟后台，检查首次信任、二步验证、读取状态、断开重连和指纹变化阻断。
