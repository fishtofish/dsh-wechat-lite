/** Tiny JSON state store. The bot token is deliberately NOT kept here. */
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute } from 'node:path'
import { normalizeBaseUrl } from './helpers.js'

const MAX_SEEN = 1000

export function emptyState() {
  return {
    version: 1,
    bot: null,
    sessionId: null,
    workspace: null,
    workspaceId: null,
    permissionPreset: null,
    sessionsByWorkspace: {},
    updatesBuf: '',
    pending: [],
    seen: [],
    lastError: null,
    stats: {
      received: 0,
      replied: 0,
      failed: 0,
      ignored: 0,
      lastMessageAt: null,
      lastReplyAt: null,
    },
  }
}

function nullableString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function normalizeState(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('微信桥状态文件格式无效。')
  if (raw.version !== 1) throw new Error('微信桥状态文件版本不受支持。')
  const state = emptyState()
  if (raw.bot && typeof raw.bot === 'object' && !Array.isArray(raw.bot)) {
    const accountId = nullableString(raw.bot.accountId)
    const ownerUserId = nullableString(raw.bot.ownerUserId)
    if (accountId && ownerUserId) {
      state.bot = {
        accountId,
        ownerUserId,
        baseUrl: normalizeBaseUrl(raw.bot.baseUrl),
        boundAt: nullableString(raw.bot.boundAt) ?? new Date().toISOString(),
        connectedAt: nullableString(raw.bot.connectedAt),
      }
    }
  }
  state.sessionId = state.bot ? nullableString(raw.sessionId) : null
  state.workspace = nullableString(raw.workspace)
  if (state.workspace && !isAbsolute(state.workspace)) state.workspace = null
  state.workspaceId = nullableString(raw.workspaceId)
  state.permissionPreset = nullableString(raw.permissionPreset)
  if (raw.sessionsByWorkspace && typeof raw.sessionsByWorkspace === 'object' && !Array.isArray(raw.sessionsByWorkspace)) {
    for (const [key, value] of Object.entries(raw.sessionsByWorkspace)) {
      const workspaceId = nullableString(key)
      const sessionId = nullableString(value)
      if (workspaceId && sessionId) state.sessionsByWorkspace[workspaceId] = sessionId
    }
  }
  state.updatesBuf = typeof raw.updatesBuf === 'string' ? raw.updatesBuf : ''
  state.lastError = nullableString(raw.lastError)
  if (Array.isArray(raw.pending)) {
    state.pending = raw.pending.flatMap(item => {
      if (!item || typeof item !== 'object') return []
      const id = nullableString(String(item.id ?? ''))
      const text = typeof item.text === 'string' ? item.text : ''
      const toUserId = nullableString(item.toUserId)
      const media = Array.isArray(item.media) ? item.media.flatMap(entry => {
        if (!entry || typeof entry !== 'object') return []
        if (entry.kind !== 'image' && entry.kind !== 'file' && entry.kind !== 'video') return []
        const rawMedia = entry.media && typeof entry.media === 'object' && !Array.isArray(entry.media) ? entry.media : {}
        const descriptor = {
          kind: entry.kind,
          media: {
            ...(nullableString(rawMedia.encrypt_query_param) ? { encrypt_query_param: nullableString(rawMedia.encrypt_query_param) } : {}),
            ...(nullableString(rawMedia.full_url) ? { full_url: nullableString(rawMedia.full_url) } : {}),
            ...(nullableString(rawMedia.aes_key) ? { aes_key: nullableString(rawMedia.aes_key) } : {}),
          },
        }
        const aeskey = nullableString(entry.aeskey)
        if (aeskey) descriptor.aeskey = aeskey
        if (entry.kind === 'file' || entry.kind === 'video') {
          descriptor.fileName = typeof entry.fileName === 'string' ? entry.fileName : ''
          if (Number.isFinite(entry.size) && entry.size >= 0) descriptor.size = entry.size
        }
        if (entry.kind === 'video' && entry.thumbMedia && typeof entry.thumbMedia === 'object') {
          const tm = entry.thumbMedia
          const thumb = {
            ...(nullableString(tm.encrypt_query_param) ? { encrypt_query_param: nullableString(tm.encrypt_query_param) } : {}),
            ...(nullableString(tm.full_url) ? { full_url: nullableString(tm.full_url) } : {}),
            ...(nullableString(tm.aes_key) ? { aes_key: nullableString(tm.aes_key) } : {}),
          }
          if (Object.keys(thumb).length > 0) descriptor.thumbMedia = thumb
        }
        return [descriptor]
      }).slice(0, 10) : []
      if (!id || !toUserId || (!text && media.length === 0)) return []
      return [{
        id,
        toUserId,
        text,
        kind: item.kind === 'notice' ? 'notice' : 'text',
        ...(media.length > 0 ? { media } : {}),
        contextToken: nullableString(item.contextToken) ?? undefined,
        runId: nullableString(item.runId) ?? undefined,
        receivedAt: typeof item.receivedAt === 'number' ? item.receivedAt : Date.now(),
        baselineSeq: Number.isSafeInteger(item.baselineSeq) ? item.baselineSeq : undefined,
      }]
    }).slice(-200)
  }
  state.seen = Array.isArray(raw.seen)
    ? [...new Set(raw.seen.filter(x => typeof x === 'string' && x))].slice(-MAX_SEEN)
    : []
  const stats = raw.stats && typeof raw.stats === 'object' ? raw.stats : {}
  for (const key of ['received', 'replied', 'failed', 'ignored']) {
    const value = Number(stats[key])
    state.stats[key] = Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0
  }
  state.stats.lastMessageAt = nullableString(stats.lastMessageAt)
  state.stats.lastReplyAt = nullableString(stats.lastReplyAt)
  return state
}

export class StateStore {
  #path
  #state = emptyState()
  #queue = Promise.resolve()

  constructor(filePath) {
    this.#path = filePath
  }

  get state() {
    return this.#state
  }

  async load() {
    try {
      this.#state = normalizeState(JSON.parse(await readFile(this.#path, 'utf8')))
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      this.#state = emptyState()
    }
    return this
  }

  /**
   * Mutate a clone, persist it, then make it visible to readers. Returning
   * false from the mutator means "nothing changed"; no file is written.
   */
  async update(mutator) {
    const operation = this.#queue.then(async () => {
      const draft = structuredClone(this.#state)
      const result = await mutator(draft)
      if (result === false) return result
      const normalized = normalizeState(draft)
      await this.#write(normalized)
      this.#state = normalized
      return result
    })
    this.#queue = operation.then(() => undefined, () => undefined)
    return operation
  }

  async #write(state) {
    const directory = dirname(this.#path)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const temporary = `${this.#path}.${process.pid}.tmp`
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    })
    try {
      await rename(temporary, this.#path)
    } catch (error) {
      // Some Windows antivirus/indexer handles can transiently block replace.
      if (process.platform !== 'win32') throw error
      await unlink(this.#path).catch(() => undefined)
      await rename(temporary, this.#path)
    }
  }
}

export { MAX_SEEN }
