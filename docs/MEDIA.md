# 图片、文件与视频媒体说明

0.5.5 起 `dsh-wechat-lite` 支持微信与 DSH 之间双向收发图片、文件和视频。

## 接收（微信 → DSH）

直接把图片、文件或视频发给机器人即可，也可以附带文字说明（例如「帮我看下这个截图」+图片）。

- 支持图片格式：PNG、JPEG、WebP、GIF（还受当前 DSH `attachments.imageLimits` 限制）；
- 支持任意普通文件（由 DSH 的文件附件能力接收；模型可用文件工具读取）；
- 支持视频（`video_item`）：按文件头识别 MP4 / MOV / M4V / WebM / MKV / AVI，保存为 `wechat-video-*.mp4` / `.mov` / `.m4v` / `.webm` / `.mkv` / `.avi`；视频会作为文件附件挂到会话，若微信提供 `thumb_media` 缩略图，尽量下载后作为图片附件交给模型查看；
- **真实微信验证（2026-12-27）**：已在微信 ClawBot 上验证入站图片（JPG 截图）与入站 TXT 文件：下载、解密、保存到 `wechat-inbox/`、DSH 附件读取与回答均正常；出站图片和文件通过微信快捷指令及 `wechat_send_file` 工具均发送成功，越界路径被拒绝。
- **视频验证状态（0.5.5）**：2026-12-31 已在真实微信完成基础验证：入站视频保存到 `wechat-inbox/` 并作为 DSH 文件附件进入会话，出站原生视频到达微信。缩略图附件分支仍仅由离线测试覆盖；首次使用仍建议先发一个较小的 MP4。
- 下载后解密并保存到当前工作区的 `wechat-inbox/YYYY-MM-DD/`，随后通过 DSH `fileUploads.uploadImageStream` / `uploadStream` 暂存为会话附件；
- 如果当前 DSH 未提供 `fileUploads`，文件仍保存到工作区并在提示词中给出相对路径；图片则只能作为文件保存，模型无法直接查看，插件会在提示中说明；
- 下载或校验失败会给微信回一条处理失败提示；同一条消息中的附件请重发。

### 限制

- 每条消息最多 **4 张图片 + 4 个文件 + 1 个视频**；
- 单张图片上限约 **10 MB**（或 DSH 的 `maxImageBytes`，取更小值）；单文件上限 **20 MB**；图片与文件合计上限 **32 MB**；单个视频上限 **100 MB**（内部限制项 `maxVideoBytes`，默认 100 MB）；
- 文件名会被清洗，保存时加时间戳和随机前缀避免覆盖；
- `wechat-inbox/` 副本不会自动清理，请自行定期删除；
- 表情、原始语音不做原生媒体支持；语音仍只使用微信已转写的文字。视频已原生支持（入站 `video_item`、出站 `media_type: 2`）。

## 发送（DSH → 微信）

### 微信指令

在微信私聊里发送：

```text
发送文件 报告.docx
发图 out/chart.png
发送视频 out/clip.mp4
```

路径相对当前微信绑定工作区；`发图` 会强制要求是 PNG/JPEG/WebP/GIF 图片；`发送视频` 要求视频容器（MP4/MOV/M4V/WebM/MKV/AVI）并以原生视频消息发送；`发送文件` 按普通文件发送（视频扩展名文件按文件上限 20 MB 校验）。`wechat_send_file` 工具会自动按文件头识别图片/视频，其余按文件发送。

### DSH 工具 `wechat_send_file`

插件向 DSH 注册了 `wechat_send_file` 工具，仅在当前绑定微信的会话中有效：

```json
{ "path": "out/report.pdf", "caption": "生成好了" }
```

- `path`：当前工作区内普通文件的绝对路径或相对路径；
- `caption`：可选，先发一条文字说明再发媒体；
- 成功返回 `{ sent, kind, name, bytes, relativePath }`。

### 限制与安全

- 只允许发送当前工作区内的普通文件；会解析 `realpath` 并拒绝 `..`、符号链接/junction 逃逸、目录、空文件；
- 单文件上限 20 MB、视频上限 100 MB；图片按文件头识别 PNG/JPEG/WebP/GIF；视频按文件头识别 MP4/MOV/M4V/WebM/MKV/AVI 并作为原生视频消息发送；其余按文件发送；
- 媒体下载/上传只访问 HTTPS 的 `novac2c.cdn.weixin.qq.com`（`/c2c/` 路径）；
- 发送媒体只在明确指令或工具调用时发生，不自动扫描工作区；
- 首次真实使用请先用小图片/小文本文件在手机微信上验证：发送图片、发送文件、接收图片、接收文件四个方向；视频入站与出站已于 2026-12-31 完成基础真机验证，缩略图附件分支请另行真机验证。

## 协议参考

- 入站：`image_item` / `file_item` / `video_item` 中的 `media.encrypt_query_param` 或受信任 `full_url` 下载，AES-128-ECB 解密（密钥取 `aeskey` 或 `media.aes_key`）；视频的 `video_size` 为密文字节数；
- 出站：`ilink/bot/getuploadurl` 获取上传地址（`media_type`：1 图片、2 视频、3 文件），AES-128-ECB（PKCS#7）加密后 POST 到 CDN，读取响应头 `x-encrypted-param`，再调用 `ilink/bot/sendmessage` 发送 `type: 2` 图片 / `type: 5` 视频（`video_item` 带 `video_size` 密文字节数与原始内容 `video_md5`）/ `type: 4` 文件；
- 参考实现：[xmanrui/dsh-im](https://github.com/xmanrui/dsh-im)（MIT）；本项目按其公开协议形状独立实现，未复制代码。
