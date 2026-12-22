// SPDX-License-Identifier: GPL-3.0-only
// 手机号+验证码登录（passport Android 域）——2026-12-21 起整体切换 jackotom/hongguo-drama
// 形态（src/native/phone-login.js + account-session.js，GPL-3.0-only），修复错误码 7：
// 旧形态（GET+明文参数、缺官方参数、5 端点连发）被 passport 风控按可疑客户端软拒
// （错误码 7"操作频繁"实为客户端指纹限流），新形态与官方 App 一致：
//   - 发码 POST /passport/mobile/send_code/v1/：form 全套参数（auto_read=0 /
//     account_sdk_source=app / passport_support_flow=captcha,verify / unbind_exist /
//     mix_mode=1）+ mobile/type XOR-0x05 hex 混淆（手机号 +86 前缀）；
//   - 登录单端点 POST /passport/mobile/sms_login/：mobile/code 同样混淆，不再多端点轮询；
//   - Cookie jar（passport_csrf_token 等）跨请求保持 + x-tt-passport-csrf-token 头 +
//     x-tt-store-region 头 + x-tt-token 跟随；
//   - 错误码：7=限频（本地退避 ≥60s，倒计时不代表平台限制已解除）；1104/1105/验证中心
//     决策=人机校验（引导在手机红果 App 获取验证码后填回）；2006=短信发送过于频繁；
//     2003/2004/1203=验证码无效或过期（会话作废）；其余按 description 透出；
//   - 成功判据＝响应 uid + Cookie jar 出现 sessionid（或 x-tt-token），整段 Cookie 交
//     账号服务 applyPhoneLogin 落凭据（账号 jar 持久化 + login-state 同步）；
//   - 发送前本地冷却 60s（成功后按服务端 retry_time）。
// 传输层刻意用独立 axios 实例：不走 requestJson（避免播放设备会话 Cookie 注入污染登录 jar）。
// 通道分流（任务 114 迭代，2026-12-22，用户实测依据）：
//   - +86 大陆 → login-legacy.js（N3urda PhoneLogin.kt 形态 = v1.4.21 发布形态，国内号码
//     实测完整登录成功；本形态国内号码会触发平台上行短信 MFA）；
//   - 境外区码 → 本文件 jackotom form 形态（发码指纹被 passport 正常接受，不再报错误码 7；
//     MFA 上行短信如触发则引导去手机红果 App）。
// 纪律：失败转中文错误；日志与错误文本不得携带 sessionid / 完整手机号等凭据。
'use strict';

const legacy = require('./login-legacy');
const { signedPassportRequest, requestJson, PASSPORT_HOSTS } = require('./app-source');
const { getPlaybackDevice } = require('./playback-device');
const { getAccountService } = require('./account');
const logger = require('../services/logger');

/** 登录验证码 type（官方口径：24=登录验证码；XOR 混淆后随 form 发送） */
const SMS_TYPE = '24';
/** 短信登录端点（新形态单端点，不再多端点轮询） */
const SMS_LOGIN_PATH = '/passport/mobile/sms_login/';
/** 发码端点 */
const SEND_CODE_PATH = '/passport/mobile/send_code/v1/';
/** 单请求超时（毫秒） */
const REQUEST_TIMEOUT = 15000;
/** 发码本地冷却（毫秒）：成功后按服务端 retry_time 覆盖，失败按错误类型收缩 */
const SEND_COOLDOWN_MS = 60000;

/**
 * 官方客户端的参数混淆（XOR 0x05 → hex；mobile/type/code 均按此编码）。
 * @param {string} value - 明文参数值
 * @returns {string} 混淆后的 hex 串
 */
function xorEncode(value) {
    const bytes = Buffer.from(String(value ?? ''), 'utf8');
    const out = Buffer.alloc(bytes.length);
    for (let i = 0; i < bytes.length; i += 1) out[i] = bytes[i] ^ 0x05;
    return out.toString('hex');
}

/**
 * 登录会话 Cookie jar（吸收各次响应 Set-Cookie；成功判据：sessionid/sessionid_ss）。
 */
class CookieJar {
    constructor() { this.values = new Map(); }
    /**
     * 吸收响应 Set-Cookie（数组或单串；同名键按序覆盖）。
     * @param {Object<string,*>|undefined} headers - axios 响应头
     * @returns {void}
     */
    absorb(headers) {
        const raw = headers?.['set-cookie'];
        const lines = Array.isArray(raw) ? raw : raw ? [String(raw)] : [];
        for (const line of lines) {
            const pair = String(line).split(';', 1)[0];
            const at = pair.indexOf('=');
            if (at <= 0) continue;
            this.values.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
        }
    }
    /**
     * 拼接 Cookie 请求头。
     * @returns {string} k=v; k=v 形态（空 jar 返回空串）
     */
    header() {
        return [...this.values].filter(([name, value]) => name && value)
            .map(([name, value]) => `${name}=${value}`).join('; ');
    }
    /**
     * 是否已出现登录会话 Cookie。
     * @returns {boolean} jar 含 sessionid/sessionid_ss 时为 true
     */
    hasSession() {
        return this.values.has('sessionid') || this.values.has('sessionid_ss');
    }
}

/** 登录会话（一个进程一次登录；重新发码即重建 jar，与官方 App 会话语义一致） */
const session = { jar: null, token: '', identity: null, host: PASSPORT_HOSTS[0], mobile: '' };
/** 会话随机 id（官方 App form 内随行的 normal/cold_start 会话标识） */
const sessionEnv = { normal_session_id: '', cold_start_session_id: '' };
/** 发码冷却截止时间（毫秒；发送前拦截，减少触发平台频控） */
let sendCooldownUntil = 0;
/** 平台限频退避截止时间（毫秒；仅减少重复请求，不代表平台限制会在倒计时结束时解除） */
let retryUntil = 0;

/**
 * 剩余限频退避秒数。
 * @returns {number} 剩余秒数（≥0）
 */
function retryRemaining() {
    return Math.max(0, Math.ceil((retryUntil - Date.now()) / 1000));
}

/**
 * 触发平台限频退避（错误码 7）：本地记录截止时间后抛错，绝不轮换身份规避限频。
 * @param {number} seconds - 平台建议的等待秒数（本地强制 ≥60）
 * @returns {never} 恒抛 LOGIN_REJECTED 错误
 */
function rejectRetry(seconds) {
    retryUntil = Date.now() + Math.max(60, seconds) * 1000;
    const remain = retryRemaining();
    throw Object.assign(new Error(
        `平台提示操作过于频繁（错误码 7）。请至少等待 ${remain} 秒后重试；倒计时不代表平台限制已解除，如仍失败可稍后再试或改用扫码登录`,
    ), { code: 'LOGIN_REJECTED', retrySec: remain });
}

/**
 * 构造面向 UI 展示的登录错误（中文文案）。
 * @param {string} message - 中文错误文案
 * @param {{code?: string, suggestAppCode?: boolean}} [extra] - 附加语义（suggestAppCode：建议改用手机 App 获取验证码/扫码登录）
 * @returns {Error} 带 code=LOGIN_FAILED 的错误对象
 */
const loginError = (message, extra = {}) => Object.assign(new Error(message), { code: 'LOGIN_FAILED', ...extra });

/**
 * 区号+号码 → 平台手机号（官方 +区号前缀格式）：
 * 大陆（86）：1 开头 11 位 → `+86` + 11 位；境外：`+区号` + 本地号码（去前导 0），
 * E.164 校验——区号 1~4 位、区号+号码合计 ≤15 位、号码 ≥4 位。非数字字符忽略。
 * @param {string} countryCode - 区号（纯数字；空串按 86 处理）
 * @param {string} number - 本地号码（非数字字符忽略）
 * @returns {string} 平台格式的手机号（+86xxxx / +886 xxx…）
 * @throws {Error} 区号/号码不合格时抛出（文案面向 UI 展示）
 */
function formatMobile(countryCode, number) {
    const cc = String(countryCode ?? '').replace(/\D/g, '') || '86';
    const digits = String(number ?? '').replace(/\D/g, '');
    if (cc === '86') {
        if (!/^1\d{10}$/.test(digits)) throw loginError('请输入 1 开头的 11 位大陆手机号');
        return `+86${digits}`;
    }
    if (cc.length > 4) throw loginError('区号需为 1~4 位数字');
    const local = digits.replace(/^0+/, '');
    if (local.length < 4 || cc.length + local.length > 15) {
        throw loginError('手机号长度不符合国际号码规范（E.164）');
    }
    return `+${cc}${local}`;
}

/**
 * 独立 passport 传输层（不注入播放设备 Cookie；域名白名单内；带响应头回传）。
 * @param {string} url - 签名后的完整地址
 * @param {{headers: Object<string,string>, body: Buffer|null}} signed - 信封
 * @returns {Promise<{status: number, headers: Object<string,*>, data: string}>} 原始响应
 * @throws {Error} 域名不在白名单或网络失败时抛出（统一转中文文案）
 */
async function passportHttp(url, { headers, body }) {
    const axios = require('axios');
    let parsed;
    try { parsed = new URL(url); } catch { throw loginError('登录地址无效'); }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password
        || (parsed.port && parsed.port !== '443')
        || !['fqnovel.com', 'snssdk.com'].some(domain => parsed.hostname === domain || parsed.hostname.endsWith(`.${domain}`))) {
        throw loginError('登录地址不受支持');
    }
    try {
        const response = await axios({
            url: parsed.href, method: 'POST', headers,
            ...(body ? { data: body } : {}),
            timeout: REQUEST_TIMEOUT, maxRedirects: 0, responseType: 'text',
            transformResponse: [data => data],
            maxContentLength: 2 * 1024 * 1024, maxBodyLength: 1024 * 1024,
            validateStatus: () => true,
        });
        return { status: response.status, headers: response.headers || {}, data: response.data || '' };
    } catch (error) {
        logger.warn('Login', `passport 请求失败: ${String(error?.message || '').slice(0, 120)}`);
        throw loginError('登录服务网络请求失败，请检查网络后重试');
    }
}

/**
 * 确保登录会话就绪（设备身份 + jar + 会话随机 id；重新发码时 jar 重建）。
 * @param {{resetCookies?: boolean}} [options] - resetCookies=true 重建 jar（换号/重发码场景）
 * @returns {Promise<Object>} 会话对象（identity/jar/host）
 * @throws {Error} 设备身份不可用时抛出
 */
async function ensureSession({ resetCookies = false } = {}) {
    if (!session.identity) {
        session.identity = await getPlaybackDevice(requestJson);
    }
    if (!sessionEnv.normal_session_id) {
        sessionEnv.normal_session_id = require('node:crypto').randomUUID();
        sessionEnv.cold_start_session_id = require('node:crypto').randomUUID();
    }
    if (!session.jar || resetCookies) {
        session.jar = new CookieJar();
        session.token = '';
    }
    return session;
}

/**
 * 发一次 passport POST form 请求并解析 JSON（jar 吸收 Set-Cookie、跟随 x-tt-token）。
 * @param {Object} activeSession - ensureSession 返回的会话
 * @param {string} apiPath - passport 接口路径（白名单内）
 * @param {Object<string,string>} form - 业务参数（混淆后）
 * @returns {Promise<Object>} 响应 JSON
 * @throws {Error} HTTP 非 200 / JSON 异常 / 网络失败时抛出（中文文案）
 */
async function passportPost(activeSession, apiPath, form) {
    const jarCsrf = activeSession.jar.values.get('passport_csrf_token') || '';
    const csrf = jarCsrf || require('node:crypto').randomBytes(16).toString('hex');
    if (!jarCsrf) {
        activeSession.jar.values.set('passport_csrf_token', csrf);
        activeSession.jar.values.set('passport_csrf_token_default', csrf);
    }
    const signed = signedPassportRequest(apiPath, form, {
        session: sessionEnv,
        identity: activeSession.identity,
        host: activeSession.host,
        csrfToken: csrf,
        token: activeSession.token,
        cookie: activeSession.jar.header(),
    });
    const response = await passportHttp(signed.url, signed);
    if (response.status !== 200) {
        throw loginError(`登录服务暂不可用（HTTP ${response.status}），请稍后重试`);
    }
    activeSession.jar.absorb(response.headers);
    const nextToken = response.headers['x-tt-token'] || response.headers['X-TT-Token'] || '';
    if (typeof nextToken === 'string' && nextToken.trim() && nextToken.length <= 8192) {
        activeSession.token = nextToken.trim();
    }
    let root;
    try { root = JSON.parse(response.data); } catch { throw loginError('登录服务响应异常，请稍后重试'); }
    return root;
}

/**
 * 从响应提取业务 data 子对象（缺省空对象）。
 * @param {Object} root - 响应 JSON
 * @returns {Object} data 子对象
 */
const payloadOf = root => (root?.data && typeof root.data === 'object' ? root.data : {});

/**
 * 平台拒绝 → 中文文案（错误码映射，对齐官方客户端语义）。
 * @param {Object} payload - 响应 data 子对象
 * @param {string} stage - 阶段标签（发码/登录）
 * @returns {never} 恒抛 LOGIN_FAILED/LOGIN_REJECTED 错误
 * @throws {Error} 按 error_code 分类抛出
 */
function throwPassportError(payload, stage) {
    const code = String(payload?.error_code ?? '').trim();
    const description = String(payload?.description || '').trim();
    const detail = `${stage}失败${code ? `；错误码 ${code}` : ''}`;
    if (code === '7') {
        rejectRetry(Number(payload?.retry_time) || 60);
    }
    if (code === '1104' || code === '1105' || payload?.verify_center_decision_conf || payload?.captcha) {
        throw loginError('本次操作触发了平台人机校验，请在手机红果 App 获取验证码后填回此处登录（或改用扫码登录）', { suggestAppCode: true });
    }
    const fixed = {
        2003: '验证码无效或已过期，请核对后重试',
        2004: '验证码已过期，请重新获取',
        // 1203 = 错误次数过多或验证码过期：本次会话已作废，重试旧验证码只会继续失败
        1203: '验证码已失效，请重新获取验证码后再登录',
        2006: '短信发送过于频繁，请稍后再试',
    };
    throw loginError(`${fixed[code] || description || '平台未接受此次登录操作'}（${detail}）`);
}

/**
 * 响应是否成功（message=success 且无 error_code）。
 * @param {Object} root - 响应 JSON
 * @returns {boolean} 成功时为 true
 */
const isPassportOk = (root) => {
    const message = String(root?.message || '').trim().toLowerCase();
    const code = payloadOf(root)?.error_code ?? root?.error_code ?? root?.code;
    return message === 'success' && (code === undefined || code === null || String(code) === '0');
};

/**
 * 发送登录验证码（区码分流入口）：+86 走 legacy 通道（v1.4.21 已验证形态），境外走
 * jackotom form 形态。
 * @param {string} number - 用户输入的本地号码（非数字字符忽略）
 * @param {string} [countryCode='86'] - 区号（纯数字）
 * @returns {Promise<{mobile: string, maskedMobile: string, retrySec: number}>} 平台格式手机号、打码回显与重发倒计时秒数
 * @throws {Error} 号码格式错误、冷却中、限频退避、人机校验或平台拒绝时抛出（中文文案）
 */
async function sendSmsCode(number, countryCode = '86') {
    const cc = String(countryCode ?? '').replace(/\D/g, '') || '86';
    if (cc === '86') return legacy.sendSmsCode(number, '86');
    return sendSmsCodeUpstream(number, cc);
}

/**
 * 发送登录验证码（境外通道，jackotom form 形态）：成功返回平台格式的手机号与倒计时秒数。
 * @param {string} number - 用户输入的本地号码（非数字字符忽略）
 * @param {string} countryCode - 区号（纯数字，非 86）
 * @returns {Promise<{mobile: string, maskedMobile: string, retrySec: number}>} 平台格式手机号、打码回显与重发倒计时秒数
 * @throws {Error} 号码格式错误、冷却中、限频退避、人机校验或平台拒绝时抛出（中文文案）
 */
async function sendSmsCodeUpstream(number, countryCode) {
    const remain = retryRemaining();
    if (remain > 0) rejectRetry(remain);
    const cooldownLeft = Math.max(0, Math.ceil((sendCooldownUntil - Date.now()) / 1000));
    if (cooldownLeft > 0) {
        throw loginError(`获取验证码过于频繁，请等待 ${cooldownLeft} 秒后再试`, { code: 'LOGIN_COOLDOWN', retrySec: cooldownLeft });
    }
    const formatted = formatMobile(countryCode, number);
    const activeSession = await ensureSession({ resetCookies: true });
    session.mobile = formatted;
    // 先落 60s 冷却：无论成功失败都限制重发节奏（成功后按服务端 retry_time 覆盖）
    sendCooldownUntil = Date.now() + SEND_COOLDOWN_MS;
    const root = await passportPost(activeSession, SEND_CODE_PATH, {
        auto_read: '0',
        account_sdk_source: 'app',
        passport_support_flow: 'captcha,verify',
        unbind_exist: '34',
        mix_mode: '1',
        mobile: xorEncode(formatted),
        type: xorEncode(SMS_TYPE),
    });
    if (!isPassportOk(root)) throwPassportError(payloadOf(root), '获取验证码');
    const payload = payloadOf(root);
    const retrySec = Number(payload.retry_time) || 60;
    sendCooldownUntil = Date.now() + Math.max(60, Math.min(600, retrySec)) * 1000;
    const masked = String(payload.mobile || formatted)
        .replace(/^(\+\d{2,4})\d{3,}/, '$1******');
    logger.info('Login', '验证码已下发（官方 form 形态）');
    return { mobile: formatted, maskedMobile: masked, retrySec };
}

/**
 * 验证码换登录态（区码分流入口）：+86 走 legacy 通道，境外走 jackotom form 形态。
 * @param {string} number - 用户输入的本地号码（须与发码时一致）
 * @param {string} code - 用户输入的验证码（4~8 位数字）
 * @param {string} [ticket=''] - 兼容参数（境外通道不使用；legacy 通道作 mobile_ticket 兜底）
 * @param {string} [countryCode='86'] - 区号（须与发码时一致）
 * @returns {Promise<{savedAt: number, user: {user_id: string, name: string, avatar: string}|null, notice: string}>} 凭据保存时间与账号资料
 * @throws {Error} 会话失效/限频/人机校验/验证码错误/平台拒绝时抛出（中文文案）
 */
async function loginWithCode(number, code, ticket = '', countryCode = '86') {
    const cc = String(countryCode ?? '').replace(/\D/g, '') || '86';
    if (cc === '86') return legacy.loginWithCode(number, code, ticket, '86');
    return loginWithCodeUpstream(number, code, ticket, cc);
}

/**
 * 验证码换登录态（境外通道，单端点 /passport/mobile/sms_login/，官方 form 形态）：
 * 成功后经账号服务 applyPhoneLogin 落凭据并返回用户资料。
 * @param {string} number - 用户输入的本地号码（须与发码时一致）
 * @param {string} code - 用户输入的验证码（4~8 位数字）
 * @param {string} [_ticket=''] - 兼容参数（境外通道不使用）
 * @param {string} countryCode - 区号（须与发码时一致，非 86）
 * @returns {Promise<{savedAt: number, user: {user_id: string, name: string, avatar: string}|null, notice: string}>} 凭据保存时间与账号资料
 * @throws {Error} 会话失效/限频/人机校验/验证码错误/平台拒绝时抛出（中文文案）
 */
async function loginWithCodeUpstream(number, code, _ticket = '', countryCode) {
    const remain = retryRemaining();
    if (remain > 0) rejectRetry(remain);
    const smsCode = String(code ?? '').trim();
    if (!/^\d{4,8}$/.test(smsCode)) throw loginError('验证码要 4~8 位数字');
    if (!session.mobile) throw loginError('请先获取验证码');
    const formatted = formatMobile(countryCode, number);
    if (formatted !== session.mobile) throw loginError('手机号与发码时不一致，请重新获取验证码');
    const activeSession = await ensureSession();
    const root = await passportPost(activeSession, SMS_LOGIN_PATH, {
        account_sdk_source: 'app',
        passport_support_flow: 'captcha,verify',
        mix_mode: '1',
        mobile: xorEncode(formatted),
        code: xorEncode(smsCode),
    });
    // 平台要求额外验证（上行短信等 MFA 挑战）：桌面端不支持，引导改走手机 App/扫码
    const data = payloadOf(root);
    if (Array.isArray(data?.verify_ways) && data.verify_ways.length) {
        throw loginError('平台要求额外安全验证（上行短信），请在手机红果 App 完成后重试，或改用扫码登录', { suggestAppCode: true });
    }
    if (!isPassportOk(root)) throwPassportError(data, '短信登录');
    const uidRaw = data?.user_id_str ?? data?.user_id;
    const uid = /^\d{1,30}$/.test(String(uidRaw ?? '').trim()) ? String(uidRaw).trim() : '';
    if (!uid || (!activeSession.jar.hasSession() && !activeSession.token)) {
        logger.warn('Login', `登录未完成：uid=${uid ? '有' : '无'} 会话=${activeSession.jar.hasSession() ? '有' : '无'} token=${activeSession.token ? '有' : '无'}`);
        throw loginError('登录没有成功，平台没有下发登录态，请核对验证码后重试');
    }
    // 成功：整段 Cookie 交给账号服务落凭据（jar 快照持久化 + login-state 同步）
    const cookieLines = [...activeSession.jar.values.entries()].map(([name, value]) => `${name}=${value}`);
    const applied = await getAccountService().applyPhoneLogin(cookieLines);
    if (!applied?.success) throw loginError(applied?.notice || '登录凭据保存失败，请重试');
    session.jar = new CookieJar();
    session.token = '';
    return { savedAt: Date.now(), user: applied.user || null, notice: applied.notice || '' };
}

module.exports = { sendSmsCode, loginWithCode, formatMobile, xorEncode, SMS_TYPE, SMS_LOGIN_PATH, SEND_CODE_PATH };
