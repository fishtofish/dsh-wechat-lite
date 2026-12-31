/**
 * DSH Host half of the local WeChat bridge.
 *
 * It registers one authenticated same-origin JSON route for its own Settings
 * page. WeChat polling and DSH Session work happen in WechatBridge; the route
 * never exposes the bot token or the raw QR token.
 */
import { homedir } from 'node:os'
import path from 'node:path'
import { BridgeError, WechatBridge } from './lib/bridge.js'
import { safeErrorMessage } from './lib/helpers.js'

export { BridgeError, WechatBridge }

export const name = 'dsh-wechat-lite'
export const inject = ['webServer', 'credentials', 'sessionController', 'workspaceRegistry']

const API_PREFIX = '/wechat-bridge/api'
const MAX_BODY_BYTES = 16 * 1024

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk)
    size += bytes.length
    if (size > MAX_BODY_BYTES) throw new BridgeError('BODY_TOO_LARGE', '请求体过大。', 413)
    chunks.push(bytes)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function sendJson(res, status, payload) {
  if (res.writableEnded) return
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(payload))
}

function errorPayload(error) {
  return {
    ok: false,
    error: {
      code: typeof error?.code === 'string' ? error.code : 'INTERNAL',
      message: safeErrorMessage(error, '请求失败。'),
    },
  }
}

export function apply(ctx) {
  const home = ctx.profileContext?.home ?? process.env.DSH_HOME ?? path.join(homedir(), '.dsh')
  const bridge = new WechatBridge({
    home,
    credentials: ctx.credentials,
    sessionController: ctx.sessionController,
    workspaceRegistry: ctx.workspaceRegistry,
    permissionPresets: ctx.get('permissionPresets'),
    userQuestions: ctx.get('userQuestions'),
    agents: ctx.get('agents'),
    fileUploads: ctx.get('fileUploads'),
    attachments: ctx.get('attachments'),
    logger: ctx.logger ?? console,
  })

  // Claim approval/question waterfall requests only for a Session that the
  // WeChat bridge is actively driving. Other Sessions still fall through to
  // the DSH desktop UI. `prepend` keeps this answerer ahead of the browser's
  // remote event consumer so phone-only operation does not wait for the GUI.
  ctx.on('approval/request', (request, next) => bridge.handleApprovalRequest(request, next), { prepend: true })
  ctx.on('user-questions/request', (request, next) => bridge.handleQuestionRequest(request, next), { prepend: true })
  ctx.on('tools/execute', (exec, next) => bridge.handleToolExecution(exec, next))

  const tools = ctx.get('tools')
  if (tools && typeof tools.register === 'function') {
    ctx.effect(() => tools.register({
      name: 'wechat_send_file',
      description: 'Send one existing file, image or video from the current DSH workspace to the paired WeChat chat. Use only after the user asked to receive the file/image/video over WeChat or explicitly agreed. Only works in the Session currently bound to the WeChat bridge. Relative paths resolve from the Session workspace; paths outside the workspace are rejected.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Regular file inside the current workspace: absolute path or path relative to the workspace.' },
          caption: { type: 'string', description: 'Optional short caption sent to WeChat before the media message.' },
        },
        required: ['path'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            sent: { type: 'boolean' },
            kind: { type: 'string', enum: ['image', 'video', 'file'] },
            name: { type: 'string' },
            bytes: { type: 'number' },
            relativePath: { type: 'string' },
          },
          required: ['sent', 'kind', 'name', 'bytes', 'relativePath'],
          additionalProperties: false,
        },
        render: (_args, value) => [{
          type: 'text',
          text: `已通过微信发送${value.kind === 'image' ? '图片' : value.kind === 'video' ? '视频' : '文件'}「${value.name}」（${value.bytes} 字节）。`,
        }],
      },
      host: 'independent',
      timeoutMs: 120_000,
      async execute(args, exec) {
        const input = args && typeof args === 'object' ? args : {}
        if (typeof input.path !== 'string' || !input.path.trim()) throw new Error('path 必须是非空字符串。')
        const caption = typeof input.caption === 'string' ? input.caption : ''
        const result = await bridge.sendWorkspaceMediaToOwner(exec?.agent?.id, input.path, { caption })
        return {
          sent: true,
          kind: result.kind,
          name: result.fileName,
          bytes: result.bytes,
          relativePath: result.relativePath,
        }
      },
    }), 'dsh-wechat-bridge: wechat_send_file media tool')
  }

  ctx.effect(
    () => {
      void bridge.initialize()
      return () => bridge.dispose()
    },
    'dsh-wechat-bridge: lifecycle',
  )

  ctx.effect(
    () => ctx.webServer.register({
      kind: 'prefix',
      path: API_PREFIX,
      auth: 'required',
      handler: async (req, res, ...hostPeer) => {
        try {
          // WebServer's required auth admits a valid peer first. Only an
          // identified non-owner is rejected here; older transports do not
          // pass the extra peer argument, so absence must stay compatible.
          const peer = hostPeer[0]
          if (peer?.principal && peer.principal.kind !== 'owner') {
            return sendJson(res, 403, errorPayload(new BridgeError('FORBIDDEN', '只有本机所有者可以管理微信桥。', 403)))
          }
          const url = new URL(req.url ?? '/', 'http://localhost')
          let pathname
          if (url.pathname.startsWith(API_PREFIX)) {
            pathname = url.pathname.slice(API_PREFIX.length) || '/'
          } else if (url.pathname.startsWith('/wechat-bridge/api/')) {
            pathname = url.pathname.slice('/wechat-bridge/api'.length) || '/'
          } else {
            // Be tolerant of a transport that hands us only the suffix.
            pathname = url.pathname.startsWith('/') ? url.pathname : `/${url.pathname}`
          }
          const method = req.method ?? 'GET'
          if (method === 'GET') {
            if (pathname === '/' || pathname === '/status') {
              await bridge.initialize()
              return sendJson(res, 200, { ok: true, state: bridge.status() })
            }
            return sendJson(res, 404, errorPayload(new BridgeError('NOT_FOUND', '接口不存在。', 404)))
          }
          if (method !== 'POST') {
            return sendJson(res, 405, errorPayload(new BridgeError('METHOD_NOT_ALLOWED', '不允许的请求方法。', 405)))
          }
          const raw = await readBody(req)
          let payload = {}
          if (raw.trim()) {
            try {
              payload = JSON.parse(raw)
            } catch {
              throw new BridgeError('BAD_JSON', '请求体不是合法 JSON。')
            }
          }
          if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
            throw new BridgeError('BAD_JSON', '请求体必须是 JSON 对象。')
          }
          await bridge.initialize()
          let state
          switch (pathname) {
            case '/bind/start':
              state = await bridge.startBind()
              break
            case '/bind/cancel':
              state = bridge.cancelBind()
              break
            case '/bind/verify':
              state = await bridge.submitVerifyCode(String(payload.code ?? ''))
              break
            case '/disconnect':
              state = await bridge.disconnect()
              break
            case '/reconnect':
              state = await bridge.reconnect()
              break
            case '/workspace':
              state = await bridge.setWorkspace(typeof payload.path === 'string' ? payload.path : '')
              break
            case '/permission':
              state = await bridge.setPermissionPreset(typeof payload.preset === 'string' ? payload.preset : '')
              break
            case '/session/new':
              state = await bridge.resetSession()
              break
            default:
              throw new BridgeError('NOT_FOUND', '接口不存在。', 404)
          }
          return sendJson(res, 200, { ok: true, state })
        } catch (error) {
          const status = Number.isInteger(error?.status) ? error.status : 500
          if (status >= 500) {
            ctx.logger?.error?.('[dsh-wechat-bridge] request failed:', safeErrorMessage(error))
          }
          return sendJson(res, status, errorPayload(error))
        }
      },
    }),
    'dsh-wechat-bridge: settings API',
  )
}
