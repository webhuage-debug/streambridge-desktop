# StreamBridge Desktop

在 Windows、macOS 或 Linux 上管理自己的直播服务器。桌面端内置 SSH，负责部署、上传视频、选择平台账号和查看进度。VPS 负责读取素材并持续推流。**上传完成、任务启动后，可以退出桌面端。要结束直播，请在「直播任务」里手动停止。**

[Windows v0.3.16 发布](https://github.com/webhuage-debug/streambridge-desktop/releases/tag/v0.3.16) · [使用手册](docs/USER_GUIDE.md) · [完整开发日志](CHANGELOG.md) · [开发说明](docs/DEVELOPMENT.md) · [测试与验收](docs/TESTING.md) · [构建记录](https://github.com/webhuage-debug/streambridge-desktop/actions/workflows/desktop.yml)

## 下载安装

使用有仓库访问权限的 GitHub 账号登录。根据**操作电脑**选择安装包，服务器单独使用 Linux x86-64。普通用户无需安装 Node.js、Git 或单独的 SSH 客户端。

| 操作电脑 | 可下载版本 | 如何打开 |
| --- | --- | --- |
| Windows x64 | [v0.3.16 EXE](https://github.com/webhuage-debug/streambridge-desktop/releases/download/v0.3.16/StreamBridge-0.3.16-win-x64.exe) | 双击，按安装向导选择目录 |
| macOS，Apple 芯片 | [v0.3.8 ARM64 DMG](https://github.com/webhuage-debug/streambridge-desktop/releases/download/v0.3.8/StreamBridge-0.3.8-mac-arm64.dmg) | 打开磁盘映像，将应用拖到「应用程序」 |
| macOS，Intel 处理器 | [v0.3.8 Intel DMG](https://github.com/webhuage-debug/streambridge-desktop/releases/download/v0.3.8/StreamBridge-0.3.8-mac-x64.dmg) | 在「关于本机」确认处理器类型 |
| Linux x86-64 | [v0.3.8 AppImage](https://github.com/webhuage-debug/streambridge-desktop/releases/download/v0.3.8/StreamBridge-0.3.8-linux-x86_64.AppImage) | 赋予文件执行权限后运行 |

每个安装包都附有同名 `.sha256` 文件。[查看校验方法与签名说明](docs/USER_GUIDE.md#安装与校验)。Windows 版没有发行证书签名，macOS 版使用临时签名，未经 Apple 公证，系统可能阻止运行。

## 第一次使用

1. **连接服务器**。在「仪表盘 → 部署 / 检查 VPS」输入服务器地址、SSH 端口、root 和密码或私钥，点「连接并检查」。从可信控制台核对首次出现的主机指纹。
2. **部署并登录**。核实主机和资源，保留默认管理端口 `15301`，为新版后台 `sbadmin` 单独设置密码，确认部署。登录后等待执行服务在线。已部署过的用户直接选「连接新版服务」。
3. **先做隔离试播**。点「准备双路试播」，在「直播任务」启动「双路试播」并确认。仪表盘两路均显示「已确认收流」后，记下运行编号。退出并重新连接，检查编号未变且进度增加，再手动停止。此过程无需真实平台密钥。
4. **换成自己的素材**。在「素材上传」选择有权播出的 MP4、MOV、MKV、WebM 等视频。VPS 会按需转换为可推流的格式。等素材出现在服务器素材库，再到「推流目标」添加 RTMP 或 RTMPS 地址和流密钥。
5. **开播与结束**。在「直播任务」选素材、播放方式和 1 至 4 个目标。创建后再次确认启动，到各平台控制台核对画面和声音。结束时手动停止，确认没有仍在发送或等待重试的输出。

首次部署要求 Linux x86-64、Python 3、至少 2 GiB 可用磁盘及 640 MiB 可用内存。复用 Docker Engine 28+，部分干净系统可经单独确认安装 Docker。[服务器要求、现有后台接入和常见问题](docs/USER_GUIDE.md)

## 工作台里有什么

| 分区 | 可以做什么 |
| --- | --- |
| 仪表盘 | 部署或连接 VPS，同步素材数、发送路数、需关注的输出、资源用量和每路进度 |
| 素材上传 | 上传文件、保留并校验原片、管理推流素材和原片 |
| 直播任务 | 编排多段视频、单次或循环播放、选择多个目标、控制启停及异常恢复 |
| 推流目标 | 按平台和账号保存目标，停用相关任务后可更新密钥 |
| 日志 | 按级别、时间、任务查找运行事件 |
| 设置 | 调整主题和同步周期，管理后台密码与二步验证 |

## 开发进度

| 阶段 | 交付内容 | 验证记录 |
| --- | --- | --- |
| 0.1.0 | 内置 SSH、指纹核对、原版后台数据同步 | [首次桌面构建](https://github.com/webhuage-debug/streambridge-desktop/actions/runs/48736956268) |
| 0.2.0 | 六个工作区、原版单目标视频任务 | [兼容模式构建](https://github.com/webhuage-debug/streambridge-desktop/actions/runs/48763760575) |
| 0.3.0 | 独立部署、多账号输出、断开后继续运行、隔离试播和恢复 | [部署测试](https://github.com/webhuage-debug/streambridge-desktop/actions/runs/48777477702) · [同步修复](https://github.com/webhuage-debug/streambridge-desktop/actions/runs/48778509076) |

[按提交查看开发过程](CHANGELOG.md) · [阅读本版说明](docs/releases/v0.3.16.md) · [从源码运行及参与开发](docs/DEVELOPMENT.md)

## 试用范围

- 新版后台和原版后台可分端口共存。原版 `v20261011-1` 使用「连接原版后台」，保留单目标、当次会话素材等限制。当前没有原地迁移或自动升级。
- 外部平台显示「发送中」仅代表 VPS 在输出数据。平台收流、审核和对观众公开的状态需在平台核对。四路是界面上限，当前隔离实测为两路。
- 管理接口绑定 VPS 回环地址。目标密钥和验证器种子保存在服务器受限目录，数据库未对这两类值另行加密。请保护服务器及备份，提交问题时遮盖凭据、二维码和主机信息。
