/**
 * iLink media helpers: message parsing, Weixin CDN URL allow-listing, and
 * AES-128-ECB encryption used by the ClawBot media upload/download flow.
 */
import { createCipheriv, createDecipheriv } from 'node:crypto'

export const WEIXIN_CDN_HOST = 'novac2c.cdn.weixin.qq.com'
export const WEIXIN_CDN_BASE_URL = `https://${WEIXIN_CDN_HOST}/c2c`
export const IMAGE_MEDIA_TYPES = Object.freeze(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
export const DEFAULT_MEDIA_LIMITS = Object.freeze({
  maxImagesPerMessage: 4,
  maxFilesPerMessage: 4,
  maxVideosPerMessage: 1,
  maxImageBytes: 10 * 1024 * 1024,
  maxFileBytes: 20 * 1024 * 1024,
  maxVideoBytes: 100 * 1024 * 1024,
  maxTotalBytes: 32 * 1024 * 1024,
})

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function normalizeMedia(raw) {
  if (!raw || typeof raw !== 'object') return {}
  const out = {}
  for (const key of ['encrypt_query_param', 'full_url', 'aes_key']) {
    const value = nonEmpty(raw[key])
    if (value) out[key] = value
  }
  return out
}

/** Make a display-safe basename; callers add their own unique prefix on disk. */
export function safeFileName(value, fallback = 'wechat-file') {
  let name = typeof value === 'string' ? value : ''
  // The file name may arrive with a client-side path attached.
  name = name.replace(/\\/g, '/').split('/').pop() ?? ''
  name = name
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"|?*]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim()
  if (!name || name === '.' || name === '..') name = fallback
  if (name.length > 120) {
    const dot = name.lastIndexOf('.')
    const ext = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : ''
    name = `${name.slice(0, 120 - ext.length)}${ext}`
  }
  return name
}

/** Extract text/transcript and media descriptors from one iLink message. */
export function parseWeixinMessage(message) {
  const textParts = []
  const media = []
  let unsupportedCount = 0
  for (const item of Array.isArray(message?.item_list) ? message.item_list : []) {
    if (item?.type === 1 && typeof item.text_item?.text === 'string') {
      const text = item.text_item.text.trim()
      if (text) textParts.push(text)
      continue
    }
    if (item?.type === 3 && typeof item.voice_item?.text === 'string') {
      const text = item.voice_item.text.trim()
      if (text) textParts.push(text)
      else unsupportedCount += 1
      continue
    }
    if (item?.image_item && typeof item.image_item === 'object') {
      const descriptor = { kind: 'image', media: normalizeMedia(item.image_item.media) }
      const aeskey = nonEmpty(item.image_item.aeskey)
      if (aeskey) descriptor.aeskey = aeskey
      media.push(descriptor)
      continue
    }
    if (item?.file_item && typeof item.file_item === 'object') {
      const rawSize = Number(item.file_item.len)
      const descriptor = {
        kind: 'file',
        fileName: safeFileName(item.file_item.file_name),
        media: normalizeMedia(item.file_item.media),
      }
      if (Number.isFinite(rawSize) && rawSize >= 0) descriptor.size = rawSize
      const aeskey = nonEmpty(item.file_item.aeskey)
      if (aeskey) descriptor.aeskey = aeskey
      media.push(descriptor)
      continue
    }
    if (item?.video_item && typeof item.video_item === 'object') {
      const rawSize = Number(item.video_item.video_size)
      const descriptor = { kind: 'video', media: normalizeMedia(item.video_item.media) }
      if (Number.isFinite(rawSize) && rawSize > 0) descriptor.size = rawSize
      const thumb = normalizeMedia(item.video_item.thumb_media)
      if (Object.keys(thumb).length > 0) descriptor.thumbMedia = thumb
      const aeskey = nonEmpty(item.video_item.aeskey)
      if (aeskey) descriptor.aeskey = aeskey
      media.push(descriptor)
      continue
    }
    if (item) unsupportedCount += 1
  }
  return { text: textParts.join('\n').trim(), media, unsupportedCount }
}

/** Parse either the direct hex `aeskey` or base64 `media.aes_key` encodings. */
export function parseWeixinAesKey(item) {
  const directHex = nonEmpty(item?.aeskey)
  if (directHex) {
    if (!/^[0-9a-fA-F]{32}$/.test(directHex)) throw new Error('微信媒体加密密钥无效。')
    return Buffer.from(directHex, 'hex')
  }
  const encoded = nonEmpty(item?.media?.aes_key)
  if (!encoded || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    throw new Error('微信媒体加密密钥无效。')
  }
  const raw = Buffer.from(encoded, 'base64')
  if (raw.length === 16) return raw
  if (raw.length === 32 && /^[0-9a-fA-F]{32}$/.test(raw.toString('ascii'))) {
    return Buffer.from(raw.toString('ascii'), 'hex')
  }
  throw new Error('微信媒体加密密钥无效。')
}

/** Build an allow-listed Weixin CDN download URL from an iLink media object. */
export function weixinDownloadUrl(media) {
  const query = nonEmpty(media?.encrypt_query_param)
  if (query) {
    return `${WEIXIN_CDN_BASE_URL}/download?encrypted_query_param=${encodeURIComponent(query)}`
  }
  const fullUrl = nonEmpty(media?.full_url)
  if (!fullUrl) throw new Error('微信媒体没有可用的下载地址。')
  let url
  try {
    url = new URL(fullUrl)
  } catch {
    throw new Error('微信媒体下载地址无效。')
  }
  if (url.protocol !== 'https:' || url.hostname !== WEIXIN_CDN_HOST
    || (url.port && url.port !== '443') || url.username || url.password
    || !url.pathname.startsWith('/c2c/')) {
    throw new Error('微信媒体下载地址不受信任。')
  }
  url.hash = ''
  return url.toString()
}

/** Accept only an HTTPS Weixin CDN upload URL returned by getuploadurl. */
export function weixinUploadUrl(value) {
  let url
  try {
    url = new URL(value)
  } catch {
    throw new Error('微信服务返回了无效的上传地址。')
  }
  if (url.protocol !== 'https:' || url.hostname !== WEIXIN_CDN_HOST
    || (url.port && url.port !== '443') || url.username || url.password
    || url.pathname !== '/c2c/upload') {
    throw new Error('微信服务返回了不受信任的上传地址。')
  }
  url.hash = ''
  return url
}

export function aesEcbPaddedSize(size) {
  return Math.ceil((size + 1) / 16) * 16
}

export function encryptEcb(bytes, key) {
  const cipher = createCipheriv('aes-128-ecb', key, null)
  return Buffer.concat([cipher.update(bytes), cipher.final()])
}

export function decryptEcb(ciphertext, key) {
  if (ciphertext.length === 0 || ciphertext.length % 16 !== 0) throw new Error('微信媒体密文长度无效。')
  const decipher = createDecipheriv('aes-128-ecb', key, null)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()])
}

/** Sniff common raster image formats supported by DSH image attachments. */
export function detectImageMediaType(bytes) {
  if (!bytes || bytes.length < 12) return null
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.subarray(0, 6).toString('ascii') === 'GIF87a' || bytes.subarray(0, 6).toString('ascii') === 'GIF89a') return 'image/gif'
  if (bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  return null
}

/** Sniff common video containers; returns the matching lowercase extension or null. */
export function detectVideoExtension(bytes) {
  if (!bytes || bytes.length < 12) return null
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  if (buffer.subarray(0, 4).toString('latin1') === 'RIFF'
    && buffer.subarray(8, 12).toString('ascii') === 'AVI ') return '.avi'
  if (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) {
    const head = buffer.subarray(0, Math.min(buffer.length, 4096)).toString('latin1')
    return head.includes('matroska') ? '.mkv' : '.webm'
  }
  const box = buffer.indexOf('ftyp', 4)
  if (box >= 0 && box <= 64 && buffer.length >= box + 8) {
    const brand = buffer.subarray(box + 4, box + 8).toString('latin1')
    if (brand === 'qt  ') return '.mov'
    if (brand.startsWith('M4V')) return '.m4v'
    return '.mp4'
  }
  return null
}

async function readLimitedBody(response, maxBytes) {
  const length = Number(response.headers?.get?.('content-length'))
  if (Number.isFinite(length) && length > maxBytes) {
    await response.body?.cancel?.().catch?.(() => undefined)
    throw new Error('微信媒体超过大小限制。')
  }
  const reader = response.body?.getReader?.()
  if (!reader) {
    const buffer = Buffer.from(await response.arrayBuffer())
    if (buffer.length > maxBytes) throw new Error('微信媒体超过大小限制。')
    return buffer
  }
  const chunks = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel?.().catch?.(() => undefined)
      throw new Error('微信媒体超过大小限制。')
    }
    chunks.push(Buffer.from(value))
  }
  return Buffer.concat(chunks)
}

/**
 * Download and decrypt one inbound Weixin image/file/video descriptor. The caller
 * owns size policy; this helper enforces it again on the wire and plaintext.
 */
export async function downloadWeixinMedia(descriptor, { fetchImpl = fetch, signal, maxBytes } = {}) {
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function')
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new TypeError('maxBytes must be a positive integer')
  const key = parseWeixinAesKey(descriptor)
  const url = weixinDownloadUrl(descriptor.media)
  let response
  try {
    response = await fetchImpl(url, { method: 'GET', redirect: 'error', signal })
  } catch (error) {
    if (signal?.aborted) throw error
    throw new Error('暂时无法连接微信媒体服务。')
  }
  if (!response?.ok) {
    await response?.body?.cancel?.().catch?.(() => undefined)
    throw new Error(`微信媒体下载失败（HTTP ${response?.status ?? 'unknown'}）。`)
  }
  const ciphertext = await readLimitedBody(response, aesEcbPaddedSize(maxBytes))
  let plaintext
  try {
    plaintext = decryptEcb(ciphertext, key)
  } catch {
    throw new Error('微信媒体解密失败。')
  }
  if (plaintext.length > maxBytes) throw new Error('微信媒体超过大小限制。')
  return plaintext
}
