/**
 * Single-owner, text-only WeChat bridge.
 *
 * iLink owns the WeChat side. DSH's own Session Controller owns every model
 * turn, tool, approval and Session record; this class only maps the scanner's
 * WeChat direct chat to one DSH Session and delivers final assistant text.
 */
import { createHash } from 'node:crypto'
import { mkdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import QRCode from 'qrcode'
import {
  abortableDelay,
  cleanString,
  extractAssistantReply,
  extractWeixinText,
  maskId,
  normalizeBaseUrl,
  safeErrorMessage,
  splitText,
  weixinMessageId,
} from './helpers.js'
import { createIlinkClient, ILINK_BASE_URL } from './ilink.js'
import { emptyState, MAX_SEEN, StateStore } from './store.js'

export const TOKEN_REF = 'DSH_WECHAT_BRIDGE_BOT_TOKEN'
const QR_TTL_MS = 5 * 60_000
const MAX_CHUNKS = 20
const MAX_ERROR_CHARS = 1800

export class BridgeError extends Error {
  constructor(code, message, status = 400) {
    super(message)
    this.name = 'BridgeError'
    this.code = code
    this.status = status
  }
}

function freshConnection() {
  return { state: 'disconnected', lastPollAt: null, lastError: null, connectedAt: null }
}

function isMissingSessionError(error) {
  return error?.code === 'session/not-found'
}

/** A comparable absolute path: resolved, with Windows aliases removed. */
function comparablePath(value) {
  let resolved = path.resolve(value)
  if (process.platform === 'win32') {
    resolved = resolved
      .replace(/^\\\\\?\\UNC\\/i, '\\\\')
      .replace(/^\\\\[?.]\\/i, '')
      .toLowerCase()
  } else if (process.platform === 'darwin') {
    resolved = resolved.toLowerCase()
  }
  return resolved
}

/** True when basePath equals descendantPath or is one of its ancestors. */
function isSameOrAncestorPath(basePath, descendantPath) {
  const base = comparablePath(basePath)
  const descendant = comparablePath(descendantPath)
  if (base === descendant) return true
  return descendant.startsWith(base.endsWith(path.sep) ? base : `${base}${path.sep}`)
}

export class WechatBridge {
  constructor({ home, credentials, sessionController, workspaceRegistry, logger = console, api = createIlinkClient() }) {
    if (!home) throw new TypeError('home is required')
    if (!credentials?.resolve || !credentials?.set || !credentials?.unset) {
      throw new TypeError('A credentials provider is required')
    }
    if (!sessionController?.create || !sessionController?.prompt || !sessionController?.wait) {
      throw new TypeError('The DSH Session Controller is required')
    }
    this.home = home
    this.credentials = credentials
    this.sessionController = sessionController
    this.workspaceRegistry = workspaceRegistry ?? null
    this.logger = logger
    this.api = api
    this.dataDir = path.join(home, 'wechat-bridge')
    this.defaultWorkspace = path.join(this.dataDir, 'workspace')
    this.store = new StateStore(path.join(this.dataDir, 'state.json'))
    this.connection = freshConnection()
    this.bindState = null
    this.bindAttempt = null
    this.bindGeneration = 0
    this.monitorAbort = null
    this.monitorPromise = null
    this.monitorToken = null
    this.processing = false
    this.processPromise = null
    this.currentMessageId = null
    this.disposed = false
    this.disposeController = new AbortController()
    this.ready = false
    this.initError = null
    this.initPromise = null
  }

  initialize() {
    if (!this.initPromise) this.initPromise = this.#initialize()
    return this.initPromise
  }

  async #initialize() {
    try {
      await this.store.load()
      this.ready = true
    } catch (error) {
      this.initError = `无法读取微信桥状态：${safeErrorMessage(error)}`
      this.#setConnection('error', { lastError: this.initError })
      this.logger.error?.('[dsh-wechat-bridge] initialize failed:', this.initError)
      return
    }
    if (this.store.state.bot) {
      // Register the configured directory in DSH and account for an existing
      // Session so it is grouped under that Workspace in the sidebar.
      await this.#accountWorkspace(
        this.store.state.workspace ?? this.defaultWorkspace,
        this.store.state.sessionId,
      )
      const token = await this.#token().catch(() => null)
      if (token) {
        this.#setConnection('connecting', { lastError: null })
        this.#spawnMonitor()
      } else {
        this.#setConnection('needs_rebind', { lastError: '本机凭据已缺失，请重新扫码绑定。' })
      }
    }
    this.#kickQueue()
  }

  async #token() {
    const hit = await this.credentials.resolve(TOKEN_REF)
    return cleanString(hit?.value)
  }

  #setConnection(state, patch = {}) {
    this.connection = { ...this.connection, ...patch, state }
  }

  #signalWithTimeout(ms) {
    return AbortSignal.any([this.disposeController.signal, AbortSignal.timeout(ms)])
  }

  #requireReady() {
    if (this.disposed) throw new BridgeError('DISPOSED', '微信桥已停止。', 503)
    if (!this.ready || this.initError) {
      throw new BridgeError('STATE_ERROR', this.initError ?? '微信桥尚未就绪。', 503)
    }
  }

  /** Safe status for the settings UI. Never returns bot tokens or raw QR tokens. */
  status() {
    const state = this.store.state
    const configured = Boolean(state.bot)
    const attempt = this.bindState
    const binding = attempt
      ? {
          phase: attempt.phase,
          qrDataUrl: attempt.qrDataUrl ?? null,
          expiresAt: attempt.expiresAt ?? null,
          error: attempt.error ?? null,
        }
      : { phase: configured ? 'connected' : 'idle', qrDataUrl: null, expiresAt: null, error: null }
    return {
      version: '0.1.1',
      ready: this.ready,
      configured,
      binding,
      connection: {
        state: this.connection.state,
        lastPollAt: this.connection.lastPollAt,
        connectedAt: this.connection.connectedAt ?? state.bot?.connectedAt ?? null,
        lastError: this.connection.lastError,
      },
      bot: state.bot
        ? {
            account: maskId(state.bot.accountId),
            owner: maskId(state.bot.ownerUserId),
            boundAt: state.bot.boundAt,
          }
        : null,
      sessionId: state.sessionId,
      workspace: state.workspace ?? this.defaultWorkspace,
      defaultWorkspace: this.defaultWorkspace,
      customWorkspace: Boolean(state.workspace),
      pendingCount: state.pending.length,
      busy: this.processing,
      stats: { ...state.stats },
      lastError: state.lastError,
      initError: this.initError,
      limits: { textOnly: true, remoteApproval: false, maxReplyChars: 1800 },
    }
  }

  // ---------------------------------------------------------------------
  // QR bind / unbind
  // ---------------------------------------------------------------------

  #isCurrentBind(attempt) {
    return !this.disposed && this.bindAttempt === attempt && !attempt.controller.signal.aborted
  }

  #updateBind(attempt, patch) {
    if (!this.#isCurrentBind(attempt)) return
    this.bindState = { ...this.bindState, ...patch }
  }

  #invalidateBind() {
    this.bindGeneration += 1
    const previous = this.bindAttempt
    this.bindAttempt = null
    this.bindState = null
    previous?.controller.abort()
  }

  async startBind() {
    await this.initialize()
    this.#requireReady()
    const currentToken = await this.#token().catch(() => null)
    if (this.store.state.bot && this.connection.state !== 'needs_rebind' && currentToken) {
      throw new BridgeError('ALREADY_BOUND', '已绑定微信机器人。如需更换，请先移除本机绑定。', 409)
    }
    this.#invalidateBind()
    const generation = this.bindGeneration + 1
    this.bindGeneration = generation
    const controller = new AbortController()
    const attempt = {
      generation,
      controller,
      qrcode: null,
      qrUrl: null,
      baseUrl: ILINK_BASE_URL,
      expiresAt: 0,
      task: null,
    }
    this.bindAttempt = attempt
    this.bindState = { phase: 'starting', qrDataUrl: null, expiresAt: null, error: null }
    try {
      const login = await this.api.beginLogin({
        localTokens: currentToken ? [currentToken] : [],
        signal: controller.signal,
      })
      if (!this.#isCurrentBind(attempt)) return this.status()
      const qrDataUrl = await QRCode.toDataURL(login.qrUrl, {
        width: 320,
        margin: 2,
        errorCorrectionLevel: 'M',
      })
      if (!this.#isCurrentBind(attempt)) return this.status()
      attempt.qrcode = login.qrcode
      attempt.qrUrl = login.qrUrl
      attempt.expiresAt = Date.now() + QR_TTL_MS
      this.#updateBind(attempt, {
        phase: 'waiting',
        qrDataUrl,
        expiresAt: attempt.expiresAt,
        error: null,
      })
      this.#spawnBindPolling(attempt, null)
    } catch (error) {
      if (this.#isCurrentBind(attempt)) {
        this.#updateBind(attempt, {
          phase: 'error',
          error: `生成二维码失败：${safeErrorMessage(error)}`,
        })
      }
    }
    return this.status()
  }

  #spawnBindPolling(attempt, verifyCode) {
    let promise
    promise = this.#pollBind(attempt, verifyCode)
      .catch(error => {
        if (!this.#isCurrentBind(attempt)) return
        this.#updateBind(attempt, {
          phase: 'error',
          error: `扫码绑定失败：${safeErrorMessage(error)}`,
        })
      })
      .finally(() => {
        if (attempt.task === promise) attempt.task = null
      })
    attempt.task = promise
  }

  async #pollBind(attempt, initialVerifyCode) {
    let verifyCode = initialVerifyCode
    while (this.#isCurrentBind(attempt)) {
      if (Date.now() >= attempt.expiresAt) {
        this.#updateBind(attempt, { phase: 'expired', error: '二维码已过期，请重新生成。' })
        return
      }
      const response = await this.api.pollLogin({
        qrcode: attempt.qrcode,
        baseUrl: attempt.baseUrl,
        ...(verifyCode ? { verifyCode } : {}),
        signal: attempt.controller.signal,
      })
      if (!this.#isCurrentBind(attempt)) return
      verifyCode = null
      const status = response?.status
      if (status === 'wait') {
        this.#updateBind(attempt, { phase: 'waiting', error: null })
        continue
      }
      if (status === 'scaned') {
        this.#updateBind(attempt, { phase: 'scanned', error: null })
        continue
      }
      if (status === 'scaned_but_redirect') {
        const redirect = cleanString(response.redirect_host)
        if (redirect) {
          attempt.baseUrl = normalizeBaseUrl(redirect.includes('://') ? redirect : `https://${redirect}`)
        }
        this.#updateBind(attempt, { phase: 'scanned', error: null })
        continue
      }
      if (status === 'need_verifycode') {
        this.#updateBind(attempt, { phase: 'needs_verification', error: null })
        return
      }
      if (status === 'verify_code_blocked') {
        this.#updateBind(attempt, { phase: 'error', error: '配对码多次错误，请重新生成二维码。' })
        return
      }
      if (status === 'expired') {
        this.#updateBind(attempt, { phase: 'expired', error: '二维码已过期，请重新生成。' })
        return
      }
      if (status === 'binded_redirect') {
        this.#updateBind(attempt, {
          phase: 'error',
          error: '该微信已绑定过机器人，但本机没有可恢复的凭据。请在微信中移除旧机器人，或重新申请二维码。',
        })
        return
      }
      if (status === 'confirmed') {
        await this.#activateFromLogin(attempt, response)
        return
      }
      throw new Error('微信服务返回了无法识别的扫码状态。')
    }
  }

  async submitVerifyCode(input) {
    await this.initialize()
    this.#requireReady()
    const attempt = this.bindAttempt
    if (!attempt || this.bindState?.phase !== 'needs_verification') {
      throw new BridgeError('NO_VERIFY', '当前不需要输入配对码。', 409)
    }
    const code = typeof input === 'string' ? input.trim() : ''
    if (!/^\d{4,8}$/.test(code)) {
      throw new BridgeError('INVALID_VERIFY_CODE', '配对码应为 4 到 8 位数字。')
    }
    this.#updateBind(attempt, { phase: 'verifying', error: null })
    // Let the previous long-poll task finish its finally block first.
    await attempt.task?.catch(() => undefined)
    if (!this.#isCurrentBind(attempt)) return this.status()
    this.#spawnBindPolling(attempt, code)
    return this.status()
  }

  async #activateFromLogin(attempt, response) {
    const token = cleanString(response.bot_token)
    const accountId = cleanString(response.ilink_bot_id)
    const ownerUserId = cleanString(response.ilink_user_id)
    if (!token || !accountId || !ownerUserId) {
      throw new Error('微信授权成功，但返回的账号凭据不完整。')
    }
    const baseUrl = normalizeBaseUrl(cleanString(response.baseurl) ?? attempt.baseUrl)
    this.#updateBind(attempt, { phase: 'connecting', error: null })
    await this.stopMonitor({ notify: true })
    try {
      await this.credentials.set(TOKEN_REF, token)
    } catch (error) {
      throw new Error(`无法保存微信凭据：${safeErrorMessage(error)}`)
    }
    const previous = this.store.state.bot
    const sameAccount = previous?.accountId === accountId && previous?.ownerUserId === ownerUserId
    await this.store.update(draft => {
      draft.bot = {
        accountId,
        ownerUserId,
        baseUrl,
        boundAt: new Date().toISOString(),
        connectedAt: null,
      }
      if (!sameAccount) {
        draft.sessionId = null
        draft.updatesBuf = ''
        draft.pending = []
        draft.seen = []
        draft.stats = emptyState().stats
      }
      draft.lastError = null
      return true
    })
    if (this.bindAttempt === attempt) {
      this.bindAttempt = null
      this.bindState = null
    }
    this.#setConnection('connecting', { lastError: null, lastPollAt: null, connectedAt: null })
    this.logger.info?.('[dsh-wechat-bridge] WeChat account bound; starting iLink long poll.')
    this.#spawnMonitor()
  }

  cancelBind() {
    this.#invalidateBind()
    return this.status()
  }

  async disconnect() {
    await this.initialize()
    this.#requireReady()
    if (this.processing) {
      throw new BridgeError('BUSY', '当前有微信消息正在处理，请等回复完成后再断开。', 409)
    }
    this.#invalidateBind()
    await this.stopMonitor({ notify: true })
    await this.credentials.unset(TOKEN_REF)
    await this.store.update(draft => {
      draft.bot = null
      draft.sessionId = null
      draft.updatesBuf = ''
      draft.pending = []
      draft.seen = []
      draft.lastError = null
      draft.stats = emptyState().stats
      return true
    })
    this.connection = freshConnection()
    return this.status()
  }

  // ---------------------------------------------------------------------
  // iLink monitor
  // ---------------------------------------------------------------------

  async reconnect() {
    await this.initialize()
    this.#requireReady()
    if (!this.store.state.bot) throw new BridgeError('NOT_BOUND', '还没有绑定微信机器人。', 409)
    if (this.processing) throw new BridgeError('BUSY', '当前有消息正在处理，请稍后再试。', 409)
    await this.stopMonitor({ notify: true })
    this.#setConnection('connecting', { lastError: null })
    this.#spawnMonitor()
    return this.status()
  }

  #spawnMonitor() {
    if (this.disposed) return
    const controller = new AbortController()
    const previous = this.monitorAbort
    previous?.abort()
    this.monitorAbort = controller
    let promise
    promise = this.#monitorLoop(controller.signal)
      .catch(error => {
        if (controller.signal.aborted) return
        this.#setConnection('error', { lastError: safeErrorMessage(error, '微信连接意外停止。') })
        this.logger.error?.('[dsh-wechat-bridge] monitor stopped:', safeErrorMessage(error))
      })
      .finally(() => {
        if (this.monitorAbort === controller) {
          this.monitorAbort = null
          this.monitorPromise = null
          this.monitorToken = null
        }
      })
    this.monitorPromise = promise
  }

  async stopMonitor({ notify = false } = {}) {
    const controller = this.monitorAbort
    const promise = this.monitorPromise
    const token = this.monitorToken
    const bot = this.store.state.bot
    if (controller) controller.abort()
    if (this.monitorAbort === controller) {
      this.monitorAbort = null
      this.monitorPromise = null
      this.monitorToken = null
    }
    await promise?.catch(() => undefined)
    if (notify && token && bot?.baseUrl) {
      try {
        await this.api.notifyStop({
          baseUrl: bot.baseUrl,
          token,
          signal: AbortSignal.timeout(5_000),
        })
      } catch (error) {
        this.logger.warn?.('[dsh-wechat-bridge] iLink notifyStop failed:', safeErrorMessage(error))
      }
    }
    if (!this.disposed && !this.monitorAbort) {
      this.#setConnection('disconnected', { lastError: null })
    }
  }

  async #monitorLoop(signal) {
    const bot = this.store.state.bot
    if (!bot) return
    let token
    try {
      token = await this.#token()
    } catch (error) {
      this.#setConnection('needs_rebind', { lastError: `无法读取微信凭据：${safeErrorMessage(error)}` })
      return
    }
    if (!token) {
      this.#setConnection('needs_rebind', { lastError: '本机凭据已缺失，请重新扫码绑定。' })
      return
    }
    this.monitorToken = token
    let started = false
    let failures = 0
    while (!signal.aborted) {
      try {
        if (!started) {
          await this.api.notifyStart({ baseUrl: bot.baseUrl, token, signal: this.#raceSignal(signal, 15_000) })
          if (signal.aborted) return
          started = true
          // notifyStart succeeded; the first getUpdates call is a long poll
          // that may stay open until a message arrives. The account is already
          // connected at this point, so do not leave the settings page saying
          // "connecting" for the whole poll interval.
          this.connection = {
            state: 'connected',
            lastPollAt: this.connection.lastPollAt,
            lastError: null,
            connectedAt: this.connection.connectedAt ?? new Date().toISOString(),
          }
        }
        const response = await this.api.getUpdates({
          baseUrl: bot.baseUrl,
          token,
          getUpdatesBuf: this.store.state.updatesBuf,
          signal,
        })
        if (signal.aborted) return
        failures = 0
        this.connection = {
          state: 'connected',
          lastPollAt: Date.now(),
          lastError: null,
          connectedAt: this.connection.connectedAt ?? new Date().toISOString(),
        }
        await this.#acceptUpdates(response)
      } catch (error) {
        if (signal.aborted) return
        if (error?.code === 'stale-token' || error?.code === 'unauthorized') {
          this.#setConnection('needs_rebind', { lastError: '微信凭据已失效，请重新扫码绑定。' })
          this.logger.warn?.('[dsh-wechat-bridge] iLink credential expired; re-scan required.')
          return
        }
        failures += 1
        this.#setConnection('reconnecting', {
          lastError: safeErrorMessage(error, '微信连接暂时中断。'),
        })
        this.logger.warn?.('[dsh-wechat-bridge] iLink connection issue:', safeErrorMessage(error))
        try {
          await abortableDelay(Math.min(2_000 * (2 ** (Math.min(failures, 4) - 1)), 15_000), signal)
        } catch {
          return
        }
      }
    }
  }

  #raceSignal(signal, ms) {
    return AbortSignal.any([signal, AbortSignal.timeout(ms)])
  }

  async #acceptUpdates(response) {
    const messages = Array.isArray(response?.msgs) ? response.msgs : []
    const changed = await this.store.update(draft => {
      if (!draft.bot) return false
      let changedHere = false
      const seen = new Set(draft.seen)
      for (const message of messages) {
        if (!message || typeof message !== 'object' || message.message_type === 2) continue
        const id = weixinMessageId(message)
        const sender = cleanString(message.from_user_id)
        if (!id || !sender || seen.has(id) || draft.pending.some(item => item.id === id)) continue
        if (sender !== draft.bot.ownerUserId) {
          draft.stats.ignored += 1
          draft.seen.push(id)
          seen.add(id)
          changedHere = true
          continue
        }
        const contextToken = cleanString(message.context_token) ?? undefined
        const runId = cleanString(message.run_id) ?? undefined
        const text = extractWeixinText(message)
        if (text) {
          draft.pending.push({
            id,
            toUserId: sender,
            text,
            kind: 'text',
            contextToken,
            runId,
            receivedAt: Date.now(),
          })
        } else {
          draft.pending.push({
            id,
            toUserId: sender,
            text: '这个精简版微信桥目前只接收文字消息，以及微信已转成文字的语音；图片和文件暂时还不能处理。',
            kind: 'notice',
            contextToken,
            runId,
            receivedAt: Date.now(),
          })
        }
        draft.stats.received += 1
        draft.stats.lastMessageAt = new Date().toISOString()
        changedHere = true
      }
      const nextBuf = typeof response?.get_updates_buf === 'string' ? response.get_updates_buf : ''
      if (nextBuf && nextBuf !== draft.updatesBuf) {
        draft.updatesBuf = nextBuf
        changedHere = true
      }
      if (draft.seen.length > MAX_SEEN) draft.seen.splice(0, draft.seen.length - MAX_SEEN)
      return changedHere
    })
    if (changed === true) this.#kickQueue()
  }

  // ---------------------------------------------------------------------
  // Message queue and DSH Session bridge
  // ---------------------------------------------------------------------

  #kickQueue() {
    if (this.processing || this.disposed || !this.ready || this.store.state.pending.length === 0) return
    this.processing = true
    const task = (async () => {
      try {
        while (!this.disposed && this.ready) {
          const item = this.store.state.pending[0]
          if (!item) break
          this.currentMessageId = item.id
          try {
            const ok = await this.#processItem(item)
            if (this.disposed) break
            await this.#finishItem(item.id, { ok })
          } catch (error) {
            if (this.disposed) break
            await this.#finishItem(item.id, { ok: false, failure: error })
          }
        }
      } finally {
        this.processing = false
        this.currentMessageId = null
        this.processPromise = null
        if (!this.disposed && this.store.state.pending.length > 0) this.#kickQueue()
      }
    })()
    this.processPromise = task
  }

  async #finishItem(id, { ok, failure }) {
    await this.store.update(draft => {
      const index = draft.pending.findIndex(item => item.id === id)
      if (index >= 0) draft.pending.splice(index, 1)
      if (!draft.seen.includes(id)) draft.seen.push(id)
      if (draft.seen.length > MAX_SEEN) draft.seen.splice(0, draft.seen.length - MAX_SEEN)
      if (ok) {
        draft.stats.replied += 1
        draft.stats.lastReplyAt = new Date().toISOString()
        draft.lastError = null
      } else {
        draft.stats.failed += 1
        draft.lastError = safeErrorMessage(failure, '处理微信消息失败。')
      }
      return true
    })
  }

  async #processItem(item) {
    try {
      if (item.kind === 'notice') {
        await this.#sendChunks(item, item.text)
        return true
      }
      let sessionId = await this.#ensureSession()
      let baselineSeq = Number.isSafeInteger(item.baselineSeq) ? item.baselineSeq : null
      const requestId = `wechat-bridge-${createHash('sha256').update(item.id).digest('hex').slice(0, 32)}`
      for (let attempt = 0; ; attempt += 1) {
        try {
          const state = await this.sessionController.state(
            { sessionId },
            this.#signalWithTimeout(15_000),
          )
          if (attempt > 0 || baselineSeq === null) {
            baselineSeq = state.cursor
            await this.store.update(draft => {
              const pending = draft.pending.find(candidate => candidate.id === item.id)
              if (!pending) return false
              pending.baselineSeq = baselineSeq
              return true
            })
          }
          await this.sessionController.prompt(
            {
              requestId,
              sessionId,
              mode: 'queue',
              content: [{ type: 'text', text: item.text }],
            },
            this.#signalWithTimeout(15_000),
          )
          break
        } catch (error) {
          // The bound Session may have been deleted from DSH. Forget the stale
          // mapping and transparently start a fresh Session for this message.
          // Retry only before the prompt was admitted, so work is not duplicated.
          if (attempt === 0 && isMissingSessionError(error)) {
            await this.#clearSession(sessionId)
            sessionId = await this.#ensureSession()
            baselineSeq = null
            continue
          }
          throw error
        }
      }
      let result
      while (!this.disposed) {
        result = await this.sessionController.wait(
          { sessionId, afterSeq: baselineSeq, timeoutMs: 30_000, maxMessages: 50 },
          this.disposeController.signal,
        )
        if (result.reason === 'timeout') continue
        break
      }
      if (this.disposed) throw new Error('微信桥已停止。')
      let reply
      if (result.reason === 'input-required') {
        reply = '当前任务需要你在 DSH 里处理（审批或补充信息）。这个精简版还没有实现远程审批；请到 DSH 中处理并查看最终结果。'
      } else {
        reply = extractAssistantReply(result.output?.records)
      }
      if (!reply) reply = '任务已经结束，但没有可发送的文字回复。请到 DSH 中查看这次会话的结果。'
      await this.#sendChunks(item, reply)
      return true
    } catch (error) {
      if (!this.disposed) {
        try {
          await this.#sendChunks(
            item,
            `微信桥处理消息失败：${safeErrorMessage(error).slice(0, MAX_ERROR_CHARS)}`,
          )
        } catch (sendError) {
          this.logger.warn?.('[dsh-wechat-bridge] could not send failure notice:', safeErrorMessage(sendError))
        }
      }
      this.logger.warn?.('[dsh-wechat-bridge] message failed:', safeErrorMessage(error))
      throw error
    }
  }

  async #clearSession(sessionId) {
    await this.store.update(draft => {
      if (draft.sessionId !== sessionId) return false
      draft.sessionId = null
      return true
    })
  }

  async #ensureSession() {
    const existing = this.store.state.sessionId
    if (existing) return existing
    const workspace = this.store.state.workspace ?? this.defaultWorkspace
    await mkdir(workspace, { recursive: true })
    if (!(await stat(workspace)).isDirectory()) throw new Error('微信桥工作区不是目录。')
    const workspaceId = await this.#accountWorkspace(workspace)
    // session.create takes either workspaceId or cwd, never both. Passing the
    // registered Workspace also attaches the new Session to its sidebar group.
    const created = await this.sessionController.create(
      workspaceId ? { workspaceId } : { cwd: workspace },
    )
    const sessionId = cleanString(created?.sessionId)
    if (!sessionId) throw new Error('DSH 没有返回新会话 ID。')
    await this.store.update(draft => {
      if (draft.sessionId) return false
      draft.sessionId = sessionId
      return true
    })
    return this.store.state.sessionId ?? sessionId
  }

  /**
   * Register the directory as a DSH Workspace and make the bound Session a
   * member of it. DSH groups the sidebar by Workspace membership, not by the
   * Session header's cwd alone. Best-effort: a registry failure must not block
   * messaging; callers fall back to the legacy cwd-only Session creation.
   */
  async #accountWorkspace(workspacePath, sessionId = null) {
    const registry = this.workspaceRegistry
    if (typeof registry?.create !== 'function') return null
    let workspace
    try {
      await mkdir(workspacePath, { recursive: true })
      workspace = await registry.create(workspacePath)
    } catch (error) {
      this.logger.warn?.('[dsh-wechat-bridge] could not register DSH workspace:', safeErrorMessage(error))
      return null
    }
    const workspaceId = cleanString(workspace?.id)
    if (!workspaceId) return null
    if (sessionId && typeof workspace.attachSession === 'function') {
      try {
        const member = Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sessionId)
        if (!member) await workspace.attachSession(sessionId)
      } catch (error) {
        this.logger.warn?.('[dsh-wechat-bridge] could not account Session under workspace:', safeErrorMessage(error))
      }
    }
    return workspaceId
  }

  async #sendChunks(item, text) {
    const token = await this.#token()
    const bot = this.store.state.bot
    if (!bot || !token) throw new Error('微信尚未绑定或凭据不可用。')
    const chunks = splitText(text.trim(), 1800)
    if (chunks.length > MAX_CHUNKS) {
      throw new Error(`要发送的文字超过 ${MAX_CHUNKS} 条微信消息，已停止发送。`)
    }
    for (let index = 0; index < chunks.length; index += 1) {
      try {
        await this.api.sendText({
          baseUrl: bot.baseUrl,
          token,
          toUserId: item.toUserId,
          text: chunks[index],
          contextToken: item.contextToken,
          runId: item.runId,
          signal: this.#signalWithTimeout(35_000),
        })
      } catch (error) {
        if (error?.code === 'network-error' && !this.disposed) {
          await abortableDelay(700, this.disposeController.signal).catch(() => undefined)
          await this.api.sendText({
            baseUrl: bot.baseUrl,
            token,
            toUserId: item.toUserId,
            text: chunks[index],
            contextToken: item.contextToken,
            runId: item.runId,
            signal: this.#signalWithTimeout(35_000),
          })
        } else {
          throw error
        }
      }
      if (index < chunks.length - 1 && !this.disposed) {
        await abortableDelay(250, this.disposeController.signal).catch(() => undefined)
      }
    }
  }

  // ---------------------------------------------------------------------
  // User-facing settings actions
  // ---------------------------------------------------------------------

  async setWorkspace(input) {
    await this.initialize()
    this.#requireReady()
    if (this.processing) throw new BridgeError('BUSY', '当前有消息正在处理，请等回复完成后再修改。', 409)
    const raw = typeof input === 'string' ? input.trim() : ''
    if (raw && !path.isAbsolute(raw)) {
      throw new BridgeError('INVALID_WORKSPACE', '工作区必须是绝对路径。')
    }
    const normalized = path.resolve(raw ? raw : this.defaultWorkspace)
    const unsafeMessage = '请选择专门的子目录作为工作区，不要直接使用磁盘根目录、用户主目录或 DSH 数据目录。'
    const protectedPaths = new Set(
      [path.parse(normalized).root, homedir(), this.home]
        .filter(Boolean)
        .map(target => path.resolve(target)),
    )
    const denyProtected = (candidates, targets) => {
      for (const candidate of candidates) {
        for (const target of targets) {
          if (isSameOrAncestorPath(candidate, target)) {
            throw new BridgeError('UNSAFE_WORKSPACE', unsafeMessage)
          }
        }
      }
    }
    // Reject lexical forms first, then repeat the check on canonical paths so
    // trailing separators, dot segments, case, short names and junctions to a
    // protected directory cannot bypass the rule.
    denyProtected([normalized], [...protectedPaths])
    try {
      await mkdir(normalized, { recursive: true })
      if (!(await stat(normalized)).isDirectory()) throw new Error('目标不是目录')
      const real = await realpath(normalized)
      const canonicalProtected = new Set()
      for (const target of protectedPaths) {
        canonicalProtected.add(comparablePath(target))
        try {
          canonicalProtected.add(comparablePath(await realpath(target)))
        } catch {}
      }
      denyProtected([normalized, real], [...canonicalProtected])
    } catch (error) {
      if (error instanceof BridgeError) throw error
      throw new BridgeError('INVALID_WORKSPACE', `无法使用该工作区：${safeErrorMessage(error)}`)
    }
    // Register immediately so the folder shows up in the DSH sidebar before
    // the next WeChat message creates a Session there.
    await this.#accountWorkspace(normalized)
    const nextStored = raw ? normalized : null
    await this.store.update(draft => {
      if (draft.workspace === nextStored) return false
      draft.workspace = nextStored
      draft.sessionId = null
      return true
    })
    return this.status()
  }

  async resetSession() {
    await this.initialize()
    this.#requireReady()
    if (this.processing) {
      throw new BridgeError('BUSY', '当前有消息正在处理，请等回复完成后再开启新会话。', 409)
    }
    await this.store.update(draft => {
      if (draft.sessionId === null) return false
      draft.sessionId = null
      return true
    })
    return this.status()
  }

  async dispose() {
    if (this.disposed) return this.disposePromise ?? undefined
    this.disposed = true
    this.bindAttempt?.controller.abort()
    this.bindAttempt = null
    this.bindState = null
    this.disposeController.abort()
    this.disposePromise = (async () => {
      await this.stopMonitor({ notify: true })
      await this.processPromise?.catch(() => undefined)
      this.logger.info?.('[dsh-wechat-bridge] stopped')
    })()
    await this.disposePromise
  }
}
