import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../api';
import { toast } from './Toast';
import { accountStore, pullCloudAll, refreshAccountStatus, useAccount } from '../stores';
import { IconClose, IconSync } from './Icons';

/**
 * 登录弹窗（双通道 tab）：
 * - 扫码登录（官网 hongguoduanju.com Web passport 协议）：打开时获取二维码 → 2s 轮询
 *   确认状态 → confirmed 落 Cookie 并刷新账号态；二维码约 60s 过期，底部倒计时进度条。
 * - 手机号登录（N3urda PhoneLogin.kt 协议）：区码 + 手机号获取验证码（60s 重发倒计时）
 *   → 输入验证码提交；成功后凭据经账号服务落盘，与扫码登录共用后续云同步链路。
 */

const POLL_INTERVAL_MS = 2000;
const MAX_AUTO_REFRESH = 5;

/** 常用区码（+86 置顶；label 仅地区名——区号在右侧独立列展示，任务 115 去重） */
const COUNTRY_CODES: Array<{ code: string; label: string }> = [
  { code: '86', label: '中国大陆' },
  { code: '1', label: '美国/加拿大' },
  { code: '44', label: '英国' },
  { code: '60', label: '马来西亚' },
  { code: '61', label: '澳大利亚' },
  { code: '62', label: '印度尼西亚' },
  { code: '63', label: '菲律宾' },
  { code: '65', label: '新加坡' },
  { code: '66', label: '泰国' },
  { code: '81', label: '日本' },
  { code: '82', label: '韩国' },
  { code: '84', label: '越南' },
  { code: '91', label: '印度' },
  { code: '852', label: '中国香港' },
  { code: '853', label: '中国澳门' },
  { code: '886', label: '中国台湾' },
  { code: '966', label: '沙特阿拉伯' },
  { code: '971', label: '阿联酋' },
];

type Phase = 'loading' | 'waiting' | 'scanned' | 'expired' | 'failed';
type Tab = 'qr' | 'phone';

export function LoginModal() {
  const { loginModalOpen: open } = useAccount();
  const [tab, setTab] = useState<Tab>('qr');
  // ── 扫码 tab 状态 ──
  const [phase, setPhase] = useState<Phase>('loading');
  const [qrcode, setQrcode] = useState('');
  const [expireAt, setExpireAt] = useState(0);
  const [expireTotal, setExpireTotal] = useState(60);
  const [round, setRound] = useState(0);
  const [failText, setFailText] = useState('');
  const [pollErr, setPollErr] = useState('');
  const [now, setNow] = useState(Date.now());
  const tokenRef = useRef('');
  const roundRef = useRef(0);
  const busyRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // ── 手机号 tab 状态 ──
  const [countryCode, setCountryCode] = useState('86');
  const [phone, setPhone] = useState('');
  const [smsCode, setSmsCode] = useState('');
  const [sending, setSending] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [countdown, setCountdown] = useState(0);
  const [phoneErr, setPhoneErr] = useState('');
  const sentRef = useRef(false);
  // 区码联想（任务 113）：输入过滤 + 下拉候选；ccDraft 为空串表示未在编辑（显示当前选中）
  const [ccOpen, setCcOpen] = useState(false);
  const [ccDraft, setCcDraft] = useState('');

  /** 停止轮询 */
  const stopPolling = useCallback(() => {
    if (timerRef.current) { clearInterval(timerRef.current); timerRef.current = null; }
    busyRef.current = false;
  }, []);

  /** 登录成功：刷新账号态 → 关弹窗 → 后台拉云端进度合并（同时清空验证码输入，避免下次登录残留） */
  const finishLogin = useCallback(async (name?: string) => {
    stopPolling();
    setSmsCode('');
    setPhoneErr('');
    await refreshAccountStatus();
    accountStore.setState({ loginModalOpen: false });
    toast(name ? `登录成功，欢迎 ${name}` : '登录成功');
    void pullCloudAll()
      .then((r) => {
        const parts: string[] = [];
        if (r.history > 0) parts.push(`${r.history} 条播放进度`);
        if (r.favorites > 0) parts.push(`${r.favorites} 条收藏`);
        if (parts.length > 0) toast(`已从云端同步 ${parts.join('、')}`);
      })
      .catch(() => {});
  }, [stopPolling]);

  /** 获取新二维码并开始轮询（手动刷新 / 首次进入入口） */
  const startSession = useCallback(async (roundNo: number) => {
    setPhase('loading');
    setFailText('');
    try {
      const s = await api.account.loginStart();
      tokenRef.current = s.token;
      roundRef.current = roundNo;
      setQrcode(s.qrcode);
      setExpireTotal(Math.max(20, Math.min(600, s.expiresInSec)));
      setExpireAt(Date.now() + Math.max(20, Math.min(600, s.expiresInSec)) * 1000);
      setRound(roundNo);
      setPhase('waiting');
      setPollErr('');
      busyRef.current = false;
    } catch (e) {
      setPhase('failed');
      setFailText(String((e as Error)?.message ?? e));
    }
  }, []);

  // 打开即按当前 tab 启动；关闭/切 tab 时停轮询复位；关闭时重置手机号 tab 状态
  // （任务 116：验证码输入/倒计时/错误提示不跨会话残留）
  useEffect(() => {
    if (!open) {
      stopPolling();
      setSmsCode('');
      setPhoneErr('');
      setCountdown(0);
      setSending(false);
      setVerifying(false);
      sentRef.current = false;
      setCcOpen(false);
      setCcDraft('');
      return;
    }
    if (tab === 'qr') void startSession(1);
    else stopPolling();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, tab]);

  // 扫码轮询循环（单一 interval，打开且在扫码 tab 期间常驻，busy 防重入）
  useEffect(() => {
    if (!open || tab !== 'qr') return;
    timerRef.current = setInterval(() => {
      setNow(Date.now());
      if (busyRef.current || !tokenRef.current) return;
      // 本地倒计时归零直接判过期（服务端轮询可能抖动，体验以本地倒计时为准）
      if (Date.now() >= expireAt) {
        stopPolling();
        setPhase('expired');
        return;
      }
      busyRef.current = true;
      api.account.loginPoll(tokenRef.current)
        .then(async (r) => {
          if (r.status === 'confirmed') { await finishLogin(r.user?.name); return; }
          if (r.status === 'scanned') { setPhase('scanned'); setPollErr(''); return; }
          if (r.status === 'expired' || r.status === 'canceled') {
            stopPolling();
            setPhase('expired');
            return;
          }
          // pending：保持 waiting（轮询恢复即清除失败提示）
          setPollErr('');
        })
        .catch((e) => {
          // 单次轮询失败不中断会话（网络抖动容错），连续失败交由过期机制兜底；
          // 原因在弹窗底部展示（任务 103，原来只 console.warn）
          const msg = String((e as Error)?.message ?? e);
          console.warn('[account] 轮询失败', msg);
          setPollErr(msg);
        })
        .finally(() => { busyRef.current = false; });
    }, POLL_INTERVAL_MS);
    return () => {
      if (timerRef.current) { clearInterval(timerRef.current); timerRef.current = null; }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, tab, expireAt]);

  // 验证码重发倒计时（每秒递减，归零自动停表）
  useEffect(() => {
    if (countdown <= 0) return;
    const timer = setInterval(() => setCountdown((c) => (c <= 1 ? 0 : c - 1)), 1000);
    return () => clearInterval(timer);
  }, [countdown > 0]);

  // Escape 关闭
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const close = () => accountStore.setState({ loginModalOpen: false });

  /** 过期/手动刷新：换新码（手动刷新不占用自动换新轮数） */
  const refresh = () => { void startSession(Math.min(roundRef.current + 1, MAX_AUTO_REFRESH)); };

  /** 选中区码（下拉候选点击 / 键盘提交命中预设） */
  const pickCc = (code: string) => {
    setCountryCode(code);
    setCcDraft('');
    setCcOpen(false);
  };

  /** 提交手输区号：命中预设区码取预设；1~3 位纯数字直接采用（custom 区号容错） */
  const commitCc = () => {
    const digits = ccDraft.replace(/\D/g, '');
    if (digits) {
      const hit = COUNTRY_CODES.find((c) => c.code === digits);
      setCountryCode(hit ? hit.code : digits);
    }
    setCcDraft('');
    setCcOpen(false);
  };

  /** 区码联想候选：按区号前缀或地区名包含过滤 */
  const filteredCc = useMemo(() => {
    const q = ccDraft.trim();
    if (!q) return COUNTRY_CODES;
    const digits = q.replace(/\D/g, '');
    return COUNTRY_CODES.filter((c) => (digits ? c.code.startsWith(digits) : false) || c.label.includes(q));
  }, [ccDraft]);

  /** 发送验证码：客户端轻校验（纯数字）后交服务端格式化（区号/号码合法性以服务端为准） */
  const sendCode = async () => {
    if (sending || countdown > 0) return;
    const digits = phone.replace(/\D/g, '');
    if (!digits) { setPhoneErr('请输入手机号'); return; }
    setSending(true);
    setPhoneErr('');
    try {
      const r = await api.sendLoginCode(digits, countryCode);
      sentRef.current = true;
      setCountdown(Math.max(30, Math.min(300, r.retrySec || 60)));
      setSmsCode('');
      toast(r.maskedMobile ? `验证码已发送至 ${r.maskedMobile}` : '验证码已发送');
    } catch (e) {
      setPhoneErr(String((e as Error)?.message ?? e));
    } finally {
      setSending(false);
    }
  };

  /** 提交验证码登录：成功走与扫码一致的 finishLogin（刷新账号态 + 云同步） */
  const verifyCode = async () => {
    if (verifying) return;
    if (!sentRef.current) { setPhoneErr('请先获取验证码'); return; }
    if (!/^\d{4,8}$/.test(smsCode)) { setPhoneErr('请输入 4~8 位数字验证码'); return; }
    setVerifying(true);
    setPhoneErr('');
    try {
      const r = await api.submitLoginCode(phone.replace(/\D/g, ''), smsCode, undefined, countryCode);
      await finishLogin(r.user?.name || undefined);
    } catch (e) {
      setPhoneErr(String((e as Error)?.message ?? e));
    } finally {
      setVerifying(false);
    }
  };

  if (!open) return null;

  const remainSec = Math.max(0, Math.ceil((expireAt - now) / 1000));
  const remainPct = expireTotal > 0 ? Math.max(0, Math.min(100, (remainSec / expireTotal) * 100)) : 0;
  const showQr = tab === 'qr' && (phase === 'waiting' || phase === 'scanned' || phase === 'expired');

  // createPortal 挂到 body（任务 103）：.topbar 的 backdrop-filter 会创建层叠上下文，
  // 其内子元素的 position:fixed 改为相对 topbar（56px）定位，.qr-overlay 被压进
  // 标题栏导致弹窗裁切；挂 body 绕开该层叠上下文
  return createPortal(
    <div className="qr-overlay" onMouseDown={close}>
      <div className="qr-modal" role="dialog" aria-modal="true" aria-label="登录" onMouseDown={(e) => e.stopPropagation()}>
        <button className="qr-close" title="关闭" aria-label="关闭" onClick={close}>
          <IconClose size={14} />
        </button>
        {/* 双通道 tab（任务 112）：扫码 / 手机号验证码，样式与整体弹窗一致 */}
        <div className="qr-tabs" role="tablist" aria-label="登录方式">
          <button className={`qr-tab${tab === 'qr' ? ' on' : ''}`} role="tab" aria-selected={tab === 'qr'} onClick={() => setTab('qr')}>
            扫码登录
          </button>
          <button className={`qr-tab${tab === 'phone' ? ' on' : ''}`} role="tab" aria-selected={tab === 'phone'} onClick={() => setTab('phone')}>
            手机号登录
          </button>
        </div>
        {tab === 'qr' ? (
          <>
            <p className="qr-desc">使用「红果短剧」或「抖音」App 扫一扫</p>
            <div className={`qr-box${phase === 'scanned' ? ' scanned' : ''}`}>
              {phase === 'loading' ? <div className="qr-loading">正在获取二维码…</div>
                : phase === 'failed' ? <div className="qr-failed">{failText || '二维码获取失败'}<button className="btn-primary qr-retry" onClick={() => void startSession(1)}>重新获取</button></div>
                  : (
                    <>
                      <img className="qr-img" src={qrcode} alt="登录二维码" />
                      {phase === 'scanned' ? <div className="qr-mask">已扫码，请在手机上确认</div> : null}
                      {phase === 'expired' ? (
                        <div className="qr-mask qr-mask-expired">
                          <span>二维码已过期</span>
                          <button className="btn-primary qr-refresh" onClick={refresh}>
                            <IconSync size={13} /> 刷新二维码
                          </button>
                        </div>
                      ) : null}
                    </>
                  )}
            </div>
            {showQr ? (
              <div className="qr-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(remainPct)}>
                <i className="qr-progress-fill" style={{ width: `${remainPct}%` }} />
              </div>
            ) : null}
            <p className="qr-status">
              {phase === 'scanned' ? '已扫码，等待手机确认…'
                : phase === 'expired' ? '二维码已过期，请刷新后重新扫码'
                  : phase === 'failed' ? '登录未完成'
                    : phase === 'loading' ? '请稍候'
                      : `二维码 ${remainSec}s 后失效（第 ${round}/${MAX_AUTO_REFRESH} 轮）`}
            </p>
            {pollErr && showQr ? <p className="qr-poll-error">{pollErr}</p> : null}
          </>
        ) : (
          <>
            <p className="qr-desc">使用手机号验证码登录红果账号</p>
            <div className="qr-phone">
              <div className="qr-phone-row">
                <div className="qr-cc-wrap">
                  <input
                    className="qr-cc"
                    value={ccDraft !== '' ? ccDraft : `+${countryCode}`}
                    aria-label="区码"
                    placeholder="+86"
                    inputMode="numeric"
                    onFocus={() => setCcOpen(true)}
                    onChange={(e) => { setCcDraft(e.target.value.replace(/\D/g, '').slice(0, 3)); setCcOpen(true); setPhoneErr(''); }}
                    onBlur={() => { window.setTimeout(commitCc, 150); }}
                    onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); commitCc(); } }}
                  />
                  {ccOpen ? (
                    <div className="qr-cc-list" role="listbox" aria-label="选择区码">
                      {filteredCc.map((c) => (
                        <button
                          key={c.code}
                          type="button"
                          className={`qr-cc-item${c.code === countryCode ? ' on' : ''}`}
                          role="option"
                          aria-selected={c.code === countryCode}
                          onMouseDown={(e) => { e.preventDefault(); pickCc(c.code); }}
                        >
                          <span className="qr-cc-name">{c.label}</span>
                          <span className="qr-cc-num">+{c.code}</span>
                          {c.code === countryCode ? <span className="qr-cc-check" aria-hidden="true">✓</span> : null}
                        </button>
                      ))}
                      {filteredCc.length === 0 ? <div className="qr-cc-empty">无匹配区码，直接输入区号即可</div> : null}
                    </div>
                  ) : null}
                </div>
                <input
                  className="qr-input qr-phone-input"
                  type="tel"
                  inputMode="numeric"
                  placeholder="手机号"
                  autoComplete="tel-national"
                  value={phone}
                  onChange={(e) => { setPhone(e.target.value.replace(/[^\d\s-]/g, '')); setPhoneErr(''); }}
                  onKeyDown={(e) => { if (e.key === 'Enter') void sendCode(); }}
                />
              </div>
              <div className="qr-phone-row">
                <input
                  className="qr-input qr-code-input"
                  type="text"
                  inputMode="numeric"
                  placeholder="验证码"
                  autoComplete="one-time-code"
                  maxLength={8}
                  value={smsCode}
                  onChange={(e) => { setSmsCode(e.target.value.replace(/\D/g, '')); setPhoneErr(''); }}
                  onKeyDown={(e) => { if (e.key === 'Enter') void verifyCode(); }}
                />
                <button
                  className="btn-primary qr-send"
                  disabled={sending || countdown > 0 || phone.replace(/\D/g, '').length === 0}
                  onClick={() => void sendCode()}
                >
                  {countdown > 0 ? `${countdown}s 后重发` : sending ? '发送中…' : '获取验证码'}
                </button>
              </div>
              {/* 登录按钮：输入验证码后才可点击；提交中置灰防重复（任务 116） */}
              <button
                className="btn-primary qr-submit"
                disabled={verifying || smsCode.length < 4}
                onClick={() => void verifyCode()}
              >
                {verifying ? '登录中…' : '登录'}
              </button>
              {phoneErr ? <p className="qr-poll-error">{phoneErr}</p> : null}
              <p className="qr-status">未收到验证码？短信可能有延迟，请稍候再试或改用扫码登录</p>
            </div>
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}
