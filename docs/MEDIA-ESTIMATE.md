# 图片与文件媒体支持评估

> 评估日期：2026-12-27。**状态更新：已按用户要求直接实现为 0.5.0（接收 + 发送图片/文件同一版）**；0.5.5 又实现了视频双向支持（入站 `video_item` + 缩略图、出站 `media_type: 2` / `video_item`）。用户使用说明与最新限制见 [MEDIA.md](MEDIA.md)。本文保留当时的协议调研与估算，供后续媒体扩展参考。

## 1. 现在缺什么

`dsh-wechat-lite` 0.3.0 只处理：

- `text_item`（文字）；
- `voice_item.text`（微信已经转写好的语音文字）。

收到 `image_item` / `file_item` / 视频时只回一条「只支持文字」提示。DSH 生成的文件也无法从微信取回。

## 2. iLink 媒体协议（已核对参考实现）

参考实现：[xmanrui/dsh-im](https://github.com/xmanrui/dsh-im) v5.16.0（MIT）的 `src/channels/weixin/weixin-api.mjs`；**只核对协议形状，不复制其代码**。

### 入站

- **图片**：消息 item 里有 `image_item`，取下载地址（`media.encrypt_query_param` 拼 `https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=...`，或受信任的 `media.full_url`），用 `aeskey` 或 `media.aes_key` 做 AES-128-ECB 解密。
- **文件**：消息 item 里有 `file_item`（`file_name`、`len`、`media`、`aeskey`），同样从受信任 CDN 下载并 AES-128-ECB 解密。
- 需要校验 CDN 主机为 `novac2c.cdn.weixin.qq.com`、HTTPS、禁止重定向到其他域；限制单文件大小与单条消息数量。

### 出站

1. 调 `ilink/bot/getuploadurl`，带 `filekey`、`media_type`（1 图片 / 2 视频 / 3 文件）、`to_user_id`、`rawsize`、`rawfilemd5`、`filesize`（AES-ECB 填充后大小）、`aeskey`、`base_info`。
2. 将文件按 AES-128-ECB（PKCS#7 填充）加密后上传到 CDN（`upload_full_url` 或 `upload_param` 拼 `/c2c/upload`），拿到下载参数。
3. 调 `ilink/bot/sendmessage`，带 `item_list`：
   - 图片：`type: 2`, `image_item`（含 `media`、`mid_size`）；
   - 文件：`type: 4`, `file_item`（含 `media`、`file_name`、`len`）；
   - 视频：`type: 5`, `video_item`。
4. 需要分块上传（参考实现默认 64 KiB 块）、超时/重试、按 `ret/errcode` 细分错误，并验证真实手机微信可以正常显示/打开。

## 3. DSH 侧现成接口

在当前 DSH 0.3.0-rc.5 的 Host 服务目录中确认：

- `fileUploads.uploadImageStream({ sessionId, data, mediaType, name, signal })`：把图片暂存成 `receiptId`，后续 prompt 以 receipt 引用；
- `fileUploads.uploadStream({ sessionId, data, name, signal })`：把文件字节流暂存成 `receiptId`；
- `sessionController.prompt` 的 content 支持 `{ type: 'text', text }`、`{ type: 'image', mediaType, data, name }`，以及 `{ type: 'file', receiptId }`（图片 receipt 也会以图片进入消息）；
- `attachments.imageLimits` 提供图片大小/数量/像素/允许的媒体类型（PNG/JPEG/WebP/GIF）；文件附件无 admission 大小限制，因此**大小限制必须由插件自己设**；
- `attachments.readFileStream(ref)` / `readImage(ref)` / `fileHostPath(ref)` 可读已存储附件；生成文件通常在 workspace 文件系统中，直接按路径读取更简单。

这意味着入站图片/文件不需要自己实现 DSH 附件存储，只需要：

1. 从 iLink 下载并解密到内存/临时流；
2. 校验类型、大小、文件名；
3. 通过 `fileUploads.uploadImageStream` / `uploadStream` 暂存，拿到 receipt；
4. 把文本 + receipt 放进 `sessionController.prompt` 的 content；文件可以同时复制到 workspace 的 `wechat-inbox/` 便于用户和模型直接访问。

## 4. 建议的范围拆分

### 0.4.0：接收图片 + 文件（MVP，优先）

- 新增 `lib/media.js`：图片/文件描述提取、CDN 下载、AES-128-ECB 解密、URL 白名单、大小/数量限制、文件名清洗、类型识别；
- `lib/bridge.js`：`#acceptUpdates` 不再丢弃媒体 item；待处理队列保存媒体描述；`#processItem` 下载→校验→`fileUploads` 暂存→把 receipt 和说明文本交给 DSH；失败时在微信给出明确原因；
- `lib/store.js`：pending 项增加媒体元数据（URL、key、文件名、大小等）；注意 `state.json` 只在本机，仍要限制持久化大小/清理策略；
- `index.js`：注入可选 `fileUploads`；无该服务时降级为把文件保存到 `wechat-inbox/` 并在文本里写路径（图片则提示无法进入模型）；
- 限制：单图大小按 DSH `attachments.imageLimits`；单文件默认上限（例如 20 MB，可配置）；单条消息媒体数量上限；保留期限/清理；
- 测试：AES 加解密向量、URL 校验、大小限制、消息解析、mock `fileUploads` 的 receipt 流程、失败回退；预计新增 12–18 项测试。

### 0.5.0：发送生成的文件/图片（第二优先）

- 给 DSH 注册一个仅对微信绑定会话生效的工具（例如 `wechat_send_file`）或提供微信端明确指令（例如「发送文件 <workspace 相对路径>`」）；**不做自动扫描/自动发送所有生成文件**；
- 校验路径必须在当前微信会话绑定的 workspace 内、普通文件、非符号链接逃逸、大小上限、扩展名/类型白名单；
- 调用 `getuploadurl` → AES 加密上传 CDN → `sendmessage` item 2/4；上传超时/重试/错误信息；
- 需要评估 DSH `tools.register` 的接入方式（当前插件未注入 `tools`，可能新增 peerDependency 或采用仅宿主指令的方式以保持零 DSH 依赖）；
- 测试：加密上传 mock、路径逃逸拒绝、大小限制、发送结果、失败提示；预计新增 10–15 项测试。

### 暂不建议进入 0.4.0

- 原始语音/语音识别/语音合成（目前微信已转写文字已覆盖主要场景；音频在 DSH 附件类型里也不是图片/文件标准块）；
- 视频（协议支持但体积/编码/缩略图复杂，手机端兼容性风险高）；
- 多附件合并转发、自动把每轮生成文件发回（容易泄漏文件/刷屏）；
- 大规模历史媒体同步、云端存储。

## 5. 工作量与风险

以本项目当前规模（一个 `lib/bridge.js` 约 1700 行、14 项离线测试）估算：

| 阶段 | 新增/改动代码 | 测试与文档 | 人日粗估（熟悉此代码的人） | 主要风险 |
|---|---|---|---|---|
| 0.4.0 接收图片/文件 | 300–500 行新逻辑 + 改造入队/处理 | 12–18 项，README/说明更新 | 1–2 人日 | iLink 加密/下载细节、真实设备验证、媒体大小/队列持久化 |
| 0.5.0 发送文件/图片 | 200–350 行 + DSH 工具接入 | 10–15 项 | 1–1.5 人日 | CDN 上传分块/超时、DSH 工具 API、路径逃逸、真实微信展示 |
| 语音/视频/更多 | 另算 | 另算 | 2–4 人日+ | 协议与兼容性不确定，建议后置 |

对当前 AI 迭代方式来说，0.4.0 接收 MVP 可以在一轮完整迭代内实现并跑完离线测试；但**真实微信发图/发文件必须由你的手机实测**，尤其是 CDN 下载解密、文件类型识别和 DSH 模型是否能看到图片，离线 mock 无法证明真实链路可用。

## 6. 安全与产品注意

- 微信收到的文件可能包含恶意内容/提示词注入；不要把文件内容直接当指令执行，交给 DSH 时仍按用户内容处理；
- 只保存到专用 `wechat-inbox/`，文件名清洗、禁止路径穿越、限制总占用并自动清理；
- 出站只允许当前 workspace 内的普通文件，禁止把 `~/.dsh` 凭据/状态文件或任意用户路径发出；
- 只有绑定者本人能触发/接收媒体；不要让收到的文件改变权限或自动执行；
- 媒体可能包含个人隐私，README 要提醒用户不要发敏感工作区文件，并说明保留策略。

## 7. 建议

推荐把 **0.4.0 定位为「接收图片 + 接收文件」**，先把「手机发截图/文档给 DSH 分析」跑通并用真实微信验证；「DSH 把生成文件发回微信」作为 0.5.0。这样任务边界清晰、风险可控，也符合 Lite 的轻量定位。
