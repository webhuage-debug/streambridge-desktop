# v0.3.0 测试记录与验收单

[首页](../README.md) · [使用手册](USER_GUIDE.md) · [开发说明](DEVELOPMENT.md) · [开发日志](../CHANGELOG.md)

## 已有证据

2026-12-11，操作者使用 v0.3.2 在实际 VPS 登录并完成双路隔离试播。重新打开桌面端并登录后，A、B 继续显示已确认收流，运行编号各自保持不变，进度分别从 4 秒和 3 秒增长到 222 秒和 221 秒。这次验收覆盖客户端退出后 VPS 持续推流。

| 范围 | 环境与结果 | 证据 |
| --- | --- | --- |
| 桌面连接和兼容层 | Node 测试覆盖首次信任、指纹变化拦截、二步验证、数据同步、原版列表解析和操作校验 | [连接测试](../test/connection.test.cjs) · [工作区测试](../test/workspace.test.cjs) |
| 新版部署 | 临时 Linux 主机，已安装 Docker。全新部署、重复部署、重启 API 后两路运行编号保持不变、手动停止通过 | [部署脚本测试](../scripts/verify-deployment.py) · [构建记录](https://github.com/webhuage-debug/streambridge-desktop/actions/runs/48778509076) |
| 执行服务 | 隔离 RTMP 双路收流、目标冲突、单路断开及恢复、重试期间停止、执行服务重启、单次播放、账号变更后会话失效通过 | [回归脚本](../scripts/verify-runtime.py) |
| Windows 桌面试跑 | 本机临时 SSH 与独立测试服务。退出客户端 32 秒后重连，两路运行编号各自不变，进度从 1 秒增加至 35 秒，随后手动停止 | 2026-12-11 本地试跑记录，基于 [3ef6346](https://github.com/webhuage-debug/streambridge-desktop/commit/3ef634663ffdec0a3c517bb54aee65cc9d3289e2) |
| 大文件传输 | 1 GiB 测试文件经过本机 SSH 转发，两端 SHA-256 一致。范围为传输、存储与重连复用，未覆盖完整视频播放 | 同次本地试跑 |
| 安装包 | Windows x64、macOS arm64、macOS x64、Linux x86-64 分别在对应运行器打包，核对文件头和摘要 | [打包检查](../scripts/check-package.cjs) · [Actions](https://github.com/webhuage-debug/streambridge-desktop/actions/workflows/desktop.yml) |

**仍需实机验证**　全新系统的 Docker 自动安装、macOS 和 Linux 桌面安装与首次启动、Windows 安装向导全流程、VPS 整机断电恢复、管理电脑关机 30 分钟、24 小时连续运行、四路压力以及真实平台接收和播放。构建成功只能说明安装包通过当前构建检查。

## 本机回归

按[开发说明](DEVELOPMENT.md)准备依赖。仓库根目录执行 `npm test`，Windows PowerShell 使用 `npm.cmd test`。测试通过临时本地 SSH 服务验证连接，不需要用户的真实主机密钥。

运行服务端回归可使用隔离的 Python 3.12 虚拟环境，环境放在仓库外。示例使用 Windows PowerShell，在其他平台用虚拟环境的 `bin/python` 执行对应命令。

```powershell
py -3.12 -m venv ..\sb-test-env
..\sb-test-env\Scripts\python.exe -m pip install Flask==3.0.0 psutil==6.0.0 pyotp==2.9.0 imageio-ffmpeg
..\sb-test-env\Scripts\python.exe -B scripts/verify-runtime.py
```

脚本优先使用 PATH 中的 FFmpeg，找不到时取 imageio-ffmpeg 提供的程序。检查四组 PASS 与退出码。测试使用临时数据库、无声样本、回环 RTMP 和独立执行进程，无需外部直播账号。

`verify-deployment.py` 会以 root 操作 Docker、实例目录和容器，限定在一次性 Linux 运行器执行。通过 Actions 的 Linux deployment and recovery 查看执行结果，请勿在业务 VPS 直接运行。

## 下载后走一遍完整流程

以下清单可复制到测试记录。先记下日期、系统、架构、安装包名、摘要是否一致和测试使用的端口。使用独立实例，先完成不涉及真实账号的部分。

- [ ] 完成安装与启动，检查版本号和六个分区。未登录时业务操作提示先连接。
- [ ] 从支持应用内更新的上一版本检查新版。下载时观察进度，校验成功后才出现「安装更新」。Windows 检查上传期间安装会被阻止，完成后可打开安装向导。
- [ ] 从仪表盘连接并检查 VPS，核对指纹和部署计划，确认部署后用新后台账号登录。
- [ ] 准备双路试播。开始前确认两个目标均为隔离接收端，启动后两路均有持续进度和收流时间。
- [ ] 记录 A、B 的运行编号和进度。退出桌面端后重新连接，确认编号不变、进度增长。手动停止并确认两路均已停止。
- [ ] 分别上传有权使用的 H.264 MP4 和 H.265 MP4 或 WebM。切换分区后返回，核对传输、转码和已入库提示。完成后重连，检查两份素材仍在。
- [ ] 设置每 5 秒同步，选好素材、播放方式和两个隔离目标，等待两次同步后确认选择保持不变。
- [ ] 创建单次播放任务，确认创建时未开播。启动后等到「已播完」，确认未重播。
- [ ] 创建循环任务并启用异常恢复。手动停止后等待超过最后一次重试间隔，确认没有自行重启。
- [ ] 打开日志按任务筛选，对照运行编号。试跑结束核对发送中为 0，且没有待重试输出。

## 反馈格式

```text
日期与时区
桌面系统、架构、版本及安装包名
后台模式与版本
操作步骤
预期结果
实际结果、时间、任务号、运行编号
脱敏后的日志与截图
是否能复现，试播是否已停止
```

请移除主机信息、账号、平台推流地址、密钥、密码、验证码、绑定二维码和登录会话。
