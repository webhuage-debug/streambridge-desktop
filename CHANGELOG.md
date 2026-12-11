# StreamBridge Desktop 开发日志

[项目首页](README.md) · [使用手册](docs/USER_GUIDE.md) · [开发说明](docs/DEVELOPMENT.md) · [测试与验收](docs/TESTING.md) · [版本下载](https://github.com/webhuage-debug/streambridge-desktop/releases)

以下按北京时间记录仓库从首次提交至 v0.3.0 的开发历程。每条记录给出使用场景、实现方式、验证入口和当时的边界。0.1.0 和 0.2.0 为开发阶段版本，历史构建可查，首次在 Releases 提供安装包的版本为 v0.3.0。

## 2026-12-11 · v0.3.0 首次发布

### 分发与文档

此前推送到 main 后，用户需要进入具体的 Actions 运行记录查找压缩包，产物只保留 30 天。仓库首页也缺少从安装到结束试播的操作路径。

- 首页按操作系统和芯片提供下载入口，补充首次部署、六个分区、试播和实际开播步骤。
- 发布流程按标签核对版本和中文说明。Linux 部署与恢复测试、四个桌面打包任务通过后，逐个核对文件名和摘要，再发布四个安装包和四份 SHA-256 文件。最后从 Release 下载附件复核。
- [本版说明](docs/releases/v0.3.0.md)列出签名状态、兼容范围与尚待实机验证的项目。[发布记录](https://github.com/webhuage-debug/streambridge-desktop/releases/tag/v0.3.0)保留对应源码和安装包。

### 19:59 · 刷新期间保持操作稳定

[提交 3ef6346](https://github.com/webhuage-debug/streambridge-desktop/commit/3ef634663ffdec0a3c517bb54aee65cc9d3289e2) · [构建与测试](https://github.com/webhuage-debug/streambridge-desktop/actions/runs/48778509076)

**场景**　登录后后台会定时同步。用户选择素材和目标、操作任务或上传大文件时，界面刷新会干扰已经开始的操作。

**改动**　调整渲染与同步处理，稳定任务操作和素材选择。上传期间可以在工作台内切换分区。文件仍从操作电脑传输，退出应用会中断未完成的上传。

**复验**　把同步周期设为 5 秒。选好素材和两个隔离目标，等待两次同步后检查选择。上传测试文件时切到仪表盘，再返回查看入库结果。启动后退出应用，重新连接并比对两路运行编号。

### 19:54 · 把部署和持续运行交给 VPS

[提交 85b55e1](https://github.com/webhuage-debug/streambridge-desktop/commit/85b55e1eef329b4d53084b367315b8cbbb05bbac) · [构建与测试](https://github.com/webhuage-debug/streambridge-desktop/actions/runs/48777477702)

**场景**　管理电脑需要能关掉客户端，多个平台账号需要各自的运行状态。原版单目标任务无法验证其中一路中断时另一路能否继续。

| 需求 | 实现 | 验证方法 |
| --- | --- | --- |
| 用户直接在桌面内完成安装 | 新增检查、确认、部署和健康检查，独立端口及实例目录 | 首次安装后再次检查，原账号和素材仍可用 |
| 断开后持续发送 | API 与执行服务分容器运行，任务状态落到 SQLite | 重启 API，重新登录后两路运行编号保持不变 |
| 一个素材投放到多个账号 | 每个目标分配一个输出和独立 FFmpeg 进程 | 中断一个隔离接收端，检查另一输出保持运行 |
| 避免未经确认的重播 | 只为明确勾选恢复的循环任务安排有限重试 | 在等待重试时手动停止，再检查执行服务重启后的状态 |
| 先试播再接平台 | 内置无声测试图和两个容器内接收端 | 两路均出现「已确认收流」，无需平台账号 |
| 素材跨会话复用 | 双端校验摘要，按内容存储，登记媒体元数据 | 重连后从素材库创建任务 |
| 运行记录可追踪 | 日志记录任务、运行编号与事件，支持筛选 | 按任务查启动、异常和停止记录 |

**边界**　新版每个实例一个管理员。原版数据不会自动导入。单个任务允许 1 至 4 个目标，四路实际负载和公网平台收流仍需独立测试。

## 2026-12-11 · 0.2.0 工作台

### 18:26 · 补齐六个分区，接入原版任务

[提交 5d3d217](https://github.com/webhuage-debug/streambridge-desktop/commit/5d3d21713707e0bb99e5e1c157b7647412185ff4) · [构建与测试](https://github.com/webhuage-debug/streambridge-desktop/actions/runs/48763760575)

**场景**　第一版只有仪表盘，用户连接成功后仍需要进入原版网页才能完成素材与直播操作。

**改动**　恢复仪表盘、素材上传、直播任务、推流目标、日志、设置六个入口。通过原版后台的表单和列表读取视频任务与目标，接入上传、创建、启停和目标添加。桌面偏好单独保存。

**复验**　连接兼容后台后，查看目标、上传可用视频、创建单目标任务，确认创建与启动分开。原版后台模板变化会影响列表解析，当前只提供本次会话上传的素材供选择。

## 2026-12-11 · 0.1.0 桌面起点

### 15:30 · 内置连接和跨平台构建

[提交 06ae492](https://github.com/webhuage-debug/streambridge-desktop/commit/06ae492964ba62a9319eefed1cd38c4a0443cde3) · [构建与测试](https://github.com/webhuage-debug/streambridge-desktop/actions/runs/48736956268)

**场景**　用户希望直接安装桌面软件，在应用内输入 VPS 信息，免去手动建立 SSH 隧道的步骤。

**改动**　建立 Electron 主进程和隔离的渲染界面。SSH 支持密码和私钥，首次信任主机指纹，指纹变化中止连接。通过 SSH 访问原版管理端口，登录后读取直播状态和主机资源。建立 Windows、macOS 双架构和 Linux 构建矩阵。

**复验**　使用回环 SSH 测试首次信任、二步验证、断开重连与更换主机密钥。此阶段要求 VPS 已运行原版后台。

## 后续记录方式

每次更新先在文件顶部按日期补充用户场景、行为变化、涉及模块、验证结果和仍有限制的部分。涉及配置、端口或数据结构变化时，附升级与回退条件。提交推送后可在 [提交历史](https://github.com/webhuage-debug/streambridge-desktop/commits/main/) 和 [Actions](https://github.com/webhuage-debug/streambridge-desktop/actions) 核对。发版时将相关记录归入对应版本，并补充下载与验收入口。
