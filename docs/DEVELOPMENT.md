# 开发说明

[首页](../README.md) · [开发日志](../CHANGELOG.md) · [使用手册](USER_GUIDE.md) · [测试与验收](TESTING.md) · [发布工作流](../.github/workflows/desktop.yml)

## 从源码启动

使用有仓库权限的 GitHub 账号和 Git。建议与 CI 一样使用 Node.js 24 和 npm。以下示例适用于 Windows PowerShell。在 macOS 和 Linux 中将 `npm.cmd` 换成 `npm`。

```powershell
git clone https://github.com/webhuage-debug/streambridge-desktop.git
Set-Location streambridge-desktop
npm.cmd ci --omit=optional
npm.cmd test
node node_modules/electron/install.js
npm.cmd start
```

在 macOS 和 Linux 进入仓库用 `cd streambridge-desktop`。Windows 配好依赖后也可双击 [Start-StreamBridge.cmd](../Start-StreamBridge.cmd)。桌面窗口由 Electron 加载本地界面。只调试界面或运行 Node 测试时，无需部署真实 VPS。业务联调请使用隔离实例和内置试播目标。

## 数据流

```mermaid
flowchart LR
  subgraph Desktop["用户电脑"]
    UI["六个工作区"] --> Bridge["preload 白名单"]
    Bridge --> Main["Electron 主进程"]
  end
  subgraph Server["Linux VPS"]
    Setup["部署检查与安装"] --> API["管理容器"]
    Setup --> Worker["执行容器"]
    API <--> Data[("SQLite 与素材目录")]
    Worker <--> Data
    Worker --> Out["每路 FFmpeg"]
    Out --> Local["隔离接收端"]
  end
  Main -->|SSH exec| Setup
  Main -->|SSH 转发| API
  Main -->|兼容模式| Legacy["原版后台"]
  Out -->|RTMP / RTMPS| Platform["外部平台"]
```

上传前读本地文件计算摘要，再通过 SSH 流式传输。入库后，执行容器直接读取服务器磁盘。推流数据不经过管理电脑。关闭客户端只会断开管理连接，未完成的上传仍依赖本机。API 重启会清空登录会话，独立执行进程可以继续发送。执行服务重启则会按各输出策略重新判断。

### 修改功能时从哪里读起

| 位置 | 责任 |
| --- | --- |
| [index.html](../src/index.html)、[styles.css](../src/styles.css)、[renderer.js](../src/renderer.js) | 六个分区、同步、表单、确认框和断线时的历史状态 |
| [main.cjs](../src/main.cjs)、[preload.cjs](../src/preload.cjs) | 受限 IPC、文件选择、窗口生命周期。启用上下文隔离与沙箱，渲染层不启用 Node 集成 |
| [connection.cjs](../src/connection.cjs)、[backend.cjs](../src/backend.cjs) | SSH、指纹持久化、回环端口转发、登录会话和接口选择 |
| [workspace.cjs](../src/workspace.cjs) | 用 parse5 解析原版表单、构造原版请求 |
| [managed.cjs](../src/managed.cjs) | 打包部署脚本、上传摘要、管理接口、实例检查 |
| [deploy.py](../src/server/deploy.py) | 检查主机、校验实例、准备固定摘要镜像、启动容器和就绪探测 |
| [controller.py](../src/server/controller.py) | Flask API、登录与二步验证、素材校验、试播和任务命令 |
| [store.py](../src/server/store.py) | SQLite 表、事务、目标占用、任务版本、快照与审计 |
| [worker.py](../src/server/worker.py) | 执行服务心跳、FFmpeg 子进程、进度采集、停止与有限重试 |

## 两种后台协议

新版管理端口默认映射为 `127.0.0.1:15301 → api:5300`。主进程通过 SSH 的 `forwardOut` 访问远端回环。部署时通过 SSH 执行打包的固定 Python 脚本，参数通过标准输入传入。使用 `/health/live` 确认服务、版本与执行状态。

新版 `/v1/` 请求使用 `X-StreamBridge: 3`。登录成功后主进程将会话令牌放入 `Authorization`。会话有效期 12 小时，修改账号安全设置会撤销全部会话。切换实例或收到 401 后应重新认证。

| 方法和路径 | 输入与结果 |
| --- | --- |
| `POST /v1/login` | 用户名、密码、可选验证码，返回令牌与实例标识 |
| `GET /v1/snapshot` | 返回工作区、资源、事件和二步验证状态。日志可按 `job`、`level`、`stamp`、`id` 过滤 |
| `POST /v1/media` | 二进制正文，带长度、`X-SHA256` 和编码后的 `X-Filename`。校验成功后按摘要去重 |
| `POST /v1/target` | 名称、RTMP(S) 地址和密钥。提供已有目标 ID 时更新，不能覆盖占用中的目标 |
| `POST /v1/job` | 名称、素材 ID、重复的 `target` 字段、循环与恢复选项。只建任务 |
| `POST /v1/control` | 任务 ID、`revision`、`start` 或 `stop`。旧版本操作返回冲突，重新同步后由用户确认 |
| `POST /v1/rehearse` | 准备隔离试播，复用已有试播任务 |
| `POST /v1/account` | 修改密码、发起绑定、确认或关闭验证器。不要记录口令、种子与令牌 |

原版 v20261011-1 通过 `/login` 维护会话，读取 `/api/status`、`/api/server-stats`、`/api/logs/recent` 和 `/video-push`。原版 HTML 结构变化时先更新解析用例。兼容模式继续使用原版的账号、素材与单目标模型。

## 部署与数据

- 桌面端在 Electron `userData` 下写入 `preferences.json` 和 `trusted-hosts.json`。不要将真实信任记录加入测试夹具。
- 默认实例目录 `/opt/sb-desktop-15301` 包含部署清单、服务文件和 `data/`。镜像摘要见 `deploy.py` 的 `IMAGE`。复查会核对实例、版本、文件哈希和容器归属，冲突时保留已有数据。
- `sb-desktop-15301-api` 与 `sb-desktop-15301-worker` 以非 root 用户运行，应用文件只读，共享 `/data`。重启策略为 `unless-stopped`，主机启动后还依赖 Docker 服务启动。自定义端口时目录与容器名相应改变。
- `data/state.db` 保存管理员、素材索引、目标、任务、每路输出、心跳和事件。视频按 SHA-256 命名。后台密码采用加盐 PBKDF2，目标地址含密钥，验证器种子也保存在数据库里。限制访问范围，备份时同时保护数据库和素材。请勿把运行数据提交到 Git。
- 升级前先确认实例版本。此版未实现自动迁移。需要并行验证时使用其他管理端口和隔离目标。回退桌面程序不会回退服务端，原有实例应由与它匹配的客户端连接。

### 一次启动如何生效

`jobs` 记录素材和播放策略，`outputs` 每个目标一行。API 在事务中核对任务修订号和执行服务心跳，设置 `wanted=1` 并排队。部分唯一索引约束同一目标在运行和停止期间的占用。执行服务为每路生成运行编号，启动 FFmpeg，视频和可选音轨以流复制方式输出。

手动停止清除 `wanted` 与重试时间。定时检查只拉起仍有运行意图的输出。快照中 10 秒无进度可显示停滞，心跳超出约 15 秒显示状态未知。内部收流证据只展示最近 8 秒内的接收进度。外部平台没有接收端回执。

## 本机打包与验证

先执行上面的依赖和测试步骤，再在对应系统的干净构建目录选择一行。产物位于 `dist/`。本地打包脚本禁用自动发布。

| 系统 | 生成安装包 | 检查文件头与生成摘要 |
| --- | --- | --- |
| Windows x64 | `npm.cmd run package -- --win --x64` | `node scripts/check-package.cjs exe` |
| macOS Apple 芯片 | `npm run package -- --mac --arm64` | `node scripts/check-package.cjs dmg` |
| macOS Intel | `npm run package -- --mac --x64` | `node scripts/check-package.cjs dmg` |
| Linux x86-64 | `npm run package -- --linux --x64` | `node scripts/check-package.cjs AppImage` |

[校验脚本](../scripts/check-package.cjs)要求 `dist/` 顶层恰有一个指定扩展名的文件。两个 macOS 架构请分开构建。[验收步骤](TESTING.md)包含本地回环和一次性 Linux 环境的测试范围。

## 提交与发布

1. 每次更新检查 `git status --short` 和差异，补充开发日志及受影响的说明，运行对应测试。只暂存相关文件，执行 `git diff --cached --check`，完成 `git commit` 并推送到 GitHub。核对远端提交和 Actions 结果。
2. 推送 main 或手动运行 [Desktop packages](https://github.com/webhuage-debug/streambridge-desktop/actions/workflows/desktop.yml) 会构建四个平台，临时产物保留 30 天。发布下载入口由版本标签触发。
3. 发版前同步 `package.json` 和锁文件版本，检查 `src/index.html`、`src/renderer.js`、`src/backend.cjs`、`src/server/deploy.py` 与 `src/server/store.py` 中的版本显示和兼容检查。评估协议兼容性，避免无意中切断旧实例。更新首页链接、日志以及 `docs/releases/v版本号.md`。
4. 确认目标提交、版本和远端标签。以下命令仅用于尚未发布的新版本，已发布标签不要复用。

```powershell
$tag = 'v' + (Get-Content package.json -Raw | ConvertFrom-Json).version
git tag -a $tag -m "StreamBridge Desktop $tag"
git push origin "refs/tags/$tag"
```

5. 四个桌面构建和 Linux 部署恢复测试都通过后，发布任务校验四组安装包和摘要，使用版本文档创建 Release，再下载附件与发布前的八个哈希逐一比对。含连字符的版本标为预发行，其余标为 Latest。应用成熟度仍以版本说明为准。
6. 检查 Release 标题、中文说明、附件和回读结果。构建失败且尚未发布时，定位失败步骤后可重新运行失败任务。若发布已成功而回读失败，先核对已有 Release 和哈希，勿直接覆盖附件或移动标签。
