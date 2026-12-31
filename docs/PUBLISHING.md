# 发布与上架指南

本文记录把 `dsh-wechat-lite` 发布到 GitHub、npm 以及更新 DSH 插件市场条目的步骤。当前仓库已上线 GitHub（`fishtofish/dsh-wechat-lite`）、npm（`dsh-wechat-lite`）并通过 awesome-dsh-plugin 收录（PR #28384，已合并）。

## 当前发布信息

| 项目 | 值 |
|---|---|
| npm 包名 | `dsh-wechat-lite` |
| 当前版本 | `0.5.5` |
| 许可证 | MIT |
| 仓库地址 | `https://github.com/fishtofish/dsh-wechat-lite` |
| 市场条目分类 | `remote` |
| 市场投稿文件 | `data/plugins/fishtofish__dsh-wechat-lite.yml` |

> GitHub 仓库已创建为 `fishtofish/dsh-wechat-lite`；若以后仓库地址或用户名变化，需同步更新 [package.json](../package.json) 的 `repository`、`homepage`、`bugs`、本文以及 [awesome-dsh-plugin-entry.yml](awesome-dsh-plugin-entry.yml)。

`dsh-wechat-lite` 在 2026-12-26 的 npm registry 查询中返回 404（未被占用），本地 DSH 插件市场索引（2026-12-25 快照，17,549 条）中也没有这个包名。正式发布前仍建议再查一次包名和市场条目冲突。

## 一、上传到 GitHub

仓库已经初始化并提交了三段历史：

- `v0.1.0`：原始 0.1.0 便携版基线
- `v0.1.1`：工作区归组、删除会话自动重建、路径校验加固、8 项离线测试
- `v0.2.0`：公开发布整理（包名、元数据、MIT、README、发布与对比文档）
- `v0.3.0`：远程单次审批/提问回答、数字菜单切换工作区与会话、处理中确认、发送重试、本机新会话权限预设
- `v0.5.0`：图片与文件双向媒体支持（入站下载解密 + DSH 附件，出站加密上传 + `wechat_send_file` 工具/微信指令）
- `v0.5.1`：微信端处理状态反馈（iLink 输入中状态、0.6 秒确认、定时心跳与当前工具阶段）
- `v0.5.2`：修复删会话重建后的审批认领 bug；完成真实微信端全流程回归
- `v0.5.3`：处理中心跳改为确认后固定约 15 秒一次；适配 DSH 0.4.0-rc.1 工作区环境 API
- `v0.5.4`：心跳改为 30 秒/1 分钟/5 分钟/15 分钟/30 分钟/60 分钟、之后每小时一次
- `v0.5.5`：新增视频双向媒体支持（入站 `video_item` + 缩略图，出站 `media_type: 2` / `type: 5` `video_item`，`发送视频` 指令与 `wechat_send_file` 自动识别）

发布时由你本人登录 GitHub 并创建一个公开仓库 `dsh-wechat-lite`，然后执行：

```powershell
cd "E:\DSH\插件\dsh-wechat-bridge"

git remote add origin https://github.com/fishtofish/dsh-wechat-lite.git
git push -u origin main
git push origin --tags
```

如果以后 GitHub 用户名或仓库地址变化，需同步更新 `package.json` 中的仓库地址并提交；npm 包的 `repository` 必须精确反向指向该 GitHub 仓库，市场才会自动关联 npm 包。

建议在仓库页面补充：

- `Description`：与 `package.json` 的 `description` 保持一致；
- Topics：`deepseek`、`dsh-plugin`、`wechat`、`clawbot`、`ilink`；
- 发布一个 GitHub Release，标签 `v0.5.5`，附上便携 zip / `.tgz` 和简短更新说明；
- 在 **Settings → General → Features** 确认 Discussions 按需开启，便于市场评论。

**注意**：按 [awesome-dsh-plugin 发布指南](https://awesome-dsh-plugin.com/zh/guides/how-to-publish-dsh-plugin/) 的最低门槛，公开 GitHub 仓库需要创建满 1 天后才提交上架 PR。

## 二、发布到 npm（让用户一条命令安装）

发布前：

1. 确认 `package.json` 的 `repository.url` 指向真实 GitHub 仓库；
2. 确认 `npm test` 通过（我们的测试只依赖 Node 内置模块）；
3. 确认 npm 账号已登录，且 `dsh-wechat-lite` 名称仍未被占用。

```powershell
cd "E:\DSH\插件\dsh-wechat-bridge"
npm test
npm publish
```

本包没有 `prepare`/`postinstall` 构建脚本；`prepack` 只运行离线测试。`files` 白名单只包含运行文件、README 和 LICENSE，测试不进入 npm 包，运行时唯一依赖是 `qrcode`。

## 三、提交到 DSH 插件市场

`dshmarket` 的插件列表来自 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin)。不要往 `dsh-market/dsh-market` 仓库提插件条目。

步骤：

1. Fork `awesome-dsh-plugin/awesome-dsh-plugin`；
2. 在 `data/plugins/` 下新增一个文件：`fishtofish__dsh-wechat-lite.yml`，内容复制自 [awesome-dsh-plugin-entry.yml](awesome-dsh-plugin-entry.yml)；
3. 只提交这一个文件的改动，**不要手工修改自动生成的 `README.md` / `README.zh.md`**；
4. 开 PR，等待维护者审核合并。合并后普通插件市场、网站和官方 Discover 索引会自动同步，通常一天内生效。

投稿 YAML 字段遵循官方指南：`name`、`url`、`category`、`description.en` / `description.zh`。分类使用 `remote`（微信远程驱动本机 DSH）。如果后续功能范围变化，再按目录分类规则调整。

## 四、发布前检查清单

- [x] 包名唯一：`dsh-wechat-lite`（npm 查询 404，市场快照无冲突）
- [x] `private` 已移除，可以 npm publish
- [x] `license` 为 MIT，仓库根目录有 `LICENSE`
- [x] `repository` / `homepage` / `bugs` 已指向 `https://github.com/fishtofish/dsh-wechat-lite`
- [x] `engines.dsh` 为 `>=0.3.0-rc.5 <0.4.0 || ^0.4.0-rc.1`，兼容并覆盖当前运行版本 0.4.0-rc.2
- [x] `dsh.bundle.patch`、`dsh.client`、`cordis.patch.yml` 与包名一致
- [x] README 面向公众重写，说明前提、功能边界与安全提示
- [x] 27 项离线测试通过；视频入站/出站完成基础真机验证（2026-12-31，缩略图仅离线测试）；便携 zip / npm tgz 已重新打包
- [x] GitHub 公开仓库已上传（`fishtofish/dsh-wechat-lite`）
- [x] npm 包已发布（`dsh-wechat-lite`）
- [x] awesome-dsh-plugin PR 已合并（#28384，0.5.4 收录；更新说明时只需修改本仓库条目）
- [ ] 补充真实界面截图到 README / Release

## 五、提交前的隐私检查

- 仓库中不包含 `~/.dsh/wechat-bridge/state.json`、DSH 凭据、二维码或机器人 Token；
- 历史提交作者为 `jxy52 <jxy52@localhost>`；公开仓库的后续提交使用 `fishtofish <fishtofish@users.noreply.github.com>`（仓库本地 git 身份）；
- 仓库中测试只用系统临时目录，不含个人路径或真实微信 ID；
- `node_modules` 已被 `.gitignore` 忽略；便携 zip 才包含运行依赖；
- 提交前可执行 `git status` 和 `git ls-files` 再确认一次文件清单。

## 参考

- [如何打包、发布并向 Awesome DSH Plugin 提交插件](https://awesome-dsh-plugin.com/zh/guides/how-to-publish-dsh-plugin/)
- [awesome-dsh-plugin 仓库](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin)
- 本地市场插件 README：`%USERPROFILE%\.dsh\profiles\desktop\node_modules\dshmarket\README.zh.md` 的「提交你的插件」一节
