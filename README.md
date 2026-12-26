# 微信桥 Lite · dsh-wechat-lite

A minimal, text-only WeChat ClawBot bridge for DeepSeek Harness.

把扫码绑定的个人微信机器人接入本机 DeepSeek Harness（DSH）：只服务绑定者本人，只传文字（以及微信已转写文字的语音），自动把会话归入 DSH 工作区，并在当前会话被删除后自动新建续接。

> 这是一个刻意做小的版本：不包含图片/文件收发、群聊、远程审批和聊天内命令。需要这些能力请在 DSH 插件市场选择功能更完整的同类项目，对比见 [docs/COMPARISON.md](docs/COMPARISON.md)。

## 功能

- 在 **设置 → 微信桥** 生成绑定二维码，用手机微信扫码并确认；需要配对码时可在设置页填写。
- **只接受扫码绑定的微信账号本人**的消息，其他人的私聊直接忽略。
- 每个微信私聊对应一个 DSH 会话：通过 DSH 的 `sessionController.prompt()` 提交消息，等待会话空闲后把最后一条可见的助手文字回复发回微信。
- **自动归入工作区**：工作区目录自动登记到 DSH，微信会话出现在侧栏对应文件夹下；已有会话在插件加载时也会补挂。
- **删除会话自动续接**：如果在 DSH 里删除了当前绑定的会话，下一条微信消息会自动新建会话并归入工作区，后续消息复用新会话。
- 设置页支持：修改工作区、重试连接、开启新会话、移除本机绑定、查看运行统计。
- 回复按约 1,800 字符分段发送；支持微信已转写成文字的语音消息。
- 中英文设置界面，无构建步骤；运行时唯一依赖是 `qrcode`（MIT）。

## 环境要求

- DeepSeek Harness `^0.3.0-rc.5`（`package.json` 的 `engines.dsh`；当前在 DSH 0.3.0-rc.5 上实测）。
- Node.js `>=22.19`（使用 DSH 自带的运行时即可）。
- 你的微信账号已获得腾讯「微信机器人 / ClawBot」入口。插件不能绕过微信侧的灰度资格或平台限制。
- 运行 DSH 的电脑需要保持开机、不休眠，DSH Host 持续运行。
- 不需要公网 IP、端口映射、内网穿透或官方开发者 AppID：由本机主动连接微信 iLink 服务。

## 安装

### 便携 zip（当前推荐）

从 Releases 或项目发布页下载 `dsh-wechat-lite-0.2.0-portable.zip`，解压到任意固定目录（不要只在压缩包里运行），然后在 DSH 打开 **插件 → 添加插件**，选择解压出的 `dsh-wechat-lite` 文件夹（里面应直接看到 `package.json`、`index.js`、`client.js`、`node_modules`）。按提示重载 DSH。

便携 zip 已包含运行所需的 `qrcode` 依赖，也包含可离线运行的测试。

### npm（包发布后）

```powershell
dsh plugin --profile desktop add dsh-wechat-lite
```

如果使用的是 `dsh web` 的 `web` profile，把 `desktop` 换成 `web`。安装后完全退出并重启 DSH（Web 则重启 `dsh web` 并刷新浏览器）。安装时会获取唯一的运行时依赖 `qrcode`。

### GitHub 源码（仓库发布后）

```powershell
dsh plugin --profile desktop add github:jxy52/dsh-wechat-lite
```

如果终端提示找不到 `dsh` 命令，请改用便携 zip，或在 DSH 安装目录中运行 `resources\runtime\cli\bin\dsh.cmd`。

## 使用

1. 打开 **设置 → 微信桥**，点 **生成绑定二维码**。
2. 用手机微信扫码并确认；若微信要求配对码，在设置页输入手机上的 4–8 位数字。
3. 显示 **已连接** 后，在微信私聊中直接给机器人发送文字消息。
4. 第一次发消息时会自动创建一个 DSH 会话，并归入所选工作区对应的文件夹；后续消息续接这个会话，在 DSH 里也能看到同一条对话。
5. 如果要把任务限制在某个项目里，在设置页把**工作区**改成该项目的专用子目录；默认路径是 `~/.dsh/wechat-bridge/workspace`。

> 如果工作区或会话状态异常，可以先在设置页点 **开启新会话**，或直接发送一条新消息让插件自动处理。**移除本机绑定** 会删除本机凭据并停止连接，不会删除手机微信里的机器人。

## 工作区与安全

- 机器人 Token 保存到 DSH 的凭据服务（引用名 `DSH_WECHAT_BRIDGE_BOT_TOKEN`），不写入状态文件或日志。状态文件位于 `~/.dsh/wechat-bridge/state.json`。
- 设置页的 HTTP 接口要求 DSH 认证且仅限本机所有者使用；状态页不会返回 Token 或二维码原始令牌。
- **只允许绑定者本人的微信用户 ID**；不要把机器人的二维码或凭据发给别人。
- 工作区里的文件可被 DSH 工具读取或修改。请选择专用子目录：插件会拒绝磁盘根目录、用户主目录、DSH 数据目录及其上级目录，并覆盖尾部分隔符、`..`、大小写、短名和符号链接/junction 等等价写法；但工作区内的任务仍会以 DSH 当前默认模型、工具和权限运行，**请确认你接受这一点**。
- 不要从另一台电脑复制 `~/.dsh/wechat-bridge` 状态文件或 DSH 凭据；每台电脑在设置页重新扫码绑定。
- 每台电脑、每个微信私聊对应独立的状态与凭据，不会随源码仓库分发。

## 当前边界

这是精简文字版，明确**不包含**：

- 图片、文件、视频的接收与回传（收到时会回复一条纯文字说明）；
- 群聊、主动投递、定时任务、飞书/钉钉等其他 IM 渠道；
- 微信里的 `/new`、`/status`、`/session` 等命令（请在设置页用按钮管理）；
- 远程审批或交互式提问：任务等待审批/补充信息时会发一条提示让你到 DSH 里处理，处理后的最终文字不会自动补发；
- 任务进行中的实时进度、输入中状态或流式回复（完成一轮后才发最终文字）；
- 模型或 Agent Preset 的逐机器人选择（新会话跟随当前 DSH Host 默认设置）；
- 断点续发全部极端崩溃场景下的严格“恰好一次”投递。状态文件和 DSH 的 `requestId` 幂等用于恢复大多数重复投递。

## 与同类插件的对比

完整的对比表和改进路线图见 [docs/COMPARISON.md](docs/COMPARISON.md)。一句话总结：同类项目大多在连接更多 IM、支持媒体消息、聊天内命令和远程审批；本插件把范围收窄到 **纯文字 + 单主人 + 小依赖 + 自动工作区/会话恢复**，适合只需要在手机上给自己电脑下文字指令的场景。

## 开发与测试

```powershell
node --test test/bridge.test.mjs
node --check index.js
node --check client.js
node --check lib/ilink.js
node --check lib/store.js
node --check lib/bridge.js
node --check lib/helpers.js
```

有 npm 时也可以使用 `npm test`、`npm run check`。离线测试覆盖工作区登记与归组、删除会话后的自动重建与消息重试、其他错误不误判、工作区路径校验（含尾部分隔符、`..`、junction/符号链接）以及正常的消息收发流程。

真实扫码与真实微信消息需要在安装了插件的 DSH 中由你的微信账号完成；当前在 DSH 0.3.0-rc.5 + 微信 ClawBot 上验证了扫码绑定、文字收发、工作区自动归组和删除当前会话后自动新建会话。

## 发布状态

- npm 包名 `dsh-wechat-lite` 已确认当前未被占用，但尚未发布到 npm。
- GitHub 仓库和插件市场条目尚未推送/提交，发布步骤见 [docs/PUBLISHING.md](docs/PUBLISHING.md)。

## 更新记录

### 0.2.0

- 面向公开发布整理：包名改为 `dsh-wechat-lite`（同步更新 Cordis 补丁与 Client 模块 id）、补充 MIT 许可、仓库/关键词元数据与 `engines.dsh`。
- 面向公众重写 README，新增发布指南与同类对比文档。
- 清理未使用的 devDependencies；`npm test` 现在直接运行 8 项离线测试。功能与 0.1.1 相同。

### 0.1.1

- 修复删除当前会话后微信消息无法续接：遇到 `session/not-found` 时自动新建会话并重试当前消息，后续消息复用新会话。
- 工作区自动登记到 DSH，微信会话自动归入侧栏对应文件夹。
- 加固工作区路径校验：拒绝磁盘根目录、用户主目录、DSH 数据目录及其上级目录，覆盖尾部分隔符、`..`、大小写、8.3 短名和符号链接/junction 等价写法。
- 补充可复现的离线回归测试。

### 0.1.0

- 首个可用版本：微信 ClawBot / iLink 文字桥、扫码绑定、单主人过滤、会话桥接与设置页。

## 许可与致谢

本项目以 [MIT License](LICENSE) 发布。

- 协议参考：腾讯微信开放文档 [clawbot 相关接口](https://developers.weixin.qq.com/doc/aispeech/knowledge/openapi/Clawbotrelated.html)。
- 社区实现 [xmanrui/dsh-im](https://github.com/xmanrui/dsh-im)（MIT）的微信通道实现参考了其公开的 iLink 请求格式；本项目未复制其整体代码。
- 二维码渲染：[node-qrcode](https://github.com/soldair/node-qrcode)（MIT）。
