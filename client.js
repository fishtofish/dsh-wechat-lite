/* DSH Client half: one Settings section rendered through the host settings slot. */
window.__ModuleLoader__.load({
  id: 'dsh-wechat-lite',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useId, useRef, useState } = React

    const zh = {
      nav: '微信桥',
      title: '微信桥',
      subtitle: '在微信里给机器人发文字、图片、视频或文件，让这台电脑上的 DSH 帮你做事。',
      badgeTextOnly: '文字 · 图片 · 视频 · 文件 · 单人',
      loading: '正在读取状态…',
      retry: '重试',
      requestFailed: '请求失败',
      statusSyncFailed: '状态同步失败：',
      landingTitle: '把个人微信接入这台电脑上的 DSH',
      landingDesc: '点击生成二维码，用手机微信扫码确认。绑定后，直接给机器人发文字、图片、视频或文件即可使用 DSH 的会话和本机工具。',
      landing1: '不在同一局域网也能用：由家里的电脑主动连接微信服务。',
      landing2: '只有扫码绑定的微信账号可以驱动这台 DSH。',
      landing3: '同一个微信对话始终续接同一个 DSH 会话，最终文字回复原路返回。',
      actionGenerate: '生成绑定二维码',
      actionGenerating: '正在生成二维码…',
      actionCancel: '取消',
      actionRegenerate: '重新生成二维码',
      qrAlt: '微信绑定二维码',
      bindTitle: '扫码绑定微信',
      bindingInProgress: '绑定中',
      bindStatusStarting: '正在向微信申请二维码…',
      bindHintWaiting: '请用手机微信扫一扫，并在手机上确认。',
      bindStatusScanned: '已扫码，请在手机上确认绑定。',
      bindStatusVerifying: '正在验证配对码…',
      bindStatusNeedsCode: '微信要求输入配对码',
      bindNeedsCodeHint: '请输入手机微信上显示的 4–8 位数字配对码。',
      verifyLabel: '配对码',
      verifyPlaceholder: '例如 123456',
      verifySubmit: '提交配对码',
      bindConnecting: '已确认，正在连接微信服务…',
      bindExpired: '二维码已过期',
      bindExpiredHint: '请重新生成二维码后再扫码。',
      bindFailed: '扫码绑定没有完成',
      validUntil: '二维码有效期至 {time}',
      boundStatus: '已绑定',
      statusConnected: '已连接',
      statusConnecting: '正在连接',
      statusReconnecting: '正在重连',
      statusNeedsRebind: '凭据已失效',
      statusError: '连接异常',
      statusDisconnected: '未连接',
      statusBusy: '正在处理微信消息…',
      needsRebindHint: '微信登录凭据已失效。请重新扫码绑定；若旧机器人已从手机微信移除，可先移除本机绑定。',
      actionRescan: '重新扫码绑定',
      actionReconnect: '重试连接',
      labelBot: '机器人账号',
      labelOwner: '绑定微信',
      labelConnectedAt: '已连接时间',
      labelLastSync: '最近同步',
      workspaceTitle: '工作区',
      workspaceHint: '微信里的任务会在这个目录中读写文件。修改后会清除当前会话映射，下一条消息会创建新会话；旧会话仍保留在 DSH 中。',
      workspacePlaceholder: '绝对路径',
      workspaceDefaultNote: '当前使用默认目录',
      workspaceCustomNote: '当前使用自定义目录',
      actionSave: '保存工作区',
      actionReset: '恢复默认',
      sessionTitle: '当前 DSH 会话',
      sessionNone: '尚未创建。发送第一条微信消息后会自动创建并绑定。',
      sessionHint: '微信消息会续接这个会话；在右侧 DSH 中也能看到同一条对话。',
      actionNewSession: '开启新会话',
      permissionTitle: '新会话默认权限',
      permissionHint: '只影响之后通过微信新建的 DSH 会话，不改当前会话。建议选择「工作区可写」或「只读」；聊天里不提供改权限的命令。',
      permissionDefaultOption: '跟随 DSH 默认',
      permissionSave: '保存权限预设',
      statsTitle: '运行统计',
      statReceived: '已收消息',
      statReplied: '已回复',
      statFailed: '失败',
      statPending: '排队中',
      statLastMessage: '最近收到',
      statLastReply: '最近回复',
      lastErrorTitle: '最近一次消息处理错误',
      connectionErrorTitle: '连接提示',
      dangerTitle: '解除绑定',
      actionRemove: '移除本机绑定',
      confirmTitle: '确认移除本机绑定？',
      confirmHint: '会停止连接并删除本机保存的凭据，下次需要重新扫码。不会自动删除手机微信里的机器人。',
      actionConfirmRemove: '确认移除',
      actionKeep: '保留',
      footerNote: '微信侧使用腾讯官方 iLink Bot / ClawBot 通道；文字由你本机上的 DSH 处理。',
      busySaving: '正在保存…',
      saved: '已保存。',
    }

    const en = {
      nav: 'WeChat bridge',
      title: 'WeChat bridge',
      subtitle: 'Send text, images, videos or files from WeChat to your personal bot and let DSH on this computer do the work.',
      badgeTextOnly: 'Text · images · videos · files · one owner',
      loading: 'Loading status…',
      retry: 'Retry',
      requestFailed: 'Request failed',
      statusSyncFailed: 'Status refresh failed: ',
      landingTitle: 'Connect personal WeChat to DSH on this computer',
      landingDesc: 'Generate a QR code and confirm with WeChat on your phone. After binding, send text, images, videos or files to the bot to use DSH Sessions and tools on this computer.',
      landing1: 'No shared LAN required: the computer at home connects outbound to WeChat.',
      landing2: 'Only the WeChat account that scanned the code can drive this DSH.',
      landing3: 'One WeChat direct chat continues one DSH Session and receives its final text reply.',
      actionGenerate: 'Generate binding QR code',
      actionGenerating: 'Generating QR code…',
      actionCancel: 'Cancel',
      actionRegenerate: 'Generate a new QR code',
      qrAlt: 'WeChat binding QR code',
      bindTitle: 'Bind with WeChat',
      bindingInProgress: 'Binding',
      bindStatusStarting: 'Requesting a QR code from WeChat…',
      bindHintWaiting: 'Scan with WeChat on your phone, then confirm there.',
      bindStatusScanned: 'Scanned. Confirm the binding on your phone.',
      bindStatusVerifying: 'Verifying pairing code…',
      bindStatusNeedsCode: 'WeChat asks for a pairing code',
      bindNeedsCodeHint: 'Enter the 4–8 digit pairing code shown in WeChat on your phone.',
      verifyLabel: 'Pairing code',
      verifyPlaceholder: 'e.g. 123456',
      verifySubmit: 'Submit pairing code',
      bindConnecting: 'Confirmed. Connecting to WeChat…',
      bindExpired: 'QR code expired',
      bindExpiredHint: 'Generate a new QR code and scan it again.',
      bindFailed: 'Binding did not finish',
      validUntil: 'QR code valid until {time}',
      boundStatus: 'Bound',
      statusConnected: 'Connected',
      statusConnecting: 'Connecting',
      statusReconnecting: 'Reconnecting',
      statusNeedsRebind: 'Credential expired',
      statusError: 'Connection error',
      statusDisconnected: 'Disconnected',
      statusBusy: 'Processing a WeChat message…',
      needsRebindHint: 'The WeChat credential expired. Scan again to bind. If the old bot was removed from WeChat, remove this local binding first.',
      actionRescan: 'Scan again',
      actionReconnect: 'Reconnect',
      labelBot: 'Bot account',
      labelOwner: 'Bound WeChat',
      labelConnectedAt: 'Connected since',
      labelLastSync: 'Last sync',
      workspaceTitle: 'Workspace',
      workspaceHint: 'WeChat tasks read and write files in this directory. Changing it clears the current Session mapping; the next message starts a new Session. Old Sessions stay in DSH.',
      workspacePlaceholder: 'Absolute path',
      workspaceDefaultNote: 'Using the default directory',
      workspaceCustomNote: 'Using a custom directory',
      actionSave: 'Save workspace',
      actionReset: 'Use default',
      sessionTitle: 'Current DSH Session',
      sessionNone: 'Not created yet. The first WeChat message creates and binds one automatically.',
      sessionHint: 'WeChat continues this Session, and you can also see the same conversation in DSH.',
      actionNewSession: 'Start a new Session',
      permissionTitle: 'Default permission for new Sessions',
      permissionHint: 'Applies only to new DSH Sessions created from WeChat, never changes the current Session. Workspace-write or read-only is recommended; changing permissions from chat is intentionally not supported.',
      permissionDefaultOption: 'Follow DSH default',
      permissionSave: 'Save permission preset',
      statsTitle: 'Activity',
      statReceived: 'Received',
      statReplied: 'Replied',
      statFailed: 'Failed',
      statPending: 'Queued',
      statLastMessage: 'Last received',
      statLastReply: 'Last reply',
      lastErrorTitle: 'Last message-processing error',
      connectionErrorTitle: 'Connection note',
      dangerTitle: 'Unbind',
      actionRemove: 'Remove local binding',
      confirmTitle: 'Remove the local binding?',
      confirmHint: 'This stops the connection and deletes the credential stored on this computer. You will need to scan again. It does not remove the bot from WeChat on your phone.',
      actionConfirmRemove: 'Remove binding',
      actionKeep: 'Keep binding',
      footerNote: 'The WeChat side uses Tencent\'s official iLink Bot / ClawBot channel. DSH on this computer handles the text.',
      busySaving: 'Saving…',
      saved: 'Saved.',
    }

    function formatText(template, values) {
      return template.replace(/\{(\w+)\}/g, (_, key) => values[key] ?? '')
    }

    function apiDirectory() {
      let base = document.baseURI
      try {
        const url = new URL(base)
        if (!url.pathname.endsWith('/')) url.pathname = url.pathname.replace(/[^/]*$/, '')
        url.search = ''
        url.hash = ''
        base = url.href
      } catch {}
      return new URL('wechat-bridge/api/', base)
    }

    const API = apiDirectory()

    async function request(path, { method = 'GET', body, signal } = {}) {
      let response
      try {
        response = await fetch(new URL(path.replace(/^\//, ''), API).href, {
          method,
          ...(body === undefined ? {} : {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }),
          ...(signal ? { signal } : {}),
        })
      } catch (error) {
        if (error?.name === 'AbortError') throw error
        throw new Error(error instanceof Error ? error.message : String(error))
      }
      let payload = null
      try {
        payload = await response.json()
      } catch {}
      if (!response.ok || !payload?.ok) {
        const error = new Error(payload?.error?.message || `HTTP ${response.status}`)
        error.code = payload?.error?.code
        throw error
      }
      return payload.state
    }

    function useActiveLanguage(locale) {
      const fallback = (navigator?.language || 'zh').toLowerCase().startsWith('zh') ? 'zh' : 'en'
      const snapshot = () => {
        try {
          const active = locale?.getSnapshot?.()?.active
          if (typeof active === 'string' && active) return active.toLowerCase().startsWith('zh') ? 'zh' : 'en'
        } catch {}
        return fallback
      }
      const [language, setLanguage] = useState(snapshot)
      useEffect(() => {
        if (typeof locale?.subscribe !== 'function') return undefined
        setLanguage(snapshot())
        const unsubscribe = locale.subscribe(() => setLanguage(snapshot()))
        return typeof unsubscribe === 'function' ? unsubscribe : undefined
      }, [locale])
      return language
    }

    function useBridgeStatus() {
      const [data, setData] = useState(null)
      const [error, setError] = useState(null)
      const [tick, setTick] = useState(0)
      useEffect(() => {
        let alive = true
        let timer = null
        let controller = null
        const poll = async () => {
          controller?.abort()
          controller = new AbortController()
          try {
            const next = await request('status', { signal: controller.signal })
            if (!alive) return
            setData(next)
            setError(null)
          } catch (requestError) {
            if (!alive || requestError?.name === 'AbortError') return
            setError(requestError?.message || 'unknown error')
          } finally {
            if (alive) timer = setTimeout(poll, 1300)
          }
        }
        void poll()
        return () => {
          alive = false
          if (timer) clearTimeout(timer)
          controller?.abort()
        }
      }, [tick])
      return { data, error, setData, setError, refresh: () => setTick(value => value + 1) }
    }

    function clockOf(value, language) {
      if (value === null || value === undefined) return '—'
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return '—'
      try {
        return date.toLocaleString(language === 'zh' ? 'zh-CN' : 'en-US', {
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
        })
      } catch {
        return date.toLocaleString()
      }
    }

    function timeOnly(value, language) {
      if (!value) return ''
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return ''
      try {
        return date.toLocaleTimeString(language === 'zh' ? 'zh-CN' : 'en-US', {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        })
      } catch {
        return ''
      }
    }

    function HeaderMark() {
      return h('svg', { viewBox: '0 0 36 36', width: 26, height: 26, 'aria-hidden': true, focusable: 'false' },
        h('path', {
          d: 'M4.8 11.2C4.8 7.94 7.44 5.3 10.7 5.3h8.4c3.26 0 5.9 2.64 5.9 5.9v3.8c0 3.26-2.64 5.9-5.9 5.9h-4.5l-4.7 3.52c-.66.5-1.6.03-1.6-.8v-3.3c-2.11-.78-3.5-2.86-3.5-5.32v-3.8Z',
          fill: 'currentColor',
        }),
        h('path', {
          d: 'M14.4 18.3h9.9c3.03 0 5.5 2.47 5.5 5.5v2.4c0 1.94-.98 3.64-2.48 4.63v2.47c0 .82-.93 1.28-1.58.8l-3.42-2.5h-7.92c-3.03 0-5.5-2.47-5.5-5.5v-2.3c0-3.03 2.47-5.5 5.5-5.5Z',
          fill: 'currentColor',
          opacity: '.55',
        }),
      )
    }

    function Pill({ tone = 'idle', children }) {
      return h('span', { className: `dshwb-pill is-${tone}` },
        h('span', { className: 'dshwb-dot', 'aria-hidden': true }),
        children,
      )
    }

    function Note({ tone = 'normal', children }) {
      return h('div', {
        className: `dshwb-note${tone === 'error' ? ' is-error' : tone === 'warn' ? ' is-warn' : ''}`,
        role: tone === 'error' ? 'alert' : undefined,
      }, children)
    }

    function Field({ label, children }) {
      return h('div', { className: 'dshwb-field' },
        h('div', { className: 'dshwb-field-label' }, label),
        h('div', { className: 'dshwb-field-value' }, children),
      )
    }

    function BindView({ data, d, language, busy, run, code, setCode, handleVerify }) {
      const binding = data.binding
      const phase = binding.phase
      const failed = phase === 'expired' || phase === 'error'
      const showQr = Boolean(binding.qrDataUrl) && !['expired', 'error', 'connecting'].includes(phase)
      let statusText = ''
      if (phase === 'starting') statusText = d.bindStatusStarting
      else if (phase === 'waiting') statusText = d.bindHintWaiting
      else if (phase === 'scanned') statusText = d.bindStatusScanned
      else if (phase === 'verifying') statusText = d.bindStatusVerifying
      else if (phase === 'needs_verification') statusText = d.bindStatusNeedsCode
      else if (phase === 'connecting') statusText = d.bindConnecting
      else statusText = phase === 'expired' ? d.bindExpired : d.bindFailed
      const validTime = phase === 'waiting' || phase === 'scanned' || phase === 'needs_verification' || phase === 'verifying'
        ? timeOnly(binding.expiresAt, language)
        : ''
      return h('div', { className: 'dshwb-card dshwb-bind-card' },
        h('div', { className: 'dshwb-card-head' },
          h('h3', { className: 'dshwb-card-title' }, d.bindTitle),
          h(Pill, { tone: failed ? 'bad' : 'warn' }, phase === 'expired' ? d.bindExpired : phase === 'error' ? d.bindFailed : d.bindingInProgress),
        ),
        h('div', { className: 'dshwb-bind-body' },
          showQr && h('div', { className: 'dshwb-qr-box' },
            h('img', { className: 'dshwb-qr', src: binding.qrDataUrl, alt: d.qrAlt, width: 224, height: 224 }),
          ),
          h('div', { className: 'dshwb-bind-copy' },
            h('div', { className: 'dshwb-status-line', 'aria-live': 'polite' }, statusText),
            validTime && h('div', { className: 'dshwb-muted' }, formatText(d.validUntil, { time: validTime })),
            phase === 'needs_verification' && h('form', {
              className: 'dshwb-verify-form',
              onSubmit: handleVerify,
            },
              h('p', { className: 'dshwb-body-copy' }, d.bindNeedsCodeHint),
              h('div', { className: 'dshwb-inline-field' },
                h('label', { className: 'dshwb-sr-only', htmlFor: 'dshwb-verify-code' }, d.verifyLabel),
                h('input', {
                  id: 'dshwb-verify-code',
                  className: 'dshwb-input dshwb-code-input',
                  value: code,
                  onChange: event => setCode(String(event.target.value || '').replace(/\D/g, '').slice(0, 8)),
                  placeholder: d.verifyPlaceholder,
                  inputMode: 'numeric',
                  autoComplete: 'one-time-code',
                  disabled: Boolean(busy),
                  'aria-label': d.verifyLabel,
                }),
                h('button', {
                  type: 'submit',
                  className: 'dshwb-btn dshwb-btn-primary',
                  disabled: Boolean(busy) || !code,
                }, d.verifySubmit),
              ),
            ),
            failed && h(Note, { tone: 'error' }, binding.error || (phase === 'expired' ? d.bindExpiredHint : d.bindFailed)),
            phase === 'expired' && h('p', { className: 'dshwb-body-copy' }, d.bindExpiredHint),
            failed && h('button', {
              type: 'button',
              className: 'dshwb-btn dshwb-btn-primary',
              disabled: Boolean(busy),
              onClick: () => run('bind', () => request('bind/start', { method: 'POST' })),
            }, d.actionRegenerate),
          ),
        ),
        h('div', { className: 'dshwb-actions-row' },
          h('button', {
            type: 'button',
            className: 'dshwb-btn dshwb-btn-ghost',
            disabled: Boolean(busy),
            onClick: () => run('cancel', () => request('bind/cancel', { method: 'POST' })),
          }, d.actionCancel),
          busy === 'bind' && h('span', { className: 'dshwb-muted' }, d.actionGenerating),
        ),
      )
    }

    function LandingView({ d, busy, run }) {
      return h('div', { className: 'dshwb-card dshwb-landing' },
        h('div', { className: 'dshwb-landing-mark', 'aria-hidden': true }, h(HeaderMark)),
        h('h3', { className: 'dshwb-landing-title' }, d.landingTitle),
        h('p', { className: 'dshwb-body-copy dshwb-landing-desc' }, d.landingDesc),
        h('ul', { className: 'dshwb-bullets' },
          h('li', null, d.landing1),
          h('li', null, d.landing2),
          h('li', null, d.landing3),
        ),
        h('button', {
          type: 'button',
          className: 'dshwb-btn dshwb-btn-primary dshwb-btn-large',
          disabled: Boolean(busy),
          onClick: () => run('bind', () => request('bind/start', { method: 'POST' })),
        }, busy === 'bind' ? d.actionGenerating : d.actionGenerate),
      )
    }

    function BoundView({ data, d, language, busy, run, confirmRemove, setConfirmRemove, workspaceRef, permissionChoice, setPermissionChoice }) {
      const disabled = Boolean(busy) || Boolean(data.busy)
      const connection = data.connection
      const connected = connection.state === 'connected'
      const needsRebind = connection.state === 'needs_rebind'
      const reconnectable = connection.state === 'error' || connection.state === 'disconnected'
      const tone = connected ? 'ok' : needsRebind || connection.state === 'error' ? 'bad' : 'warn'
      const statusText = {
        connected: d.statusConnected,
        connecting: d.statusConnecting,
        reconnecting: d.statusReconnecting,
        needs_rebind: d.statusNeedsRebind,
        error: d.statusError,
        disconnected: d.statusDisconnected,
      }[connection.state] || d.statusDisconnected
      const connectionError = connection.lastError || (needsRebind ? d.needsRebindHint : '')
      const stat = data.stats || {}
      const labelId = 'dshwb-workspace-input'
      return h(React.Fragment, null,
        h('div', { className: 'dshwb-card' },
          h('div', { className: 'dshwb-card-head' },
            h('div', null,
              h('h3', { className: 'dshwb-card-title' }, d.title),
              h('p', { className: 'dshwb-card-sub' }, d.subtitle),
            ),
            h(Pill, { tone }, connection.state === 'connected' ? d.statusConnected : statusText),
          ),
          h('div', { className: 'dshwb-grid dshwb-summary-grid' },
            h(Field, { label: d.labelBot }, data.bot?.account || '—'),
            h(Field, { label: d.labelOwner }, data.bot?.owner || '—'),
            h(Field, { label: d.labelConnectedAt }, clockOf(connection.connectedAt ?? data.bot?.boundAt, language)),
            h(Field, { label: d.labelLastSync }, clockOf(connection.lastPollAt, language)),
          ),
          data.busy && h('div', { className: 'dshwb-busy-line', role: 'status' }, d.statusBusy),
          connectionError && h(Note, { tone: needsRebind || connection.state === 'error' ? 'error' : 'warn' },
            h('div', { className: 'dshwb-note-title' }, d.connectionErrorTitle),
            h('div', null, connectionError),
          ),
          h('div', { className: 'dshwb-actions-row' },
            needsRebind && h('button', {
              type: 'button',
              className: 'dshwb-btn dshwb-btn-primary',
              disabled: Boolean(busy),
              onClick: () => run('bind', () => request('bind/start', { method: 'POST' })),
            }, d.actionRescan),
            reconnectable && h('button', {
              type: 'button',
              className: 'dshwb-btn dshwb-btn-primary',
              disabled: Boolean(busy),
              onClick: () => run('reconnect', () => request('reconnect', { method: 'POST' })),
            }, d.actionReconnect),
          ),
        ),

        h('div', { className: 'dshwb-card' },
          h('div', { className: 'dshwb-section-head' },
            h('h3', { className: 'dshwb-card-title' }, d.workspaceTitle),
            h('span', { className: 'dshwb-muted' }, data.customWorkspace ? d.workspaceCustomNote : d.workspaceDefaultNote),
          ),
          h('p', { className: 'dshwb-body-copy' }, d.workspaceHint),
          h('form', {
            className: 'dshwb-workspace-form',
            onSubmit: event => {
              event.preventDefault()
              const value = workspaceRef.current?.value ?? ''
              run('workspace', () => request('workspace', { method: 'POST', body: { path: value } }))
            },
          },
            h('label', { className: 'dshwb-sr-only', htmlFor: labelId }, d.workspaceTitle),
            h('input', {
              id: labelId,
              key: data.workspace,
              ref: workspaceRef,
              className: 'dshwb-input dshwb-workspace-input',
              defaultValue: data.workspace,
              placeholder: d.workspacePlaceholder,
              spellCheck: false,
              autoComplete: 'off',
              disabled,
            }),
            h('div', { className: 'dshwb-action-cluster' },
              h('button', { type: 'submit', className: 'dshwb-btn dshwb-btn-primary', disabled }, d.actionSave),
              h('button', {
                type: 'button',
                className: 'dshwb-btn',
                disabled: disabled || !data.customWorkspace,
                onClick: () => run('workspace', () => request('workspace', { method: 'POST', body: { path: '' } })),
              }, d.actionReset),
            ),
          ),
        ),

        h('div', { className: 'dshwb-card' },
          h('div', { className: 'dshwb-section-head' },
            h('h3', { className: 'dshwb-card-title' }, d.sessionTitle),
            h('button', {
              type: 'button',
              className: 'dshwb-btn',
              disabled: disabled || !data.sessionId,
              onClick: () => run('new-session', () => request('session/new', { method: 'POST' })),
            }, d.actionNewSession),
          ),
          data.sessionId
            ? h('code', { className: 'dshwb-session-id' }, data.sessionId)
            : h('p', { className: 'dshwb-body-copy' }, d.sessionNone),
          h('p', { className: 'dshwb-muted dshwb-session-hint' }, d.sessionHint),
        ),

        h('div', { className: 'dshwb-card' },
          h('div', { className: 'dshwb-section-head' },
            h('h3', { className: 'dshwb-card-title' }, d.permissionTitle),
          ),
          h('p', { className: 'dshwb-body-copy' }, d.permissionHint),
          h('div', { className: 'dshwb-action-cluster', style: { marginTop: '10px' } },
            (() => {
              const permission = data.permission || { options: [], value: '' }
              const options = Array.isArray(permission.options) ? permission.options : []
              const known = options.some(option => option.value === permissionChoice)
              return h('select', {
                className: 'dshwb-input',
                style: { flex: '1 1 240px', maxWidth: '340px' },
                'aria-label': d.permissionTitle,
                value: permissionChoice,
                disabled,
                onChange: event => setPermissionChoice(event.target.value),
              },
                h('option', { value: '' }, d.permissionDefaultOption),
                ...options.map(option => h('option', { key: option.value, value: option.value },
                  option.description ? `${option.name || option.value} — ${option.description}` : (option.name || option.value))),
                permissionChoice && !known
                  ? h('option', { value: permissionChoice }, permissionChoice)
                  : null,
              )
            })(),
            h('button', {
              type: 'button',
              className: 'dshwb-btn dshwb-btn-primary',
              disabled: disabled || permissionChoice === (data.permission?.value ?? ''),
              onClick: () => run('permission', () => request('permission', { method: 'POST', body: { preset: permissionChoice } })),
            }, d.permissionSave),
          ),
        ),

        data.lastError && data.lastError !== connectionError && h(Note, { tone: 'error' },
          h('div', { className: 'dshwb-note-title' }, d.lastErrorTitle),
          h('div', null, data.lastError),
        ),

        h('div', { className: 'dshwb-card' },
          h('div', { className: 'dshwb-section-head' },
            h('h3', { className: 'dshwb-card-title' }, d.statsTitle),
          ),
          h('div', { className: 'dshwb-stat-grid' },
            h('div', { className: 'dshwb-stat' }, h('div', { className: 'dshwb-stat-value' }, String(stat.received ?? 0)), h('div', { className: 'dshwb-field-label' }, d.statReceived)),
            h('div', { className: 'dshwb-stat' }, h('div', { className: 'dshwb-stat-value' }, String(stat.replied ?? 0)), h('div', { className: 'dshwb-field-label' }, d.statReplied)),
            h('div', { className: 'dshwb-stat' }, h('div', { className: 'dshwb-stat-value' }, String(stat.failed ?? 0)), h('div', { className: 'dshwb-field-label' }, d.statFailed)),
            h('div', { className: 'dshwb-stat' }, h('div', { className: 'dshwb-stat-value' }, String(data.pendingCount ?? 0)), h('div', { className: 'dshwb-field-label' }, d.statPending)),
          ),
          h('div', { className: 'dshwb-time-row' },
            h('span', null, `${d.statLastMessage}: ${clockOf(stat.lastMessageAt, language)}`),
            h('span', null, `${d.statLastReply}: ${clockOf(stat.lastReplyAt, language)}`),
          ),
        ),

        h('div', { className: 'dshwb-card dshwb-danger-card' },
          h('h3', { className: 'dshwb-card-title' }, d.dangerTitle),
          !confirmRemove
            ? h('button', {
                type: 'button',
                className: 'dshwb-btn dshwb-btn-danger',
                disabled,
                onClick: () => setConfirmRemove(true),
              }, d.actionRemove)
            : h('div', { className: 'dshwb-confirm' },
                h('div', { className: 'dshwb-confirm-title' }, d.confirmTitle),
                h('p', { className: 'dshwb-body-copy' }, d.confirmHint),
                h('div', { className: 'dshwb-actions-row' },
                  h('button', {
                    type: 'button',
                    className: 'dshwb-btn dshwb-btn-danger',
                    disabled,
                    onClick: () => {
                      setConfirmRemove(false)
                      run('disconnect', () => request('disconnect', { method: 'POST' }))
                    },
                  }, d.actionConfirmRemove),
                  h('button', {
                    type: 'button',
                    className: 'dshwb-btn',
                    disabled,
                    onClick: () => setConfirmRemove(false),
                  }, d.actionKeep),
                ),
              ),
        ),
      )
    }

    const CSS = `
.dshwb-root, .dshwb-root * { box-sizing: border-box; }
.dshwb-root { color: var(--dsw-alias-label-primary); max-width: 840px; margin: 0 auto; padding: 4px 0 36px; font-family: inherit; font-size: 14px; line-height: 1.5; }
.dshwb-header { display: flex; align-items: center; gap: 12px; margin: 0 0 18px; }
.dshwb-mark { width: 44px; height: 44px; flex: none; display: grid; place-items: center; color: var(--dsw-alias-brand-primary); background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l1); border-radius: 13px; }
.dshwb-heading { margin: 0; font-size: 20px; line-height: 1.25; font-weight: 650; letter-spacing: .01em; }
.dshwb-heading-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.dshwb-badge { display: inline-flex; align-items: center; min-height: 20px; padding: 1px 7px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 999px; color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-2); font-size: 10.5px; line-height: 1.4; white-space: nowrap; }
.dshwb-sub { margin: 3px 0 0; font-size: 12.5px; color: var(--dsw-alias-label-secondary); line-height: 1.5; }
.dshwb-card { border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); border-radius: 14px; padding: 18px 20px; margin: 0 0 12px; }
.dshwb-card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 14px; margin-bottom: 14px; }
.dshwb-card-title { margin: 0; font-size: 14px; line-height: 1.4; font-weight: 600; letter-spacing: .005em; }
.dshwb-card-sub { margin: 3px 0 0; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-secondary); }
.dshwb-section-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 8px; }
.dshwb-body-copy { margin: 8px 0 0; color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 1.65; }
.dshwb-muted { color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1.55; }
.dshwb-pill { display: inline-flex; align-items: center; gap: 6px; flex: none; min-height: 24px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 999px; padding: 2px 9px; font-size: 11.5px; line-height: 1.4; color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-2); white-space: nowrap; }
.dshwb-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--dsw-alias-state-idle-primary); }
.is-ok .dshwb-dot { background: var(--dsw-alias-state-success-primary); }
.is-warn .dshwb-dot { background: var(--dsw-alias-state-warn-primary); }
.is-bad .dshwb-dot { background: var(--dsw-alias-state-error-primary); }
.dshwb-note { margin: 12px 0; padding: 10px 12px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font-size: 12.5px; line-height: 1.6; overflow-wrap: anywhere; }
.dshwb-note.is-error { border-color: var(--dsw-alias-state-error-primary); color: var(--dsw-alias-state-error-primary); }
.dshwb-note.is-warn { border-color: var(--dsw-alias-state-warn-primary); color: var(--dsw-alias-state-warn-primary); }
.dshwb-note-title { font-weight: 600; margin-bottom: 2px; }
.dshwb-grid { display: grid; gap: 14px 18px; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); }
.dshwb-summary-grid { margin-bottom: 4px; }
.dshwb-field { min-width: 0; }
.dshwb-field-label { color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 1.5; letter-spacing: .02em; }
.dshwb-field-value { margin-top: 2px; font-size: 13px; line-height: 1.5; overflow-wrap: anywhere; }
.dshwb-actions-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 12px; }
.dshwb-action-cluster { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.dshwb-btn { appearance: none; -webkit-appearance: none; display: inline-flex; align-items: center; justify-content: center; min-height: 34px; padding: 6px 13px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 9px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); font: inherit; font-size: 12.5px; font-weight: 550; line-height: 1.45; cursor: pointer; white-space: nowrap; }
.dshwb-btn:hover:not(:disabled) { border-color: var(--dsw-alias-border-l2); }
.dshwb-btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.dshwb-btn:disabled { opacity: .5; cursor: default; }
.dshwb-btn-primary { background: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-bg-base); }
.dshwb-btn-primary:hover:not(:disabled) { border-color: var(--dsw-alias-brand-primary); }
.dshwb-btn-ghost { background: transparent; border-color: transparent; color: var(--dsw-alias-label-secondary); }
.dshwb-btn-ghost:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2); border-color: var(--dsw-alias-border-l1); }
.dshwb-btn-danger { color: var(--dsw-alias-state-error-primary); border-color: var(--dsw-alias-state-error-primary); background: transparent; }
.dshwb-btn-large { min-height: 40px; padding: 8px 18px; font-size: 13.5px; }
.dshwb-input { width: 100%; min-width: 0; min-height: 36px; padding: 6px 10px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; line-height: 1.5; }
.dshwb-input::placeholder { color: var(--dsw-alias-label-secondary); opacity: .7; }
.dshwb-input:focus { outline: none; border-color: var(--dsw-alias-brand-primary); box-shadow: 0 0 0 1px var(--dsw-alias-brand-primary); }
.dshwb-input:disabled { opacity: .65; }
.dshwb-workspace-form { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 10px; }
.dshwb-workspace-input { flex: 1 1 300px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; }
.dshwb-code-input { flex: 0 1 150px; letter-spacing: .08em; }
.dshwb-session-id { display: block; margin: 8px 0 0; padding: 9px 11px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; overflow-wrap: anywhere; }
.dshwb-session-hint { margin: 8px 0 0; }
.dshwb-busy-line { margin-top: 10px; font-size: 12.5px; color: var(--dsw-alias-state-warn-primary); }
.dshwb-stat-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; }
.dshwb-stat { min-width: 0; padding: 10px 11px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-bg-layer-2); }
.dshwb-stat-value { margin-bottom: 1px; font-size: 19px; line-height: 1.25; font-weight: 600; font-variant-numeric: tabular-nums; }
.dshwb-time-row { display: flex; flex-wrap: wrap; gap: 4px 18px; margin-top: 10px; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1.55; }
.dshwb-landing { text-align: left; padding: 26px 24px; }
.dshwb-landing-mark { display: inline-grid; place-items: center; width: 42px; height: 42px; margin-bottom: 12px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 12px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-brand-primary); }
.dshwb-landing-title { margin: 0; font-size: 17px; line-height: 1.4; font-weight: 650; }
.dshwb-landing-desc { margin-top: 8px; max-width: 680px; }
.dshwb-bullets { margin: 15px 0 18px; padding: 0; list-style: none; display: grid; gap: 7px; }
.dshwb-bullets li { position: relative; padding-left: 16px; font-size: 12.5px; line-height: 1.65; color: var(--dsw-alias-label-secondary); }
.dshwb-bullets li::before { content: ''; position: absolute; left: 2px; top: .62em; width: 5px; height: 5px; border-radius: 50%; background: var(--dsw-alias-brand-primary); }
.dshwb-bind-body { display: flex; align-items: center; flex-wrap: wrap; gap: 22px; }
.dshwb-qr-box { flex: none; padding: 10px; border-radius: 14px; background: #fff; line-height: 0; box-shadow: 0 0 0 1px var(--dsw-alias-border-l1); }
.dshwb-qr { display: block; width: 224px; height: 224px; max-width: 100%; image-rendering: pixelated; }
.dshwb-bind-copy { flex: 1 1 260px; min-width: 0; }
.dshwb-status-line { font-size: 14px; font-weight: 600; line-height: 1.55; }
.dshwb-verify-form { margin-top: 12px; }
.dshwb-inline-field { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 8px; }
.dshwb-confirm { margin-top: 10px; }
.dshwb-confirm-title { font-size: 13px; font-weight: 600; }
.dshwb-danger-card { background: transparent; }
.dshwb-loading-line { margin-bottom: 10px; color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 1.6; }
.dshwb-footer { margin: 14px 2px 0; color: var(--dsw-alias-label-secondary); font-size: 11.5px; line-height: 1.65; }
.dshwb-sr-only { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }
@media (max-width: 600px) {
  .dshwb-card { padding: 15px 14px; }
  .dshwb-landing { padding: 20px 16px; }
  .dshwb-bind-body { gap: 16px; }
  .dshwb-qr-box { margin: 0 auto; }
  .dshwb-qr { width: 212px; height: 212px; }
  .dshwb-stat-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .dshwb-card-head { flex-wrap: wrap; }
}
`

    function WeChatBridgeSection(props) {
      const language = useActiveLanguage(props.locale)
      const d = language === 'zh' ? zh : en
      const { data, error, setData, setError, refresh } = useBridgeStatus()
      const [busy, setBusy] = useState(null)
      const [actionError, setActionError] = useState(null)
      const [code, setCode] = useState('')
      const [confirmRemove, setConfirmRemove] = useState(false)
      const [permissionChoice, setPermissionChoice] = useState('')
      const workspaceRef = useRef(null)
      const aliveRef = useRef(true)
      useEffect(() => () => { aliveRef.current = false }, [])
      useEffect(() => {
        if (data?.permission) setPermissionChoice(data.permission.value ?? '')
      }, [data?.permission?.value])

      const run = useCallback(async (name, operation) => {
        setBusy(name)
        setActionError(null)
        try {
          const next = await operation()
          if (aliveRef.current) setData(next)
          return true
        } catch (operationError) {
          if (aliveRef.current) setActionError(operationError?.message || d.requestFailed)
          return false
        } finally {
          if (aliveRef.current) setBusy(null)
        }
      }, [d, setData])

      const handleVerify = event => {
        event.preventDefault()
        if (!code || busy) return
        void run('verify', () => request('bind/verify', { method: 'POST', body: { code } })).then(ok => {
          if (ok && aliveRef.current) setCode('')
        })
      }

      const root = (children) => h('div', { className: 'dshwb-root', lang: language === 'zh' ? 'zh-CN' : 'en' },
        h('style', null, CSS),
        h('div', { className: 'dshwb-header' },
          h('div', { className: 'dshwb-mark' }, h(HeaderMark)),
          h('div', null,
            h('div', { className: 'dshwb-heading-row' },
              h('h2', { className: 'dshwb-heading' }, d.title),
              h('span', { className: 'dshwb-badge' }, d.badgeTextOnly),
            ),
            h('p', { className: 'dshwb-sub' }, d.subtitle),
          ),
        ),
        actionError && h(Note, { tone: 'error' }, actionError),
        children,
        h('p', { className: 'dshwb-footer' }, d.footerNote),
      )

      if (!data) {
        return root(h('div', { className: 'dshwb-card' },
          h('div', { className: 'dshwb-loading-line' }, error ? `${d.statusSyncFailed}${error}` : d.loading),
          error && h('button', { type: 'button', className: 'dshwb-btn', onClick: refresh }, d.retry),
        ))
      }

      const configured = Boolean(data.configured)
      const connectionState = data.connection?.state ?? 'disconnected'
      const bindPhase = data.binding?.phase ?? 'idle'
      const bindFlowActive = !configured
        || connectionState === 'needs_rebind'
          && ['starting', 'waiting', 'scanned', 'needs_verification', 'verifying', 'connecting', 'expired', 'error'].includes(bindPhase)
      return root(h(React.Fragment, null,
        error && h(Note, { tone: 'warn' }, `${d.statusSyncFailed}${error}`),
        data.initError && h(Note, { tone: 'error' }, data.initError),
        bindFlowActive
          ? (bindPhase === 'idle'
              ? h(LandingView, { d, busy, run })
              : h(BindView, { data, d, language, busy, run, code, setCode, handleVerify }))
          : h(BoundView, {
              data, d, language, busy, run,
              confirmRemove, setConfirmRemove, workspaceRef,
              permissionChoice, setPermissionChoice,
            }),
      ))
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const locale = ctx.locale
        const SectionForSlot = props => h(WeChatBridgeSection, { ...props, locale })
        const label = () => {
          try { return locale?.getSnapshot?.()?.active?.toLowerCase().startsWith('zh') ? zh.nav : en.nav }
          catch { return zh.nav }
        }
        ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          name: 'settings.section.icon',
          id: 'wechat-bridge',
          order: 140,
          label,
        }, ({ size }) => h('span', { 'aria-hidden': true, style: { display: 'inline-flex', width: size || 18, height: size || 18 } },
          h('svg', { viewBox: '0 0 36 36', width: '100%', height: '100%', 'aria-hidden': true, focusable: 'false' },
            h('path', {
              d: 'M4.8 11.2C4.8 7.94 7.44 5.3 10.7 5.3h8.4c3.26 0 5.9 2.64 5.9 5.9v3.8c0 3.26-2.64 5.9-5.9 5.9h-4.5l-4.7 3.52c-.66.5-1.6.03-1.6-.8v-3.3c-2.11-.78-3.5-2.86-3.5-5.32v-3.8Z',
              fill: 'currentColor',
            }),
            h('path', {
              d: 'M14.4 18.3h9.9c3.03 0 5.5 2.47 5.5 5.5v2.4c0 1.94-.98 3.64-2.48 4.63v2.47c0 .82-.93 1.28-1.58.8l-3.42-2.5h-7.92c-3.03 0-5.5-2.47-5.5-5.5v-2.3c0-3.03 2.47-5.5 5.5-5.5Z',
              fill: 'currentColor',
              opacity: '.6',
            }),
          ),
        )))
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'wechat-bridge',
          order: 140,
          label,
        }, SectionForSlot))
      },
    }
  },
})
