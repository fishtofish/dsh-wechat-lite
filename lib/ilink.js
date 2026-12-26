/**
 * Minimal client for Tencent's WeChat iLink bot protocol.
 *
 * The wire shape follows the public iLink/ClawBot flow and was checked against
 * dsh-im's MIT-licensed WeChat adapter (src/channels/weixin/weixin-api.mjs).
 * Only the endpoints this text-only bridge needs are implemented here.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import {
  cleanString,
  isWeixinHost,
  normalizeBaseUrl,
  normalizeQrUrl,
  rejectedProviderCode,
} from './helpers.js'

export const ILINK_BASE_URL = 'https://ilinkai.weixin.qq.com/'
export const ILINK_BOT_TYPE = '3'
const ILINK_APP_ID = 'bot'
const ILINK_CLIENT_VERSION = (2 << 16) | (4 << 8) | 6
const CHANNEL_VERSION = '2.4.6'
const BOT_AGENT = 'DeepSeekHarness/1.1.0'
const DEFAULT_TIMEOUT_MS = 15_000
const LONG_POLL_TIMEOUT_MS = 35_000

export class IlinkError extends Error {
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'IlinkError'
    this.code = code
    this.status = options.status
    this.providerCode = options.providerCode
  }
}

function providerFailure(code, message) {
  if (code === '-14') {
    return new IlinkError('stale-token', '微信登录凭据已失效，请重新扫码绑定。', { providerCode: code })
  }
  return new IlinkError('provider-rejected', message, { providerCode: code })
}

function commonHeaders() {
  return {
    'iLink-App-Id': ILINK_APP_ID,
    'iLink-App-ClientVersion': String(ILINK_CLIENT_VERSION),
  }
}

function authenticatedHeaders(token) {
  return {
    ...commonHeaders(),
    'content-type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    'X-WECHAT-UIN': Buffer.from(String(randomBytes(4).readUInt32BE(0)), 'utf8').toString('base64'),
    Authorization: `Bearer ${token.trim()}`,
  }
}

function baseInfo() {
  return { channel_version: CHANNEL_VERSION, bot_agent: BOT_AGENT }
}

function trustedEndpoint(url) {
  if (url.protocol !== 'https:' || !isWeixinHost(url.hostname)
    || (url.port && url.port !== '443') || url.username || url.password) {
    throw new IlinkError('untrusted-endpoint', '拒绝访问不受信任的微信服务地址。')
  }
  return url
}

async function requestJson(fetchImpl, {
  baseUrl = ILINK_BASE_URL,
  endpoint,
  method = 'GET',
  body,
  token,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal,
}) {
  const base = normalizeBaseUrl(baseUrl)
  const url = trustedEndpoint(new URL(endpoint, base))
  const controller = new AbortController()
  let timedOut = false
  const onAbort = () => controller.abort(signal?.reason)
  if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError')
  signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  try {
    const response = await fetchImpl(url, {
      method,
      headers: token ? authenticatedHeaders(token) : {
        ...commonHeaders(),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: 'error',
      signal: controller.signal,
    })
    if (!response.ok) {
      try { await response.body?.cancel?.() } catch {}
      const code = response.status === 401 || response.status === 403 ? 'unauthorized' : 'http-error'
      throw new IlinkError(code, `微信服务请求失败（HTTP ${response.status}）。`, { status: response.status })
    }
    try {
      return await response.json()
    } catch (error) {
      throw new IlinkError('invalid-response', '微信服务返回了无法解析的响应。', { cause: error })
    }
  } catch (error) {
    if (signal?.aborted) throw error
    if (error instanceof IlinkError) throw error
    if (timedOut) throw new IlinkError('timeout', '微信服务响应超时。', { cause: error })
    throw new IlinkError('network-error', '暂时无法连接微信服务。', { cause: error })
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

export function createIlinkClient({ fetchImpl = fetch } = {}) {
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function')

  return Object.freeze({
    async beginLogin({ localTokens = [], signal } = {}) {
      const tokens = [...new Set(localTokens.map(cleanString).filter(Boolean))].slice(-10)
      const response = await requestJson(fetchImpl, {
        endpoint: `ilink/bot/get_bot_qrcode?bot_type=${ILINK_BOT_TYPE}`,
        method: 'POST',
        body: { local_token_list: tokens },
        timeoutMs: 10_000,
        signal,
      })
      const rejected = rejectedProviderCode(response)
      if (rejected) {
        throw new IlinkError('qr-request-rejected', '微信服务拒绝了二维码申请。', { providerCode: rejected })
      }
      const qrcode = cleanString(response?.qrcode)
      if (!qrcode) throw new IlinkError('invalid-qr', '微信服务没有返回二维码令牌。')
      return { qrcode, qrUrl: normalizeQrUrl(response?.qrcode_img_content) }
    },

    async pollLogin({ qrcode, baseUrl = ILINK_BASE_URL, verifyCode, signal }) {
      const qr = cleanString(qrcode)
      if (!qr) throw new TypeError('qrcode is required')
      let endpoint = `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qr)}`
      if (cleanString(verifyCode)) endpoint += `&verify_code=${encodeURIComponent(verifyCode.trim())}`
      try {
        const response = await requestJson(fetchImpl, {
          baseUrl,
          endpoint,
          timeoutMs: LONG_POLL_TIMEOUT_MS,
          signal,
        })
        const rejected = rejectedProviderCode(response)
        if (rejected) {
          throw new IlinkError('login-rejected', '微信服务拒绝了扫码状态请求。', { providerCode: rejected })
        }
        return response
      } catch (error) {
        // A long poll that simply reached its deadline is still "waiting".
        if (error instanceof IlinkError && error.code === 'timeout') return { status: 'wait' }
        throw error
      }
    },

    async getUpdates({ baseUrl, token, getUpdatesBuf = '', timeoutMs = LONG_POLL_TIMEOUT_MS, signal }) {
      try {
        const response = await requestJson(fetchImpl, {
          baseUrl,
          endpoint: 'ilink/bot/getupdates',
          method: 'POST',
          body: { get_updates_buf: getUpdatesBuf, base_info: baseInfo() },
          token,
          timeoutMs,
          signal,
        })
        const rejected = rejectedProviderCode(response)
        if (rejected) throw providerFailure(rejected, '微信消息同步请求被拒绝。')
        return response
      } catch (error) {
        if (error instanceof IlinkError && error.code === 'timeout') {
          return { ret: 0, msgs: [], get_updates_buf: getUpdatesBuf }
        }
        if (error instanceof IlinkError && error.code === 'unauthorized') {
          throw new IlinkError('stale-token', '微信登录凭据已失效，请重新扫码绑定。', { status: error.status })
        }
        throw error
      }
    },

    async sendText({ baseUrl, token, toUserId, text, contextToken, runId, signal }) {
      const recipient = cleanString(toUserId)
      const content = cleanString(text)
      if (!recipient || !content) throw new TypeError('toUserId and text are required')
      const response = await requestJson(fetchImpl, {
        baseUrl,
        endpoint: 'ilink/bot/sendmessage',
        method: 'POST',
        token,
        timeoutMs: 30_000,
        signal,
        body: {
          msg: {
            from_user_id: '',
            to_user_id: recipient,
            client_id: `dsh-wechat-bridge-${randomUUID()}`,
            message_type: 2,
            message_state: 2,
            item_list: [{ type: 1, text_item: { text: content } }],
            ...(cleanString(contextToken) ? { context_token: contextToken.trim() } : {}),
            ...(cleanString(runId) ? { run_id: runId.trim() } : {}),
          },
          base_info: baseInfo(),
        },
      })
      const rejected = rejectedProviderCode(response)
      if (rejected) {
        throw new IlinkError('send-rejected', '微信服务拒绝了回复消息。', { providerCode: rejected })
      }
      return response
    },

    async notifyStart({ baseUrl, token, signal }) {
      const response = await requestJson(fetchImpl, {
        baseUrl,
        endpoint: 'ilink/bot/msg/notifystart',
        method: 'POST',
        body: { base_info: baseInfo() },
        token,
        timeoutMs: 10_000,
        signal,
      })
      const rejected = rejectedProviderCode(response)
      if (rejected) throw providerFailure(rejected, '微信账号连接启动失败。')
      return response
    },

    async notifyStop({ baseUrl, token, signal }) {
      const response = await requestJson(fetchImpl, {
        baseUrl,
        endpoint: 'ilink/bot/msg/notifystop',
        method: 'POST',
        body: { base_info: baseInfo() },
        token,
        timeoutMs: 10_000,
        signal,
      })
      const rejected = rejectedProviderCode(response)
      if (rejected) throw providerFailure(rejected, '微信账号连接停止失败。')
      return response
    },
  })
}
