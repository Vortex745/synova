import {
  Check,
  Eye,
  EyeOff,
  LogOut,
  MessageCircle,
  MessageSquare,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { Button } from '@/components/motion/button/base'
import { Input } from '@/components/motion/input'
import { MorphingModal } from '@/components/motion/morphing-modal'
import { toast } from '@/components/motion/toast'
import { SettingSwitch } from '@/components/settings/setting-switch'
import { encodeQrMatrix, renderQrSvgPath } from '@/lib/qr-svg'
import { cn } from '@/lib/utils'
import { useImStore } from '@/stores/im-store'
import type { ImChannel, ImChannelRuntimeView, ImConnectionState } from '../../../../shared/protocol.ts'

function connectionBadge(state: ImConnectionState, configured: boolean): { dotClass: string; label: string } {
  if (state === 'connected') return { dotClass: 'bg-success', label: '在线' }
  if (state === 'connecting') return { dotClass: 'bg-amber-500 animate-pulse', label: '连接中' }
  if (state === 'relogin_required') return { dotClass: 'bg-amber-500', label: '需扫码' }
  if (state === 'error') return { dotClass: 'bg-destructive', label: '异常' }
  if (!configured) return { dotClass: 'bg-muted-foreground/40', label: '未配置' }
  return { dotClass: 'bg-muted-foreground/50', label: '未开启' }
}

function QrCodeBox({ url }: { url: string }) {
  const rendered = useMemo(() => {
    if (url.startsWith('data:image/')) return { kind: 'img' as const, src: url }
    try {
      const matrix = encodeQrMatrix(url)
      const svg = renderQrSvgPath(matrix)
      return { kind: 'svg' as const, ...svg }
    } catch {
      return null
    }
  }, [url])

  if (!rendered) {
    return (
      <div className="rounded-xl border border-shell-line bg-shell-ground p-3 font-mono text-xs break-all text-muted-foreground">
        {url}
      </div>
    )
  }

  if (rendered.kind === 'img') {
    return <img src={rendered.src} alt="微信登录二维码" className="size-48 rounded-xl bg-white p-2" />
  }

  return (
    <div className="inline-flex rounded-2xl border border-shell-line bg-white p-3 shadow-xs">
      <svg
        viewBox={rendered.viewBox}
        role="img"
        aria-label="微信登录二维码"
        data-test="im-wechat-qr-svg"
        className="size-44 text-zinc-950"
        shapeRendering="crispEdges"
      >
        <path d={rendered.pathData} fill="currentColor" />
      </svg>
    </div>
  )
}

export function ImPanel() {
  const status = useImStore((s) => s.status)
  const loading = useImStore((s) => s.loading)
  const saving = useImStore((s) => s.saving)
  const error = useImStore((s) => s.error)
  const init = useImStore((s) => s.init)
  const load = useImStore((s) => s.load)
  const saveConfig = useImStore((s) => s.saveConfig)
  const startWechatLogin = useImStore((s) => s.startWechatLogin)
  const submitWechatVerifyCode = useImStore((s) => s.submitWechatVerifyCode)
  const logoutChannel = useImStore((s) => s.logoutChannel)
  const approvePairing = useImStore((s) => s.approvePairing)
  const rejectPairing = useImStore((s) => s.rejectPairing)
  const removeAllowlistUser = useImStore((s) => s.removeAllowlistUser)
  const clearError = useImStore((s) => s.clearError)

  const [modalChannel, setModalChannel] = useState<ImChannel | null>(null)
  const [verifyCode, setVerifyCode] = useState('')
  const [qqAppId, setQqAppId] = useState('')
  const [qqAppSecret, setQqAppSecret] = useState('')
  const [showQqSecret, setShowQqSecret] = useState(false)
  const [qqModalError, setQqModalError] = useState<string | null>(null)

  useEffect(() => init(), [init])

  const openChannelModal = (channel: ImChannel) => {
    clearError()
    setQqModalError(null)
    if (channel === 'qq' && status) {
      setQqAppId(status.config.qq.appId)
      setQqAppSecret('')
      setShowQqSecret(false)
    }
    setModalChannel(channel)
  }

  const config = status?.config
  const wechatView: ImChannelRuntimeView | undefined = status?.channels.wechat
  const qqView: ImChannelRuntimeView | undefined = status?.channels.qq
  const wechatLogin = status?.wechatLogin
  const pendingPairings = status?.pendingPairings ?? []

  const allAllowlist: Array<{ channel: ImChannel; senderId: string }> = [
    ...(config?.allowlist.wechat ?? []).map((senderId) => ({ channel: 'wechat' as const, senderId })),
    ...(config?.allowlist.qq ?? []).map((senderId) => ({ channel: 'qq' as const, senderId })),
  ]

  const connectedCount = [wechatView, qqView].filter((v) => v?.state === 'connected').length

  const handleSaveQq = async () => {
    setQqModalError(null)
    const trimmedId = qqAppId.trim()
    const trimmedSecret = qqAppSecret.trim()
    if (!trimmedId) {
      setQqModalError('请填写 QQ 机器人 AppID')
      return
    }
    if (!trimmedSecret && !config?.qq.hasSecret) {
      setQqModalError('请填写 QQ 机器人 AppSecret')
      return
    }
    const ok = await saveConfig({
      enabled: true,
      qqEnabled: true,
      qqAppId: trimmedId,
      ...(trimmedSecret ? { qqAppSecret: trimmedSecret } : {}),
    })
    if (ok) {
      toast('QQ 机器人配置已保存并连接')
      setModalChannel(null)
    } else {
      setQqModalError(useImStore.getState().error ?? 'QQ 凭据校验失败')
    }
  }

  return (
    <div data-test="im-panel" className="flex min-w-0 flex-col gap-5">
      <div className="flex min-h-8 items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="text-xs text-muted-foreground tabular-nums">在线 {connectedCount} / 2 通道</span>
          {status && status.activeImSessions > 0 ? (
            <span className="rounded-md border border-shell-line bg-shell-ground px-1.5 py-0.5 text-[11px] text-muted-foreground tabular-nums">
              活跃会话 {status.activeImSessions}
            </span>
          ) : null}
        </div>
        <Button
          size="icon"
          variant="ghost"
          className="size-8 rounded-xl text-muted-foreground hover:text-foreground"
          aria-label="刷新 IM 状态"
          data-test="im-refresh"
          disabled={loading}
          onClick={() => void load()}
        >
          <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />
        </Button>
      </div>

      {error && !modalChannel ? (
        <div
          role="alert"
          className="rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-xs wrap-anywhere text-destructive"
        >
          {error}
        </div>
      ) : null}

      {/* 双通道状态卡片 */}
      <div data-test="im-channels-grid" className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
        {[
          {
            channel: 'wechat' as const,
            label: '微信（个人号）',
            subtitle: config?.wechat.userId || '扫码直连 · 免公网服务器',
            icon: MessageCircle,
            view: wechatView,
          },
          {
            channel: 'qq' as const,
            label: 'QQ（官方机器人）',
            subtitle: config?.qq.appId ? `AppID ${config.qq.appId}` : 'WebSocket · 个人开发者免费',
            icon: MessageSquare,
            view: qqView,
          },
        ].map((item) => {
          const Icon = item.icon
          const badge = connectionBadge(item.view?.state ?? 'disabled', item.view?.configured ?? false)
          return (
            <button
              key={item.channel}
              type="button"
              data-test={`im-card-${item.channel}`}
              onClick={() => openChannelModal(item.channel)}
              className="group flex min-w-0 cursor-pointer flex-col gap-3 rounded-2xl border border-shell-line bg-shell-ground/70 p-4 text-left transition-colors outline-none hover:border-border-strong hover:bg-shell-ground focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
            >
              <div className="flex w-full min-w-0 items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2.5">
                  <span
                    aria-hidden="true"
                    className="grid size-7 shrink-0 place-items-center rounded-lg border border-shell-line bg-shell-page text-foreground"
                  >
                    <Icon className="size-3.5" />
                  </span>
                  <span className="min-w-0 truncate text-sm font-medium text-foreground">{item.label}</span>
                </div>
                <span
                  data-test={`im-card-status-${item.channel}`}
                  className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground"
                >
                  <span aria-hidden="true" className={cn('size-1.5 shrink-0 rounded-full', badge.dotClass)} />
                  {badge.label}
                </span>
              </div>
              <div className="truncate font-mono text-xs text-muted-foreground">{item.subtitle}</div>
              {item.view?.error ? <div className="truncate text-[11px] text-destructive">{item.view.error}</div> : null}
            </button>
          )
        })}
      </div>

      {/* 总开关与保活安全选项 */}
      {config ? (
        <div className="flex flex-col divide-y divide-shell-line rounded-2xl border border-shell-line bg-shell-ground/50">
          <div className="flex items-center justify-between gap-4 px-4 py-3">
            <span className="text-sm text-foreground">启用 IM 入口</span>
            <SettingSwitch
              checked={config.enabled}
              disabled={saving}
              aria-label="启用 IM 入口"
              data-test="im-toggle-enabled"
              onCheckedChange={(checked) => void saveConfig({ enabled: checked })}
            />
          </div>
          <div className="flex items-center justify-between gap-4 px-4 py-3">
            <span className="text-sm text-foreground">关闭窗口时最小化到托盘保持在线</span>
            <SettingSwitch
              checked={config.minimizeToTray}
              disabled={saving}
              aria-label="关闭窗口时最小化到托盘"
              data-test="im-toggle-tray"
              onCheckedChange={(checked) => void saveConfig({ minimizeToTray: checked })}
            />
          </div>
          <div className="flex items-center justify-between gap-4 px-4 py-3">
            <span className="text-sm text-foreground">群聊仅在 @机器人 时响应</span>
            <SettingSwitch
              checked={config.requireGroupMention}
              disabled={saving}
              aria-label="群聊仅在 @机器人 时响应"
              data-test="im-toggle-group-mention"
              onCheckedChange={(checked) => void saveConfig({ requireGroupMention: checked })}
            />
          </div>
        </div>
      ) : null}

      {/* 待批准配对码 */}
      {pendingPairings.length > 0 ? (
        <div data-test="im-pairings-section" className="flex flex-col gap-2.5">
          <div className="flex items-center gap-2 text-xs font-medium text-foreground">
            <ShieldCheck className="size-3.5 text-amber-500" />
            <span>待批准配对请求（{pendingPairings.length}）</span>
          </div>
          <div className="flex flex-col gap-2">
            {pendingPairings.map((pairing) => (
              <div
                key={pairing.code}
                data-test={`im-pairing-${pairing.code}`}
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/35 bg-amber-500/5 px-3.5 py-2.5"
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <span className="rounded-md bg-shell-page px-2 py-0.5 font-mono text-xs font-semibold tracking-wider text-foreground">
                    {pairing.code}
                  </span>
                  <span className="text-xs text-muted-foreground">{pairing.channel === 'wechat' ? '微信' : 'QQ'}</span>
                  <span className="truncate font-mono text-xs text-foreground">{pairing.senderId}</span>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-7 px-2.5 text-xs"
                    disabled={saving}
                    data-test={`im-pairing-reject-${pairing.code}`}
                    onClick={() => void rejectPairing(pairing.code)}
                  >
                    <X className="mr-1 size-3" />
                    拒绝
                  </Button>
                  <Button
                    size="sm"
                    variant="primary"
                    className="h-7 px-2.5 text-xs"
                    disabled={saving}
                    data-test={`im-pairing-approve-${pairing.code}`}
                    onClick={() => void approvePairing(pairing.code).then(() => toast(`已授权 ${pairing.senderId}`))}
                  >
                    <Check className="mr-1 size-3" />
                    批准
                  </Button>
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {/* 已授权白名单 */}
      <div data-test="im-allowlist-section" className="flex flex-col gap-2">
        <span className="text-xs font-medium text-muted-foreground">
          已授权发送者（{allAllowlist.length} · 空白名单时默认拒绝所有外部消息）
        </span>
        {allAllowlist.length === 0 ? (
          <div className="rounded-xl border border-dashed border-shell-line px-3.5 py-3 text-xs text-muted-foreground">
            绑定通道后，用手机给机器人发任意消息即可获取 6 位配对码并在此批准。
          </div>
        ) : (
          <div className="flex flex-col divide-y divide-shell-line rounded-xl border border-shell-line bg-shell-ground/40">
            {allAllowlist.map((entry) => (
              <div
                key={`${entry.channel}:${entry.senderId}`}
                data-test={`im-allowlist-row-${entry.channel}`}
                className="flex items-center justify-between gap-2 px-3.5 py-2"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span className="rounded-md bg-shell-page px-1.5 py-0.5 text-[11px] text-muted-foreground">
                    {entry.channel === 'wechat' ? '微信' : 'QQ'}
                  </span>
                  <span className="truncate font-mono text-xs text-foreground">{entry.senderId}</span>
                </div>
                <Button
                  size="icon"
                  variant="ghost"
                  className="size-7 text-muted-foreground hover:text-destructive"
                  aria-label={`移除 ${entry.senderId}`}
                  disabled={saving}
                  onClick={() => void removeAllowlistUser(entry.channel, entry.senderId)}
                >
                  <Trash2 className="size-3.5" />
                </Button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 顶层通道配置弹窗（挂 document.body 避免被设置窗 recede 滤镜裁切） */}
      {typeof document !== 'undefined'
        ? createPortal(
            <MorphingModal
              viewId={modalChannel}
              onClose={() => setModalChannel(null)}
              ariaLabel={modalChannel === 'wechat' ? '配置微信入口' : '配置 QQ 机器人'}
              className="w-[min(460px,calc(100vw-32px))] rounded-3xl border border-shell-line bg-shell-page p-6 shadow-xl"
            >
              {modalChannel === 'wechat' ? (
                <div data-test="im-modal-wechat" className="flex flex-col gap-4">
                  <div className="flex items-center justify-between">
                    <h3 className="text-base font-semibold text-foreground">微信个人号</h3>
                    {config?.wechat.userId ? (
                      <SettingSwitch
                        checked={config.wechat.enabled}
                        disabled={saving}
                        aria-label="启用微信通道"
                        onCheckedChange={(checked) => void saveConfig({ wechatEnabled: checked })}
                      />
                    ) : null}
                  </div>

                  {wechatLogin?.phase === 'qr_ready' || wechatLogin?.phase === 'scanned' ? (
                    <div className="flex flex-col items-center gap-3 py-2">
                      {wechatLogin.qrUrl ? <QrCodeBox url={wechatLogin.qrUrl} /> : null}
                      <p className="text-xs text-muted-foreground">{wechatLogin.message}</p>
                    </div>
                  ) : wechatLogin?.phase === 'verify_code_required' ? (
                    <div className="flex flex-col gap-3">
                      <p className="text-xs text-muted-foreground">{wechatLogin.message}</p>
                      <div className="flex items-center gap-2">
                        <Input
                          value={verifyCode}
                          onChange={setVerifyCode}
                          placeholder="输入手机上显示的数字"
                          classNames={{ field: 'h-9 rounded-xl' }}
                        />
                        <Button
                          size="sm"
                          variant="primary"
                          disabled={!verifyCode.trim()}
                          onClick={() => {
                            const code = verifyCode.trim()
                            setVerifyCode('')
                            void submitWechatVerifyCode(code)
                          }}
                        >
                          提交
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex flex-col gap-2 rounded-2xl border border-shell-line bg-shell-ground/60 p-4 text-xs text-muted-foreground">
                      {config?.wechat.userId ? (
                        <div>
                          已绑定账号：<span className="font-mono text-foreground">{config.wechat.userId}</span>
                        </div>
                      ) : (
                        <div>点击下方按钮生成微信官方登录二维码，手机扫码即可直连。</div>
                      )}
                      {wechatLogin?.message ? <div className="text-foreground">{wechatLogin.message}</div> : null}
                    </div>
                  )}

                  <div className="flex items-center justify-between gap-2 pt-1">
                    {config?.wechat.userId ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-destructive hover:bg-destructive/10"
                        disabled={saving}
                        data-test="im-wechat-logout"
                        onClick={() =>
                          void logoutChannel('wechat').then(() => {
                            toast('已解除微信绑定')
                            setModalChannel(null)
                          })
                        }
                      >
                        <LogOut className="mr-1.5 size-3.5" />
                        解除绑定
                      </Button>
                    ) : (
                      <span />
                    )}
                    <div className="flex items-center gap-2">
                      <Button size="sm" variant="ghost" onClick={() => setModalChannel(null)}>
                        关闭
                      </Button>
                      <Button
                        size="sm"
                        variant="primary"
                        data-test="im-wechat-start-qr"
                        disabled={wechatLogin?.phase === 'requesting'}
                        onClick={() => void startWechatLogin()}
                      >
                        <QrCode className="mr-1.5 size-3.5" />
                        {config?.wechat.userId ? '重新扫码' : '获取二维码'}
                      </Button>
                    </div>
                  </div>
                </div>
              ) : modalChannel === 'qq' ? (
                <div data-test="im-modal-qq" className="flex flex-col gap-4">
                  <div className="flex items-center justify-between">
                    <h3 className="text-base font-semibold text-foreground">QQ 官方机器人</h3>
                    {config?.qq.appId ? (
                      <SettingSwitch
                        checked={config.qq.enabled}
                        disabled={saving}
                        aria-label="启用 QQ 通道"
                        onCheckedChange={(checked) => void saveConfig({ qqEnabled: checked })}
                      />
                    ) : null}
                  </div>

                  <div className="flex flex-col gap-3">
                    <label className="flex flex-col gap-1.5 text-xs text-muted-foreground">
                      <span>AppID</span>
                      <Input
                        value={qqAppId}
                        onChange={(v) => {
                          setQqAppId(v)
                          setQqModalError(null)
                        }}
                        placeholder="在 q.qq.com 创建机器人获取"
                        data-test="im-qq-appid"
                        classNames={{ field: 'h-9 rounded-xl font-mono text-xs' }}
                      />
                    </label>
                    <label className="flex flex-col gap-1.5 text-xs text-muted-foreground">
                      <span>AppSecret{config?.qq.hasSecret ? '（留空保持现有密钥）' : ''}</span>
                      <div className="relative flex items-center">
                        <Input
                          type={showQqSecret ? 'text' : 'password'}
                          value={qqAppSecret}
                          onChange={(v) => {
                            setQqAppSecret(v)
                            setQqModalError(null)
                          }}
                          placeholder={config?.qq.hasSecret ? '••••••••' : '输入 AppSecret'}
                          data-test="im-qq-secret"
                          classNames={{ field: 'h-9 rounded-xl pr-9 font-mono text-xs' }}
                        />
                        <button
                          type="button"
                          aria-label={showQqSecret ? '隐藏密钥' : '显示密钥'}
                          onClick={() => setShowQqSecret((v) => !v)}
                          className="absolute right-2.5 text-muted-foreground hover:text-foreground"
                        >
                          {showQqSecret ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                        </button>
                      </div>
                    </label>
                  </div>

                  {qqModalError ? (
                    <div
                      role="alert"
                      data-test="im-qq-error"
                      className="rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                    >
                      {qqModalError}
                    </div>
                  ) : null}

                  <div className="flex items-center justify-between gap-2 pt-1">
                    {config?.qq.appId ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-destructive hover:bg-destructive/10"
                        disabled={saving}
                        data-test="im-qq-logout"
                        onClick={() =>
                          void logoutChannel('qq').then(() => {
                            toast('已清空 QQ 机器人配置')
                            setModalChannel(null)
                          })
                        }
                      >
                        <LogOut className="mr-1.5 size-3.5" />
                        清除配置
                      </Button>
                    ) : (
                      <span />
                    )}
                    <div className="flex items-center gap-2">
                      <Button size="sm" variant="ghost" onClick={() => setModalChannel(null)}>
                        取消
                      </Button>
                      <Button
                        size="sm"
                        variant="primary"
                        busy={saving}
                        disabled={saving}
                        data-test="im-qq-save"
                        onClick={() => void handleSaveQq()}
                      >
                        保存并连接
                      </Button>
                    </div>
                  </div>
                </div>
              ) : null}
            </MorphingModal>,
            document.body
          )
        : null}
    </div>
  )
}
