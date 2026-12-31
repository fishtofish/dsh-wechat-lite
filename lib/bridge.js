/**
 * Single-owner, text-only WeChat bridge.
 *
 * iLink owns the WeChat side. DSH's own Session Controller owns every model
 * turn, tool, approval and Session record; this class only maps the scanner's
 * WeChat direct chat to one DSH Session and delivers final assistant text.
 */
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises'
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
import {
  aesEcbPaddedSize,
  DEFAULT_MEDIA_LIMITS,
  detectImageMediaType,
  detectVideoExtension,
  downloadWeixinMedia,
  IMAGE_MEDIA_TYPES,
  parseWeixinMessage,
  safeFileName,
} from './media.js'
import { emptyState, MAX_SEEN, StateStore } from './store.js'

export const TOKEN_REF = 'DSH_WECHAT_BRIDGE_BOT_TOKEN'
const QR_TTL_MS = 5 * 60_000
const MAX_CHUNKS = 50
const MAX_ERROR_CHARS = 1800
const PROGRESS_DELAY_MS = 600
const PROGRESS_HEARTBEAT_SCHEDULE_MS = [30_000, 60_000, 300_000, 900_000, 1_800_000, 3_600_000]
const PROGRESS_HEARTBEAT_REPEAT_MS = 3_600_000
const TYPING_KEEPALIVE_MS = 5_000
const TYPING_RETRY_MS = 60_000
const MENU_TTL_MS = 5 * 60_000

const CONTROL_COMMANDS = new Map([
  ['菜单', 'menu'], ['帮助', 'menu'], ['menu', 'menu'], ['help', 'menu'],
  ['状态', 'status'], ['status', 'status'],
  ['停止', 'stop'], ['stop', 'stop'],
  ['切换工作区', 'workspaces'], ['换工作区', 'workspaces'], ['工作区', 'workspaces'], ['ws', 'workspaces'], ['workspaces', 'workspaces'],
  ['切换会话', 'sessions'], ['换会话', 'sessions'], ['会话', 'sessions'], ['sessions', 'sessions'],
  ['新会话', 'new'], ['新开会话', 'new'], ['新建会话', 'new'], ['new', 'new'],
  ['待确认', 'pending'], ['待审批', 'pending'], ['确认事项', 'pending'], ['pending', 'pending'],
  ['取消', 'cancel'], ['cancel', 'cancel'],
])

function controlCommandOf(text) {
  const raw = String(text ?? '').trim()
  if (!raw) return null
  const normalized = raw.replace(/^[/／]/, '').trim().toLowerCase()
  return CONTROL_COMMANDS.get(normalized) ?? null
}

function sendMediaCommandOf(text) {
  const raw = String(text ?? '').trim().replace(/^[/／]/, '').trim()
  const match = /^(发送图片|发图|发送视频|发视频|发送文件|发文件)[\s:：]+([\s\S]+)$/.exec(raw)
  if (!match) return null
  let requestedPath = match[2].trim()
  if (requestedPath.length >= 2
    && ((requestedPath.startsWith('"') && requestedPath.endsWith('"'))
      || (requestedPath.startsWith("'") && requestedPath.endsWith("'")))) {
    requestedPath = requestedPath.slice(1, -1).trim()
  }
  if (!requestedPath) return null
  return {
    kind: 'command',
    command: 'send-media',
    mediaMode: match[1].includes('图') ? 'image' : match[1].includes('视频') ? 'video' : 'file',
    path: requestedPath,
  }
}

function imageExtension(mediaType) {
  if (mediaType === 'image/png') return '.png'
  if (mediaType === 'image/gif') return '.gif'
  if (mediaType === 'image/webp') return '.webp'
  return '.jpg'
}

function shortSessionId(value) {
  return String(value ?? '').replace(/^session-/, '').slice(0, 8)
}

function clipLine(value, max = 120) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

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
  constructor({
    home,
    credentials,
    sessionController,
    workspaceRegistry,
    permissionPresets = null,
    userQuestions = null,
    agents = null,
    fileUploads = null,
    attachments = null,
    mediaFetch = fetch,
    mediaLimits = {},
    logger = console,
    api = createIlinkClient(),
    progressDelayMs = PROGRESS_DELAY_MS,
    heartbeatScheduleMs = PROGRESS_HEARTBEAT_SCHEDULE_MS,
    heartbeatRepeatMs = PROGRESS_HEARTBEAT_REPEAT_MS,
  }) {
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
    this.permissionPresets = permissionPresets ?? null
    this.userQuestions = userQuestions ?? null
    this.agents = agents ?? null
    this.fileUploads = fileUploads ?? null
    this.attachments = attachments ?? null
    this.mediaFetch = mediaFetch
    this.mediaLimits = { ...DEFAULT_MEDIA_LIMITS, ...(mediaLimits && typeof mediaLimits === 'object' ? mediaLimits : {}) }
    this.logger = logger
    this.api = api
    this.progressDelayMs = Number.isFinite(progressDelayMs) ? Math.max(0, progressDelayMs) : PROGRESS_DELAY_MS
    const customSchedule = Array.isArray(heartbeatScheduleMs)
      ? heartbeatScheduleMs.map(Number).filter(value => Number.isFinite(value) && value > 0)
      : []
    this.heartbeatScheduleMs = customSchedule.length > 0 ? customSchedule : [...PROGRESS_HEARTBEAT_SCHEDULE_MS]
    const customRepeat = Number(heartbeatRepeatMs)
    this.heartbeatRepeatMs = Number.isFinite(customRepeat) && customRepeat > 0 ? customRepeat : PROGRESS_HEARTBEAT_REPEAT_MS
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
    this.activeTaskTarget = null
    this.activeTaskSessionId = null
    this.activeAckTimer = null
    this.activeTaskStartedAt = null
    this.activeProgressStep = 0
    this.currentTool = null
    this.typingTicket = null
    this.typingTarget = null
    this.typingTimer = null
    this.typingGeneration = 0
    this.typingRetryAt = 0
    this.watchingSessions = new Set()
    this.followUpTasks = new Set()
    this.lastOwnerTarget = null
    this.activePrompt = null
    this.pendingInteractions = new Map()
    this.interactionCounter = 0
    this.activationChain = Promise.resolve()
    this.controlChain = Promise.resolve()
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
      const workspaceId = await this.#accountWorkspace(
        this.store.state.workspace ?? this.defaultWorkspace,
        this.store.state.sessionId,
      )
      if (workspaceId && this.store.state.workspaceId !== workspaceId) {
        await this.store.update(draft => {
          draft.workspaceId = workspaceId
          if (draft.sessionId) draft.sessionsByWorkspace[workspaceId] = draft.sessionId
          return true
        }).catch(() => undefined)
      }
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

  #permissionStatus() {
    const service = this.permissionPresets
    let options = []
    let defaultPreset = null
    if (typeof service?.catalog === 'function') {
      try {
        const catalog = service.catalog()
        options = Array.isArray(catalog?.options)
          ? catalog.options.map(option => ({
              value: String(option.value),
              name: String(option.name ?? option.value),
              ...(typeof option.description === 'string' ? { description: option.description } : {}),
            }))
          : []
        defaultPreset = cleanString(catalog?.defaultPreset)
      } catch (error) {
        this.logger.warn?.('[dsh-wechat-bridge] permission catalog failed:', safeErrorMessage(error))
      }
    }
    return {
      options,
      defaultPreset,
      value: this.store.state.permissionPreset ?? '',
      followingDefault: !this.store.state.permissionPreset,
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
      version: '0.5.4',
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
      pendingConfirmations: this.pendingInteractions.size,
      permission: this.#permissionStatus(),
      stats: { ...state.stats },
      lastError: state.lastError,
      initError: this.initError,
      limits: {
        textOnly: false,
        images: true,
        files: true,
        remoteApproval: true,
        maxReplyChars: 1800,
        maxChunks: MAX_CHUNKS,
      },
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
    const controls = []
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
        const parsed = parseWeixinMessage(message)
        const text = parsed.text
        const media = parsed.media
        const unsupportedNote = parsed.unsupportedCount > 0
          ? `\n\n（另有 ${parsed.unsupportedCount} 个暂不支持的媒体项已忽略。）`
          : ''
        // Owner messages are either ordinary DSH prompts or a control/menu
        // reply. Control replies bypass the task queue so /allow and /stop are
        // never stuck behind the very task that is waiting for them.
        const control = text ? this.#classifyOwnerText(text) : null
        if (control) {
          this.lastOwnerTarget = { toUserId: sender, contextToken, runId }
          draft.stats.received += 1
          draft.stats.lastMessageAt = new Date().toISOString()
          if (!seen.has(id)) {
            draft.seen.push(id)
            seen.add(id)
          }
          controls.push({ id, toUserId: sender, text, contextToken, runId, receivedAt: Date.now(), control })
          changedHere = true
          continue
        }
        this.lastOwnerTarget = { toUserId: sender, contextToken, runId }
        if (media.length > 0) {
          draft.pending.push({
            id,
            toUserId: sender,
            text: `${text || '用户通过微信发送了图片/文件/视频附件（没有附加文字）。'}${unsupportedNote}`,
            kind: 'text',
            media,
            contextToken,
            runId,
            receivedAt: Date.now(),
          })
        } else if (text) {
          draft.pending.push({
            id,
            toUserId: sender,
            text: `${text}${unsupportedNote}`,
            kind: 'text',
            contextToken,
            runId,
            receivedAt: Date.now(),
          })
        } else {
          draft.pending.push({
            id,
            toUserId: sender,
            text: '这个版本支持文字、图片、文件和视频，以及微信已转成文字的语音；表情等其它媒体暂不支持。',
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
    if (controls.length > 0) this.#enqueueControls(controls)
    if (changed === true) this.#kickQueue()
  }

  #liveActivePrompt() {
    const prompt = this.activePrompt
    if (prompt && prompt.expiresAt !== null && prompt.expiresAt !== undefined && prompt.expiresAt <= Date.now()) {
      this.activePrompt = null
      return null
    }
    return prompt ?? null
  }

  #classifyOwnerText(text) {
    const sendMedia = sendMediaCommandOf(text)
    if (sendMedia) return sendMedia
    const command = controlCommandOf(text)
    if (command) return { kind: 'command', command }
    if (this.#liveActivePrompt()) return { kind: 'input' }
    return null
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
      this.activeTaskTarget = item
      this.activeTaskStartedAt = Date.now()
      this.activeProgressStep = 0
      this.currentTool = null
      // WeChat "typing" indicator plus quickly-visible acknowledgement and
      // periodic progress notices while the model works.
      void this.#startTyping(item)
      this.#scheduleProgress(item)
      let sessionId = await this.#ensureSession()
      this.activeTaskSessionId = sessionId
      let baselineSeq = Number.isSafeInteger(item.baselineSeq) ? item.baselineSeq : null
      const requestId = `wechat-bridge-${createHash('sha256').update(item.id).digest('hex').slice(0, 32)}`
      let promptContent = null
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
          if (attempt > 0 || promptContent === null) {
            promptContent = await this.#buildPromptContent(item, sessionId)
          }
          await this.sessionController.prompt(
            {
              requestId,
              sessionId,
              mode: 'queue',
              content: promptContent,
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
            this.activeTaskSessionId = sessionId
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
        reply = '当前任务需要你在 DSH 里确认或补充信息。处理完成后我会把结果发回微信；也可以先发“待确认”查看是否有新的确认事项。'
        // Normally approval/question waterfall requests are claimed above and
        // answered from WeChat. If some other DSH input remains, still wait for
        // quiescence in the background instead of dropping the final result.
        this.#spawnFollowUp(sessionId, baselineSeq, item)
      } else {
        reply = extractAssistantReply(result.output?.records)
      }
      if (!reply) reply = '任务已经结束，但没有可发送的文字回复。请到 DSH 中查看这次会话的结果。'
      this.#clearAckTimer()
      await this.#stopTyping()
      await this.#sendChunks(item, reply)
      return true
    } catch (error) {
      if (!this.disposed) {
        try {
          this.#clearAckTimer()
          await this.#stopTyping()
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
    } finally {
      this.#clearAckTimer()
      void this.#stopTyping()
      if (this.activeTaskTarget === item) {
        this.activeTaskTarget = null
        this.activeTaskStartedAt = null
        this.currentTool = null
      }
      this.activeTaskSessionId = null
    }
  }

  #clearAckTimer() {
    if (this.activeAckTimer) {
      clearTimeout(this.activeAckTimer)
      this.activeAckTimer = null
    }
  }

  #scheduleProgress(item) {
    this.#clearAckTimer()
    if (this.disposed || !item || item.kind === 'notice' || this.activeTaskTarget !== item) return
    let step = this.activeProgressStep
    let delay
    if (step === 0) {
      delay = Math.max(0, Number(this.progressDelayMs) || 0)
    } else {
      const now = Date.now()
      let heartbeatIndex = step - 1
      // Resume after a pause without bursting every milestone that passed
      // while waiting for an approval or answer.
      while (this.#heartbeatDueAt(heartbeatIndex) <= now) heartbeatIndex += 1
      step = heartbeatIndex + 1
      this.activeProgressStep = step
      delay = Math.max(0, this.#heartbeatDueAt(heartbeatIndex) - now)
    }
    const timer = setTimeout(() => {
      if (this.activeAckTimer === timer) this.activeAckTimer = null
      if (this.disposed || this.activeTaskTarget !== item) return
      if (step > 0 && this.pendingInteractions.size > 0) return
      const elapsed = Math.max(0, Math.round((Date.now() - (this.activeTaskStartedAt ?? Date.now())) / 1000))
      let text
      if (step === 0) {
        text = '已收到，正在处理，请稍候…'
      } else {
        const tool = this.currentTool && this.currentTool.sessionId === this.activeTaskSessionId
          ? `正在执行工具：${clipLine(this.currentTool.name, 40)}`
          : 'AI 正在思考或生成回复'
        text = `仍在处理中（已用时 ${elapsed} 秒）· ${tool}`
      }
      void this.#sendChunks(item, text)
        .catch(error => this.logger.warn?.('[dsh-wechat-bridge] progress notice failed:', safeErrorMessage(error)))
        .finally(() => {
          if (this.activeTaskTarget !== item || this.disposed) return
          this.activeProgressStep += 1
          if (this.pendingInteractions.size === 0) this.#scheduleProgress(item)
        })
    }, delay)
    timer.unref?.()
    this.activeAckTimer = timer
  }

  #heartbeatDueAt(index) {
    const base = this.activeTaskStartedAt ?? Date.now()
    const schedule = this.heartbeatScheduleMs
    if (index < schedule.length) return base + schedule[index]
    const last = schedule[schedule.length - 1]
    return base + last + this.heartbeatRepeatMs * (index - schedule.length + 1)
  }

  #pauseProgress() {
    this.#clearAckTimer()
  }

  #resumeProgress() {
    if (this.activeTaskTarget && !this.disposed) this.#scheduleProgress(this.activeTaskTarget)
  }

  /** Observe DSH tool executions for the active WeChat task (phase label only, no arguments). */
  handleToolExecution(exec, next) {
    const sessionId = exec?.agent?.id
    const tracked = sessionId && (sessionId === this.activeTaskSessionId || this.watchingSessions.has(sessionId))
    if (!tracked) return next()
    const previous = this.currentTool
    const name = clipLine(exec?.name ?? 'tool', 60)
    this.currentTool = { sessionId, name, startedAt: Date.now() }
    return Promise.resolve().then(() => next()).finally(() => {
      if (this.currentTool && this.currentTool.sessionId === sessionId && this.currentTool.name === name) {
        this.currentTool = previous?.sessionId === sessionId ? previous : null
      }
    })
  }

  #typingAvailable() {
    return typeof this.api?.getConfig === 'function' && typeof this.api?.sendTyping === 'function'
  }

  async #startTyping(target) {
    const toUserId = cleanString(target?.toUserId)
    if (!toUserId || this.disposed || !this.#typingAvailable() || Date.now() < this.typingRetryAt) return
    if (this.typingTarget === toUserId && this.typingTimer) return
    const generation = ++this.typingGeneration
    try {
      const token = await this.#token()
      const bot = this.store.state.bot
      if (!token || !bot) return
      if (generation !== this.typingGeneration || this.disposed) return
      let ticket = this.typingTicket
      if (!ticket) {
        const config = await this.api.getConfig({
          baseUrl: bot.baseUrl,
          token,
          toUserId,
          contextToken: target?.contextToken,
          signal: this.#signalWithTimeout(10_000),
        })
        ticket = cleanString(config?.typingTicket)
        if (!ticket) {
          this.typingRetryAt = Date.now() + TYPING_RETRY_MS
          return
        }
        if (generation !== this.typingGeneration || this.disposed) return
        this.typingTicket = ticket
      }
      if (generation !== this.typingGeneration || this.disposed) return
      this.typingTarget = toUserId
      await this.api.sendTyping({
        baseUrl: bot.baseUrl,
        token,
        toUserId,
        typingTicket: ticket,
        status: 1,
        signal: this.#signalWithTimeout(10_000),
      })
      if (generation !== this.typingGeneration || this.disposed) return
      this.#scheduleTyping(generation)
    } catch (error) {
      if (generation === this.typingGeneration) {
        this.#clearTypingTimer()
        this.typingTarget = null
        this.typingTicket = null
        this.typingRetryAt = Date.now() + TYPING_RETRY_MS
        this.logger.warn?.('[dsh-wechat-bridge] typing indicator failed:', safeErrorMessage(error))
      }
    }
  }

  #scheduleTyping(generation) {
    this.#clearTypingTimer()
    if (generation !== this.typingGeneration || !this.typingTarget || this.disposed) return
    const timer = setTimeout(async () => {
      if (this.typingTimer === timer) this.typingTimer = null
      if (generation !== this.typingGeneration || !this.typingTarget || this.disposed) return
      try {
        const token = await this.#token()
        const bot = this.store.state.bot
        const ticket = this.typingTicket
        const toUserId = this.typingTarget
        if (!token || !bot || !ticket || !toUserId) return
        if (generation !== this.typingGeneration || this.disposed) return
        await this.api.sendTyping({
          baseUrl: bot.baseUrl,
          token,
          toUserId,
          typingTicket: ticket,
          status: 1,
          signal: this.#signalWithTimeout(10_000),
        })
        if (generation === this.typingGeneration) this.#scheduleTyping(generation)
      } catch (error) {
        if (generation !== this.typingGeneration) return
        this.#clearTypingTimer()
        this.typingTarget = null
        this.typingTicket = null
        this.typingRetryAt = Date.now() + TYPING_RETRY_MS
        this.logger.warn?.('[dsh-wechat-bridge] typing keepalive failed:', safeErrorMessage(error))
      }
    }, TYPING_KEEPALIVE_MS)
    timer.unref?.()
    this.typingTimer = timer
  }

  #clearTypingTimer() {
    if (this.typingTimer) {
      clearTimeout(this.typingTimer)
      this.typingTimer = null
    }
  }

  async #stopTyping() {
    ++this.typingGeneration
    this.#clearTypingTimer()
    const target = this.typingTarget
    const ticket = this.typingTicket
    this.typingTarget = null
    if (!target || !ticket || !this.#typingAvailable()) return
    try {
      const token = await this.#token()
      const bot = this.store.state.bot
      if (!token || !bot) return
      await this.api.sendTyping({
        baseUrl: bot.baseUrl,
        token,
        toUserId: target,
        typingTicket: ticket,
        status: 2,
        signal: this.#signalWithTimeout(5_000),
      })
    } catch (error) {
      this.typingTicket = null
      this.logger.warn?.('[dsh-wechat-bridge] stop typing failed:', safeErrorMessage(error))
    }
  }

  // ---------------------------------------------------------------------
  // Media: inbound download -> DSH attachment receipts, outbound CDN upload
  // ---------------------------------------------------------------------

  #effectiveMediaLimits() {
    const limits = { ...this.mediaLimits }
    const imageLimits = this.attachments?.imageLimits
    if (imageLimits && typeof imageLimits === 'object') {
      for (const key of ['maxImagesPerMessage', 'maxImageBytes']) {
        const value = Number(imageLimits[key])
        if (Number.isSafeInteger(value) && value > 0) {
          limits[key] = Math.min(Number(limits[key] ?? value), value)
        }
      }
    }
    return limits
  }

  async #buildPromptContent(item, sessionId) {
    const initialText = typeof item.text === 'string' && item.text.trim()
      ? item.text.trim()
      : '用户通过微信发送了图片/文件/视频附件（没有附加文字）。'
    const media = Array.isArray(item.media) ? item.media : []
    if (media.length === 0) return [{ type: 'text', text: initialText }]
    const prepared = await this.#prepareInboundMedia(sessionId, media)
    const notes = prepared.notes.length > 0
      ? `\n\n微信附件：\n${prepared.notes.join('\n')}`
      : ''
    return [
      { type: 'text', text: `${initialText}${notes}` },
      ...prepared.receipts.map(receiptId => ({ type: 'file', receiptId })),
    ]
  }

  async #prepareInboundMedia(sessionId, media) {
    const limits = this.#effectiveMediaLimits()
    const images = media.filter(descriptor => descriptor.kind === 'image')
    const files = media.filter(descriptor => descriptor.kind === 'file')
    const videos = media.filter(descriptor => descriptor.kind === 'video')
    if (images.length > limits.maxImagesPerMessage) {
      throw new Error(`一条微信消息最多接收 ${limits.maxImagesPerMessage} 张图片。`)
    }
    if (files.length > limits.maxFilesPerMessage) {
      throw new Error(`一条微信消息最多接收 ${limits.maxFilesPerMessage} 个文件。`)
    }
    if (videos.length > limits.maxVideosPerMessage) {
      throw new Error(`一条微信消息最多接收 ${limits.maxVideosPerMessage} 个视频。`)
    }
    let declaredTotal = 0
    for (const file of files) {
      if (Number.isFinite(file.size)) declaredTotal += file.size
    }
    if (declaredTotal > limits.maxTotalBytes) throw new Error('这条消息的附件总大小超过限制。')
    for (const video of videos) {
      if (Number.isFinite(video.size) && video.size > aesEcbPaddedSize(limits.maxVideoBytes)) {
        throw new Error(`视频超过大小限制（${Math.round(limits.maxVideoBytes / 1024 / 1024)} MB）。`)
      }
    }

    const workspace = path.resolve(this.store.state.workspace ?? this.defaultWorkspace)
    await mkdir(workspace, { recursive: true })
    const inboxDir = path.join(workspace, 'wechat-inbox', new Date().toISOString().slice(0, 10))
    await mkdir(inboxDir, { recursive: true })
    const signal = this.#signalWithTimeout(videos.length > 0 ? 300_000 : 90_000)
    const receipts = []
    const notes = []
    let totalBytes = 0
    let imageIndex = 0
    let videoIndex = 0

    for (const descriptor of media) {
      const isImage = descriptor.kind === 'image'
      const isVideo = descriptor.kind === 'video'
      const maxBytes = isImage ? limits.maxImageBytes : isVideo ? limits.maxVideoBytes : limits.maxFileBytes
      if (!isImage && !isVideo && Number.isFinite(descriptor.size) && descriptor.size > maxBytes) {
        throw new Error(`文件超过大小限制（${Math.round(maxBytes / 1024 / 1024)} MB）。`)
      }
      const bytes = await downloadWeixinMedia(descriptor, {
        fetchImpl: this.mediaFetch,
        signal,
        maxBytes,
      })
      if (isVideo) {
        if (bytes.byteLength > limits.maxVideoBytes) {
          throw new Error(`视频超过大小限制（${Math.round(limits.maxVideoBytes / 1024 / 1024)} MB）。`)
        }
      } else {
        totalBytes += bytes.byteLength
        if (totalBytes > limits.maxTotalBytes) throw new Error('这条消息的附件总大小超过限制。')
      }

      let mediaType = null
      let name
      if (isImage) {
        imageIndex += 1
        mediaType = detectImageMediaType(bytes)
        if (!mediaType) throw new Error('收到的图片格式不支持（仅支持 PNG/JPEG/WebP/GIF）。')
        const allowed = Array.isArray(this.attachments?.imageLimits?.mediaTypes)
          ? this.attachments.imageLimits.mediaTypes
          : IMAGE_MEDIA_TYPES
        if (!allowed.includes(mediaType)) throw new Error('收到的图片格式不受当前 DSH 支持。')
        name = `wechat-image-${Date.now()}-${imageIndex}${imageExtension(mediaType)}`
      } else if (isVideo) {
        videoIndex += 1
        name = `wechat-video-${Date.now()}-${videoIndex}${detectVideoExtension(bytes) ?? '.mp4'}`
      } else {
        name = safeFileName(descriptor.fileName, 'wechat-file')
      }

      const storedName = `${Date.now()}-${randomBytes(4).toString('hex')}-${safeFileName(name)}`
      const absolutePath = path.join(inboxDir, storedName)
      await writeFile(absolutePath, bytes, { flag: 'wx' })
      const relative = path.relative(workspace, absolutePath).split(path.sep).join('/')
      notes.push(`${isImage ? '图片' : isVideo ? '视频' : '文件'}「${name}」已保存到工作区：${relative}`)

      if (isImage) {
        if (typeof this.fileUploads?.uploadImageStream !== 'function') {
          notes.push('（当前 DSH 未提供图片附件服务，模型无法直接查看这张图片，只能通过工作区文件访问。）')
          continue
        }
        try {
          const uploaded = await this.fileUploads.uploadImageStream({
            sessionId,
            data: (async function* () { yield bytes })(),
            mediaType,
            name,
            signal,
          })
          const receiptId = cleanString(uploaded?.receiptId)
          if (receiptId) receipts.push(receiptId)
          else notes.push('（图片未能附加到会话，仅保存为文件。）')
        } catch (error) {
          throw new Error(`图片无法附加到会话：${safeErrorMessage(error)}`)
        }
      } else if (typeof this.fileUploads?.uploadStream === 'function') {
        try {
          const uploaded = await this.fileUploads.uploadStream({
            sessionId,
            data: (async function* () { yield bytes })(),
            name,
            signal,
          })
          const receiptId = cleanString(uploaded?.receiptId)
          if (receiptId) receipts.push(receiptId)
          else notes.push(isVideo
            ? '（视频未能附加到会话，但已保存到工作区，可用文件工具读取。）'
            : '（文件未能附加到会话，但已保存到工作区，可用文件工具读取。）')
        } catch (error) {
          notes.push(`（${isVideo ? '视频' : '文件'}未能附加到会话：${safeErrorMessage(error)}；已保存到工作区，可用文件工具读取。）`)
        }
      } else {
        notes.push(isVideo
          ? '（当前 DSH 未提供文件附件服务；视频已保存到工作区，可用文件工具读取。）'
          : '（当前 DSH 未提供文件附件服务；文件已保存到工作区，可用文件工具读取。）')
      }

      if (isVideo && descriptor.thumbMedia && typeof this.fileUploads?.uploadImageStream === 'function') {
        try {
          // Prefer the thumbnail's own key; fall back to the video's aeskey when
          // the protocol omitted a separate thumb key.
          const thumbDescriptor = descriptor.thumbMedia.aes_key || !descriptor.aeskey
            ? { media: descriptor.thumbMedia }
            : { media: descriptor.thumbMedia, aeskey: descriptor.aeskey }
          const thumbBytes = await downloadWeixinMedia(thumbDescriptor, {
            fetchImpl: this.mediaFetch,
            signal,
            maxBytes: 2 * 1024 * 1024,
          })
          const thumbType = detectImageMediaType(thumbBytes)
          if (thumbType) {
            const thumbName = `wechat-video-thumb-${Date.now()}-${videoIndex}${imageExtension(thumbType)}`
            const thumbStored = `${Date.now()}-${randomBytes(4).toString('hex')}-${safeFileName(thumbName)}`
            await writeFile(path.join(inboxDir, thumbStored), thumbBytes, { flag: 'wx' })
            const uploadedThumb = await this.fileUploads.uploadImageStream({
              sessionId,
              data: (async function* () { yield thumbBytes })(),
              mediaType: thumbType,
              name: thumbName,
              signal,
            })
            const thumbReceipt = cleanString(uploadedThumb?.receiptId)
            if (thumbReceipt) receipts.push(thumbReceipt)
          }
        } catch {
          // 视频缩略图只是增强，失败不影响视频本体。
        }
      }
    }
    return { receipts, notes }
  }

  async #resolveWorkspaceFile(inputPath, { forceKind = null } = {}) {
    const raw = typeof inputPath === 'string' ? inputPath.trim() : ''
    if (!raw) throw new Error('请提供要发送的文件路径。')
    const workspace = path.resolve(this.store.state.workspace ?? this.defaultWorkspace)
    await mkdir(workspace, { recursive: true })
    const workspaceReal = await realpath(workspace)
    const candidate = path.resolve(workspace, raw)
    let realFile
    try {
      realFile = await realpath(candidate)
    } catch {
      throw new Error(`找不到文件：${raw}`)
    }
    if (comparablePath(workspaceReal) === comparablePath(realFile)
      || !isSameOrAncestorPath(workspaceReal, realFile)) {
      throw new Error('只能发送当前工作区内的文件。')
    }
    const info = await stat(realFile)
    if (!info.isFile()) throw new Error('只能发送普通文件，不能发送目录或设备。')
    const fileName = safeFileName(path.basename(realFile), 'wechat-file')
    const videoByName = /\.(mp4|mov|m4v|webm|mkv|avi)$/i.test(fileName)
    const treatAsVideo = forceKind === 'video' || (forceKind !== 'file' && videoByName)
    const maxBytes = treatAsVideo ? this.mediaLimits.maxVideoBytes : this.mediaLimits.maxFileBytes
    if (info.size === 0) throw new Error('不能发送空文件。')
    if (info.size > maxBytes) throw new Error(`${treatAsVideo ? '视频' : '文件'}超过发送大小限制（${Math.round(maxBytes / 1024 / 1024)} MB）。`)
    const bytes = await readFile(realFile)
    return {
      fileName,
      bytes,
      relativePath: path.relative(workspaceReal, realFile).split(path.sep).join('/'),
    }
  }

  async #sendWorkspaceMedia(target, requestedPath, { forceKind = null, caption = '' } = {}) {
    const resolved = await this.#resolveWorkspaceFile(requestedPath, { forceKind })
    const sniffed = detectImageMediaType(resolved.bytes)
    const sniffedVideo = detectVideoExtension(resolved.bytes)
    if (forceKind === 'image' && !sniffed) {
      throw new Error('这个文件不是支持的图片格式（PNG/JPEG/WebP/GIF）。')
    }
    if (forceKind === 'video' && !sniffedVideo) {
      throw new Error('这个文件不是支持的视频格式（MP4/MOV/M4V/WebM/MKV/AVI）。')
    }
    const kind = forceKind === 'image'
      ? 'image'
      : forceKind === 'video'
        ? 'video'
        : forceKind === 'file'
          ? 'file'
          : (sniffed ? 'image' : sniffedVideo ? 'video' : 'file')
    if (typeof this.api?.sendMedia !== 'function') throw new Error('当前微信客户端不支持媒体上传。')
    const token = await this.#token()
    const bot = this.store.state.bot
    if (!bot || !token) throw new Error('微信尚未绑定或凭据不可用。')
    const captionText = typeof caption === 'string' ? caption.trim() : ''
    if (captionText) await this.#sendChunks(target, captionText)
    await this.api.sendMedia({
      baseUrl: bot.baseUrl,
      token,
      toUserId: target.toUserId,
      kind,
      fileName: resolved.fileName,
      bytes: resolved.bytes,
      contextToken: target.contextToken,
      runId: target.runId,
      signal: this.#signalWithTimeout(kind === 'video' ? 300_000 : 95_000),
    })
    return {
      kind,
      fileName: resolved.fileName,
      bytes: resolved.bytes.byteLength,
      relativePath: resolved.relativePath,
    }
  }

  /** Public entry for the DSH tool `wechat_send_file`; restricted to the bound Session. */
  async sendWorkspaceMediaToOwner(sessionId, requestedPath, { caption = '' } = {}) {
    await this.initialize()
    this.#requireReady()
    const boundSessionId = this.store.state.sessionId
    if (!sessionId || !boundSessionId || sessionId !== boundSessionId) {
      throw new Error('wechat_send_file 只能在当前绑定微信的会话中使用。')
    }
    const target = this.#ownerTarget()
    if (!target) throw new Error('微信尚未绑定。')
    return await this.#sendWorkspaceMedia(target, requestedPath, { caption })
  }

  async #handleSendMediaCommand(message) {
    try {
      const control = message.control
      const result = await this.#sendWorkspaceMedia(message, control.path, { forceKind: control.mediaMode })
      const label = result.kind === 'image' ? '图片' : result.kind === 'video' ? '视频' : '文件'
      await this.#sendReply(message, `已发送${label}「${result.fileName}」。`)
    } catch (error) {
      await this.#sendReply(message, `发送失败：${safeErrorMessage(error)}`).catch(() => {})
    }
  }

  async #clearSession(sessionId) {
    await this.store.update(draft => {
      let changed = false
      if (draft.sessionId === sessionId) {
        draft.sessionId = null
        changed = true
      }
      if (draft.workspaceId && draft.sessionsByWorkspace[draft.workspaceId] === sessionId) {
        delete draft.sessionsByWorkspace[draft.workspaceId]
        changed = true
      }
      return changed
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
    if (this.store.state.permissionPreset && typeof this.permissionPresets?.setPreset === 'function') {
      try {
        await this.permissionPresets.setPreset({ sessionId, preset: this.store.state.permissionPreset })
      } catch (error) {
        this.logger.warn?.('[dsh-wechat-bridge] could not apply permission preset:', safeErrorMessage(error))
      }
    }
    await this.store.update(draft => {
      if (draft.sessionId) return false
      draft.sessionId = sessionId
      if (workspaceId) {
        draft.workspaceId = workspaceId
        draft.sessionsByWorkspace[workspaceId] = sessionId
      }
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
      for (let attempt = 0; ; attempt += 1) {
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
          break
        } catch (error) {
          const retryable = error?.code === 'network-error'
            || error?.code === 'timeout'
            || (error?.code === 'http-error' && Number(error?.status) >= 500)
          if (!retryable || attempt >= 2 || this.disposed) throw error
          await abortableDelay(700 * (attempt + 1), this.disposeController.signal).catch(() => undefined)
        }
      }
      if (index < chunks.length - 1 && !this.disposed) {
        await abortableDelay(250, this.disposeController.signal).catch(() => undefined)
      }
    }
  }

  // ---------------------------------------------------------------------
  // Remote approval / questions, numbered prompts and chat controls
  // ---------------------------------------------------------------------

  #ownerTarget() {
    const owner = this.store.state.bot?.ownerUserId
    if (!owner) return null
    const source = this.activeTaskTarget ?? this.lastOwnerTarget
    return {
      toUserId: owner,
      ...(source?.contextToken ? { contextToken: source.contextToken } : {}),
      ...(source?.runId ? { runId: source.runId } : {}),
    }
  }

  async #sendOwnerText(text) {
    const target = this.#ownerTarget()
    if (!target) throw new Error('微信尚未绑定。')
    await this.#sendChunks(target, text)
  }

  async #sendReply(message, text) {
    await this.#sendChunks(message, text)
  }

  #claimsInteraction(sessionId) {
    if (this.disposed || !sessionId || !this.store.state.bot?.ownerUserId) return false
    return sessionId === this.activeTaskSessionId || this.watchingSessions.has(sessionId)
  }

  /**
   * Host-side approval answerer. Only a Session currently driven by WeChat is
   * claimed; every other Session falls through to the normal DSH UI so the
   * desktop workflow is unchanged.
   */
  async handleApprovalRequest(request, next) {
    if (!this.#claimsInteraction(request?.agent?.id)) return await next()
    try {
      return await new Promise(resolve => {
        const reasons = []
        if (request.reason) reasons.push(String(request.reason))
        const display = request.displayReason
        if (display && typeof display === 'object') {
          const localized = display.zh ?? display.en
          if (localized) reasons.push(String(localized))
        }
        const entry = {
          kind: 'approval',
          sessionId: request.agent.id,
          toolName: cleanString(request.toolName) ?? 'tool',
          reason: cleanString(reasons.join('\n')) ?? '',
          createdAt: Date.now(),
          resolve,
          reject: null,
          cleanup: null,
          finished: false,
        }
        const signal = request.signal
        const onAbort = () => this.#completeApproval(entry, 'cancelled')
        if (signal?.aborted) {
          this.#completeApproval(entry, 'cancelled')
          return
        }
        if (signal) {
          signal.addEventListener('abort', onAbort, { once: true })
          entry.cleanup = () => signal.removeEventListener('abort', onAbort)
        }
        this.#registerInteraction(entry)
      })
    } catch (error) {
      this.logger.warn?.('[dsh-wechat-bridge] approval bridge failed:', safeErrorMessage(error))
      return 'unavailable'
    }
  }

  /**
   * Host-side ask_user_question answerer. Blocking requests are resolved with
   * the structured answer; timed requests that expire before the phone answers
   * stay interactive as a DSH "continued" question and are submitted through
   * userQuestions.answer() once the reply arrives.
   */
  async handleQuestionRequest(request, next) {
    if (!this.#claimsInteraction(request?.agent?.id)) return await next()
    const questions = Array.isArray(request?.questions) ? request.questions : []
    if (questions.length === 0) return await next()
    try {
      return await new Promise((resolve, reject) => {
        const entry = {
          kind: 'question',
          sessionId: request.agent.id,
          agent: request.agent,
          callId: request.wait?.callId ?? null,
          timed: request.wait?.timed === true,
          questions: questions.map(question => ({
            ...question,
            options: Array.isArray(question.options) ? question.options.slice() : [],
          })),
          answers: [],
          questionIndex: 0,
          continued: false,
          resolve,
          reject,
          cleanup: null,
          finished: false,
        }
        this.#registerInteraction(entry)
        const signal = request.signal
        const onAbort = () => {
          if (entry.finished) return
          const reason = signal?.reason ?? new DOMException('Aborted', 'AbortError')
          const timedOut = reason?.code === 'ASK_TIMED_OUT'
            || /timed out/i.test(String(reason?.message ?? ''))
          if (entry.timed && entry.callId && timedOut) {
            // askTimed() hands the tool a pending result while keeping the
            // question answerable through userQuestions.answer(agent, callId).
            entry.continued = true
            entry.reject(reason)
            entry.reject = () => {}
            if (!this.#liveActivePrompt() || this.activePrompt?.requestId !== entry.id) this.#kickInteractionActivation()
          } else {
            this.#failQuestion(entry, reason)
          }
        }
        if (signal) {
          if (signal.aborted) onAbort()
          else {
            signal.addEventListener('abort', onAbort, { once: true })
            entry.cleanup = () => signal.removeEventListener('abort', onAbort)
          }
        }
      })
    } catch (error) {
      throw error
    }
  }

  #registerInteraction(entry) {
    entry.id = ++this.interactionCounter
    entry.finished = false
    this.pendingInteractions.set(entry.id, entry)
    this.#kickInteractionActivation()
  }

  #completeApproval(entry, outcome) {
    if (entry.finished) return
    entry.finished = true
    try { entry.cleanup?.() } catch {}
    this.pendingInteractions.delete(entry.id)
    if (this.activePrompt?.requestId === entry.id) this.activePrompt = null
    entry.resolve(outcome)
    this.#kickInteractionActivation()
  }

  #failQuestion(entry, error) {
    if (entry.finished) return
    entry.finished = true
    try { entry.cleanup?.() } catch {}
    this.pendingInteractions.delete(entry.id)
    if (this.activePrompt?.requestId === entry.id) this.activePrompt = null
    try { entry.reject(error) } catch {}
    this.#kickInteractionActivation()
  }

  #completeQuestion(entry) {
    if (entry.finished) return
    entry.finished = true
    try { entry.cleanup?.() } catch {}
    this.pendingInteractions.delete(entry.id)
    if (this.activePrompt?.requestId === entry.id) this.activePrompt = null
    const answer = { answers: entry.answers.map(item => ({ ...item, selected: [...item.selected] })) }
    if (entry.continued) void this.#submitContinuedAnswer(entry, answer)
    else entry.resolve(answer)
    this.#kickInteractionActivation()
  }

  async #submitContinuedAnswer(entry, answer) {
    try {
      const agent = this.agents?.get?.(entry.sessionId) ?? entry.agent
      if (!agent || typeof this.userQuestions?.answer !== 'function') {
        throw new Error('DSH 暂时无法提交这个回答，请在电脑端继续处理。')
      }
      let baseline = -1
      try {
        baseline = (await this.sessionController.state(
          { sessionId: entry.sessionId },
          this.#signalWithTimeout(15_000),
        )).cursor
      } catch {}
      const accepted = this.userQuestions.answer(agent, entry.callId, answer)
      if (!accepted) throw new Error('这个问题已经失效或已经回答。')
      await this.#sendOwnerText('已收到回答，任务继续处理…').catch(() => {})
      if (!this.processing || this.activeTaskSessionId !== entry.sessionId) {
        const target = this.#ownerTarget()
        if (target) this.#spawnFollowUp(entry.sessionId, baseline, target)
      }
    } catch (error) {
      this.logger.warn?.('[dsh-wechat-bridge] continued answer failed:', safeErrorMessage(error))
      await this.#sendOwnerText(`提交回答失败：${safeErrorMessage(error)}`).catch(() => {})
    }
  }

  #kickInteractionActivation() {
    if (this.disposed) return
    this.activationChain = this.activationChain.then(async () => {
      if (this.disposed) return
      const active = this.#liveActivePrompt()
      if (active && (active.type === 'approval' || active.type === 'question')) return
      const next = [...this.pendingInteractions.values()]
        .filter(entry => !entry.finished)
        .sort((left, right) => left.id - right.id)[0]
      if (!next) return
      this.activePrompt = null
      try {
        await this.#sendInteractionPrompt(next)
      } catch (error) {
        this.logger.warn?.('[dsh-wechat-bridge] interaction prompt failed:', safeErrorMessage(error))
        if (next.kind === 'approval') this.#completeApproval(next, 'unavailable')
        else this.#failQuestion(next, error)
      }
    }).catch(error => {
      this.logger.warn?.('[dsh-wechat-bridge] interaction activation failed:', safeErrorMessage(error))
    })
  }

  async #sendInteractionPrompt(entry) {
    if (entry.finished) return
    this.#pauseProgress()
    await this.#stopTyping()
    if (entry.kind === 'approval') {
      const lines = ['需要你确认', `操作：${clipLine(entry.toolName, 60)}`]
      if (entry.reason) lines.push(`说明：${clipLine(entry.reason, 500)}`)
      lines.push('', '1. 同意（仅本次）', '2. 拒绝', '', '回复数字选择，发“取消”退出。')
      this.activePrompt = { type: 'approval', requestId: entry.id, expiresAt: null }
      await this.#sendOwnerText(lines.join('\n'))
      return
    }
    await this.#sendQuestionPrompt(entry)
  }

  async #sendQuestionPrompt(entry) {
    this.#pauseProgress()
    await this.#stopTyping()
    const question = entry.questions[entry.questionIndex]
    if (!question) return
    const lines = []
    if (entry.questions.length > 1) lines.push(`（问题 ${entry.questionIndex + 1}/${entry.questions.length}）`)
    if (question.header) lines.push(clipLine(question.header, 60))
    lines.push(String(question.question))
    if (question.detail) lines.push(clipLine(question.detail, 600))
    const options = Array.isArray(question.options) ? question.options : []
    if (options.length > 0) {
      lines.push('')
      options.forEach((option, index) => {
        const description = option.description ? ` — ${clipLine(option.description, 80)}` : ''
        lines.push(`${index + 1}. ${clipLine(option.label, 80)}${description}`)
      })
      lines.push('')
      lines.push(question.multiSelect
        ? '回复数字选择（多个用空格分隔），或直接回复文字；发“取消”退出。'
        : '回复数字选择，或直接回复文字；发“取消”退出。')
    } else {
      lines.push('', '请直接回复文字；发“取消”退出。')
    }
    this.activePrompt = {
      type: 'question',
      requestId: entry.id,
      questionIndex: entry.questionIndex,
      expiresAt: null,
    }
    await this.#sendOwnerText(lines.join('\n'))
  }

  async #handleInteractionPromptInput(message) {
    const prompt = this.#liveActivePrompt()
    if (!prompt) return
    const text = message.text.trim()
    if (prompt.type === 'approval') {
      const entry = this.pendingInteractions.get(prompt.requestId)
      if (!entry || entry.finished) {
        this.activePrompt = null
        await this.#sendReply(message, '这条确认已失效，发“状态”查看当前情况。')
        return
      }
      const word = text.toLowerCase()
      if (['1', '同意', '允许', '批准', '可以', '是', 'yes', 'y', 'allow'].includes(word)) {
        this.#completeApproval(entry, 'allowed-once')
        await this.#sendReply(message, '已允许本次操作，任务继续处理…')
        if (this.activeTaskTarget) {
          void this.#startTyping(this.#ownerTarget())
          this.#resumeProgress()
        }
        return
      }
      if (['2', '拒绝', '不同意', '不允许', '否', 'no', 'n', 'deny'].includes(word)) {
        this.#completeApproval(entry, 'rejected')
        await this.#sendReply(message, '已拒绝本次操作。')
        return
      }
      await this.#sendReply(message, '请回复 1 同意 或 2 拒绝（仅本次有效），发“取消”退出；发“待确认”可重新查看。')
      return
    }
    if (prompt.type !== 'question') return
    const entry = this.pendingInteractions.get(prompt.requestId)
    if (!entry || entry.finished) {
      this.activePrompt = null
      await this.#sendReply(message, '这个问题已失效，发“状态”查看当前情况。')
      return
    }
    const question = entry.questions[entry.questionIndex]
    const options = Array.isArray(question.options) ? question.options : []
    let answerItem
    if (options.length > 0) {
      const labels = options.map(option => String(option.label))
      const exactLabel = labels.indexOf(text)
      if (exactLabel >= 0 && question.multiSelect !== true) {
        answerItem = { id: question.id, selected: [labels[exactLabel]] }
      } else {
        const parts = text.split(/[\s,，、]+/).filter(Boolean)
        const numeric = parts.length > 0 && parts.every(part => /^\d+$/.test(part))
        if (numeric) {
          const chosen = [...new Set(parts.map(part => Number(part) - 1))]
          if (chosen.some(index => index < 0 || index >= labels.length)) {
            await this.#sendReply(message, `请回复 1-${labels.length} 之间的数字，或发“取消”退出。`)
            return
          }
          if (question.multiSelect !== true && chosen.length !== 1) {
            await this.#sendReply(message, '这道题只能选择一个选项，请回复一个数字。')
            return
          }
          answerItem = { id: question.id, selected: chosen.map(index => labels[index]) }
        } else if (question.intent !== undefined) {
          await this.#sendReply(message, '请回复选项对应的数字，或发“取消”退出。')
          return
        } else {
          answerItem = { id: question.id, selected: [], custom: text }
        }
      }
    } else {
      answerItem = { id: question.id, selected: [], custom: text }
    }
    entry.answers.push(answerItem)
    entry.questionIndex += 1
    if (entry.questionIndex < entry.questions.length) {
      await this.#sendQuestionPrompt(entry)
      return
    }
    const wasContinued = entry.continued
    this.#completeQuestion(entry)
    if (!wasContinued) {
      await this.#sendReply(message, '已收到回答，任务继续处理…')
      if (this.activeTaskTarget) {
        void this.#startTyping(this.#ownerTarget())
        this.#resumeProgress()
      }
    } else if (this.activeTaskTarget && this.activeTaskSessionId === entry.sessionId) {
      void this.#startTyping(this.#ownerTarget())
      this.#resumeProgress()
    }
  }

  #enqueueControls(controls) {
    for (const message of controls) {
      this.controlChain = this.controlChain.then(async () => {
        if (this.disposed) return
        try {
          await this.#handleControl(message)
        } catch (error) {
          this.logger.warn?.('[dsh-wechat-bridge] control failed:', safeErrorMessage(error))
          await this.#sendReply(message, `操作失败：${safeErrorMessage(error)}`).catch(() => {})
        }
      })
    }
  }

  async #handleControl(message) {
    const control = message.control
    const command = control?.kind === 'command' ? control.command : null
    const prompt = this.#liveActivePrompt()
    if (command === 'send-media') {
      await this.#handleSendMediaCommand(message)
      return
    }
    if (command === 'cancel') {
      if (prompt) {
        this.activePrompt = null
        await this.#sendReply(message, this.pendingInteractions.size > 0
          ? '已取消当前提示。还有待确认事项，可发“待确认”重新查看。'
          : '已取消当前提示。')
      } else {
        await this.#sendReply(message, '当前没有需要取消的提示。')
      }
      return
    }
    if (command === 'status') {
      await this.#sendReply(message, await this.#statusText())
      return
    }
    if (command === 'stop') {
      await this.#handleStop(message)
      return
    }
    if (command === 'pending') {
      await this.#showPendingPrompt(message)
      return
    }
    if (command === 'menu') {
      if (prompt && (prompt.type === 'approval' || prompt.type === 'question')) {
        await this.#sendReply(message, '当前有待确认事项，请先回复数字选项，或发“取消”退出后再打开菜单。')
        return
      }
      await this.#showMainMenu(message)
      return
    }
    const interactionPrompt = prompt && (prompt.type === 'approval' || prompt.type === 'question')
    if (command === 'workspaces' || command === 'sessions' || command === 'new') {
      if (interactionPrompt) {
        await this.#handleInteractionPromptInput(message)
        return
      }
      if (command === 'workspaces') await this.#showWorkspaceList(message)
      else if (command === 'sessions') await this.#showSessionList(message)
      else await this.#handleNewSessionCommand(message)
      return
    }
    if (interactionPrompt) {
      await this.#handleInteractionPromptInput(message)
      return
    }
    if (prompt?.type === 'menu') {
      await this.#handleMenuChoice(message, prompt)
      return
    }
    if (prompt?.type === 'workspace-list') {
      await this.#handleWorkspaceChoice(message, prompt)
      return
    }
    if (prompt?.type === 'session-list') {
      await this.#handleSessionChoice(message, prompt)
      return
    }
    await this.#showMainMenu(message)
  }

  #parseSingleDigit(text) {
    const trimmed = String(text ?? '').trim()
    return /^\d+$/.test(trimmed) ? Number(trimmed) : null
  }

  #isIdleForSwitch() {
    return !this.processing
      && this.store.state.pending.length === 0
      && this.pendingInteractions.size === 0
      && this.watchingSessions.size === 0
  }

  #workspaceDirectory(workspace) {
    const environmentId = cleanString(workspace?.defaultEnvironmentId)
    if (environmentId && typeof this.workspaceRegistry?.environments?.mainDirectory === 'function') {
      try {
        const directory = cleanString(this.workspaceRegistry.environments.mainDirectory(environmentId))
        if (directory) return directory
      } catch (error) {
        this.logger.warn?.('[dsh-wechat-bridge] workspace directory lookup failed:', safeErrorMessage(error))
      }
    }
    // DSH 0.3.x exposed Workspace.path directly; 0.4.0 moved it into the
    // workspace's default environment.
    return cleanString(workspace?.path) ?? cleanString(workspace?.cwd)
  }

  async #currentWorkspaceEntity() {
    const registry = this.workspaceRegistry
    if (!registry) return null
    const state = this.store.state
    try {
      if (state.workspaceId && typeof registry.get === 'function') {
        const found = registry.get(state.workspaceId)
        if (found) return found
      }
      if (typeof registry.create === 'function') return await registry.create(state.workspace ?? this.defaultWorkspace)
    } catch (error) {
      this.logger.warn?.('[dsh-wechat-bridge] workspace lookup failed:', safeErrorMessage(error))
    }
    return null
  }

  async #showMainMenu(message) {
    const workspace = await this.#currentWorkspaceEntity()
    const workspaceTitle = cleanString(workspace?.title)
      ?? path.basename(this.store.state.workspace ?? this.defaultWorkspace)
    this.activePrompt = { type: 'menu', expiresAt: Date.now() + MENU_TTL_MS }
    await this.#sendReply(message, [
      `当前工作区：${workspaceTitle}`,
      '1. 切换工作区',
      '2. 切换会话',
      '3. 新开会话',
      '4. 查看状态',
      '5. 停止当前任务',
      '6. 待确认事项',
      '',
      '回复数字选择，发“取消”退出。',
    ].join('\n'))
  }

  async #handleMenuChoice(message, prompt) {
    const choice = this.#parseSingleDigit(message.text)
    if (!choice || choice < 1 || choice > 6) {
      await this.#sendReply(message, '请回复 1-6 的数字，或发“取消”退出。')
      return
    }
    if (choice === 1) return await this.#showWorkspaceList(message)
    if (choice === 2) return await this.#showSessionList(message)
    if (choice === 3) {
      this.activePrompt = null
      return await this.#handleNewSessionCommand(message)
    }
    if (choice === 4) return await this.#sendReply(message, await this.#statusText())
    if (choice === 5) return await this.#handleStop(message)
    if (choice === 6) return await this.#showPendingPrompt(message)
  }

  async #showWorkspaceList(message) {
    const registry = this.workspaceRegistry
    let workspaces = []
    if (typeof registry?.list === 'function') {
      try { workspaces = registry.list() } catch {}
    }
    if (!Array.isArray(workspaces) || workspaces.length === 0) {
      this.activePrompt = null
      await this.#sendReply(message, '当前没有可切换的 DSH 工作区。')
      return
    }
    const shown = workspaces.slice(0, 12)
    const currentId = this.store.state.workspaceId
    const currentPath = path.resolve(this.store.state.workspace ?? this.defaultWorkspace)
    const lines = ['工作区列表：']
    shown.forEach((workspace, index) => {
      const directory = this.#workspaceDirectory(workspace)
      const active = (currentId && String(workspace.id) === currentId)
        || (!currentId && Boolean(directory) && path.resolve(directory) === currentPath)
      lines.push(`${index + 1}. ${clipLine(workspace.title || path.basename(directory || String(workspace.id)), 40)}${active ? '（当前）' : ''}`)
    })
    if (workspaces.length > shown.length) lines.push(`（只显示前 ${shown.length} 个，共 ${workspaces.length} 个）`)
    lines.push('', '回复数字切换，发“取消”退出。')
    this.activePrompt = {
      type: 'workspace-list',
      workspaceIds: shown.map(workspace => String(workspace.id)),
      expiresAt: Date.now() + MENU_TTL_MS,
    }
    await this.#sendReply(message, lines.join('\n'))
  }

  async #handleWorkspaceChoice(message, prompt) {
    const index = this.#parseSingleDigit(message.text)
    if (!index || index < 1 || index > prompt.workspaceIds.length) {
      await this.#sendReply(message, '请回复列表里的数字，或发“取消”退出。')
      return
    }
    const targetId = prompt.workspaceIds[index - 1]
    this.activePrompt = null
    await this.#switchToWorkspace(message, targetId)
  }

  async #switchToWorkspace(message, workspaceId) {
    if (!this.#isIdleForSwitch()) {
      await this.#sendReply(message, '当前有任务正在处理或等待确认，先发“停止”或等完成后再切换。')
      return
    }
    const registry = this.workspaceRegistry
    const workspace = typeof registry?.get === 'function' ? registry.get(workspaceId) : null
    if (!workspace) {
      await this.#sendReply(message, '这个工作区已经不存在，请重新发“切换工作区”。')
      return
    }
    const workspaceDirectory = this.#workspaceDirectory(workspace)
    if (!workspaceDirectory) {
      await this.#sendReply(message, '无法读取这个工作区的目录，请重新发“切换工作区”。')
      return
    }
    const registeredId = await this.#accountWorkspace(workspaceDirectory)
    const effectiveId = registeredId ?? workspaceId
    let candidate = cleanString(this.store.state.sessionsByWorkspace?.[effectiveId]) ?? null
    if (candidate && (!Array.isArray(workspace.sessionIds) || !workspace.sessionIds.includes(candidate))) candidate = null
    if (candidate) {
      try {
        await this.sessionController.state({ sessionId: candidate }, this.#signalWithTimeout(15_000))
      } catch (error) {
        if (isMissingSessionError(error)) candidate = null
      }
    }
    await this.store.update(draft => {
      draft.workspace = workspaceDirectory
      draft.workspaceId = effectiveId
      draft.sessionId = candidate
      if (candidate) draft.sessionsByWorkspace[effectiveId] = candidate
      else delete draft.sessionsByWorkspace[effectiveId]
      return true
    })
    const title = cleanString(workspace.title) ?? path.basename(workspaceDirectory)
    await this.#sendReply(message, candidate
      ? `已切换到工作区「${title}」，之后的消息会续接该工作区上次的会话。`
      : `已切换到工作区「${title}」，下一条消息会新开会话。`)
  }

  #sessionLabel(sessionId, summary, current) {
    const projected = summary?.projections?.values?.title
    const title = typeof projected === 'string' && projected.trim()
      ? projected.trim()
      : (typeof summary?.title === 'string' && summary.title.trim() ? summary.title.trim() : shortSessionId(sessionId))
    const flags = []
    if (summary?.running) flags.push('运行中')
    if (current) flags.push('当前')
    return clipLine(flags.length > 0 ? `${title}（${flags.join('，')}）` : title, 56)
  }

  async #showSessionList(message) {
    const workspace = await this.#currentWorkspaceEntity()
    if (!workspace) {
      this.activePrompt = null
      await this.#sendReply(message, '暂时无法读取当前工作区，请稍后再试。')
      return
    }
    let summaries = []
    if (typeof this.sessionController.list === 'function') {
      try {
        const result = await this.sessionController.list({}, this.#signalWithTimeout(15_000))
        summaries = Array.isArray(result?.items) ? result.items : []
      } catch (error) {
        this.logger.warn?.('[dsh-wechat-bridge] session list failed:', safeErrorMessage(error))
      }
    }
    const byId = new Map(summaries.map(item => [String(item.sessionId), item]))
    const ids = (Array.isArray(workspace.sessionIds) ? workspace.sessionIds.map(String) : [])
      .filter(id => byId.has(id))
      .sort((left, right) => (byId.get(right)?.updatedAt ?? 0) - (byId.get(left)?.updatedAt ?? 0))
    const shown = ids.slice(0, 10)
    const workspaceTitle = cleanString(workspace.title) ?? path.basename(this.#workspaceDirectory(workspace) || String(workspace.id))
    if (shown.length === 0) {
      this.activePrompt = null
      await this.#sendReply(message, `当前工作区「${workspaceTitle}」里还没有会话。`)
      return
    }
    const current = this.store.state.sessionId
    const labels = shown.map(id => this.#sessionLabel(id, byId.get(id), id === current))
    const lines = [`工作区「${workspaceTitle}」的最近会话：`]
    labels.forEach((label, index) => lines.push(`${index + 1}. ${label}`))
    if (ids.length > shown.length) lines.push(`（只显示最近 ${shown.length} 个，共 ${ids.length} 个）`)
    lines.push('', '回复数字切换会话，发“取消”退出。')
    this.activePrompt = {
      type: 'session-list',
      workspaceId: String(workspace.id),
      sessionIds: shown,
      labels,
      expiresAt: Date.now() + MENU_TTL_MS,
    }
    await this.#sendReply(message, lines.join('\n'))
  }

  async #handleSessionChoice(message, prompt) {
    const index = this.#parseSingleDigit(message.text)
    if (!index || index < 1 || index > prompt.sessionIds.length) {
      await this.#sendReply(message, '请回复列表里的数字，或发“取消”退出。')
      return
    }
    const sessionId = prompt.sessionIds[index - 1]
    const label = prompt.labels[index - 1] ?? shortSessionId(sessionId)
    this.activePrompt = null
    await this.#switchToSession(message, prompt.workspaceId, sessionId, label)
  }

  async #switchToSession(message, workspaceId, sessionId, label) {
    if (!this.#isIdleForSwitch()) {
      await this.#sendReply(message, '当前有任务正在处理或等待确认，先发“停止”或等完成后再切换。')
      return
    }
    const workspace = typeof this.workspaceRegistry?.get === 'function' ? this.workspaceRegistry.get(workspaceId) : null
    if (!workspace || !Array.isArray(workspace.sessionIds) || !workspace.sessionIds.includes(sessionId)) {
      await this.#sendReply(message, '这个会话已经不在当前工作区，请重新发“切换会话”。')
      return
    }
    try {
      await this.sessionController.state({ sessionId }, this.#signalWithTimeout(15_000))
    } catch (error) {
      if (isMissingSessionError(error)) {
        await this.#sendReply(message, '这个会话已经被删除，请重新发“切换会话”。')
        return
      }
      throw error
    }
    const workspaceDirectory = this.#workspaceDirectory(workspace)
    if (!workspaceDirectory) {
      await this.#sendReply(message, '无法读取当前工作区的目录，请重新发“切换会话”。')
      return
    }
    await this.store.update(draft => {
      draft.workspace = workspaceDirectory
      draft.workspaceId = String(workspace.id)
      draft.sessionId = sessionId
      draft.sessionsByWorkspace[String(workspace.id)] = sessionId
      return true
    })
    await this.#sendReply(message, `已切换到会话「${label}」，之后的消息会继续这个会话。`)
  }

  async #handleNewSessionCommand(message) {
    if (!this.#isIdleForSwitch()) {
      await this.#sendReply(message, '当前有任务正在处理或等待确认，先发“停止”或等完成后再新开会话。')
      return
    }
    this.activePrompt = null
    await this.store.update(draft => {
      let changed = false
      if (draft.sessionId !== null) {
        draft.sessionId = null
        changed = true
      }
      if (draft.workspaceId && draft.sessionsByWorkspace[draft.workspaceId]) {
        delete draft.sessionsByWorkspace[draft.workspaceId]
        changed = true
      }
      return changed
    })
    const workspace = await this.#currentWorkspaceEntity()
    const title = cleanString(workspace?.title) ?? path.basename(this.store.state.workspace ?? this.defaultWorkspace)
    await this.#sendReply(message, `已解除当前会话绑定。下一条消息会在工作区「${title}」新开会话。`)
  }

  async #handleStop(message) {
    const sessionId = this.store.state.sessionId
    this.activePrompt = null
    for (const entry of [...this.pendingInteractions.values()]) {
      if (sessionId && entry.sessionId !== sessionId) continue
      if (entry.kind === 'approval') this.#completeApproval(entry, 'cancelled')
      else this.#failQuestion(entry, new Error('任务已被用户停止。'))
    }
    if (!sessionId) {
      await this.#sendReply(message, '当前没有已绑定的会话，也没有需要停止的任务。')
      return
    }
    try {
      if (typeof this.sessionController.cancel === 'function') await this.sessionController.cancel({ sessionId })
      await this.#sendReply(message, '已请求停止当前任务。')
    } catch (error) {
      await this.#sendReply(message, `停止任务失败：${safeErrorMessage(error)}`)
    }
  }

  async #showPendingPrompt(message) {
    const pending = [...this.pendingInteractions.values()]
      .filter(entry => !entry.finished)
      .sort((left, right) => left.id - right.id)
    if (pending.length === 0) {
      await this.#sendReply(message, '当前没有待确认事项。')
      return
    }
    const active = this.#liveActivePrompt()
    if (active && (active.type === 'approval' || active.type === 'question')) {
      const entry = this.pendingInteractions.get(active.requestId)
      if (entry && !entry.finished) {
        await this.#sendInteractionPrompt(entry)
        return
      }
    }
    this.activePrompt = null
    await this.#sendReply(message, `有 ${pending.length} 项待确认，正在显示第 1 项：`)
    this.#kickInteractionActivation()
  }

  async #statusText() {
    const state = this.store.state
    const workspace = await this.#currentWorkspaceEntity()
    const title = cleanString(workspace?.title) ?? path.basename(state.workspace ?? this.defaultWorkspace)
    const connectionNames = {
      connected: '已连接',
      connecting: '正在连接',
      reconnecting: '正在重连',
      needs_rebind: '凭据已失效',
      error: '连接异常',
      disconnected: '未连接',
    }
    const lines = [
      `连接：${connectionNames[this.connection.state] ?? this.connection.state}`,
      `工作区：${title}`,
      `当前会话：${state.sessionId ? shortSessionId(state.sessionId) : '尚未创建'}`,
      `任务：${this.processing ? '正在处理' : '空闲'}${state.pending.length > 0 ? `（排队 ${state.pending.length} 条）` : ''}`,
      `待确认：${this.pendingInteractions.size} 项`,
      `统计：收到 ${state.stats.received} / 回复 ${state.stats.replied} / 失败 ${state.stats.failed}`,
    ]
    if (state.permissionPreset) lines.push(`新会话权限预设：${state.permissionPreset}`)
    return lines.join('\n')
  }

  #spawnFollowUp(sessionId, baselineSeq, target) {
    if (this.disposed || !sessionId || !target) return
    this.watchingSessions.add(sessionId)
    const replyTarget = {
      toUserId: target.toUserId,
      contextToken: target.contextToken,
      runId: target.runId,
    }
    void this.#startTyping(replyTarget)
    const task = (async () => {
      try {
        while (!this.disposed) {
          let result
          try {
            result = await this.sessionController.wait(
              { sessionId, afterSeq: baselineSeq, timeoutMs: 30_000, maxMessages: 50 },
              this.disposeController.signal,
            )
          } catch (error) {
            if (this.disposed) return
            if (isMissingSessionError(error)) return
            this.logger.warn?.('[dsh-wechat-bridge] follow-up wait failed:', safeErrorMessage(error))
            try { await abortableDelay(2_000, this.disposeController.signal) } catch { return }
            continue
          }
          if (result.reason === 'timeout') continue
          if (result.reason === 'input-required') {
            try { await abortableDelay(1_500, this.disposeController.signal) } catch { return }
            continue
          }
          const reply = extractAssistantReply(result.output?.records)
          if (reply && !this.disposed) {
            await this.#stopTyping()
            await this.#sendChunks(replyTarget, reply).catch(error =>
              this.logger.warn?.('[dsh-wechat-bridge] follow-up reply failed:', safeErrorMessage(error)))
          }
          return
        }
      } finally {
        void this.#stopTyping()
        this.watchingSessions.delete(sessionId)
        this.followUpTasks.delete(task)
      }
    })()
    this.followUpTasks.add(task)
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
    const workspaceId = await this.#accountWorkspace(normalized)
    const nextStored = raw ? normalized : null
    await this.store.update(draft => {
      const nextId = workspaceId ?? null
      if (draft.workspace === nextStored && draft.workspaceId === nextId && draft.sessionId === null) return false
      draft.workspace = nextStored
      draft.workspaceId = nextId
      draft.sessionId = null
      return true
    })
    return this.status()
  }

  /** Local-only setting: pick the DSH permission preset applied to new Sessions. */
  async setPermissionPreset(input) {
    await this.initialize()
    this.#requireReady()
    const raw = typeof input === 'string' ? input.trim() : ''
    if (raw) {
      const permission = this.#permissionStatus()
      if (!permission.options.some(option => option.value === raw)) {
        throw new BridgeError('INVALID_PERMISSION_PRESET', '这个权限预设当前不可用，请重新选择。')
      }
    }
    await this.store.update(draft => {
      const next = raw || null
      if (draft.permissionPreset === next) return false
      draft.permissionPreset = next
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
      let changed = false
      if (draft.sessionId !== null) {
        draft.sessionId = null
        changed = true
      }
      if (draft.workspaceId && draft.sessionsByWorkspace[draft.workspaceId]) {
        delete draft.sessionsByWorkspace[draft.workspaceId]
        changed = true
      }
      return changed
    })
    return this.status()
  }

  async dispose() {
    if (this.disposed) return this.disposePromise ?? undefined
    this.disposed = true
    this.activePrompt = null
    for (const entry of [...this.pendingInteractions.values()]) {
      if (entry.kind === 'approval') this.#completeApproval(entry, 'cancelled')
      else this.#failQuestion(entry, new Error('微信桥已停止。'))
    }
    this.pendingInteractions.clear()
    this.bindAttempt?.controller.abort()
    this.bindAttempt = null
    this.bindState = null
    this.disposeController.abort()
    this.disposePromise = (async () => {
      await this.#stopTyping()
      await this.stopMonitor({ notify: true })
      await this.processPromise?.catch(() => undefined)
      await Promise.allSettled([...this.followUpTasks])
      this.logger.info?.('[dsh-wechat-bridge] stopped')
    })()
    await this.disposePromise
  }
}
