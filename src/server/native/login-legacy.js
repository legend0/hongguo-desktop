// SPDX-License-Identifier: GPL-3.0-only
// 手机号+验证码登录（passport Android 域）——大陆 +86 专用通道（任务 114 迭代，2026-12-22 起）。
// 协议直译 N3urda/hongguoTV PhoneLogin.kt（charlie901208/HGTV feat/phone-login，GPL-3.0-only，
// 含 login-lab 实测结论），即 v1.4.21 发布形态——2026-12-21 国内号码实测完整登录成功。
// 境外号码走 login.js（jackotom form 形态）；分流入口在 login.js（countryCode==='86'）。
//   - 发码 GET /passport/mobile/send_code/v1/（type=24 登录验证码），成功回 mobile_ticket；
//   - 验码多端点链：sms_login → sms_login_only → sms_login_continue（form 编码）→
//     validate_code/v1（query 再 form 兜底），每次尝试沿用响应中最新 mobile_ticket；
//     validate_code 是「已登录后校验手机号」的入口，对未登录会话固定回错误码 1
//     （会话过期），因此放到最后兜底；
//   - 成功判据＝Set-Cookie 出现 sessionid；刻意不回发任何 Cookie（实测把发码下发的
//     cookie 带到 sms_login 会被 passport 判 2046，不带时同一请求回 1202 验证码错误）；
//   - 错误码：7=操作频繁（本地退避 ≥60s，倒计时不代表平台限制已解除）；
//     1203=错误次数过多/验证码过期（本次会话作废）；1102=验证码错误可重试；
//     1=会话过期（该端点不适用于未登录换码，继续试下一条）；滑块风控直接拒绝。
//   - 成功后经账号服务 applyPhoneLogin 落凭据（账号 jar 持久化 + login-state 同步）。
// 纪律：失败转中文错误；日志与错误文本不得携带 sessionid / 完整手机号等凭据。
'use strict';

const { signedPassportLegacyRequest: signedPassportRequest, requestJson } = require('./app-source');
const { getAccountService } = require('./account');
const logger = require('../services/logger');

/** 登录验证码 type（login-lab 实测：24=登录验证码；1/3 是绑定/换绑手机号） */
const SMS_TYPE = '24';
/**
 * 验证码换登录态的端点链（顺序即 PhoneLogin.kt VERIFY_ATTEMPTS；form=true 走 POST
 * urlencoded，false 走 GET query。name 仅用于把每步结果带回排障日志）。
 */
const VERIFY_ATTEMPTS = [
    { name: 'sms_login', path: '/passport/mobile/sms_login/', form: true },
    { name: 'sms_login_only', path: '/passport/mobile/sms_login_only/', form: true },
    { name: 'sms_login_continue', path: '/passport/mobile/sms_login_continue/', form: true },
    { name: 'validate_code', path: '/passport/mobile/validate_code/v1/', form: false },
    { name: 'validate_code·form', path: '/passport/mobile/validate_code/v1/', form: true },
];
/** 单请求超时（毫秒） */
const REQUEST_TIMEOUT = 15000;

/** 登录会话状态（一个进程一次登录；重新发码即重置，与 PhoneLogin.kt 实例语义一致） */
const session = { mobile: '', ticket: '', expired: false };
/** 平台限频退避截止时间（毫秒；仅减少重复请求，不代表平台限制会在倒计时结束时解除） */
let retryUntil = 0;
/** 各次尝试累积的 Cookie（响应 Set-Cookie 按序合并；成功判据：出现 sessionid） */
const cookies = new Map();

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
 * @param {{retrySec?: number}} [extra] - 附加语义（retrySec：平台建议等待秒数）
 * @returns {Error} 带 code=LOGIN_FAILED 的错误对象
 */
const loginError = (message, extra = {}) => Object.assign(new Error(message), { code: 'LOGIN_FAILED', ...extra });

/**
 * 区号+号码 → 平台认的手机号（PhoneLogin.kt format 口径）：
 * 大陆（86）：1 开头 11 位，原样发（实测可用）；境外：`+区号 号码`（区号后一个空格，
 * 去掉本地开头的 0）；E.164 校验——区号 1~3 位、区号+号码合计 ≤15 位、号码 ≥4 位。
 * 号码里的空格、横线等非数字字符一律忽略。
 * @param {string} countryCode - 区号（纯数字，1~3 位；空串按 86 处理）
 * @param {string} number - 本地号码（非数字字符忽略）
 * @returns {string} 平台格式的手机号
 * @throws {Error} 区号/号码不合格时抛出（文案面向 UI 展示）
 */
function formatMobile(countryCode, number) {
    const cc = String(countryCode ?? '').replace(/\D/g, '') || '86';
    const digits = String(number ?? '').replace(/\D/g, '');
    if (cc === '86') {
        if (!/^1\d{10}$/.test(digits)) throw loginError('请输入 1 开头的 11 位大陆手机号');
        return digits;
    }
    if (cc.length > 3) throw loginError('区号需为 1~3 位数字');
    const local = digits.replace(/^0+/, '');
    if (local.length < 4 || cc.length + local.length > 15) {
        throw loginError('手机号长度不符合国际号码规范（E.164）');
    }
    return `+${cc} ${local}`;
}

/**
 * 吸收响应 Set-Cookie（数组或单个字符串）到登录会话 cookie 集合（按序覆盖同名键）。
 * @param {Object<string,*>|undefined} headers - axios 响应头
 * @returns {void}
 */
function absorbCookies(headers) {
    const raw = headers?.['set-cookie'];
    const list = Array.isArray(raw) ? raw : raw ? [String(raw)] : [];
    for (const line of list) {
        const pair = String(line).split(';')[0];
        const idx = pair.indexOf('=');
        if (idx <= 0) continue;
        const name = pair.slice(0, idx).trim();
        const value = pair.slice(idx + 1).trim();
        if (name && value) cookies.set(name, value);
    }
}

/**
 * 发一次 passport 登录域签名请求并解析 JSON（响应头带回用于 Set-Cookie/logid）。
 * 刻意不携带任何 Cookie（实测回发发码下发的 cookie 会被判 2046）。
 * @param {string} apiPath - passport 接口路径（白名单内）
 * @param {Object<string,string>} params - 业务参数
 * @param {{form?: boolean}} [options] - form=true 时以 POST + urlencoded 发送
 * @returns {Promise<{data: Object, headers: Object<string,*>}>} 解析后的 JSON 与响应头
 * @throws {Error} 签名失败或网络失败时抛出（统一转中文文案）
 */
async function passportCall(apiPath, params, { form = false } = {}) {
    const signed = signedPassportRequest(apiPath, params, { form });
    try {
        return await requestJson(signed.url, {
            method: signed.method,
            headers: signed.headers,
            ...(signed.body ? { data: signed.body } : {}),
            withHeaders: true,
        }, Date.now() + REQUEST_TIMEOUT);
    } catch (error) {
        logger.warn('Login', `passport 请求失败: ${error?.code || '-'} ${String(error?.message || '').slice(0, 120)}`);
        throw loginError('登录服务网络请求失败，请检查网络后重试');
    }
}

/**
 * 从响应载荷提取 data 子对象（缺省空对象）。
 * @param {Object} reply - passport 响应 JSON
 * @returns {Object} data 子对象
 */
const payloadOf = reply => (reply?.data && typeof reply.data === 'object' ? reply.data : {});

/**
 * 平台错误码 7（操作频繁）统一处理：命中即本地退避并抛错。
 * @param {Object} payload - 响应 data 子对象
 * @returns {void}
 */
function checkRateLimited(payload) {
    if (Number(payload.error_code) === 7) rejectRetry(Number(payload.retry_time) || 60);
}

/**
 * 平台拒绝描述（description 优先，缺省回退文案）。
 * @param {Object} payload - 响应 data 子对象
 * @param {string} fallback - description 缺省时的回退文案
 * @returns {string} 中文错误文案
 */
const describe = (payload, fallback) => (String(payload.description || '').trim()
    ? `${String(payload.description).trim()}（错误码 ${payload.error_code ?? '-'}）` : fallback);

/**
 * 发送登录验证码（type=24）：成功返回平台格式的手机号与倒计时秒数。
 * @param {string} number - 用户输入的本地号码（非数字字符忽略）
 * @param {string} [countryCode='86'] - 区号（纯数字；本通道仅 +86 分流调用）
 * @returns {Promise<{mobile: string, maskedMobile: string, retrySec: number}>} 平台格式手机号、打码回显（如 +886******23）与重发倒计时秒数
 * @throws {Error} 号码格式错误、限频退避中、滑块风控或平台拒绝（error_code/description 带回）时抛出
 */
async function sendSmsCode(number, countryCode = '86') {
    const remain = retryRemaining();
    if (remain > 0) rejectRetry(remain);
    const mobile = formatMobile(countryCode, number);
    session.mobile = mobile;
    session.ticket = '';
    session.expired = false;
    cookies.clear();
    const { data, headers } = await passportCall('/passport/mobile/send_code/v1/', { mobile, type: SMS_TYPE });
    const payload = payloadOf(data);
    absorbCookies(headers);
    // 风控要求滑块验证：桌面端没法做，也不去绕它
    if (payload.verify_center_decision_conf) {
        throw loginError('平台要求先完成滑块验证，当前桌面登录流程不支持，请改用扫码登录');
    }
    checkRateLimited(payload);
    if (data?.message !== 'success') {
        logger.warn('Login', `发码被拒：${describe(payload, '未知原因')} logid=${headers?.['x-tt-logid'] || '-'}`);
        throw loginError(describe(payload, '验证码没发出去，请稍后重试'));
    }
    session.ticket = String(payload.mobile_ticket || '');
    const retrySec = Number(payload.retry_time) || 60;
    logger.info('Login', `验证码已下发${session.ticket ? '（mobile_ticket 已取得）' : '（响应缺 mobile_ticket，验码将以无票据参数尝试）'}`);
    return { mobile, maskedMobile: String(payload.mobile || mobile), retrySec };
}

/**
 * 验证码换登录态：沿端点链逐一尝试（每次沿用响应中最新 mobile_ticket），任一响应
 * 的 Set-Cookie 出现 sessionid 即成功；成功后经账号服务落凭据并返回用户资料。
 * @param {string} number - 用户输入的本地号码（须与发码时一致）
 * @param {string} code - 用户输入的验证码（4~8 位数字）
 * @param {string} [ticket=''] - 外部传入的 mobile_ticket（会话缺票据时兜底）
 * @param {string} [countryCode='86'] - 区号（须与发码时一致；本通道仅 +86 分流调用）
 * @returns {Promise<{savedAt: number, user: {user_id: string, name: string, avatar: string}|null, notice: string}>} 凭据保存时间与账号资料
 * @throws {Error} 会话失效/限频/验证码错误/全部端点未下发登录态时抛出（中文文案）
 */
async function loginWithCode(number, code, ticket = '', countryCode = '86') {
    const remain = retryRemaining();
    if (remain > 0) rejectRetry(remain);
    const smsCode = String(code ?? '').trim();
    if (!/^\d{4,8}$/.test(smsCode)) throw loginError('验证码要 4~8 位数字');
    if (session.expired) throw loginError('本次登录会话已失效，请重新获取验证码');
    if (!session.mobile) throw loginError('请先获取验证码');
    const mobile = formatMobile(countryCode, number);
    if (mobile !== session.mobile) throw loginError('手机号与发码时不一致，请重新获取验证码');
    if (!session.ticket && String(ticket ?? '').trim()) session.ticket = String(ticket).trim().slice(0, 4096);

    let params = { mobile, code: smsCode, type: SMS_TYPE, mobile_ticket: session.ticket };
    const failures = [];
    for (const attempt of VERIFY_ATTEMPTS) {
        let data, headers;
        try {
            ({ data, headers } = await passportCall(attempt.path, params, { form: attempt.form }));
        } catch (error) {
            failures.push({ step: attempt.name, error: String(error?.message || '请求失败') });
            continue;
        }
        absorbCookies(headers);
        if (cookies.has('sessionid')) break;
        const payload = payloadOf(data);
        // 平台会在每次尝试后下发新的 mobile_ticket，后续端点沿用最新值
        const fresh = String(payload.mobile_ticket || '').trim();
        if (fresh) {
            session.ticket = fresh;
            params = { ...params, mobile_ticket: fresh };
        }
        const errorCode = Number(payload.error_code) || 0;
        checkRateLimited(payload);
        if (errorCode === 0 || errorCode === 1) {
            // 1 = 会话过期：这条端点不适用于「未登录换验证码」，继续试下一条
            if (errorCode === 1) failures.push({ step: attempt.name, error: '会话过期（错误码 1）' });
            continue;
        }
        if (errorCode === 1203) {
            // 1203 = 错误次数过多或验证码过期：本次会话作废，继续提交只会更糟
            session.expired = true;
            session.ticket = '';
            cookies.clear();
            throw loginError(describe(payload, '错误次数过多或验证码过期，请重新获取验证码'));
        }
        throw loginError(describe(payload, `验证码校验失败（错误码 ${errorCode}）`));
    }
    if (!cookies.has('sessionid')) {
        logger.warn('Login', `登录未完成：${JSON.stringify(failures)}`);
        throw loginError('登录没有成功，平台没有下发登录态，请核对验证码后重试');
    }
    // 成功：整段 Cookie 交给账号服务落凭据（jar 快照持久化 + login-state 同步）
    const cookieLines = [...cookies.entries()].map(([name, value]) => `${name}=${value}`);
    const applied = await getAccountService().applyPhoneLogin(cookieLines);
    if (!applied?.success) throw loginError(applied?.notice || '登录凭据保存失败，请重试');
    cookies.clear();
    return { savedAt: Date.now(), user: applied.user || null, notice: applied.notice || '' };
}

module.exports = { sendSmsCode, loginWithCode, formatMobile, SMS_TYPE, VERIFY_ATTEMPTS };
