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
      return new Promise((_, reject) => {
        if (signal.aborted) reject(signal.reason)
        else signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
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
