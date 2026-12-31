import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, symlink } from 'node:fs/promises'
import { createHash, randomBytes } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { WechatBridge } from '../lib/bridge.js'
import { createIlinkClient } from '../lib/ilink.js'
import {
  aesEcbPaddedSize,
  decryptEcb,
  detectImageMediaType,
  detectVideoExtension,
  downloadWeixinMedia,
  encryptEcb,
  parseWeixinMessage,
  safeFileName,
  weixinDownloadUrl,
  weixinUploadUrl,
} from '../lib/media.js'

const silentLogger = { info() {}, warn() {}, error() {} }
const credentials = {
  resolve: async () => ({ value: 'token-123' }),
  set: async () => {},
  unset: async () => {},
}
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const missingSession = id => Object.assign(new Error(`session "${id}" not found`), { code: 'session/not-found' })

async function waitFor(predicate, what, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await wait(15)
  }
  throw new Error(`timed out waiting for ${what}`)
}

async function tempRoot(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'dsh-wb-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

function baseState({ sessionId = null, workspace = null } = {}) {
  return {
    version: 1,
    bot: {
      accountId: 'bot-1',
      ownerUserId: 'owner-1',
      baseUrl: 'https://ilinkai.weixin.qq.com/',
      boundAt: new Date().toISOString(),
      connectedAt: null,
    },
    sessionId,
    workspace,
    updatesBuf: '',
    pending: [],
    seen: [],
    lastError: null,
    stats: { received: 0, replied: 0, failed: 0, ignored: 0, lastMessageAt: null, lastReplyAt: null },
  }
}

async function writeState(root, state) {
  const dir = path.join(root, 'wechat-bridge')
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, 'state.json'), JSON.stringify(state))
}

async function readState(root) {
  return JSON.parse(await readFile(path.join(root, 'wechat-bridge', 'state.json'), 'utf8'))
}

function makeRegistry({ invalidSessions = [] } = {}) {
  const byPath = new Map()
  const byId = new Map()
  return {
    async create(dir) {
      if (!byPath.has(dir)) {
        const workspace = {
          id: `ws-${byId.size + 1}`,
          path: dir,
          sessionIds: [],
          async attachSession(id) {
            if (invalidSessions.includes(id)) throw new Error(`cannot validate session '${id}'`)
            this.sessionIds.push(id)
          },
        }
        byPath.set(dir, workspace)
        byId.set(workspace.id, workspace)
      }
      return byPath.get(dir)
    },
    peek(dir) {
      return byPath.get(dir)
    },
    get(id) {
      return byId.get(id)
    },
  }
}

function makeApi(messages = []) {
  const queue = [...messages]
  const waiters = []
  let seq = 0
  const api = {
    sent: [],
    sentMedia: [],
    typingCalls: [],
    configCalls: [],
    async notifyStart() {},
    async notifyStop() {},
    getUpdates({ signal }) {
      if (queue.length) {
        seq += 1
        return Promise.resolve({ ret: 0, msgs: [queue.shift()], get_updates_buf: `buf-${seq}` })
      }
      return new Promise((resolve, reject) => {
        if (signal.aborted) {
          reject(signal.reason)
          return
        }
        const waiter = { resolve, reject, signal, onAbort: null }
        waiter.onAbort = () => {
          const index = waiters.indexOf(waiter)
          if (index >= 0) waiters.splice(index, 1)
          reject(signal.reason)
        }
        signal.addEventListener('abort', waiter.onAbort, { once: true })
        waiters.push(waiter)
      })
    },
    push(message) {
      if (waiters.length > 0) {
        const waiter = waiters.shift()
        waiter.signal.removeEventListener('abort', waiter.onAbort)
        seq += 1
        waiter.resolve({ ret: 0, msgs: [message], get_updates_buf: `buf-${seq}` })
      } else {
        queue.push(message)
      }
      return api
    },
    async sendText(args) {
      api.sent.push(args)
      return { ret: 0 }
    },
    async sendMedia(args) {
      api.sentMedia.push(args)
      return { messageId: 'media-1', kind: args.kind, fileName: args.fileName, bytes: args.bytes.byteLength }
    },
    async getConfig(args) {
      api.configCalls.push(args)
      return { typingTicket: 'ticket-1' }
    },
    async sendTyping(args) {
      api.typingCalls.push(args)
      return true
    },
  }
  return api
}

const textMessage = (id, text) => ({
  message_id: id,
  message_type: 1,
  from_user_id: 'owner-1',
  context_token: 'ctx',
  item_list: [{ type: 1, text_item: { text } }],
})

function idleState(cursor = 1) {
  return { cursor, active: false, running: false, queue: null, pendingInput: [] }
}

function reply(text) {
  return {
    reason: 'idle',
    state: {},
    output: {
      records: [{
        event: {
          type: 'assistant/message',
          data: { message: { content: [{ type: 'reasoning', text: 'hidden' }, { type: 'text', text }] } },
        },
      }],
    },
  }
}

function inertSessionController(overrides = {}) {
  return {
    create: async () => { throw new Error('create should not be called') },
    state: async () => idleState(),
    prompt: async () => ({ accepted: true }),
    wait: async () => reply('ok'),
    ...overrides,
  }
}

test('setWorkspace rejects protected paths regardless of spelling', async t => {
  const root = await tempRoot(t)
  const dshHome = path.join(root, 'dsh-home')
  await mkdir(dshHome, { recursive: true })
  const registry = makeRegistry()
  const bridge = new WechatBridge({
    home: dshHome,
    credentials,
    sessionController: inertSessionController(),
    workspaceRegistry: registry,
    logger: silentLogger,
    api: makeApi(),
  })
  t.after(() => bridge.dispose())

  const expectUnsafe = async (input, label) => {
    await assert.rejects(() => bridge.setWorkspace(input), error => {
      assert.equal(error.code, 'UNSAFE_WORKSPACE', label)
      return true
    }, label)
  }
  const home = homedir()
  await expectUnsafe(home, 'home directory')
  await expectUnsafe(home + path.sep, 'home directory with trailing separator')
  await expectUnsafe(path.join(home, 'Documents', '..'), 'home directory via dot-dot')
  await expectUnsafe(dshHome + path.sep, 'DSH home with trailing separator')
  await expectUnsafe(path.parse(dshHome).root, 'disk root')
  await expectUnsafe(path.dirname(dshHome), 'ancestor of the DSH home')

  const chosen = path.join(dshHome, 'workspace-custom') + path.sep
  const saved = await bridge.setWorkspace(chosen)
  assert.equal(saved.workspace, path.resolve(chosen))
  assert.equal(saved.customWorkspace, true)
  assert.ok(registry.peek(path.resolve(chosen)))

  const reset = await bridge.setWorkspace('')
  assert.equal(reset.customWorkspace, false)
  assert.equal(reset.workspace, path.resolve(dshHome, 'wechat-bridge', 'workspace'))
})

test('setWorkspace rejects a junction or symlink to the DSH home', async t => {
  const root = await tempRoot(t)
  const dshHome = path.join(root, 'dsh-home')
  await mkdir(dshHome, { recursive: true })
  const alias = path.join(root, 'alias')
  try {
    await symlink(dshHome, alias, process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    if (['EPERM', 'EACCES', 'UNKNOWN', 'ENOSYS'].includes(error.code)) {
      t.skip(`directory links unavailable: ${error.code}`)
      return
    }
    throw error
  }
  const bridge = new WechatBridge({
    home: dshHome,
    credentials,
    sessionController: inertSessionController(),
    workspaceRegistry: makeRegistry(),
    logger: silentLogger,
    api: makeApi(),
  })
  t.after(() => bridge.dispose())
  await assert.rejects(() => bridge.setWorkspace(alias), error => error.code === 'UNSAFE_WORKSPACE')
})

test('initialize registers the workspace and attaches the existing session', async t => {
  const root = await tempRoot(t)
  const wsDir = path.join(root, 'WeChat Bot')
  await mkdir(wsDir, { recursive: true })
  await writeState(root, baseState({ sessionId: 'session-old', workspace: wsDir }))
  const registry = makeRegistry()
  const bridge = new WechatBridge({
    home: root,
    credentials,
    sessionController: inertSessionController(),
    workspaceRegistry: registry,
    logger: silentLogger,
    api: makeApi(),
  })
  try {
    await bridge.initialize()
    const workspace = registry.peek(wsDir)
    assert.ok(workspace)
    assert.deepEqual(workspace.sessionIds, ['session-old'])
    assert.equal(bridge.status().sessionId, 'session-old')
  } finally {
    await bridge.dispose()
  }
})

test('a new WeChat session is created by workspaceId and receives the reply', async t => {
  const root = await tempRoot(t)
  const wsDir = path.join(root, 'WeChat Bot')
  await mkdir(wsDir, { recursive: true })
  await writeState(root, baseState({ workspace: wsDir }))
  const registry = makeRegistry()
  const calls = { create: [], prompt: [] }
  const sessionController = inertSessionController({
    async create(request) {
      calls.create.push(request)
      registry.get(request.workspaceId)?.sessionIds.push('session-new')
      return { sessionId: 'session-new' }
    },
    async state() {
      return idleState(7)
    },
    async prompt(request) {
      calls.prompt.push(request)
      return { accepted: true }
    },
    async wait() {
      return reply('来自 DSH 的回复')
    },
  })
  const api = makeApi([textMessage('m1', '你好')])
  const bridge = new WechatBridge({
    home: root,
    credentials,
    sessionController,
    workspaceRegistry: registry,
    logger: silentLogger,
    api,
  })
  try {
    await bridge.initialize()
    await waitFor(() => api.sent.length === 1 && !bridge.status().busy, 'reply')
    assert.equal(api.sent[0].text, '来自 DSH 的回复')
    assert.equal(calls.create.length, 1)
    assert.deepEqual(calls.create[0], { workspaceId: 'ws-1' })
    assert.ok(registry.get('ws-1').sessionIds.includes('session-new'))
    assert.equal(calls.prompt.length, 1)
    assert.equal(calls.prompt[0].sessionId, 'session-new')
    const persisted = await readState(root)
    assert.equal(persisted.sessionId, 'session-new')
    assert.equal(persisted.stats.replied, 1)
  } finally {
    await bridge.dispose()
  }
})

test('a deleted bound session is recreated transparently and reused by the next message', async t => {
  const root = await tempRoot(t)
  const wsDir = path.join(root, 'WeChat Bot')
  await mkdir(wsDir, { recursive: true })
  await writeState(root, baseState({ sessionId: 'session-deleted', workspace: wsDir }))
  const registry = makeRegistry({ invalidSessions: ['session-deleted'] })
  const calls = { create: [], state: [], prompt: [], wait: [] }
  let replyIndex = 0
  const sessionController = inertSessionController({
    async create(request) {
      calls.create.push(request)
      registry.get(request.workspaceId)?.sessionIds.push('session-new')
      return { sessionId: 'session-new' }
    },
    async state(request) {
      calls.state.push(request.sessionId)
      if (request.sessionId === 'session-deleted') throw missingSession(request.sessionId)
      return idleState(42)
    },
    async prompt(request) {
      calls.prompt.push(request)
      assert.notEqual(request.sessionId, 'session-deleted')
      return { accepted: true }
    },
    async wait(request) {
      calls.wait.push(request)
      replyIndex += 1
      return reply(`新会话第${replyIndex}次回复`)
    },
  })
  const api = makeApi([textMessage('m1', '删了会话后第一条'), textMessage('m2', '第二条')])
  const bridge = new WechatBridge({
    home: root,
    credentials,
    sessionController,
    workspaceRegistry: registry,
    logger: silentLogger,
    api,
  })
  try {
    await bridge.initialize()
    await waitFor(() => api.sent.length === 2 && bridge.status().pendingCount === 0 && !bridge.status().busy, 'two replies')
    assert.equal(calls.create.length, 1)
    assert.deepEqual(calls.create[0], { workspaceId: 'ws-1' })
    assert.equal(calls.state[0], 'session-deleted')
    assert.equal(calls.prompt.length, 2)
    assert.ok(calls.prompt.every(item => item.sessionId === 'session-new'))
    assert.deepEqual(api.sent.map(item => item.text), ['新会话第1次回复', '新会话第2次回复'])
    const persisted = await readState(root)
    assert.equal(persisted.sessionId, 'session-new')
    assert.equal(persisted.stats.replied, 2)
    assert.equal(persisted.stats.failed, 0)
    assert.equal(persisted.lastError, null)
    assert.ok(registry.get('ws-1').sessionIds.includes('session-new'))
  } finally {
    await bridge.dispose()
  }
})

test('session disappearing before prompt admission is retried once in a fresh session', async t => {
  const root = await tempRoot(t)
  const wsDir = path.join(root, 'WeChat Bot')
  await mkdir(wsDir, { recursive: true })
  await writeState(root, baseState({ sessionId: 'session-old', workspace: wsDir }))
  const registry = makeRegistry({ invalidSessions: ['session-old'] })
  const calls = { create: [], prompt: [], wait: [] }
  const sessionController = inertSessionController({
    async create(request) {
      calls.create.push(request)
      registry.get(request.workspaceId)?.sessionIds.push('session-new')
      return { sessionId: 'session-new' }
    },
    async state(request) {
      return idleState(request.sessionId === 'session-new' ? 7 : 99)
    },
    async prompt(request) {
      calls.prompt.push(request)
      if (calls.prompt.length === 1) throw missingSession(request.sessionId)
      return { accepted: true }
    },
    async wait(request) {
      calls.wait.push(request)
      return reply('竞态恢复成功')
    },
  })
  const api = makeApi([textMessage('m1', '刚被删就发消息')])
  const bridge = new WechatBridge({
    home: root,
    credentials,
    sessionController,
    workspaceRegistry: registry,
    logger: silentLogger,
    api,
  })
  try {
    await bridge.initialize()
    await waitFor(() => api.sent.length === 1 && !bridge.status().busy, 'recovery reply')
    assert.equal(calls.create.length, 1)
    assert.equal(calls.prompt.length, 2)
    assert.equal(calls.prompt[0].sessionId, 'session-old')
    assert.equal(calls.prompt[1].sessionId, 'session-new')
    assert.equal(calls.wait.length, 1)
    assert.equal(calls.wait[0].sessionId, 'session-new')
    assert.equal(calls.wait[0].afterSeq, 7)
    assert.equal(api.sent[0].text, '竞态恢复成功')
    assert.equal((await readState(root)).sessionId, 'session-new')
  } finally {
    await bridge.dispose()
  }
})

test('approval is claimed after a deleted bound session is recreated during prompt admission', async t => {
  const root = await tempRoot(t)
  const wsDir = path.join(root, 'WeChat Bot')
  await mkdir(wsDir, { recursive: true })
  await writeState(root, baseState({ sessionId: 'session-old', workspace: wsDir }))
  const registry = makeRegistry({ invalidSessions: ['session-old'] })
  const calls = { create: [], prompt: [], wait: [], outcome: null, nextCalls: 0 }
  let bridge
  const sessionController = inertSessionController({
    async create(request) {
      calls.create.push(request)
      registry.get(request.workspaceId)?.sessionIds.push('session-new')
      return { sessionId: 'session-new' }
    },
    async state(request) {
      return idleState(request.sessionId === 'session-new' ? 7 : 99)
    },
    async prompt(request) {
      calls.prompt.push(request)
      if (calls.prompt.length === 1) throw missingSession(request.sessionId)
      return { accepted: true }
    },
    async wait(request) {
      calls.wait.push(request)
      calls.outcome = await bridge.handleApprovalRequest(
        { agent: { id: request.sessionId }, toolName: 'pwsh', reason: '写入工作区外的文件' },
        async () => { calls.nextCalls += 1; return 'rejected' },
      )
      return reply('审批处理完毕')
    },
  })
  const api = makeApi([textMessage('m1', '删除旧会话后的审批测试')])
  bridge = new WechatBridge({
    home: root,
    credentials,
    sessionController,
    workspaceRegistry: registry,
    logger: silentLogger,
    api,
  })
  try {
    await bridge.initialize()
    await waitFor(() => api.sent.some(item => item.text.includes('需要你确认')), 'approval prompt for recreated session')
    assert.equal(calls.prompt.length, 2)
    assert.equal(calls.prompt[1].sessionId, 'session-new')
    assert.equal(calls.wait[0].sessionId, 'session-new')
    assert.ok(api.sent.some(item => item.text.includes('操作：pwsh')))
    api.push(textMessage('ctl-1', '1'))
    await waitFor(() => api.sent.some(item => item.text === '审批处理完毕'), 'final reply after approval')
    assert.equal(calls.outcome, 'allowed-once')
    assert.equal(calls.nextCalls, 0)
    assert.equal((await readState(root)).sessionId, 'session-new')
  } finally {
    await bridge.dispose()
  }
})

test('unrelated errors still surface and do not recreate the session', async t => {
  const root = await tempRoot(t)
  const wsDir = path.join(root, 'WeChat Bot')
  await mkdir(wsDir, { recursive: true })
  await writeState(root, baseState({ sessionId: 'session-broken', workspace: wsDir }))
  let createCalls = 0
  const sessionController = inertSessionController({
    async create() {
      createCalls += 1
      return { sessionId: 'should-not-create' }
    },
    async state() {
      throw new Error('temporary read failure')
    },
  })
  const api = makeApi([textMessage('m1', 'hello')])
  const bridge = new WechatBridge({
    home: root,
    credentials,
    sessionController,
    workspaceRegistry: makeRegistry(),
    logger: silentLogger,
    api,
  })
  try {
    await bridge.initialize()
    await waitFor(() => api.sent.length === 1 && !bridge.status().busy, 'error notice')
    assert.equal(createCalls, 0)
    assert.match(api.sent[0].text, /temporary read failure/)
    const persisted = await readState(root)
    assert.equal(persisted.sessionId, 'session-broken')
    assert.equal(persisted.stats.failed, 1)
  } finally {
    await bridge.dispose()
  }
})

test('workspace registry failure falls back to cwd and still replies', async t => {
  const root = await tempRoot(t)
  const wsDir = path.join(root, 'WeChat Bot')
  await mkdir(wsDir, { recursive: true })
  await writeState(root, baseState({ workspace: wsDir }))
  const calls = []
  const sessionController = inertSessionController({
    async create(request) {
      calls.push(request)
      return { sessionId: 'session-fallback' }
    },
    async wait() {
      return reply('fallback reply')
    },
  })
  const api = makeApi([textMessage('m1', 'hi')])
  const bridge = new WechatBridge({
    home: root,
    credentials,
    sessionController,
    workspaceRegistry: { async create() { throw new Error('registry unavailable') } },
    logger: silentLogger,
    api,
  })
  try {
    await bridge.initialize()
    await waitFor(() => api.sent.length === 1 && !bridge.status().busy, 'fallback reply')
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0], { cwd: path.resolve(wsDir) })
    assert.equal(api.sent[0].text, 'fallback reply')
  } finally {
    await bridge.dispose()
  }
})

async function connectedBridge(t, state, overrides = {}) {
  const root = await tempRoot(t)
  if (state?.workspace) await mkdir(state.workspace, { recursive: true })
  await writeState(root, state ?? baseState())
  const api = makeApi()
  const bridge = new WechatBridge({
    home: root,
    credentials,
    sessionController: inertSessionController(),
    workspaceRegistry: makeRegistry(),
    logger: silentLogger,
    api,
    ...overrides,
  })
  await bridge.initialize()
  t.after(() => bridge.dispose())
  return { root, api, bridge }
}

test('WeChat owner approves or denies an approval request; other sessions fall through', async t => {
  const root = await tempRoot(t)
  const workspace = path.join(root, 'WeChat Bot')
  await mkdir(workspace, { recursive: true })
  const api = makeApi()
  const bridge = new WechatBridge({
    home: root,
    credentials,
    sessionController: inertSessionController(),
    workspaceRegistry: makeRegistry(),
    logger: silentLogger,
    api,
  })
  await writeState(root, baseState({ sessionId: 'session-1', workspace }))
  await bridge.initialize()
  t.after(() => bridge.dispose())
  bridge.activeTaskSessionId = 'session-1'

  let nextCalls = 0
  const other = await bridge.handleApprovalRequest(
    { agent: { id: 'other-session' }, toolName: 'pwsh' },
    async () => { nextCalls += 1; return 'cancelled' },
  )
  assert.equal(other, 'cancelled')
  assert.equal(nextCalls, 1)

  const firstAbort = new AbortController()
  const first = bridge.handleApprovalRequest(
    { agent: { id: 'session-1' }, toolName: 'pwsh', reason: '写入工作区外的文件', signal: firstAbort.signal },
    async () => { nextCalls += 1; return 'rejected' },
  )
  await waitFor(() => api.sent.some(item => item.text.includes('需要你确认')), 'approval prompt')
  assert.ok(api.sent.some(item => item.text.includes('1. 同意（仅本次）') && item.text.includes('2. 拒绝')))
  api.push(textMessage('ctl-1', '1'))
  assert.equal(await first, 'allowed-once')
  assert.equal(nextCalls, 1)
  await waitFor(() => api.sent.some(item => item.text.includes('已允许本次操作')), 'allow acknowledgement')
  assert.equal(bridge.pendingInteractions.size, 0)

  const secondAbort = new AbortController()
  const second = bridge.handleApprovalRequest(
    { agent: { id: 'session-1' }, toolName: 'pwsh', reason: '删除文件', signal: secondAbort.signal },
    async () => 'unavailable',
  )
  await waitFor(() => api.sent.filter(item => item.text.includes('需要你确认')).length >= 2, 'second approval prompt')
  api.push(textMessage('ctl-2', '拒绝'))
  assert.equal(await second, 'rejected')

  const thirdAbort = new AbortController()
  const third = bridge.handleApprovalRequest(
    { agent: { id: 'session-1' }, toolName: 'pwsh', signal: thirdAbort.signal },
    async () => 'unavailable',
  )
  await waitFor(() => api.sent.filter(item => item.text.includes('需要你确认')).length >= 3, 'third approval prompt')
  thirdAbort.abort()
  assert.equal(await third, 'cancelled')
  assert.equal(bridge.pendingInteractions.size, 0)
})

test('WeChat owner answers multi-question requests with digits and free text', async t => {
  const root = await tempRoot(t)
  const workspace = path.join(root, 'WeChat Bot')
  await mkdir(workspace, { recursive: true })
  const api = makeApi()
  const bridge = new WechatBridge({
    home: root,
    credentials,
    sessionController: inertSessionController(),
    workspaceRegistry: makeRegistry(),
    logger: silentLogger,
    api,
  })
  await writeState(root, baseState({ sessionId: 'session-1', workspace }))
  await bridge.initialize()
  t.after(() => bridge.dispose())
  bridge.activeTaskSessionId = 'session-1'
  const abort = new AbortController()
  const pending = bridge.handleQuestionRequest({
    agent: { id: 'session-1' },
    signal: abort.signal,
    wait: { callId: 'call-1' },
    questions: [
      { id: 'q1', question: '选择哪个方案？', options: [{ label: '方案 A', description: '快' }, { label: '方案 B' }] },
      { id: 'q2', question: '还有什么补充？' },
    ],
  }, async () => { throw new Error('should not fall through') })
  await waitFor(() => api.sent.some(item => item.text.includes('选择哪个方案')), 'first question')
  api.push(textMessage('q-ctl-1', '2'))
  await waitFor(() => api.sent.some(item => item.text.includes('还有什么补充')), 'second question')
  api.push(textMessage('q-ctl-2', '就按方案 B 做'))
  const answer = await pending
  assert.deepEqual(answer, {
    answers: [
      { id: 'q1', selected: ['方案 B'] },
      { id: 'q2', selected: [], custom: '就按方案 B 做' },
    ],
  })
  await waitFor(() => api.sent.some(item => item.text.includes('已收到回答')), 'answer acknowledgement')
  assert.equal(bridge.pendingInteractions.size, 0)
})

test('a timed-out question stays answerable and is submitted through userQuestions.answer', async t => {
  const root = await tempRoot(t)
  const workspace = path.join(root, 'WeChat Bot')
  await mkdir(workspace, { recursive: true })
  const api = makeApi()
  const agent = { id: 'session-1' }
  const submitted = []
  const bridge = new WechatBridge({
    home: root,
    credentials,
    sessionController: inertSessionController({
      async wait({ signal }) {
        return await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
      },
    }),
    workspaceRegistry: makeRegistry(),
    logger: silentLogger,
    api,
    agents: { get: id => id === 'session-1' ? agent : undefined },
    userQuestions: {
      answer: (who, callId, answer) => {
        submitted.push({ who, callId, answer })
        return true
      },
    },
  })
  await writeState(root, baseState({ sessionId: 'session-1', workspace }))
  await bridge.initialize()
  t.after(() => bridge.dispose())
  bridge.activeTaskSessionId = 'session-1'
  const abort = new AbortController()
  let rejected = false
  const pending = bridge.handleQuestionRequest({
    agent,
    signal: abort.signal,
    wait: { callId: 'call-timed', timed: true },
    questions: [{ id: 'q', question: '要继续吗？', options: [{ label: '继续' }, { label: '停止' }] }],
  }, async () => { throw new Error('should not fall through') })
  pending.catch(() => { rejected = true })
  await waitFor(() => api.sent.some(item => item.text.includes('要继续吗')), 'timed question prompt')
  const timeout = Object.assign(new Error('ask_user_question timed out before the user answered'), { code: 'ASK_TIMED_OUT' })
  abort.abort(timeout)
  await waitFor(() => rejected, 'original question rejection')
  assert.equal(bridge.pendingInteractions.size, 1)
  api.push(textMessage('cont-1', '1'))
  await waitFor(() => submitted.length === 1, 'continued answer submission')
  assert.equal(submitted[0].who, agent)
  assert.equal(submitted[0].callId, 'call-timed')
  assert.deepEqual(submitted[0].answer, { answers: [{ id: 'q', selected: ['继续'] }] })
  await waitFor(() => bridge.pendingInteractions.size === 0, 'continued question cleared')
})

test('numbered menu switches workspaces and sessions, reports status, stops and starts a new session', async t => {
  const root = await tempRoot(t)
  const ws1Dir = path.join(root, 'WeChat Bot')
  const ws2Dir = path.join(root, 'Work')
  await mkdir(ws1Dir, { recursive: true })
  await mkdir(ws2Dir, { recursive: true })
  const ws1 = {
    id: 'ws-1', title: 'WeChat Bot', path: ws1Dir, sessionIds: ['session-a'],
    async attachSession(id) { if (!this.sessionIds.includes(id)) this.sessionIds.push(id) },
  }
  const ws2 = {
    id: 'ws-2', title: 'Work', path: ws2Dir, sessionIds: ['session-b', 'session-c'],
    async attachSession(id) { if (!this.sessionIds.includes(id)) this.sessionIds.push(id) },
  }
  const registry = {
    async create(dir) {
      const found = [ws1, ws2].find(item => path.resolve(item.path) === path.resolve(dir))
      if (!found) throw new Error('unknown workspace')
      return found
    },
    get(id) { return [ws1, ws2].find(item => item.id === id) },
    list() { return [ws1, ws2] },
  }
  const cancelled = []
  const summaries = [
    { sessionId: 'session-a', updatedAt: 100, running: false, projections: { values: { title: '旧会话 A' } } },
    { sessionId: 'session-b', updatedAt: 200, running: false, projections: { values: { title: '电脑上的会话 B' } } },
    { sessionId: 'session-c', updatedAt: 300, running: true, projections: { values: { title: '运行中的 C' } } },
  ]
  const sessionController = inertSessionController({
    async list() { return { items: summaries } },
    async cancel(request) { cancelled.push(request.sessionId); return { accepted: true } },
  })
  const api = makeApi()
  const bridge = new WechatBridge({
    home: root,
    credentials,
    sessionController,
    workspaceRegistry: registry,
    logger: silentLogger,
    api,
  })
  await writeState(root, baseState({ sessionId: 'session-a', workspace: ws1Dir, workspaceId: 'ws-1', sessionsByWorkspace: { 'ws-1': 'session-a' } }))
  await bridge.initialize()
  t.after(() => bridge.dispose())

  api.push(textMessage('menu-1', '菜单'))
  await waitFor(() => api.sent.some(item => item.text.includes('1. 切换工作区')), 'main menu')
  api.push(textMessage('menu-2', '1'))
  await waitFor(() => api.sent.some(item => item.text.includes('Work') && item.text.includes('WeChat Bot（当前）')), 'workspace list')
  api.push(textMessage('menu-3', '2'))
  await waitFor(() => api.sent.some(item => item.text.includes('已切换到工作区「Work」')), 'workspace switch')
  let persisted = await readState(root)
  assert.equal(persisted.workspaceId, 'ws-2')
  assert.equal(persisted.workspace, path.resolve(ws2Dir))
  assert.equal(persisted.sessionId, null)

  api.push(textMessage('menu-4', '切换会话'))
  await waitFor(() => api.sent.some(item => item.text.includes('运行中的 C') && item.text.includes('电脑上的会话 B')), 'session list')
  api.push(textMessage('menu-5', '2'))
  await waitFor(() => api.sent.some(item => item.text.includes('已切换到会话「电脑上的会话 B')), 'session switch')
  persisted = await readState(root)
  assert.equal(persisted.sessionId, 'session-b')
  assert.equal(persisted.sessionsByWorkspace['ws-2'], 'session-b')

  api.push(textMessage('menu-6', '切换工作区'))
  await waitFor(() => api.sent.filter(item => item.text.includes('2. Work')).length >= 2, 'second workspace list')
  api.push(textMessage('menu-7', '1'))
  await waitFor(() => api.sent.some(item => item.text.includes('已切换到工作区「WeChat Bot」')), 'switch back')
  persisted = await readState(root)
  assert.equal(persisted.sessionId, 'session-a')

  api.push(textMessage('menu-8', '状态'))
  await waitFor(() => api.sent.some(item => item.text.includes('当前会话：') && item.text.includes('统计：')), 'status')
  api.push(textMessage('menu-9', '停止'))
  await waitFor(() => cancelled.length === 1, 'stop cancel')
  assert.equal(cancelled[0], 'session-a')
  await waitFor(() => api.sent.some(item => item.text.includes('已请求停止当前任务')), 'stop acknowledgement')

  api.push(textMessage('menu-10', '新会话'))
  await waitFor(() => api.sent.some(item => item.text.includes('已解除当前会话绑定')), 'new session acknowledgement')
  persisted = await readState(root)
  assert.equal(persisted.sessionId, null)
  assert.equal(persisted.sessionsByWorkspace['ws-1'], undefined)
})

test('workspace menu reads the default environment directory on DSH 0.4', async t => {
  const root = await tempRoot(t)
  const ws1Dir = path.join(root, 'WeChat Bot')
  const ws2Dir = path.join(root, 'Work')
  await mkdir(ws1Dir, { recursive: true })
  await mkdir(ws2Dir, { recursive: true })
  const ws1 = {
    id: 'ws-1', title: 'WeChat Bot', defaultEnvironmentId: 'env-1', sessionIds: ['session-a'],
    async attachSession(id) { if (!this.sessionIds.includes(id)) this.sessionIds.push(id) },
  }
  const ws2 = {
    id: 'ws-2', title: 'Work', defaultEnvironmentId: 'env-2', sessionIds: [],
    async attachSession(id) { if (!this.sessionIds.includes(id)) this.sessionIds.push(id) },
  }
  const directories = new Map([['env-1', ws1Dir], ['env-2', ws2Dir]])
  const registry = {
    async create(dir) {
      const found = [ws1, ws2].find(item => path.resolve(directories.get(item.defaultEnvironmentId)) === path.resolve(dir))
      if (!found) throw new Error('unknown workspace')
      return found
    },
    get(id) { return [ws1, ws2].find(item => item.id === id) },
    list() { return [ws1, ws2] },
    environments: { mainDirectory(id) { return directories.get(id) } },
  }
  const api = makeApi()
  const bridge = new WechatBridge({
    home: root,
    credentials,
    sessionController: inertSessionController(),
    workspaceRegistry: registry,
    logger: silentLogger,
    api,
  })
  await writeState(root, baseState({
    sessionId: 'session-a', workspace: ws1Dir, workspaceId: 'ws-1', sessionsByWorkspace: { 'ws-1': 'session-a' },
  }))
  await bridge.initialize()
  t.after(() => bridge.dispose())

  api.push(textMessage('menu-04-1', '切换工作区'))
  await waitFor(() => api.sent.some(item => item.text.includes('1. WeChat Bot（当前）') && item.text.includes('2. Work')), '0.4 workspace list')
  api.push(textMessage('menu-04-2', '2'))
  await waitFor(() => api.sent.some(item => item.text.includes('已切换到工作区「Work」')), '0.4 workspace switch')
  const persisted = await readState(root)
  assert.equal(persisted.workspaceId, 'ws-2')
  assert.equal(persisted.workspace, path.resolve(ws2Dir))
  assert.equal(persisted.sessionId, null)
})

test('new sessions apply the locally chosen permission preset', async t => {
  const root = await tempRoot(t)
  const workspace = path.join(root, 'WeChat Bot')
  await mkdir(workspace, { recursive: true })
  const calls = []
  const permissionPresets = {
    catalog: () => ({
      defaultPreset: 'danger-full-access',
      options: [
        { value: 'workspace-write', name: '工作区可写', description: '仅工作区可写' },
        { value: 'read-only', name: '只读' },
      ],
    }),
    setPreset(request) {
      calls.push(request)
      return { currentValue: request.preset }
    },
  }
  const created = []
  const sessionController = inertSessionController({
    async create(request) { created.push(request); return { sessionId: 'session-new' } },
    async wait() { return reply('已完成') },
  })
  const api = makeApi()
  const bridge = new WechatBridge({
    home: root,
    credentials,
    sessionController,
    workspaceRegistry: makeRegistry(),
    permissionPresets,
    logger: silentLogger,
    api,
  })
  await writeState(root, baseState({ workspace }))
  await bridge.initialize()
  t.after(() => bridge.dispose())
  assert.equal(bridge.status().permission.options.length, 2)
  assert.equal(bridge.status().permission.followingDefault, true)
  await assert.rejects(() => bridge.setPermissionPreset('bogus'), error => error.code === 'INVALID_PERMISSION_PRESET')
  const saved = await bridge.setPermissionPreset('workspace-write')
  assert.equal(saved.permission.value, 'workspace-write')
  api.push(textMessage('p-1', '工作区里改一下文件'))
  await waitFor(() => api.sent.some(item => item.text === '已完成'), 'reply after preset')
  assert.equal(created.length, 1)
  assert.deepEqual(calls, [{ sessionId: 'session-new', preset: 'workspace-write' }])
  const reset = await bridge.setPermissionPreset('')
  assert.equal(reset.permission.followingDefault, true)
  assert.equal(reset.permission.value, '')
})

test('a slow task sends a processing acknowledgement before the final reply', async t => {
  const root = await tempRoot(t)
  const workspace = path.join(root, 'WeChat Bot')
  await mkdir(workspace, { recursive: true })
  const sessionController = inertSessionController({
    async wait() {
      await wait(80)
      return reply('最终结果')
    },
  })
  const api = makeApi()
  const bridge = new WechatBridge({
    home: root,
    credentials,
    sessionController,
    workspaceRegistry: makeRegistry(),
    logger: silentLogger,
    api,
    progressDelayMs: 15,
  })
  await writeState(root, baseState({ sessionId: 'session-a', workspace }))
  await bridge.initialize()
  t.after(() => bridge.dispose())
  api.push(textMessage('slow-1', '做一件慢一点的事'))
  await waitFor(() => api.sent.length >= 2, 'ack and final reply')
  assert.equal(api.sent[0].text, '已收到，正在处理，请稍候…')
  assert.equal(api.sent[1].text, '最终结果')
})

// ---------------------------------------------------------------------------
// 0.5.0 media
// ---------------------------------------------------------------------------

const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('fake-png-payload'),
])
const VIDEO_BYTES = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypmp42'),
  Buffer.from('fake-video-payload'),
])

function mediaMessage(id, { text, images = [], files = [], videos = [] } = {}) {
  const itemList = []
  if (text) itemList.push({ type: 1, text_item: { text } })
  for (const image of images) {
    itemList.push({
      type: 2,
      image_item: { aeskey: image.key.toString('hex'), media: { encrypt_query_param: image.param } },
    })
  }
  for (const file of files) {
    itemList.push({
      type: 4,
      file_item: {
        file_name: file.name,
        len: String(file.bytes.length),
        aeskey: file.key.toString('hex'),
        media: { encrypt_query_param: file.param },
      },
    })
  }
  for (const video of videos) {
    itemList.push({
      type: 5,
      video_item: {
        media: {
          encrypt_query_param: video.param,
          aes_key: Buffer.from(video.key.toString('hex')).toString('base64'),
        },
        video_size: video.cipherSize ?? (video.bytes?.length ?? 0) + 16,
        ...(video.thumb ? {
          thumb_media: {
            encrypt_query_param: video.thumb.param,
            aes_key: Buffer.from(video.thumb.key.toString('hex')).toString('base64'),
          },
        } : {}),
      },
    })
  }
  return { message_id: id, message_type: 1, from_user_id: 'owner-1', context_token: 'ctx', item_list: itemList }
}

function cdnFetch(table) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push(String(url))
    const parsed = new URL(String(url))
    const param = parsed.searchParams.get('encrypted_query_param')
    const entry = table[param]
    if (!entry) return new Response('not found', { status: 404 })
    const ciphertext = encryptEcb(Buffer.from(entry.bytes), entry.key)
    return new Response(ciphertext, {
      status: 200,
      headers: { 'content-length': String(ciphertext.length) },
    })
  }
  return { fetchImpl, calls }
}

test('media helpers encrypt/decrypt, allow-list URLs, sanitize names and parse messages', () => {
  const key = randomBytes(16)
  const plain = Buffer.from('hello wechat media')
  const cipher = encryptEcb(plain, key)
  assert.equal(cipher.length, aesEcbPaddedSize(plain.length))
  assert.deepEqual(decryptEcb(cipher, key), plain)
  assert.equal(detectImageMediaType(PNG_BYTES), 'image/png')
  assert.equal(detectImageMediaType(Buffer.from('plain text')), null)
  assert.equal(detectVideoExtension(VIDEO_BYTES), '.mp4')
  assert.equal(detectVideoExtension(Buffer.concat([Buffer.from([0, 0, 0, 0x14]), Buffer.from('ftypqt  '), Buffer.alloc(8)])), '.mov')
  assert.equal(detectVideoExtension(Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from('webm'), Buffer.alloc(8)])), '.webm')
  assert.equal(detectVideoExtension(Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from('matroska'), Buffer.alloc(8)])), '.mkv')
  assert.equal(detectVideoExtension(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('AVI '), Buffer.alloc(8)])), '.avi')
  assert.equal(detectVideoExtension(Buffer.from('plain text not a video')), null)
  assert.equal(safeFileName('..\\..\\a:b?.txt'), 'a_b_.txt')
  assert.equal(safeFileName('...'), 'wechat-file')
  assert.throws(() => weixinDownloadUrl({ full_url: 'https://evil.example/c2c/download' }), /不受信任/)
  assert.ok(weixinDownloadUrl({ encrypt_query_param: 'abc' }).startsWith('https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=abc'))
  assert.throws(() => weixinUploadUrl('https://evil.example/c2c/upload'), /不受信任/)
  assert.ok(weixinUploadUrl('https://novac2c.cdn.weixin.qq.com/c2c/upload?x=1') instanceof URL)

  const parsed = parseWeixinMessage(mediaMessage('parse-1', {
    text: '  看附件  ',
    images: [{ param: 'p1', key }],
    files: [{ param: 'p2', key, name: '..\\报告.txt', bytes: Buffer.from('abc') }],
  }))
  assert.equal(parsed.text, '看附件')
  assert.equal(parsed.media.length, 2)
  assert.deepEqual(parsed.media.map(item => item.kind), ['image', 'file'])
  assert.equal(parsed.media[1].fileName, '报告.txt')
  assert.equal(parsed.media[1].size, 3)
  assert.equal(parsed.media[0].aeskey, key.toString('hex'))
  assert.equal(parsed.unsupportedCount, 0)
  const videoParsed = parseWeixinMessage({
    item_list: [{
      type: 5,
      video_item: {
        media: { encrypt_query_param: 'v1', aes_key: Buffer.from(key.toString('hex')).toString('base64') },
        video_size: 123,
      },
    }],
  })
  assert.equal(videoParsed.unsupportedCount, 0)
  assert.equal(videoParsed.media.length, 1)
  assert.equal(videoParsed.media[0].kind, 'video')
  assert.equal(videoParsed.media[0].size, 123)
  const unsupported = parseWeixinMessage({ item_list: [{ type: 99, some_item: {} }] })
  assert.equal(unsupported.unsupportedCount, 1)
  assert.equal(unsupported.media.length, 0)
})

test('downloadWeixinMedia rejects untrusted URLs and oversized payloads, and decrypts valid media', async () => {
  const key = randomBytes(16)
  const bytes = Buffer.from('hello media')
  await assert.rejects(
    () => downloadWeixinMedia({ aeskey: key.toString('hex'), media: { full_url: 'https://evil.example/c2c/download?x=1' } }, { maxBytes: 100 }),
    /不受信任/,
  )
  const cdn = cdnFetch({ p: { bytes, key } })
  await assert.rejects(
    () => downloadWeixinMedia({ aeskey: key.toString('hex'), media: { encrypt_query_param: 'p' } }, { fetchImpl: cdn.fetchImpl, maxBytes: 2 }),
    /大小限制/,
  )
  const downloaded = await downloadWeixinMedia(
    { aeskey: key.toString('hex'), media: { encrypt_query_param: 'p' } },
    { fetchImpl: cdn.fetchImpl, maxBytes: 100 },
  )
  assert.deepEqual(downloaded, bytes)
})

test('inbound image and file are downloaded, saved and attached as DSH receipts', async t => {
  const root = await tempRoot(t)
  const workspace = path.join(root, 'WeChat Bot')
  await mkdir(workspace, { recursive: true })
  const fileBytes = Buffer.from('季度报告内容\n')
  const imageKey = randomBytes(16)
  const fileKey = randomBytes(16)
  const cdn = cdnFetch({
    img1: { bytes: PNG_BYTES, key: imageKey },
    file1: { bytes: fileBytes, key: fileKey },
  })
  const uploads = { images: [], files: [] }
  const fileUploads = {
    async uploadImageStream(request) {
      let bytes = 0
      for await (const chunk of request.data) bytes += chunk.byteLength
      uploads.images.push({ sessionId: request.sessionId, mediaType: request.mediaType, name: request.name, bytes })
      return { receiptId: 'receipt-img-1', image: { mediaType: request.mediaType, bytes } }
    },
    async uploadStream(request) {
      const chunks = []
      for await (const chunk of request.data) chunks.push(Buffer.from(chunk))
      const bytes = Buffer.concat(chunks)
      uploads.files.push({ sessionId: request.sessionId, name: request.name, bytes: bytes.length, data: bytes.toString('utf8') })
      return { receiptId: 'receipt-file-1', file: { name: request.name, bytes: bytes.length } }
    },
  }
  const prompts = []
  const sessionController = inertSessionController({
    async create() { return { sessionId: 'session-media' } },
    async prompt(request) { prompts.push(request); return { accepted: true } },
    async wait() { return reply('已处理图片和文件') },
  })
  const api = makeApi([mediaMessage('media-1', {
    text: '帮我看一下这两个附件',
    images: [{ param: 'img1', key: imageKey }],
    files: [{ param: 'file1', key: fileKey, name: '季度报告.txt', bytes: fileBytes }],
  })])
  const bridge = new WechatBridge({
    home: root,
    credentials,
    sessionController,
    workspaceRegistry: makeRegistry(),
    fileUploads,
    attachments: {
      imageLimits: {
        maxImageBytes: 1024 * 1024,
        maxImagesPerMessage: 4,
        mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
      },
    },
    mediaFetch: cdn.fetchImpl,
    logger: silentLogger,
    api,
  })
  await writeState(root, baseState({ workspace }))
  await bridge.initialize()
  t.after(() => bridge.dispose())
  await waitFor(() => api.sent.some(item => item.text === '已处理图片和文件'), 'media reply')

  assert.equal(prompts.length, 1)
  const content = prompts[0].content
  assert.equal(content[0].type, 'text')
  assert.match(content[0].text, /帮我看一下这两个附件/)
  assert.match(content[0].text, /微信附件/)
  assert.match(content[0].text, /季度报告\.txt/)
  assert.deepEqual(content.slice(1).map(part => part.receiptId), ['receipt-img-1', 'receipt-file-1'])
  assert.ok(content.slice(1).every(part => part.type === 'file'))
  assert.deepEqual(uploads.images.map(item => ({
    sessionId: item.sessionId, mediaType: item.mediaType, bytes: item.bytes,
  })), [{ sessionId: 'session-media', mediaType: 'image/png', bytes: PNG_BYTES.length }])
  assert.ok(uploads.images[0].name.endsWith('.png'))
  assert.deepEqual(uploads.files.map(item => ({
    sessionId: item.sessionId, name: item.name, bytes: item.bytes, data: item.data,
  })), [{
    sessionId: 'session-media', name: '季度报告.txt', bytes: fileBytes.length, data: fileBytes.toString('utf8'),
  }])

  const inbox = path.join(workspace, 'wechat-inbox')
  const dateDir = (await readdir(inbox))[0]
  const saved = await readdir(path.join(inbox, dateDir))
  assert.equal(saved.length, 2)
  const savedImage = saved.find(name => name.endsWith('.png'))
  const savedText = saved.find(name => name.endsWith('.txt'))
  assert.ok(savedImage && savedText)
  assert.deepEqual(await readFile(path.join(inbox, dateDir, savedImage)), PNG_BYTES)
  assert.equal(await readFile(path.join(inbox, dateDir, savedText), 'utf8'), fileBytes.toString('utf8'))
})

test('inbound file falls back to a workspace path when DSH file uploads are unavailable', async t => {
  const root = await tempRoot(t)
  const workspace = path.join(root, 'WeChat Bot')
  await mkdir(workspace, { recursive: true })
  const bytes = Buffer.from('notes from wechat')
  const key = randomBytes(16)
  const cdn = cdnFetch({ f1: { bytes, key } })
  const prompts = []
  const sessionController = inertSessionController({
    async create() { return { sessionId: 'session-fallback-media' } },
    async prompt(request) { prompts.push(request); return { accepted: true } },
    async wait() { return reply('文件已保存，我会读取工作区里的副本。') },
  })
  const api = makeApi([mediaMessage('media-fb-1', {
    files: [{ param: 'f1', key, name: 'notes.txt', bytes }],
  })])
  const bridge = new WechatBridge({
    home: root, credentials, sessionController, workspaceRegistry: makeRegistry(),
    logger: silentLogger, api, mediaFetch: cdn.fetchImpl,
  })
  await writeState(root, baseState({ workspace }))
  await bridge.initialize()
  t.after(() => bridge.dispose())
  await waitFor(() => api.sent.some(item => item.text.includes('文件已保存')), 'fallback reply')
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].content.length, 1)
  assert.match(prompts[0].content[0].text, /notes\.txt/)
  assert.match(prompts[0].content[0].text, /wechat-inbox\//)
})

test('inbound video is downloaded, saved and attached as a DSH file receipt', async t => {
  const root = await tempRoot(t)
  const workspace = path.join(root, 'WeChat Bot')
  await mkdir(workspace, { recursive: true })
  const videoKey = randomBytes(16)
  const thumbKey = randomBytes(16)
  const cdn = cdnFetch({
    vid1: { bytes: VIDEO_BYTES, key: videoKey },
    thumb1: { bytes: PNG_BYTES, key: thumbKey },
  })
  const uploads = { files: [], images: [] }
  const fileUploads = {
    async uploadImageStream(request) {
      let bytes = 0
      for await (const chunk of request.data) bytes += chunk.byteLength
      uploads.images.push({ sessionId: request.sessionId, name: request.name, mediaType: request.mediaType, bytes })
      return { receiptId: 'receipt-video-thumb-1' }
    },
    async uploadStream(request) {
      let bytes = 0
      for await (const chunk of request.data) bytes += chunk.byteLength
      uploads.files.push({ sessionId: request.sessionId, name: request.name, bytes })
      return { receiptId: 'receipt-video-1' }
    },
  }
  const prompts = []
  const sessionController = inertSessionController({
    async create() { return { sessionId: 'session-video' } },
    async prompt(request) { prompts.push(request); return { accepted: true } },
    async wait() { return reply('视频已收到') },
  })
  const api = makeApi([mediaMessage('video-1', {
    videos: [{ param: 'vid1', key: videoKey, bytes: VIDEO_BYTES, thumb: { param: 'thumb1', key: thumbKey } }],
  })])
  const bridge = new WechatBridge({
    home: root,
    credentials,
    sessionController,
    workspaceRegistry: makeRegistry(),
    fileUploads,
    mediaFetch: cdn.fetchImpl,
    logger: silentLogger,
    api,
  })
  await writeState(root, baseState({ workspace }))
  await bridge.initialize()
  t.after(() => bridge.dispose())
  await waitFor(() => api.sent.some(item => item.text === '视频已收到'), 'video reply')

  assert.equal(prompts.length, 1)
  const content = prompts[0].content
  assert.equal(content[0].type, 'text')
  assert.match(content[0].text, /视频「wechat-video-\d+-\d+\.mp4」已保存到工作区：wechat-inbox\//)
  assert.deepEqual(content.slice(1).map(part => part.receiptId), ['receipt-video-1', 'receipt-video-thumb-1'])
  assert.equal(uploads.files.length, 1)
  assert.match(uploads.files[0].name, /^wechat-video-\d+-\d+\.mp4$/)
  assert.equal(uploads.files[0].bytes, VIDEO_BYTES.length)
  assert.equal(uploads.images.length, 1)
  assert.match(uploads.images[0].name, /^wechat-video-thumb-\d+-\d+\.png$/)
  assert.equal(uploads.images[0].mediaType, 'image/png')
  assert.equal(uploads.images[0].bytes, PNG_BYTES.length)

  const inbox = path.join(workspace, 'wechat-inbox')
  const dateDir = (await readdir(inbox))[0]
  const saved = (await readdir(path.join(inbox, dateDir))).filter(name => name.endsWith('.mp4'))
  assert.equal(saved.length, 1)
  assert.deepEqual(await readFile(path.join(inbox, dateDir, saved[0])), VIDEO_BYTES)
  const savedThumbs = (await readdir(path.join(inbox, dateDir))).filter(name => name.includes('wechat-video-thumb-') && name.endsWith('.png'))
  assert.equal(savedThumbs.length, 1)
  assert.deepEqual(await readFile(path.join(inbox, dateDir, savedThumbs[0])), PNG_BYTES)
})

test('outbound owner commands and the tool send workspace files/images and reject escapes', async t => {
  const root = await tempRoot(t)
  const workspace = path.join(root, 'WeChat Bot')
  await mkdir(path.join(workspace, 'out'), { recursive: true })
  await writeFile(path.join(workspace, 'out', 'report.txt'), '报告结果')
  await writeFile(path.join(workspace, 'out', 'pic.png'), PNG_BYTES)
  await writeFile(path.join(root, 'outside.txt'), 'secret')
  const api = makeApi()
  const bridge = new WechatBridge({
    home: root, credentials, sessionController: inertSessionController(),
    workspaceRegistry: makeRegistry(), logger: silentLogger, api,
  })
  await writeState(root, baseState({ sessionId: 'session-1', workspace }))
  await bridge.initialize()
  t.after(() => bridge.dispose())

  api.push(textMessage('out-1', '发送文件 out/report.txt'))
  await waitFor(() => api.sentMedia.length === 1, 'file sent')
  assert.equal(api.sentMedia[0].kind, 'file')
  assert.equal(api.sentMedia[0].fileName, 'report.txt')
  assert.equal(Buffer.from(api.sentMedia[0].bytes).toString('utf8'), '报告结果')
  assert.equal(api.sentMedia[0].toUserId, 'owner-1')
  await waitFor(() => api.sent.some(item => item.text === '已发送文件「report.txt」。'), 'file ack')

  api.push(textMessage('out-2', '发图 out/pic.png'))
  await waitFor(() => api.sentMedia.length === 2, 'image sent')
  assert.equal(api.sentMedia[1].kind, 'image')
  assert.equal(api.sentMedia[1].fileName, 'pic.png')
  assert.deepEqual(Buffer.from(api.sentMedia[1].bytes), PNG_BYTES)
  await waitFor(() => api.sent.some(item => item.text === '已发送图片「pic.png」。'), 'image ack')

  api.push(textMessage('out-3', '发送文件 ../outside.txt'))
  await waitFor(() => api.sent.some(item => item.text.includes('发送失败') && item.text.includes('只能发送当前工作区内的文件')), 'outside rejected')
  assert.equal(api.sentMedia.length, 2)

  api.push(textMessage('out-4', '发送图片 out/report.txt'))
  await waitFor(() => api.sent.some(item => item.text.includes('不是支持的图片格式')), 'forced image rejected')
  assert.equal(api.sentMedia.length, 2)

  const result = await bridge.sendWorkspaceMediaToOwner('session-1', 'out/pic.png', { caption: '图片做好了' })
  assert.deepEqual({
    kind: result.kind, fileName: result.fileName, bytes: result.bytes, relativePath: result.relativePath,
  }, { kind: 'image', fileName: 'pic.png', bytes: PNG_BYTES.length, relativePath: 'out/pic.png' })
  await waitFor(() => api.sentMedia.length === 3, 'tool media sent')
  assert.equal(api.sentMedia[2].kind, 'image')
  assert.ok(api.sent.some(item => item.text === '图片做好了'))
  await assert.rejects(() => bridge.sendWorkspaceMediaToOwner('other-session', 'out/pic.png'), /只能在当前绑定微信的会话中使用/)
  await assert.rejects(() => bridge.sendWorkspaceMediaToOwner('session-1', '../outside.txt'), /只能发送当前工作区内的文件/)

  await writeFile(path.join(workspace, 'out', 'clip.mp4'), VIDEO_BYTES)
  api.push(textMessage('out-5', '发视频 out/clip.mp4'))
  await waitFor(() => api.sentMedia.length === 4, 'video sent')
  assert.equal(api.sentMedia[3].kind, 'video')
  assert.equal(api.sentMedia[3].fileName, 'clip.mp4')
  assert.deepEqual(Buffer.from(api.sentMedia[3].bytes), VIDEO_BYTES)
  await waitFor(() => api.sent.some(item => item.text === '已发送视频「clip.mp4」。'), 'video ack')

  const videoResult = await bridge.sendWorkspaceMediaToOwner('session-1', 'out/clip.mp4')
  assert.equal(videoResult.kind, 'video')
  await waitFor(() => api.sentMedia.length === 5, 'tool video sent')
  assert.equal(api.sentMedia[4].kind, 'video')

  api.push(textMessage('out-6', '发送视频 out/report.txt'))
  await waitFor(() => api.sent.some(item => item.text.includes('不是支持的视频格式')), 'forced video rejected')
  assert.equal(api.sentMedia.length, 5)
})

test('iLink sendMedia performs getuploadurl, encrypted CDN upload and media sendmessage', async () => {
  const calls = []
  let uploadBody = null
  let uploadHeaders = null
  let aeskeyHex = null
  const fetchImpl = async (url, init = {}) => {
    const href = String(url)
    calls.push({ href, init })
    if (href.includes('/ilink/bot/getuploadurl')) {
      aeskeyHex = JSON.parse(init.body).aeskey
      return new Response(JSON.stringify({ upload_param: 'up-param' }), {
        status: 200, headers: { 'content-type': 'application/json' },
      })
    }
    if (href.includes('/ilink/bot/sendmessage')) {
      return new Response(JSON.stringify({ ret: 0 }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    throw new Error(`unexpected fetch ${href}`)
  }
  const uploadFetchImpl = async (url, init = {}) => {
    calls.push({ href: String(url), init })
    uploadBody = Buffer.from(init.body)
    uploadHeaders = init.headers
    return new Response(null, { status: 200, headers: { 'x-encrypted-param': 'download-param' } })
  }
  const client = createIlinkClient({ fetchImpl, uploadFetchImpl })
  const result = await client.sendMedia({
    baseUrl: 'https://ilinkai.weixin.qq.com/',
    token: 'token-1',
    toUserId: 'owner-1',
    kind: 'image',
    fileName: 'pic.png',
    bytes: PNG_BYTES,
    contextToken: 'ctx',
    runId: 'run-1',
  })
  assert.equal(result.kind, 'image')
  assert.equal(result.bytes, PNG_BYTES.length)
  assert.equal(calls.length, 3)
  const getUpload = JSON.parse(calls[0].init.body)
  assert.equal(getUpload.media_type, 1)
  assert.equal(getUpload.to_user_id, 'owner-1')
  assert.equal(getUpload.rawsize, PNG_BYTES.length)
  assert.equal(getUpload.filesize, aesEcbPaddedSize(PNG_BYTES.length))
  assert.equal(getUpload.no_need_thumb, true)
  assert.match(getUpload.rawfilemd5, /^[0-9a-f]{32}$/)
  assert.equal(getUpload.filekey.length, 32)
  assert.ok(calls[1].href.startsWith('https://novac2c.cdn.weixin.qq.com/c2c/upload?encrypted_query_param=up-param'))
  assert.equal(calls[1].init.method, 'POST')
  assert.equal(uploadHeaders['content-type'], 'application/octet-stream')
  assert.equal(uploadHeaders['content-length'], String(aesEcbPaddedSize(PNG_BYTES.length)))
  assert.deepEqual(decryptEcb(uploadBody, Buffer.from(aeskeyHex, 'hex')), PNG_BYTES)
  const sent = JSON.parse(calls[2].init.body).msg
  assert.equal(sent.to_user_id, 'owner-1')
  assert.equal(sent.item_list[0].type, 2)
  assert.equal(sent.item_list[0].image_item.media.encrypt_query_param, 'download-param')
  assert.equal(sent.item_list[0].image_item.mid_size, aesEcbPaddedSize(PNG_BYTES.length))
  assert.equal(sent.context_token, 'ctx')

  calls.length = 0
  const fileBytes = Buffer.from('hello')
  await client.sendMedia({
    baseUrl: 'https://ilinkai.weixin.qq.com/',
    token: 'token-1',
    toUserId: 'owner-1',
    kind: 'file',
    fileName: 'report.txt',
    bytes: fileBytes,
  })
  assert.equal(JSON.parse(calls[0].init.body).media_type, 3)
  const fileItem = JSON.parse(calls[2].init.body).msg.item_list[0]
  assert.equal(fileItem.type, 4)
  assert.equal(fileItem.file_item.file_name, 'report.txt')
  assert.equal(fileItem.file_item.len, '5')

  calls.length = 0
  await client.sendMedia({
    baseUrl: 'https://ilinkai.weixin.qq.com/',
    token: 'token-1',
    toUserId: 'owner-1',
    kind: 'video',
    fileName: 'clip.mp4',
    bytes: VIDEO_BYTES,
  })
  assert.equal(JSON.parse(calls[0].init.body).media_type, 2)
  const videoItem = JSON.parse(calls[2].init.body).msg.item_list[0]
  assert.equal(videoItem.type, 5)
  assert.equal(videoItem.video_item.video_size, aesEcbPaddedSize(VIDEO_BYTES.length))
  assert.equal(videoItem.video_item.video_md5, createHash('md5').update(VIDEO_BYTES).digest('hex'))
  assert.equal(videoItem.video_item.media.encrypt_query_param, 'download-param')
})

test('iLink sendMedia rejects an untrusted upload_full_url before uploading', async () => {
  let uploadCalled = false
  const fetchImpl = async (url) => {
    if (String(url).includes('/ilink/bot/getuploadurl')) {
      return new Response(JSON.stringify({ upload_full_url: 'https://evil.example/c2c/upload' }), {
        status: 200, headers: { 'content-type': 'application/json' },
      })
    }
    throw new Error('unexpected fetch')
  }
  const client = createIlinkClient({
    fetchImpl,
    uploadFetchImpl: async () => { uploadCalled = true; throw new Error('should not upload') },
  })
  await assert.rejects(
    () => client.sendMedia({
      baseUrl: 'https://ilinkai.weixin.qq.com/',
      token: 'token-1',
      toUserId: 'owner-1',
      kind: 'file',
      fileName: 'a.txt',
      bytes: Buffer.from('x'),
    }),
    error => error.code === 'media-upload-failed' && /不受信任/.test(error.cause?.message ?? ''),
  )
  assert.equal(uploadCalled, false)
})

test('WeChat shows typing indicator, quick acknowledgement, heartbeat and current tool phase', async t => {
  const root = await tempRoot(t)
  const workspace = path.join(root, 'WeChat Bot')
  await mkdir(workspace, { recursive: true })
  const sessionController = inertSessionController({
    async wait() {
      await wait(260)
      return reply('最终结果')
    },
  })
  const api = makeApi()
  const bridge = new WechatBridge({
    home: root,
    credentials,
    sessionController,
    workspaceRegistry: makeRegistry(),
    logger: silentLogger,
    api,
    progressDelayMs: 10,
    heartbeatScheduleMs: [25, 50, 100, 200],
    heartbeatRepeatMs: 200,
  })
  await writeState(root, baseState({ sessionId: 'session-a', workspace }))
  await bridge.initialize()
  t.after(() => bridge.dispose())
  api.push(textMessage('progress-1', '帮我做一件慢一点的事'))
  await waitFor(() => api.sent.some(item => item.text === '已收到，正在处理，请稍候…'), 'quick acknowledgement')
  assert.equal(api.sent[0].text, '已收到，正在处理，请稍候…')
  const toolResult = await bridge.handleToolExecution(
    { agent: { id: 'session-a' }, name: 'pwsh' },
    async () => { await wait(150); return { ok: true } },
  )
  assert.deepEqual(toolResult, { ok: true })
  await waitFor(() => api.sent.some(item => item.text.includes('仍在处理中') && item.text.includes('正在执行工具：pwsh')), 'heartbeat with tool phase')
  await waitFor(() => api.sent.some(item => item.text === '最终结果'), 'final reply')
  assert.ok(api.configCalls.length >= 1)
  assert.equal(api.configCalls[0].toUserId, 'owner-1')
  assert.equal(api.configCalls[0].contextToken, 'ctx')
  const activeTyping = api.typingCalls.filter(call => call.status === 1)
  const stoppedTyping = api.typingCalls.filter(call => call.status === 2)
  assert.ok(activeTyping.length >= 1, 'typing should start')
  assert.ok(stoppedTyping.length >= 1, 'typing should stop before the final reply')
  assert.ok(api.typingCalls.every(call => call.typingTicket === 'ticket-1' && call.toUserId === 'owner-1'))
  assert.equal(api.sent.at(-1).text, '最终结果')
})

test('progress heartbeats follow the milestone schedule and repeat interval', async t => {
  const root = await tempRoot(t)
  const workspace = path.join(root, 'WeChat Bot')
  await mkdir(workspace, { recursive: true })
  const sessionController = inertSessionController({
    async wait() {
      await wait(500)
      return reply('最终结果')
    },
  })
  const api = makeApi()
  const bridge = new WechatBridge({
    home: root,
    credentials,
    sessionController,
    workspaceRegistry: makeRegistry(),
    logger: silentLogger,
    api,
    progressDelayMs: 5,
    heartbeatScheduleMs: [20, 40, 80],
    heartbeatRepeatMs: 120,
  })
  await writeState(root, baseState({ sessionId: 'session-a', workspace }))
  await bridge.initialize()
  t.after(() => bridge.dispose())
  api.push(textMessage('schedule-hb-1', '里程碑心跳测试'))
  await waitFor(() => api.sent.some(item => item.text === '最终结果'), 'scheduled heartbeat final reply')
  const heartbeats = api.sent.filter(item => typeof item.text === 'string' && item.text.startsWith('仍在处理中'))
  // Due times are 20, 40, 80, 200, 320, 440, 560 ms. A 500 ms task normally
  // gets six heartbeats; under event-loop contention one due time can slip
  // past completion, so allow 5-7. A fixed 20 ms timer would have produced
  // about twenty-five, and a schedule without the repeat interval only three.
  assert.ok(heartbeats.length >= 5 && heartbeats.length <= 7, `expected 5-7 scheduled heartbeats, got ${heartbeats.length}`)
  assert.ok(api.sent[0].text.includes('已收到，正在处理'))
  assert.equal(api.sent.at(-1).text, '最终结果')
})

test('iLink getConfig and sendTyping use the expected typed protocol fields', async () => {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const href = String(url)
    calls.push({ href, body: JSON.parse(init.body), init })
    if (href.includes('/ilink/bot/getconfig')) {
      return new Response(JSON.stringify({ ret: 0, typing_ticket: 'ticket-9' }), {
        status: 200, headers: { 'content-type': 'application/json' },
      })
    }
    if (href.includes('/ilink/bot/sendtyping')) {
      return new Response(JSON.stringify({ ret: 0 }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    throw new Error(`unexpected fetch ${href}`)
  }
  const client = createIlinkClient({ fetchImpl })
  const config = await client.getConfig({
    baseUrl: 'https://ilinkai.weixin.qq.com/',
    token: 'token-1',
    toUserId: 'owner-1',
    contextToken: 'ctx',
  })
  assert.deepEqual(config, { typingTicket: 'ticket-9' })
  assert.equal(calls[0].href, 'https://ilinkai.weixin.qq.com/ilink/bot/getconfig')
  assert.equal(calls[0].body.ilink_user_id, 'owner-1')
  assert.equal(calls[0].body.context_token, 'ctx')
  await client.sendTyping({
    baseUrl: 'https://ilinkai.weixin.qq.com/',
    token: 'token-1',
    toUserId: 'owner-1',
    typingTicket: 'ticket-9',
    status: 1,
  })
  assert.equal(calls[1].href, 'https://ilinkai.weixin.qq.com/ilink/bot/sendtyping')
  assert.equal(calls[1].body.ilink_user_id, 'owner-1')
  assert.equal(calls[1].body.typing_ticket, 'ticket-9')
  assert.equal(calls[1].body.status, 1)
  await client.sendTyping({
    baseUrl: 'https://ilinkai.weixin.qq.com/',
    token: 'token-1',
    toUserId: 'owner-1',
    typingTicket: 'ticket-9',
    status: 2,
  })
  assert.equal(calls[2].body.status, 2)
})
