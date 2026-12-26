import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { WechatBridge } from '../lib/bridge.js'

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
