/** Small, host-only helpers shared by the bridge and its tests. */

export function cleanString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

export function isWeixinHost(hostname) {
  const host = String(hostname).toLowerCase().replace(/\.$/, '')
  return host === 'weixin.qq.com' || host.endsWith('.weixin.qq.com')
    || host === 'wechat.com' || host.endsWith('.wechat.com')
}

export function normalizeBaseUrl(value, fallback = 'https://ilinkai.weixin.qq.com/') {
  let url
  try {
    url = new URL(cleanString(value) ?? fallback)
  } catch {
    throw new TypeError('微信服务返回了无效的连接地址。')
  }
  if (url.protocol !== 'https:' || !isWeixinHost(url.hostname)
    || (url.port && url.port !== '443') || url.username || url.password) {
    throw new TypeError('微信服务返回了不受信任的连接地址。')
  }
  url.search = ''
  url.hash = ''
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url.toString()
}

export function normalizeQrUrl(value) {
  const text = cleanString(value)
  if (!text) throw new TypeError('微信服务没有返回扫码地址。')
  let url
  try {
    url = new URL(text)
  } catch {
    throw new TypeError('微信服务返回了无效的扫码地址。')
  }
  if (url.protocol !== 'https:' || !isWeixinHost(url.hostname) || url.username || url.password) {
    throw new TypeError('微信服务返回了不受信任的扫码地址。')
  }
  return url.toString()
}

/** A numeric iLink error code, or null when the response reports success. */
export function rejectedProviderCode(value, fields = ['ret', 'errcode']) {
  if (!value || typeof value !== 'object') return null
  for (const field of fields) {
    const code = value[field]
    if (code !== undefined && code !== null && code !== 0 && code !== '0') {
      return String(code).slice(0, 100)
    }
  }
  return null
}

export function weixinMessageId(message) {
  if (message?.message_id !== undefined && message?.message_id !== null) {
    return String(message.message_id)
  }
  return cleanString(message?.client_id)
}

/**
 * Text from a WeChat text item, or the transcription WeChat attached to a
 * voice item. Images/files/videos are deliberately left for a future version.
 */
export function extractWeixinText(message) {
  for (const item of Array.isArray(message?.item_list) ? message.item_list : []) {
    if (item?.type === 1 && typeof item.text_item?.text === 'string') {
      const text = item.text_item.text.trim()
      if (text) return text
    }
    if (item?.type === 3 && typeof item.voice_item?.text === 'string') {
      const text = item.voice_item.text.trim()
      if (text) return text
    }
  }
  return null
}

/** Split long WeChat replies into platform-sized text chunks. */
export function splitText(text, maxChars = 1800) {
  const limit = Number.isSafeInteger(maxChars) && maxChars > 0 ? maxChars : 1800
  if (text.length <= limit) return [text]
  const chunks = []
  let remaining = text
  while (remaining.length > limit) {
    let splitAt = remaining.lastIndexOf('\n', limit)
    if (splitAt < Math.floor(limit * 0.6)) splitAt = limit
    chunks.push(remaining.slice(0, splitAt))
    remaining = remaining.slice(splitAt).replace(/^\n+/, '')
  }
  if (remaining) chunks.push(remaining)
  return chunks
}

/**
 * SessionController.wait returns assistant records newest-first. Pick the
 * newest committed assistant message that actually has visible text; reasoning
 * blocks and tool-call arguments are never sent to WeChat.
 */
export function extractAssistantReply(records) {
  if (!Array.isArray(records)) return null
  for (const record of records) {
    const event = record?.event ?? record
    if (event?.type !== 'assistant/message') continue
    const message = event.data?.message ?? event.message
    const content = message?.content
    if (!Array.isArray(content)) continue
    const text = content
      .filter(block => block?.type === 'text' && typeof block.text === 'string')
      .map(block => block.text)
      .join('\n')
      .trim()
    if (text) return text
  }
  return null
}

export function safeErrorMessage(error, fallback = '发生未知错误') {
  const message = error instanceof Error
    ? error.message
    : (typeof error?.message === 'string' ? error.message : String(error ?? ''))
  const oneLine = message.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 500)
  return oneLine || fallback
}

export function maskId(value) {
  const text = cleanString(value)
  if (!text) return null
  if (text.length <= 8) return `${text.slice(0, 2)}…${text.slice(-2)}`
  return `${text.slice(0, 5)}…${text.slice(-4)}`
}

export function abortableDelay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
