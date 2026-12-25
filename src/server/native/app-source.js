// SPDX-License-Identifier: GPL-3.0-only
// Signing and Spade algorithms adapted from woshishiq1/drpys
// commit 22261adfa31435e3b3ef5a730b8a2a75bcaf1715, spider/js/红果果[短].js,
// via N3urda/hongguoTV eea73e6a45569a2cbbb9440f7cd5290c459b0b70.
// Changes: registered in-memory playback identity; pure JS SM3;
// bounded HTTPS transport; exact episode matching; supported codec selection.
// Crypto tables and SDK protocol constants below are not user credentials.
// 任务 64：播放地址获取已整体迁移至 src/server/play（v5 移动端签名，PR#106），
// 本文件仅保留搜索/目录/元数据/登录域的 v3 签名、传输层（requestJson）与
// 详情/分集域（hongguo.js 复用）的 legacy playbackRequest。
const crypto = require('node:crypto');
const { gzipSync } = require('node:zlib');
const logger = require('../services/logger');
const { getPlaybackDevice, DEFAULT_PROFILE } = require('./playback-device');
const loginState = require('./login-state');
const { deviceKey } = require('./device-session');
// 播放取址门面（fetchAppPlayUrl/clearEntryCache/isHevcCodec/shortplayRequest）
const play = require('../play');
// 与播放模块共享的传输/编码工具（jsonBody/checkedUrl/buildUa/VIDEO_UA）
const { buildUa, VIDEO_UA, jsonBody, checkedUrl } = require('../play/util');

// 端点 origin 集中参数化（对照风控分析文档 §六.7）：TTNet 会整体迁域，迁域时
// 表现为「全量 200+0」，届时只需改这里并重新抓包对齐，不必散改各处常量。
// 播放域端点阶梯已随任务 64 迁至 src/server/play/upstream.js（VIDEO_APIS/SHORTPLAY_APIS）
const ORIGINS = {
    comment: 'https://api5-normal-sinfonlineb.fqnovel.com',
    search: 'https://api5-normal-sinfonlinea.fqnovel.com',
};
const sm3 = require('./sm3');
const { PlayerSigner } = require('./argus');
const localId = () => String(1000000000000000n + BigInt('0x' + crypto.randomBytes(6).toString('hex')));
const PROCESS_NONCE = crypto.randomBytes(18).toString('base64url');
const PROCESS_STARTED = Date.now();
const SEARCH_API = `${ORIGINS.search}/reading/bookapi/search/tab/v`;
const SEARCH_UA = buildUa(DEFAULT_PROFILE, '72232');
/** 设备 query 参数的机型部分（覆盖 DEVICE 常量中的固定机型字段，保持与注册档案一致） */
function deviceQuery(profile) {
    return {
        device_type: profile.model, device_brand: profile.brand,
        resolution: `${profile.width}*${profile.height}`, dpi: String(profile.dpi),
        os_version: profile.osVersion, os_api: String(profile.osApi),
    };
}
const DEVICE = {
    ac: 'wifi', channel: 'update_64', aid: '8662', app_name: 'novelread',
    version_code: '71332', version_name: '7.1.3.32', device_platform: 'android', os: 'android',
    ssmix: 'a', device_type: DEFAULT_PROFILE.model, device_brand: DEFAULT_PROFILE.brand, language: 'zh', os_api: '36',
    os_version: '16', manifest_version_code: '71332', resolution: '1280*2772', dpi: '520',
    update_version_code: '71332', host_abi: 'arm64-v8a', dragon_device_type: 'phone', pv_player: '71332',
    compliance_status: '0', need_personal_recommend: '1', player_so_load: '1', is_android_pad_screen: '0',
};
// 详情/分集域请求头参数（v04.10.03 播放版本号；hongguo.js 复用 legacy playbackRequest）
const PLAYBACK_DEVICE = { ...DEVICE, version_code: '74332', version_name: '7.4.3.32',
    manifest_version_code: '74332', update_version_code: '74332', pv_player: '74332' };
function md5(value) { return crypto.createHash('md5').update(value).digest('hex').toUpperCase(); }
// 签名对 query 字节级敏感：python urllib.parse.quote 的 ['!'*'()'] 兜底编码行为须保持一致
// （搜索/元数据/详情域专用；播放域 v5 编码在 src/server/play/v5-sign.js encodeValues）
function pythonUrlEncode(values) {
    return Object.entries(values).map(([key, value]) => {
        const encode = (item) => encodeURIComponent(String(item == null ? '' : item))
            .replace(/[!'()]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
        return `${encode(key)}=${encode(value)}`;
    }).join('&');
}

function u32(value) { return Number(value) >>> 0; }
function rol32(value, count) { const n = count & 31; const x = u32(value); return u32((x << n) | (x >>> (32 - n))); }
function ror32(value, count) { const n = count & 31; const x = u32(value); return u32((x >>> n) | (x << (32 - n))); }
function ror64(value, count) { const n = BigInt(count) & 63n; const x = BigInt.asUintN(64, BigInt(value)); return BigInt.asUintN(64, (x >> n) | (x << (64n - n))); }
function le32(value) { const b = Buffer.alloc(4); b.writeUInt32LE(u32(value)); return b; }
function be32(value) { const b = Buffer.alloc(4); b.writeUInt32BE(u32(value)); return b; }
function zigzag(value) { const n = BigInt(value); return n < 0n ? ((-n) * 2n - 1n) : n * 2n; }
function varint(value) { let n = BigInt(value); const out = []; while (n > 127n) { out.push(Number((n & 127n) | 128n)); n >>= 7n; } out.push(Number(n)); return Buffer.from(out); }
function protoField(tag, value, type = 'string') {
    if (value === undefined || value === null || value === '') return Buffer.alloc(0);
    if (type === 'bytes' || type === 'string' || type === 'message') {
        const body = type === 'bytes' ? Buffer.from(value) : type === 'message' ? value : Buffer.from(String(value));
        return Buffer.concat([varint((BigInt(tag) << 3n) | 2n), varint(body.length), body]);
    }
    if (type === 'float') { const body = Buffer.alloc(4); body.writeFloatLE(Number(value)); return Buffer.concat([varint((BigInt(tag) << 3n) | 5n), body]); }
    return Buffer.concat([varint(BigInt(tag) << 3n), varint(type === 'sint' ? zigzag(value) : value)]);
}
function proto(fields) { return Buffer.concat(fields.map(([tag, value, type]) => protoField(tag, value, type))); }
function getIv(iv, data) { let value = u32(iv); for (let i = 0; i < data.length; i += 1) { if ((i & 1) === 0) value = u32((value >>> 4) ^ value ^ (value << 6) ^ data[i]); else value = u32(~((value >>> 7) ^ value ^ (data[i] | (value << 12)))); } return value; }
function sumMd5(data) { let check = 0x20220420; for (let i = 0; i < 12; i += 1) { const temp = (i & 1) === 0 ? (check >>> 3) ^ check : (check >>> 5) ^ check; check = (i & 1) === 0 ? data[i] ^ (check << 7) : data[i] | (check << 11); if ((i & 1) !== 0) check = ~check; check = u32(check ^ temp); } return u32((check | 4) ^ 0x1000000); }
const BRANCH2_SV = [0xa7aefe20,0x7149f1d6,0x47e4ca07,0xe9b58f67,0x93b924de,0xc614d0f5,0x38afe0ef,0xb2bbad73,0xe24444c3,0x9d3aec9b,0xdf7b37e4,0xd8b16d40,0xf8ac31b8,0x76b9a90b,0x31d833ee,0x953fce64,0x353595a4,0x4609c13b,0x36925008,0x8c6d0925,0x5df5c177,0x1cfbf52b,0x8a4fa7f0,0x114ca35e,0x8193f984,0x7a7a8733,0x316ab4d5,0x3c20cfc9,0xa6d84453,0x3a18500c,0x798ec47a,0x97a76b28,0x66c4ff96,0x51716443,0xdd2fc3b,0xb5696da7,0xbbeb3ac5,0x5c53d204,0xd32608ce,0x7279b9ec,0xf4188ecf,0xf7d793db,0x332cc491,0xab76ae15,0x9bebe727,0x18a01384,0x5be9f8a7,0x5f90a754,0x39b663c0,0x36673c83,0x7c92f514,0x9d7d94d7,0xe2e8d9aa,0x5f7e9ea9,0x7abd4551,0x569e05da,0x40a25632,0x3df5a9a5,0xbab37d80,0x454286dc,0x3f5d4e78,0x3d7b75d,0xb1fe4af7,0xa5ab26a3];
const BRANCH2_ORDERS = Buffer.from('0f0704000908030a060b050d0e010c020f05080c0009020103070e060b0a0d04060500070c000a04080f010b0d09020e060b02050403080101070a000d0c090e0d070e0f0b0208030c0509010004060a0d0902060f0b0a040807000c0503010e0c090f07060f030e020d0405010b0a000c050a090e0802040407030f01060b000b0f0408020a0700090d06010e03050c0b060a0508020c03070f0e090d0001040906080f050800040a0b030d01020c0e090d0c0604070a03030f00080105020e01000d0f090a0b0e0402080703060c0501080a0c0f0905060b000304020e070d04080f000c0f0e0d0a01060207090503040205080d0b0a0606000e0f070c09030a08040f000b01060d0c0709030e05020a070b050f00020e0108030d0c0609040d070f08050f06040b0a0e0c090002030d0c020704010b0e0e08060f09050003','hex');
function md5V3Step(kind, a, b, c, d, m, shift, constant) { let f; if (kind === 0) f = (b & c) | ((~b) & d); else if (kind === 1) f = (b & d) | (c & (~d)); else if (kind === 2) f = b ^ c ^ d; else f = c ^ (b | (~d)); return u32(b + rol32(u32(a + f + m + constant), shift)); }
function md5SumV3(message, countV2, orders, countV1) {
    const sv = BRANCH2_SV.map((value) => ror32(value, countV1)); const start = [ror32(0x79e0f2fb, countV2), ror32(0xc8b52570, countV2), ror32(0xebc2f8cd, countV2), ror32(0x7c104d93, countV2)]; const endCount = (countV2 + 6) & 255; const end = [ror32(0x19be4866, endCount), ror32(0xe85986b4, endCount), ror32(0xe19b326e, endCount), ror32(0x71d1d7d4, endCount)]; const m = []; for (let i = 0; i < 16; i += 1) m.push(message.readUInt32LE(i * 4)); let [a,b,c,d] = start;
    const run = (kind, order, shifts, offset) => { for (let i = 0; i < 16; i += 1) { const phase = i & 3; const next = phase === 0 ? md5V3Step(kind,a,b,c,d,m[orders[offset + i]],shifts[i],sv[offset + i]) : phase === 1 ? md5V3Step(kind,d,a,b,c,m[orders[offset + i]],shifts[i],sv[offset + i]) : phase === 2 ? md5V3Step(kind,c,d,a,b,m[orders[offset + i]],shifts[i],sv[offset + i]) : md5V3Step(kind,b,c,d,a,m[orders[offset + i]],shifts[i],sv[offset + i]); if (phase === 0) a = next; else if (phase === 1) d = next; else if (phase === 2) c = next; else b = next; } };
    run(0, orders, [7,12,17,22,7,12,17,22,7,12,17,22,7,12,17,22], 0);
    run(1, orders, [5,9,14,20,5,9,14,20,5,9,14,20,5,9,14,20], 16);
    run(2, orders, [4,11,16,23,4,11,16,23,4,11,16,23,4,11,16,23], 32);
    run(3, orders, [6,10,15,21,6,10,15,21,6,10,15,21,6,10,15,21], 48);
    const ret = Buffer.alloc(16); ret.writeUInt32LE(u32((start[0] + a) ^ end[0]), 0); ret.writeUInt32LE(u32((start[1] + b) ^ end[1]), 4); ret.writeUInt32LE(u32((start[2] + c) ^ end[2]), 8); ret.writeUInt32LE(u32((start[3] + d) ^ end[3]), 12); return Buffer.concat([ret, le32(sumMd5(ret))]);
}
function branch2F13(iv, querySm3, bodyMd5, tsBytes, khronos) { const v = (iv & 13) * 86; const ivV0 = ((v >>> 15) & 255) + ((v >>> 8) & 255); const n1 = [0x8980f29b,0xeb549c7f,0xb08726db,0xd40cb5e6,0xe8f559e4][ivV0]; const countV1 = (n1 + khronos + 1) & 255; const countV2 = u32(n1 + khronos); const shift = (countV2 + 5) & 7; const seed = [0x84,0x96,0x77,0x9d,0xd4,0x15,0x0b,0xf8]; const pad = Buffer.from(seed.map((value) => ((value | (value << 8)) >> shift) & 255)); const input = Buffer.concat([querySm3,bodyMd5,tsBytes,pad,Buffer.from('a0010000','hex')]); return md5SumV3(input,countV2,BRANCH2_ORDERS.subarray(ivV0 << 6,(ivV0 + 1) << 6),countV1); }
function bxor(a, b) { const out = Buffer.alloc(Math.min(a.length, b.length)); for (let i = 0; i < out.length; i += 1) out[i] = a[i] ^ b[i]; return out; }
function hashF13(querySm3, bodyMd5, tsBytes, khronos) {
    const iv = getIv(getIv(getIv(0x20230928, querySm3), bodyMd5), tsBytes); const low = iv & 15; const ivV0 = (low * 171) >> 9; const branch = low - ivV0 * 3;
    if (branch === 2) return branch2F13(iv, querySm3, bodyMd5, tsBytes, khronos);
    if (branch !== 0) return Buffer.concat([querySm3.subarray(0, 16), bodyMd5, le32(sumMd5(Buffer.concat([querySm3, bodyMd5]))) ]);
    const ivV1List = [0xc4a78580, 0xb3c0fd39, 0xc58c5686, 0xc9aa3ba7, 0xf5a7adf2, 0x963c2ed1]; const ivV1 = ivV1List[ivV0]; const countV1 = (ivV1 + khronos + 1) & 255; const countV2 = u32(ivV1 + khronos);
    const tt02 = [0xebb64faf,0x7aadcc2,0xcf3187bf,0xe01138ff,0x6d0bfcff,0x5a30a3be,0xb41ad638,0x34180eb8,0xf233eb6f,0xb1a584cc,0xccc30dc7,0x47d1db51,0xd55653de,0x70a84fa1,0x57473c12,0xf76f0288,0x2c077f0a,0xda0dcad0,0xfbb86f6c,0xfdc4cf00,0x688a020d,0xe676c6a6,0x8cd6338b,0x1a3c8d0e,0xcce8b06b,0x6ad0ed0b,0xa0522717,0xdc71ac83,0x2285db71,0xd5b4dda6,0x736f8650,0x6560306c,0x617ce2a6,0xe423417e,0xa40e143,0x544e4032,0x88dffb2a,0x716c1ae0,0x4c467a88,0x5b23bb3,0xe1d0b866,0xbaa3dcb8,0xae3374d3,0xc3381a50,0x1702f75b,0xfe6da368,0xf0b4cf48,0x4e0ffbb8,0x72aad10d,0x26c53a3d,0xf2bce0f6,0xb4557581,0x4a257fdd,0x8c3182a2,0xab0b3b86,0x3d5dfb14,0x4f103634,0xd37b52d7,0x444eff16,0xeb0a33d1,0x6ca86f6e,0x284ba7,0x8387cfa,0x5fb37586];
    const tt = tt02.map((value) => ror32(value, countV1)); const n0 = (countV2 + 2) & 7; const seed = [0xfa,0x45,0x61,0xd7]; const pad = Buffer.from(seed.map((value) => ((value | (value << 8)) >> n0) & 255));
    const data = Buffer.concat([querySm3, bodyMd5, tsBytes, pad, Buffer.from('00000000000001a0','hex')]); const di = []; for (let i = 0; i < data.length; i += 4) di.push(data.readUInt32BE(i)); let di0 = di[0]; for (let i = 0; i < 112; i += 1) { const di1 = di[i + 1]; const di14 = di[i + 14]; const r1 = rol32(di1, 14) ^ rol32(di1, 25) ^ (di1 >>> 3); const r2 = rol32(di14, 13) ^ rol32(di14, 15) ^ (di14 >>> 10); di.push(u32(di0 + di[i + 9] + r1 + r2)); di0 = di1; }
    const init = [0x7aba4fc8,0x67166507,0x6403fa00,0x340f512f,984304912,3005047866,2874125293,2152413264].map((v) => ror32(v, countV2 & 31)); const chosen = [[101,5,7,6,3,2,1,0,5,4,3],[96,0,6,7,5,3,2,1,5,4,4],[96,7,6,2,1,4,0,5,4,3,5],[99,3,6,2,4,5,1,0,0,7,6],[96,0,5,6,7,3,1,2,5,4,4],[100,2,0,3,5,4,6,7,2,1,5]][ivV0]; let d = init.slice(); for (let i = 0; i < chosen[0]; i += 1) { const base = ivV1 + i; const n0v = di[base & 127]; const n1 = ((d[chosen[3]] ^ d[chosen[4]]) & d[chosen[1]]) ^ d[chosen[3]]; const n2 = rol32(d[chosen[1]],26)^rol32(d[chosen[1]],21)^rol32(d[chosen[1]],7); const n4 = u32(n0v+n1+n2+tt[base&63]+d[chosen[5]]); const n5=rol32(d[chosen[2]],30)^rol32(d[chosen[2]],19)^rol32(d[chosen[2]],10); const n6=(d[chosen[2]]&d[chosen[6]])|((d[chosen[2]]|d[chosen[6]])&d[chosen[7]]); const n7=u32(n5+n6); const old=d[chosen[9]]; d.unshift(d.pop()); d[chosen[10]]=u32(n7+n4); d[chosen[8]]=u32(old+n4); }
    const ret = Buffer.alloc(32); for (let i = 0; i < 8; i += 1) ret.writeUInt32BE(u32(d[i]+init[i]), i*4); const folded = bxor(ret.subarray(0,16), ret.subarray(16)); folded.copy(ret,0); return Buffer.concat([ret.subarray(0,16), le32(sumMd5(ret.subarray(0,16)))]);
}
function reverseBits(value) { let result = 0; for (let i = 0; i < 8; i += 1) result = (result << 1) | ((value >> i) & 1); return result; }
function rc4Gorgon(data, key) {
    const s = Array.from({ length: 256 }, (_v, i) => i); let j = 0;
    for (let i = 0; i < 256; i += 1) { j = (j + s[i] + key[i % key.length]) & 255; s[i] = s[j]; }
    let i = 0; j = 0;
    return Buffer.from(data.map((value) => { i += 1; const x = s[i]; j += x; const y = s[j & 255]; s[i] = y; return value ^ s[(y + y) & 255]; }));
}
function xGorgon(query, body, timestamp, random) {
    const sdk = Buffer.alloc(4); sdk.writeUInt32LE(67503104);
    const input = Buffer.concat([crypto.createHash('md5').update(query).digest().subarray(0, 4), body ? crypto.createHash('md5').update(body).digest().subarray(0, 4) : Buffer.alloc(4), Buffer.alloc(4), sdk, be32(timestamp)]);
    const key = [0x4a, 0x40, 0x16, (random >> 8) & 255, 0x47, 0x6c, 0x01, random & 255]; const out = rc4Gorgon([...input], key);
    for (let i = 0; i < out.length; i += 1) { let value = out[i]; value = ((value >> 4) | (value << 4)) & 255; const next = i + 1 < out.length ? out[i + 1] : out[0]; out[i] = (~(reverseBits((next ^ value) & 255) ^ 20)) & 255; }
    return Buffer.concat([Buffer.from('8404', 'hex'), Buffer.from([random & 255, (random >> 8) & 255, 0x40, 0x01]), out]).toString('hex');
}
function deviceProto(deviceId, profile = DEFAULT_PROFILE) { return proto([[1,1,'sint'],[2,2,'sint'],[3,'8662'],[4,deviceId],[5,PROCESS_NONCE],[6,'!noperm!'],[7,-888888,'sint'],[8,-888888,'sint'],[9,3,'sint'],[10,-888888,'sint'],[11,'!notset!'],[12,'Asia/Shanghai,8'],[13,'zh_CN'],[14,4,'sint'],[16,0,'float'],[17,0,'float'],[18,0,'float'],[19,0,'float'],[20,0,'float'],[21,0,'float'],[22,profile.osVersion],[23,41,'sint'],[24,36,'sint'],[25,PROCESS_STARTED,'sint'],[26,PROCESS_STARTED,'sint'],[27,PROCESS_STARTED,'sint'],[28,PROCESS_STARTED,'sint'],[29,-1,'sint'],[30,profile.model],[31,profile.brand],[32,profile.model],[33,profile.model],[34,profile.company],[35,profile.brand],[36,profile.brand],[38,31,'sint']]); }
const SBOX = Buffer.from('+n0Ia5xZs0sEXznQOEqRmQBnpiCf9U2Ccybu3xhmgzOAAxn72f6uqqmwUsYL83klTni0NqxdGieeiNu9PGPsSRXBMB/cuFbUbM3KCUPINaPvHvSW0vwOcnuUhNHqRVpiAj/TEoE0K91+5ijypUYTATsh9mE3KSoN7Yyvv51cuyR2D3XkU4nhmI2xmmVwT1RMWKtub4sjxAcRDLrPoKSO2AU9FLLadMPX577Wf95IFj6FkKFVt3dCIsmGUC4X+WQxLJvxbRxEaOPpqJOXyzJX6+Vxaq3AzMfF/WAdoi1Hp+JRaV56zgpBtpWP97mH4DoGEIq1+FvV8LyS/3wvwugbQOwb2r26mJEMsiuDQTRn+wrYdrVGBVlhI3WQhyrjUBVMrLF5667llUcEaPCGPVGLD8qO5LlO8hKCvA7V9+8oJc9bXelqVQLhM76T5/WtnT45JKji+hdX0HoNCDDWuKON/QeaxB5uImSX0h2wv0VmP2zd2yeApxHcpsVS+MC2yFwAc2B7oBkTqsk1SEvTpM2fmfMQREBUfin0Bh+iq6EvPPavhWI2IX9e3yAas7Tm/3KEj2UmlFp36kN4x0rMLBRrxuh0U/zUHM4xcAMYjJY4MonxOl/X+alpt2M3WMI7w3HLnpIBigtNiJu7T21v4P6lSd5WFgntnMEt7oF92XzRLkJbTcGmXepE/UVOG6E/0YnhfS+q26utWcuxzpooyeD2cDlK1/8w9d28VzsRjbLuALbmGlp8+d7EzS6Au7lMpZ+ECMZvQmzwJ+eLOpxR+2chdUExp8ogQyq3v9l68rX4jCwjg0+PYKAEEzcU4wHFY2ZcdIHfWL1okD3SszT0GZMyKdZJrg1L2AeerB4tC0C4crp2EHGo5FYdSP7lwkeR2ocmnR+Ia8CYviUJlzOjhRZef9xuVOn3qcjow3fQgivsAmKKkg4+sA8F8/GWeDiGNhg8JM8KtFPMYWWkx5TVFX5t73kiNRJqjlIGVXtGZFCV4gzt0xcDopuZ6xz8r9Rzafpf9ywev8jh8592gHFIqpStZPuJxmDDMrNN0uBE3V+oscdoIzTJbRJ/t+sVvqnReJOgDJKk10fjisJwqyZBmnmn2BSFj8BvVtCMEbkuPOKdzw7eA11GPs04Qw8zWtkaZWwiO/wwpojqN6K0jY5RnNZA7vn4hPSul+nKCkVnVwQvg1zVxcSCtqORmB9KrJaBbssbCQivGJVJfVTt+hYxOtq4ZvWl8f4QAQZ0zGPffCgl9s6yT4vlvIdpu4YhBwA25wtQWZsc6GJYGWHyvSdeuh3mmUI9DSq13Fsp8C1MU3tqc04/df9LoTUXVXI5INOw/e8C7Hd+5CvbkMEFnnrUUmskEw==','base64');
function xorBytes(a, b) { const out = Buffer.from(a); for (let i = 0; i < out.length; i += 1) out[i] ^= b[i % b.length]; return out; }
function matrix(bytes) { return Array.from({ length: 4 }, (_v, i) => Array.from(bytes.subarray(i * 4, i * 4 + 4))); }
function flat(rows) { return Buffer.from(rows.flat()); }
function aesMix(rows) { for (let i = 0; i < 4; i += 1) { const t=rows[0][i]^rows[1][i]^rows[2][i]^rows[3][i]; const u=rows[0][i]; const xt=(x)=>((x<<1)^((x&128)?0x1b:0))&255; rows[0][i]^=t^xt(rows[0][i]^rows[1][i]); rows[1][i]^=t^xt(rows[1][i]^rows[2][i]); rows[2][i]^=t^xt(rows[2][i]^rows[3][i]); rows[3][i]^=t^xt(rows[3][i]^u); } }
class AesV3 {
    constructor(key, khronos) { this.wordSize=khronos&3; this.box=SBOX.subarray(this.wordSize*256,(this.wordSize+1)*256); this.con=[[1,0,2,3],[1,3,0,2],[0,1,3,2],[1,0,2,3]][this.wordSize]; this.con2=[[1,0,2,3],[2,0,3,1],[0,1,3,2],[1,0,2,3]][this.wordSize]; this.order=[[0,9,14,11,4,13,2,7,8,1,6,15,12,5,10,3],[0,9,14,15,4,13,2,7,8,1,6,3,12,5,10,11],[0,9,14,7,4,13,2,11,8,1,6,3,12,5,10,15],[0,9,14,11,4,13,2,7,8,1,6,15,12,5,10,3]][this.wordSize]; const init=[0xca025ddc,0x823dc546,0xc9420583,0xc298225f][this.wordSize]; const initial=Buffer.alloc(16); for(let i=0;i<4;i+=1)initial.writeUInt32LE(init,i*4); const mk=xorBytes(initial,key); const expanded=Buffer.concat([mk,Buffer.alloc(32)]); let rounds=8; for(let i=4;i<12;i+=1){let at=4*(i-1);let a=expanded[at],b=expanded[at+1],c=expanded[at+2],d=expanded[at+3];if((i&3)===0){const t=(u32(init>>((rounds&24)))^this.box[b])&255;b=this.box[c];c=this.box[d];d=this.box[a];a=t;}rounds+=2;expanded[at+4]=a^expanded[at-12];expanded[at+5]=b^expanded[at-11];expanded[at+6]=c^expanded[at-10];expanded[at+7]=d^expanded[at-9];} this.keys=Array.from({length:12},(_v,i)=>Array.from(expanded.subarray(i*4,i*4+4))); }
    add(rows,key) { for(let i=0;i<4;i+=1) for(let j=0;j<4;j+=1) rows[i][j]^=key[i][j]; }
    addCon(rows, keys) { for(let i=0;i<4;i+=1) for(let j=0;j<4;j+=1) rows[i][j]^=keys[i][this.con2[j]]; }
    sub(rows) { for(let i=0;i<4;i+=1) for(let j=0;j<4;j+=1) rows[i][j]=this.box[rows[i][j]]; const old=rows.map((x)=>x.slice()); for(let i=0;i<4;i+=1) rows[i]=old[this.con2[i]]; }
    shift(rows) { const b=flat(rows); for(let i=0;i<16;i+=1) rows[Math.floor(i/4)][i%4]=b[this.order[i]]; }
    shiftCon(rows) { const old=rows.map((x)=>x.slice()); for(let i=0;i<4;i+=1) rows[i]=this.con2.map((x)=>old[i][x]); }
    block(value) { const rows=matrix(value); this.addCon(rows,this.keys.slice(0,4)); for(let i=1;i<3;i+=1){this.sub(rows);this.shift(rows);if(i===1){this.shiftCon(rows);aesMix(rows);}this.addCon(rows,this.keys.slice(i*4));}this.add(rows,this.keys.slice(4));return flat(rows); }
    encrypt(data, iv) { const source=Buffer.from(data); const plaintext=Buffer.alloc(32); for(let i=0;i<31;i+=1){const at=i*8;const n0=(source[at]>>4)&2;const n1=n0|(source[at+1]&64);const n2=n1|((source[at+2]>>2)&1);const n3=n2|((source[at+3]<<3)&128);const n4=n3|((source[at+4]>>1)&4);const n5=n4|((source[at+5]<<3)&16);const n6=n5|((source[at+6]<<5)&32);plaintext[i]=n6|((source[at+7]>>4)&8);} plaintext[31]=1; const blocks=[]; let previous=Buffer.from(iv); for(let i=0;i<plaintext.length;i+=16){const value=this.block(xorBytes(plaintext.subarray(i,i+16),previous));blocks.push(value);previous=value;} const key=Buffer.concat(blocks); const out=Buffer.from(source); for(let i=0;i<31;i+=1){const at=i*8; const k=key[i]; out[at]&=0xdf;out[at]|=(k<<4)&32;out[at+1]&=0xbf;out[at+1]|=k&64;out[at+2]&=0xfb;out[at+2]|=(k<<2)&4;out[at+3]&=0xef;out[at+3]|=(k>>3)&16;out[at+4]&=0xf7;out[at+4]|=(k+k)&8;out[at+5]&=0xfd;out[at+5]|=(k>>3)&2;out[at+6]&=0xfe;out[at+6]|=(k>>5)&1;out[at+7]&=0x7f;out[at+7]|=(k<<4)&128;} return Buffer.concat([key.subarray(-1),out]); }
}
function xmxor(data, key) { const encoded=Buffer.alloc(data.length); for(let i=0;i<data.length;i+=1){const at=(i*4)&28;const d0=key[at],d1=key[at+1];let d2=((((data[i]<<4)|(data[i]>>>4))&255)+d0);d2=(~d2)^d1;d2=((((d2&255)<<3)|((d2&255)>>>5))&255);d2=(d2+d1)&255;d2=(d2^d0)&255;encoded[data.length-i-1]=(~d2)&255;} let last=encoded[encoded.length-1]^encoded[encoded.length-2];const first=encoded[0];encoded[0]=(~last+first)&255;encoded[1]=((encoded[0]^encoded[encoded.length-1]^254)+encoded[1])&255;encoded[2]=(encoded[2]+((last-first)^(((encoded[1]<<3)|(encoded[1]>>>5))&255)^2))&255;for(let i=0;i<encoded.length-4;i+=1){const temp=(((encoded[i+2]<<3)|(encoded[i+2]>>>5))&255)^encoded[i+1]^(i+3);encoded[i+3]=(~temp+encoded[i+3])&255;}encoded[encoded.length-1]^=encoded[encoded.length-2];let sum=0;for(let i=0;i<encoded.length-1;i+=1)sum+=encoded[i+1];encoded[0]=((encoded[0]^encoded[1])+sum)&255;return encoded; }
function keyHash(signKey, random) { const input=Buffer.concat([signKey,le32(random),signKey]); const hash=sm3(input); const d1=(random>>16)&255; let d2=((d1<<11)|(random>>>24))^(d1>>5)^d1; d2=(~d2)>>>0; return [hash,le32(d2)]; }
function buildMedusa(url, body, khronos, device) {
    const bodyMd5=body?crypto.createHash('md5').update(body).digest():Buffer.alloc(16); const querySm3=sm3(url.split('?')[1]); const ts=le32(khronos); const queryBodyTs=hashF13(querySm3,bodyMd5,ts,khronos); const nested=proto([[1,111,'sint'],[2,10,'sint'],[3,694367,'sint'],[5,586952199,'sint']]); const messageRand=Math.floor(Math.random()*0x100000000); const envLaunch=Math.floor(Math.random()*21)+100; const envPid=Math.floor(Math.random()*2000)+10001; const env=proto([[1,envLaunch,'sint'],[2,146331399,'sint'],[3,146331396,'sint'],[5,7,'sint'],[6,'v04.06.04.03-bugfix'],[7,envPid,'sint'],[12,deviceProto(device.device_id, device.profile),'message'],[13,proto([[1,Math.floor(Date.now()/1000),'sint'],[2,-2,'sint'],[4,200,'sint']]),'message'],[14,device.version_name]]); const queryHash=sm3(Buffer.concat([Buffer.from(url.split('?')[1]),bodyMd5,Buffer.from('none')])); const message=proto([[1,Buffer.from('f7e85ffad7d7dc3bd62ac87057cf6118','hex'),'bytes'],[2,3,'sint'],[3,messageRand,'sint'],[4,'8662'],[5,device.device_id],[6,'1588093228'],[7,device.version_name],[8,'v04.06.04-ml-android'],[9,67503104,'sint'],[10,Buffer.from('4001000000000000','hex'),'bytes'],[12,khronos,'sint'],[13,queryBodyTs,'bytes'],[14,querySm3.subarray(0,6),'bytes'],[15,nested,'message'],[16,PROCESS_NONCE],[17,khronos,'sint'],[19,queryHash,'bytes'],[20,'none'],[21,312,'sint'],[23,env,'message'],[24,'{\"cmr\":16777216,\"cmr2\":16777216,\"un_h\":1879194040,\"vpn\":0,\"kd\":0,\"fkd\":3672518972,\"pd\":-1872573247,\"dyn\":\"\",\"do\":0,\"tk\":true}']]); const random=Math.floor(Math.random()*0x100000000); const [hash,seed]=keyHash(Buffer.from('8ebdfa3806ecc5cee79423e6029ed82540bc2218bb7eae f71cb691f7aa8aa2f5'.replace(/ /g,''),'hex'),random); let transformed=xmxor(message,hash); transformed=Buffer.concat([Buffer.from('4001000000000000','hex'),transformed]).reverse(); for(let i=0;i<transformed.length;i+=1)transformed[i]^=seed[(~i)&3]; const check=((querySm3[0]&63)<<14)|0x18000001|((queryBodyTs[0]&63)<<8); const xmRand=Math.floor(Math.random()*0x100000000); const packed=Buffer.concat([Buffer.from([0x35]),le32(xmRand),le32(check),transformed,Buffer.from([random>>16,random>>24])]); const encrypted=new AesV3(Buffer.from('f1593376766ea98d34f31b057a9d5be4','hex'),khronos).encrypt(packed,Buffer.from('1fe109a4125283f418de9e051a969e12','hex')); const version=Buffer.from('03000000f7e85ffad7d7dc3bd62ac87057cf6118','hex'); const prefix=Buffer.alloc(20); for(let i=0;i<20;i+=4) prefix.writeUInt32LE(u32(version.readUInt32LE(i)^khronos),i); return Buffer.concat([prefix,Buffer.from([random&255,(random>>8)&255,0,1]),encrypted]).toString('base64');
}
function helios(khronos) {
    const random = Math.floor(Math.random() * 0x100000000); const data = Buffer.concat([le32(random), Buffer.from('8662')]); const digest = crypto.createHash('md5').update(data).digest(); const ascii = Buffer.from(digest.toString('hex'), 'ascii'); const words = [];
    for (let i = 0; i < 4; i += 1) words.push(ascii.readBigUInt64LE(i * 8)); const table = [words[0]]; let b0 = words[0]; let b8 = words[1]; words.splice(0, 2);
    for (let i = 0; i < 34; i += 1) { let x8 = BigInt.asUintN(64, ror64(b8, 8) + b0); x8 = BigInt.asUintN(64, x8 ^ BigInt(i)); words.push(x8); x8 = BigInt.asUintN(64, x8 ^ ror64(b0, 61)); table.push(x8); b0 = x8; b8 = words.shift(); }
    const text = Buffer.from(`${khronos}-1588093228-8662`); const pad = Buffer.alloc(Math.ceil((text.length + 1) / 16) * 16, 16 - (text.length % 16)); text.copy(pad); const output = [];
    for (let at = 0; at < pad.length; at += 16) { let a = pad.readBigUInt64LE(at); let b = pad.readBigUInt64LE(at + 8); for (let i = 0; i < 34; i += 1) { b = BigInt.asUintN(64, table[i] ^ (a + ror64(b, 8))); a = BigInt.asUintN(64, b ^ ror64(a, 61)); } const block = Buffer.alloc(16); block.writeBigUInt64LE(a); block.writeBigUInt64LE(b, 8); output.push(block); }
    return Buffer.concat([le32(random), ...output]).toString('base64');
}

function branchOf(url, body, khronos) { const bodyMd5 = body ? crypto.createHash('md5').update(body).digest() : Buffer.alloc(16); const q = sm3(url.split('?')[1]); const iv = getIv(getIv(getIv(0x20230928, q), bodyMd5), le32(khronos)); const low = iv & 15; return low - (((low * 171) >> 9) * 3); }
/**
 * 构造详情/分集域签名请求（真 Argus 551 + Ladon，对照 demo PR#92）。
 * 任务 64：播放取址已迁至 src/server/play/requests.js（2026-12-18 起为播放器签名 video_tab
 * 主通道），本函数仅剩 hongguo.js 的详情/分集接口复用（multi_video_detail/preload 域仍走 v3 Argus）。
 * 真 Argus 签名不依赖 hash 分支，无需 branchOf 试探循环；请求头由 PlayerSigner
 * 生成（x-ss-req-ticket/x-khronos/x-ladon/x-argus/x-ss-stub），不再携带
 * x-gorgon/x-helios/x-medusa（demo 更新后播放域已全部移除旧四头）。
 * @param {string} payload - 业务 JSON 请求体（明文，函数内部 gzip）
 * @param {Object} identity - 设备身份（device_id/iid/cdid/cookie/profile）
 * @param {string} apiBase - 详情/分集域端点（必填）
 * @returns {{url: string, body: Buffer, headers: Object<string,string>}} 签名后请求
 */
function playbackRequest(payload, identity, apiBase) {
    // 机型档案取自注册设备身份（旧持久化身份无档案时兜底默认机型）；
    // profile 不参与 query，仅用于派生设备参数与 UA
    const profile = identity?.profile || DEFAULT_PROFILE;
    // query 只取设备三要素（对照 demo PR#92 显式解构）：设备对象上的会话/诊断字段
    // （cookie/cookie_jar/session/created_at/provenGood 等）一律不得进 query——
    // 任务 48 引入 CookieJar 会话后曾因 `...ids` 展开把 cookie_jar/session 序列化成
    // "[object Object]" 混入 query，触发服务端风控全端点空响应（任务 59 根因）
    const { device_id = '', iid = '', cdid = '' } = identity || {};
    const body = gzipSync(Buffer.from(payload));
    const khronos = Math.floor(Date.now() / 1000);
    const requestTicket = String(Date.now());
    const query = pythonUrlEncode({ ...PLAYBACK_DEVICE, ...deviceQuery(profile), device_id, iid, cdid, _rticket: requestTicket });
    const url = `${apiBase}?${query}`;
    const signerHeaders = PlayerSigner.headers(query, body, khronos);
    // 设备 Cookie：注册时捕获的 set-cookie（无则按 install_id 兜底）
    const cookieHeader = identity?.cookie || (iid ? `store-region=cn-bj; store-region-src=did; install_id=${iid}` : '');
    // 登录态请求头（x-tt-token / 用户 Cookie，任务 26）
    const authHeaders = loginState.authHeaders();
    const headers = {
        'User-Agent': buildUa(profile, '74332', { cronet: true }), Accept: 'application/json; charset=utf-8,application/x-protobuf',
        'Content-Type': 'application/json; charset=UTF-8', 'Content-Encoding': 'gzip',
        'sdk-version': '2', 'passport-sdk-version': '5051452', 'x-xs-from-web': '0',
        'x-ss-dp': '8662',
        ...signerHeaders,
    };
    // Cookie 合并：设备 Cookie（store-region/install_id）在前，用户登录 Cookie（sessionid 等）在后补
    if (cookieHeader || authHeaders.Cookie) {
        headers.Cookie = [cookieHeader, authHeaders.Cookie].filter(Boolean).join('; ');
    }
    return { url, body, headers };
}

function parseSearchInteger(value) {
    if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value.trim()))) return null;
    const number = Number(value);
    return Number.isSafeInteger(number) && number >= 0 ? number : null;
}
function signedSearchRequest({ keyword, page = 1, cursor = null, identity } = {}) {
    const pg = parseSearchInteger(page);
    if (pg === null || pg < 1 || pg > 50) throw Object.assign(new Error('App 搜索页码需为 1 至 50 的整数'), { code: 'APP_INPUT' });
    if (![identity?.device_id, identity?.iid].every(value => typeof value === 'string' && /^\d{1,30}$/.test(value) && /[1-9]/.test(value))
        || typeof identity?.cdid !== 'string' || !/^[a-f0-9-]{36}$/i.test(identity.cdid)) {
        throw Object.assign(new Error('App 搜索设备身份无效'), { code: 'APP_INPUT' });
    }
    // Search uses the 7.3.9.32 drama tab (tab_type=29) and only hash branch 0
    // （任务 105 移植 zfdang #133：上游已从 7.2.2.32/tab11 切换到 7.3.9.32/tab29 短剧专用
    // tab 并新增 search_source/tab_name/bookstore_tab 参数；tab11 保留为解析层兜底，
    // 请求侧只发 tab29——上游对旧 tab11 载体存在收紧风险）
    const profile = identity?.profile || DEFAULT_PROFILE;
    const { profile: _omitProfile, ...ids } = identity || {};
    // device 仅含标量字段进 query（任务 87）：profile 对象若混入，
    // pythonUrlEncode 会序列化成 "profile=[object Object]" 污染搜索签名 query
    const device = { ...DEVICE, version_code: '73932', version_name: '7.3.9.32', manifest_version_code: '73932',
        update_version_code: '73932', pv_player: '73932', ...deviceQuery(profile), iid: ids.iid, device_id: ids.device_id, cdid: ids.cdid };
    const khronos = Math.floor(Date.now() / 1000), ticketBase = Date.now();
    const authHeaders = loginState.authHeaders();
    const base = { ...device, query: String(keyword || '').slice(0, 80), count: '20', tab_type: '29',
        search_source: '1', tab_name: 'feed', bookstore_tab: '16',
        bookshelf_search_plan: '4', use_correct: 'true', user_is_login: Object.keys(authHeaders).length ? '1' : '0' };
    if (cursor?.search_id) base.search_id = cursor.search_id;
    if (cursor?.passback) base.passback = cursor.passback;
    const offset = parseSearchInteger(cursor?.next_offset) ?? (pg - 1) * 20;
    base.offset = String(offset);
    let requestTicket = ticketBase, query = '', url = '';
    for (let n = 0; n < 128; n += 1) {
        requestTicket = ticketBase + n;
        query = pythonUrlEncode({ ...base, ts: String(khronos), _rticket: String(requestTicket) });
        url = `${SEARCH_API}?${query}`;
        if (branchOf(url, null, khronos) === 0) break;
        if (n === 127) throw new Error('无法生成搜索请求签名');
    }
    const random = Math.floor(Math.random() * 65536);
    const headers = {
        'User-Agent': buildUa(profile, '73932'), Accept: 'application/json; charset=utf-8,application/x-protobuf',
        ...authHeaders,
        'x-ss-req-ticket': String(requestTicket), 'x-tt-request-tag': 't=0;n=0', 'sdk-version': '2',
        'passport-sdk-version': '50561', 'x-xs-from-web': '0', 'x-khronos': String(khronos),
        'x-ladon': be32(khronos).toString('base64'), 'x-argus': le32(khronos).toString('base64'),
        'x-gorgon': xGorgon(query, null, khronos, random), 'x-helios': helios(khronos),
        'x-medusa': buildMedusa(url, null, khronos, { ...device, profile }), 'x-tt-dt': '',
    };
    return { url, headers };
}

// Catalogue cursors belong to one anonymous identity; keep it in memory for this process only.
const metadataDevice = { ...DEVICE, version_code: '73532', version_name: '7.3.5.32', manifest_version_code: '73532',
    update_version_code: '73532', pv_player: '73532', iid: localId(), device_id: localId() };
/**
 * 元数据请求的活跃设备身份（demo 新增）：存在独立注册设备时与其同源
 * （iid/device_id/cdid 取注册设备），避免元数据身份与播放身份割裂被风控关联；
 * 无注册设备时沿用进程内随机身份。
 * @returns {Object} 元数据设备参数集（73532 档）
 */
function getActiveMetadataDevice() {
    const current = typeof getPlaybackDevice.getCurrentDevice === 'function' ? getPlaybackDevice.getCurrentDevice() : null;
    if (current?.device_id && current?.iid) {
        return {
            ...DEVICE,
            version_code: '73532',
            version_name: '7.3.5.32',
            manifest_version_code: '73532',
            update_version_code: '73532',
            pv_player: '73532',
            iid: current.iid,
            device_id: current.device_id,
            cdid: current.cdid || metadataDevice.cdid,
        };
    }
    return metadataDevice;
}
function signedMetadataRequest(apiPath, values = {}, payload = null) {
    if (!['/reading/distribution/category/landpage/v/', '/reading/bookapi/bookmall/cell/change/v', '/reading/user/celebrity/homepage/v1/', '/reading/user/celebrity/works/v1/'].includes(apiPath)) {
        throw new Error('不支持的 App 目录接口');
    }
    const targetDevice = getActiveMetadataDevice();
    const body = payload === null ? null : Buffer.from(JSON.stringify(payload));
    const khronos = Math.floor(Date.now() / 1000), ticketBase = Date.now();
    let query, url, requestTicket;
    for (let n = 0; n < 128; n += 1) {
        requestTicket = ticketBase + n;
        query = pythonUrlEncode({ ...values, ...targetDevice, ts: String(khronos), _rticket: String(requestTicket) });
        url = `https://api5-normal-sinfonlineb.fqnovel.com${apiPath}?${query}`;
        if (branchOf(url, body, khronos) === 0) break;
        if (n === 127) throw new Error('无法生成 App 目录请求签名');
    }
    const headers = {
        'User-Agent': VIDEO_UA.replace('71332', '73532'), Accept: 'application/json', 'Accept-Encoding': 'identity',
        'x-xs-from-web': '0', 'sdk-version': '2', 'x-ss-dp': '8662', 'x-tt-store-region': 'cn', 'x-tt-store-region-src': 'did',
        'x-ss-req-ticket': String(requestTicket), 'x-khronos': String(khronos),
        'x-gorgon': xGorgon(query, body, khronos, Math.floor(Math.random() * 65536)),
        'x-ladon': be32(khronos).toString('base64'), 'x-argus': le32(khronos).toString('base64'),
        'x-helios': helios(khronos), 'x-medusa': buildMedusa(url, body, khronos, targetDevice), 'x-tt-dt': '',
    };
    if (body) { headers['Content-Type'] = 'application/json; charset=utf-8'; headers['x-ss-stub'] = md5(body); }
    return { url, headers, body };
}

// passport 登录域（手机号+验证码登录）：2026-12-21 起按 jackotom/hongguo-drama
// src/native/phone-login.js + app-source.js signedPassportRequest（GPL-3.0-only）整体切换
// 请求形态——旧 GET+明文参数形态被 passport 风控按可疑客户端限频（错误码 7"操作频繁"，
// 实为客户端指纹软拒），新形态与官方 App 一致后仅受正常 60s/条频控：
//   - POST form（send_code/sms_login），form 内含设备参数 + 会话 id + 业务参数，
//     mobile/type/code 做 XOR-0x05 hex 混淆，手机号 +86 前缀格式；
//   - 域名阶梯 api5-normal-sinfonlineb/lq/sinfonlinea.fqnovel.com（passport 域）；
//   - Cookie jar（passport_csrf_token 等）跨请求保持 + x-tt-store-region 头 + trace-id；
//   - 版本档 73932/7.3.9.32；设备身份用注册播放设备三要素（getPlaybackDevice）。
const PASSPORT_HOSTS = [
    'https://api5-normal-sinfonlineb.fqnovel.com',
    'https://api5-normal-lq.fqnovel.com',
    'https://api5-normal-sinfonlinea.fqnovel.com',
];
/** 登录域固定设备表基座（N3urda VendorConstants.device 真机身份；identity 三要素由调用方注入） */
const PASSPORT_DEVICE = {
    ac: 'wifi', channel: 'update_64',
    aid: '8662', app_name: 'novelread', version_code: '73932', version_name: '7.3.9.32',
    device_platform: 'android', os: 'android', ssmix: 'a', device_type: '25053RT47C',
    device_brand: 'Redmi', language: 'zh', os_api: '36', os_version: '16',
    manifest_version_code: '73932', resolution: '1280*2772', dpi: '520',
    update_version_code: '73932', host_abi: 'arm64-v8a', dragon_device_type: 'phone',
    pv_player: '73932', compliance_status: '0', need_personal_recommend: '1',
    player_so_load: '1', is_android_pad_screen: '0',
};
/** passport sdk 附加 query（官方 passport sdk 口径，与设备参数并列） */
const PASSPORT_SDK_QUERY = {
    'passport-sdk-version': '5051452',
    use_new_token_expire_rule: 'true',
    cronet_version: '8d40f833_2026-03-03',
    ttnet_version: '4.2.243.31-douyin',
    use_store_region_cookie: '1',
};
/** 登录域 UA（jackotom 口径：SEARCH_UA 形态 73932 覆盖） */
const PASSPORT_UA = 'com.phoenix.read/73932 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3)';
/** 登录域接口白名单：发码 + 短信登录（新形态单端点），白名单外一律拒绝签名 */
const PASSPORT_PATH_RE = /^\/passport\/mobile\/(send_code\/v1|sms_login)\/$/;
/** 键名排序后的字符串表（签名口径：query/form 键序确定） */
function sortedEntriesObject(source) {
    const out = {};
    for (const key of Object.keys(source || {}).sort()) {
        if (source[key] !== undefined && source[key] !== null) out[key] = String(source[key]);
    }
    return out;
}
/**
 * 构造 passport 登录域签名请求（jackotom 形态；签名机器与账号/搜索域共用 branchOf 探测）。
 * @param {string} apiPath - passport 接口路径（必须命中 PASSPORT_PATH_RE 白名单）
 * @param {Object<string,string>} form - 业务参数（键值均为字符串；恒以 POST form 发送）
 * @param {{session?: Object<string,string>, identity?: {device_id?: string, iid?: string, cdid?: string}, host?: string, regionHeaders?: Object<string,string>, csrfToken?: string, token?: string, cookie?: string, nowMs?: number}} [options] - 会话/身份/域名/区头等信封参数
 * @returns {{method: string, url: string, headers: Object<string,string>, body: Buffer|null}} 签名后请求
 * @throws {Error} 接口不在白名单、设备身份无效或 256 次签名分支试探未命中时抛出
 */
function signedPassportRequest(apiPath, form, {
    session = null, identity = {}, host = PASSPORT_HOSTS[0], regionHeaders = {},
    csrfToken = '', token = '', cookie = '', nowMs = Date.now(),
} = {}) {
    if (!PASSPORT_PATH_RE.test(apiPath)) {
        throw Object.assign(new Error('不支持的登录接口路径'), { code: 'LOGIN_PATH' });
    }
    if (![identity?.device_id, identity?.iid].every(value => typeof value === 'string' && /^\d{1,30}$/.test(value) && /[1-9]/.test(value))
        || typeof identity?.cdid !== 'string' || !/^[a-f0-9-]{36}$/i.test(identity.cdid)) {
        throw Object.assign(new Error('账号设备身份无效'), { code: 'LOGIN_IDENTITY' });
    }
    const appDevice = {
        ...PASSPORT_DEVICE,
        rom_version: 'W528JS release-keys',
        iid: identity.iid,
        device_id: identity.device_id,
        cdid: identity.cdid,
    };
    const khronos = Math.floor(nowMs / 1000);
    let query = '', url = '', body = null, requestTicket = nowMs;
    for (let n = 0; n < 256; n += 1) {
        requestTicket = nowMs + n;
        const appWithTicket = { ...appDevice, _rticket: String(requestTicket), ts: String(khronos) };
        query = pythonUrlEncode(sortedEntriesObject({ ...appWithTicket, ...PASSPORT_SDK_QUERY }));
        url = `${host}${apiPath}?${query}`;
        body = Buffer.from(pythonUrlEncode(sortedEntriesObject({ ...appWithTicket, ...(session || {}), ...form })), 'utf8');
        if (branchOf(url, body, khronos) === 0) break;
        if (n === 255) throw new Error('无法生成登录请求签名');
    }
    const headers = {
        'User-Agent': PASSPORT_UA,
        Accept: 'application/json; charset=utf-8,application/x-protobuf',
        'x-ss-dp': '8662',
        'x-ss-req-ticket': String(requestTicket),
        'x-tt-request-tag': 't=0;n=1',
        'x-tt-trace-id': `00-${crypto.randomBytes(16).toString('hex')}-${crypto.randomBytes(8).toString('hex')}-01`,
        'passport-sdk-version': '5051452',
        'sdk-version': '2',
        'x-xs-from-web': '0',
        'x-vc-bdturing-sdk-version': '4.0.3.cn',
        lc: '101',
        'x-tt-store-region': regionHeaders['x-tt-store-region'] || 'cn',
        'x-tt-store-region-src': regionHeaders['x-tt-store-region-src'] || 'did',
        'x-khronos': String(khronos),
        'x-ladon': be32(khronos).toString('base64'), 'x-argus': le32(khronos).toString('base64'),
        'x-gorgon': xGorgon(query, body, khronos, Math.floor(Math.random() * 65536)),
        'x-helios': helios(khronos),
        'x-medusa': buildMedusa(url, body, khronos, appDevice),
        'x-tt-dt': '',
    };
    if (body) {
        headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
        headers['x-ss-stub'] = md5(body);
    }
    if (csrfToken) headers['x-tt-passport-csrf-token'] = csrfToken;
    if (token) headers['x-tt-token'] = token;
    if (cookie) headers.Cookie = cookie;
    return { method: 'POST', url, headers, body };
}

// ── passport 登录域（legacy 大陆通道，任务 114 迭代）：协议直译 N3urda/hongguoTV
// PhoneLogin.kt（charlie901208/HGTV feat/phone-login，GPL-3.0-only，login-lab 实测结论）。
// 2026-12-22 实测分流依据：v1.4.21（本形态）国内号码完整登录成功；台湾号码发码报 7
// （issue #5）；jackotom 形态（境外通道）国内号码触发上行短信 MFA —— 故 +86 走本形态。
//   - 域名固定 security.snssdk.com —— is.snssdk.com 上短信登录会被风控判 2046；
//   - 官方 App 短信登录不注册新设备：直接用设备表固定 device_id/iid（实测新注册
//     设备 + query 携带 device_id 会被判 2046）；且 passport 请求 query 里去掉
//     device_id/iid（设备靠 Cookie 识别，带着发会被判异常设备），签名内部仍用
//     完整设备表；
//   - 版本档 73932/7.3.9.32（官方 App 7.3.9.32 口径，覆盖设备表原始 71332）。
const LEGACY_PASSPORT_HOST = 'https://security.snssdk.com';
/** 登录域固定设备表（N3urda VendorConstants.device 真机身份，73932 覆盖已并入） */
const LEGACY_PASSPORT_DEVICE = {
    iid: '1905892595382586', device_id: '1905892595378490', ac: 'wifi', channel: 'update_64',
    aid: '8662', app_name: 'novelread', version_code: '73932', version_name: '7.3.9.32',
    device_platform: 'android', os: 'android', ssmix: 'a', device_type: '25053RT47C',
    device_brand: 'Redmi', language: 'zh', os_api: '36', os_version: '16',
    manifest_version_code: '73932', resolution: '1280*2772', dpi: '520',
    update_version_code: '73932', host_abi: 'arm64-v8a', dragon_device_type: 'phone',
    pv_player: '73932', compliance_status: '0', need_personal_recommend: '1',
    player_so_load: '1', is_android_pad_screen: '0',
};
/** 登录域 UA（与 N3urda VendorConstants APP_UA/VIDEO_UA 逐字一致；GET 无 body 用 APP_UA，POST 带 body 用 VIDEO_UA） */
const LEGACY_PASSPORT_APP_UA = 'com.phoenix.read/72232 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3)';
const LEGACY_PASSPORT_VIDEO_UA = 'com.phoenix.read/71332 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3; Cronet/TTNetVersion:04657795 2026-01-23 QuicVersion:c67e9834 2025-09-08)';
/** medusa 设备信封的机型档案（与固定设备表一致；deviceProto 仅消费 osVersion/model/brand/company） */
const LEGACY_PASSPORT_PROFILE = { osVersion: '16', model: '25053RT47C', brand: 'Redmi', company: 'Redmi' };
/** 登录域接口白名单：发码 + sms_login 三连 + validate_code 兜底，白名单外一律拒绝签名 */
const LEGACY_PASSPORT_PATH_RE = /^\/passport\/mobile\/(send_code\/v1|sms_login|sms_login_only|sms_login_continue|validate_code\/v1)\/$/;
/**
 * 构造 legacy passport 登录域签名请求（大陆 +86 通道；发码/验码，五头齐全）。
 * @param {string} apiPath - passport 接口路径（必须命中 LEGACY_PASSPORT_PATH_RE 白名单）
 * @param {Object<string,string>} params - 业务参数（键值均为字符串；GET 形态并入 query，form 形态编入 body）
 * @param {{form?: boolean}} [options] - form=true 时以 POST + application/x-www-form-urlencoded 发送
 * @returns {{method: string, url: string, headers: Object<string,string>, body: Buffer|null}} 签名后请求
 * @throws {Error} 接口不在白名单或 128 次签名分支试探未命中时抛出
 */
function signedPassportLegacyRequest(apiPath, params, { form = false } = {}) {
    if (!LEGACY_PASSPORT_PATH_RE.test(apiPath)) {
        throw Object.assign(new Error('不支持的登录接口路径'), { code: 'LOGIN_PATH' });
    }
    // query 去掉 device_id/iid（官方 App 口径：设备靠 Cookie 识别）；签名内部仍用完整设备表
    const queryDevice = {};
    for (const [key, value] of Object.entries(LEGACY_PASSPORT_DEVICE)) {
        if (key !== 'device_id' && key !== 'iid') queryDevice[key] = value;
    }
    // form 请求体与 Signer.encode 同口径（空格 → %20），x-ss-stub 按实发字节计算
    const body = form ? Buffer.from(pythonUrlEncode(params), 'utf8') : null;
    const khronos = Math.floor(Date.now() / 1000), ticketBase = Date.now();
    let query = '', url = '', requestTicket = ticketBase;
    for (let n = 0; n < 128; n += 1) {
        requestTicket = ticketBase + n;
        query = pythonUrlEncode(form ? { ...queryDevice, ts: String(khronos), _rticket: String(requestTicket) }
            : { ...queryDevice, ...params, ts: String(khronos), _rticket: String(requestTicket) });
        url = `${LEGACY_PASSPORT_HOST}${apiPath}?${query}`;
        if (branchOf(url, body, khronos) === 0) break;
        if (n === 127) throw new Error('无法生成登录请求签名');
    }
    const headers = {
        'User-Agent': body ? LEGACY_PASSPORT_VIDEO_UA : LEGACY_PASSPORT_APP_UA,
        Accept: 'application/json; charset=utf-8,application/x-protobuf',
        'x-ss-req-ticket': String(requestTicket), 'x-tt-request-tag': 't=0;n=0', 'sdk-version': '2',
        'passport-sdk-version': '50561', 'x-xs-from-web': '0', 'x-khronos': String(khronos),
        'x-ladon': be32(khronos).toString('base64'), 'x-argus': le32(khronos).toString('base64'),
        'x-gorgon': xGorgon(query, body, khronos, Math.floor(Math.random() * 65536)),
        'x-helios': helios(khronos),
        'x-medusa': buildMedusa(url, body, khronos, { ...LEGACY_PASSPORT_DEVICE, profile: LEGACY_PASSPORT_PROFILE }),
        'x-tt-dt': '',
    };
    if (body) {
        // form 形态实发 urlencoded（Signer.sign 标头为 JSON，由 okhttp 按 body 实际类型覆盖的口径）；
        // x-vc-bdturing-sdk-version 与大写 x-ss-stub 对照 Signer.sign 带 body 分支
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
        headers['x-vc-bdturing-sdk-version'] = '3.7.2.cn';
        headers['x-ss-stub'] = md5(body);
    }
    return { method: form ? 'POST' : 'GET', url, headers, body };
}

// 账号域签名请求（任务 74 自参考项目 zfdang/hongguo-open-player 移植）：登录态 Cookie 由
// 调用方（native/account.js）自行合并携带，不走 requestJson 的匿名设备 Cookie 注入。
// 证据：jackotom/hongguo-player account-session.js signedAccountRequest（GET 72232）；
// N3urda/hongguoTV CloudAccount.kt（带 body 写请求 73932/7.3.9.32，gzip 时加 Content-Encoding）。
/** 账号域接口白名单：资料/云端记录/书架/互动/预约/进度上报端点，白名单外一律拒绝签名。 */
const ACCOUNT_API_ALLOWLIST = [
    '/reading/user/info/v1/',
    '/reading/bookapi/read_history/list/v1/',
    '/reading/bookapi/read_progress/list/v1/',
    '/reading/bookapi/multi-detail/v1/',
    '/reading/bookapi/bookshelf/video/info/v1/',
    // 新版书架快照端点（部分账号 info 返回 code:0+data:null 时的兜底，jackotom 口径）
    '/reading/bookapi/bookshelf/video/list/v1/',
    '/reading/bookapi/bookshelf/video/update/v1/',
    '/reading/ugc/action/mget/v1/',
    '/reading/user/subscribe/list/v0/',
    '/reading/bookapi/search/uncover_subscribe/v1/',
    '/reading/bookapi/plan/v:version/',
    '/reading/ugc/action/set/v1/',
    '/reading/bookapi/read_progress/upload/v1/',
    // 云端删除播放记录（is_delete/use_soft_delete 软删；jackotom deleteHistory 同端点）
    '/reading/bookapi/read_history/update/v1/',
];
/**
 * 构造账号域签名请求（读请求 72232/7.2.2.32 档，写请求 73932/7.3.9.32 档）。
 * 与搜索/登录域共用 v3 签名机器（branchOf 分支试探 + x-gorgon/x-ladon/x-argus/x-helios/x-medusa），
 * 仅版本档与设备身份来源不同；登录态 Cookie 不在此处注入，由调用方合并后随请求发送。
 * @param {string} apiPath - 账号域接口路径（必须命中 ACCOUNT_API_ALLOWLIST 白名单）
 * @param {Object} values - 业务 query 参数（键值均为字符串）
 * @param {{device_id: string, iid: string, cdid: string}} identity - 设备身份（播放设备三要素）
 * @param {{payload?: string|Object|null, gzip?: boolean, host?: string}} [options] - 写请求体
 *   （原始 JSON 文本或对象；原始文本用于 19 位大整数防精度丢失）、是否 gzip 压缩、上游域名
 * @returns {{url: string, headers: Object<string,string>, body: Buffer|null}} 签名后请求
 * @throws {Error} 接口不在白名单、设备身份无效或 128 次签名分支试探未命中时抛出
 */
function signedAccountRequest(apiPath, values = {}, identity, { payload = null, gzip = false, host = 'api5-normal-sinfonlinea.fqnovel.com' } = {}) {
    if (!ACCOUNT_API_ALLOWLIST.includes(apiPath)) throw Object.assign(new Error('不支持的账号接口'), { code: 'APP_INPUT' });
    if (![identity?.device_id, identity?.iid].every(value => typeof value === 'string' && /^\d{1,30}$/.test(value) && /[1-9]/.test(value))
        || typeof identity?.cdid !== 'string' || !/^[a-f0-9-]{36}$/i.test(identity.cdid)) {
        throw Object.assign(new Error('账号请求设备身份无效'), { code: 'APP_INPUT' });
    }
    const write = payload !== null;
    const versionCode = write ? '73932' : '72232';
    const versionName = write ? '7.3.9.32' : '7.2.2.32';
    const device = { ...DEVICE, version_code: versionCode, version_name: versionName, manifest_version_code: versionCode,
        update_version_code: versionCode, pv_player: versionCode, iid: identity.iid, device_id: identity.device_id, cdid: identity.cdid };
    // payload 允许传原始 JSON 文本：预约 item_id 为 19 位大整数，Number 序列化会丢精度。
    const body = write ? (gzip ? gzipSync(Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload))) : Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload))) : null;
    const khronos = Math.floor(Date.now() / 1000), ticketBase = Date.now();
    let requestTicket = ticketBase, query = '', url = '';
    for (let n = 0; n < 128; n += 1) {
        requestTicket = ticketBase + n;
        query = pythonUrlEncode({ ...values, ...device, ts: String(khronos), _rticket: String(requestTicket) });
        url = `https://${host}${apiPath}?${query}`;
        if (branchOf(url, body, khronos) === 0) break;
        if (n === 127) throw new Error('无法生成账号请求签名');
    }
    const headers = {
        'User-Agent': SEARCH_UA.replace('72232', versionCode), Accept: 'application/json; charset=utf-8,application/x-protobuf',
        'x-ss-req-ticket': String(requestTicket), 'x-tt-request-tag': 't=0;n=0', 'sdk-version': '2',
        'passport-sdk-version': '50561', 'x-xs-from-web': '0', 'x-khronos': String(khronos),
        'x-ladon': be32(khronos).toString('base64'), 'x-argus': le32(khronos).toString('base64'),
        'x-gorgon': xGorgon(query, body, khronos, Math.floor(Math.random() * 65536)), 'x-helios': helios(khronos),
        'x-medusa': buildMedusa(url, body, khronos, device), 'x-tt-dt': '',
    };
    if (body) {
        headers['Content-Type'] = 'application/json; charset=utf-8';
        headers['x-ss-stub'] = md5(body);
        if (gzip) headers['Content-Encoding'] = 'gzip';
    }
    return { url, headers, body };
}

// 片源解析工具（parseFallback/deriveContentKey/decryptSpadeUrl/checkedUrl）
// 已随任务 64 迁至 src/server/play/entry.js 与 util.js

async function requestJson(url, options, deadline, signal) {
    const axios = require('axios');
    const requestId = crypto.randomUUID();
    const { diagnostics, ...transportOptions } = options;
    // 请求代次捕获（demo 重构）：按 URL 上的设备三要素匹配当前设备，旧设备的
    // 迟到响应绝不覆盖替换后设备的会话
    const identity = getPlaybackDevice.matchRequest?.(url) || null;
    for (let redirects = 0; redirects < 4; redirects++) {
        url = checkedUrl(url, ['fqnovel.com', 'snssdk.com']);
        const timeout = deadline - Date.now();
        if (timeout <= 0) throw Object.assign(new Error('App 片源请求超时'), { code: 'ETIMEDOUT' });
        const target = new URL(url);
        const started = Date.now();
        const session = identity && getPlaybackDevice.beginRequest?.(identity, url);
        const headers = { ...options.headers };
        if (session) {
            // 会话 Cookie 注入（demo 重构）：Jar 为设备身份 cookie 的权威来源；
            // 现有 Cookie 头中与 Jar 重叠的键被替换，登录态等其余键保留在后
            if (session.cookie) {
                const jarKeys = new Set(String(session.cookie).split(';')
                    .map(part => part.split('=')[0].trim().toLowerCase()).filter(Boolean));
                const rest = String(headers.Cookie || '').split(';').map(part => part.trim()).filter(Boolean)
                    .filter(part => !jarKeys.has(part.split('=')[0].trim().toLowerCase()));
                headers.Cookie = [session.cookie, ...rest].filter(Boolean).join('; ');
            }
        }
        const context = { request_id: requestId, host: target.hostname, path: target.pathname,
            method: options.method || 'GET',
            ...(session ? { idle_before_request_ms: session.idle_before_request_ms,
                sent_cookie_names: session.cookie_names, sent_cookie_count: session.cookie_count } : {}),
            ...(diagnostics ? { playback_id: diagnostics.playback_id, vid: diagnostics.vid } : {}),
            ...(identity ? { device_key: deviceKey(identity) } : {}) };
        let response;
        try {
            response = await axios({
                ...transportOptions, headers, url, timeout, signal, maxRedirects: 0,
                responseType: 'text', transformResponse: [(data) => data],
                maxContentLength: 2 * 1024 * 1024, maxBodyLength: 1024 * 1024,
                validateStatus: () => true,
            });
        } catch (error) {
            const isAborted = Boolean(signal?.aborted);
            const code = isAborted ? (signal.reason?.name === 'TimeoutError' ? 'ETIMEDOUT' : 'ERR_CANCELED') : ['ECONNABORTED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN',
                'ECONNRESET', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'ERR_CANCELED'].includes(error.code) ? error.code : 'ERR_NETWORK';
            const state = identity && getPlaybackDevice.recordResponse?.(identity, url, {}, code);
            logger.warn('AppRequest', '接口网络异常', { ...context, elapsed_ms: Date.now() - started, outcome: code, ...state });
            throw Object.assign(new Error(['ECONNABORTED', 'ETIMEDOUT'].includes(code)
                ? 'App 片源请求超时' : 'App 片源网络请求失败，请稍后重试'), { code, requestId });
        }
        // 响应结果分类（demo 重构）：供会话统计与诊断日志（记录回写发生在抛错前，
        // 保证空响应/业务拒绝同样计入设备失败统计）
        const raw = typeof response.data === 'string' ? response.data : '';
        const parsedEarly = typeof response.data === 'string' ? jsonBody(raw) : response.data;
        const businessCode = Number(parsedEarly?.Code ?? parsedEarly?.code ?? parsedEarly?.status_code ?? 0);
        const outcome = response.status !== 200 ? `HTTP_${response.status}` : !raw.trim() && typeof response.data === 'string'
            ? 'EMPTY_RESPONSE' : !parsedEarly || typeof parsedEarly !== 'object' ? 'INVALID_RESPONSE'
                : businessCode !== 0 ? 'BUSINESS_REJECTED' : 'ok';
        const state = identity && getPlaybackDevice.recordResponse?.(identity, url, response.headers, outcome);
        const logid = String(response.headers?.['x-tt-logid'] || '').slice(0, 128);
        logger[outcome === 'ok' ? 'info' : 'warn']('AppRequest', '接口响应诊断', {
            ...context, status: response.status, elapsed_ms: Date.now() - started,
            response_bytes: Buffer.byteLength(raw), outcome, business_code: Number.isFinite(businessCode) ? businessCode : null,
            logid, retry_after: String(response.headers?.['retry-after'] || '').slice(0, 64),
            content_type: String(response.headers?.['content-type'] || '').slice(0, 128),
            ...(diagnostics && target.pathname.includes('/player/')
                ? { has_requested_video: Boolean(parsedEarly?.data?.[diagnostics.vid] || parsedEarly?.data?.video_model) } : {}), ...state,
        });
        if ([301, 302, 303, 307, 308].includes(response.status)) {
            // Do not resend a signed body to a redirect destination.
            if (options.method === 'POST' || !response.headers.location) throw Object.assign(new Error('App 接口发生不支持的跳转'), { code: 'SECURITY_BLOCKED' });
            url = checkedUrl(new URL(response.headers.location, url).href, ['fqnovel.com', 'snssdk.com']);
            continue;
        }
        if (response.status !== 200) throw Object.assign(new Error(`App 片源请求失败（HTTP ${response.status}）`), { status: response.status });
        if (!raw.trim()) {
            // 上游显式限流（参考 hongguoTV 478f006 PlaybackServiceBackoffException）：空响应
            // 且响应头带 Retry-After 时归类为限流错误（RATE_LIMITED），播放阶梯据此直接终止
            // 本轮（不换端点、不换设备、不烧注册配额）；仅播放域路径生效（/player/ 与
            // /video_tab/ 兜底端点），注册/搜索/元数据域维持 EMPTY_RESPONSE 分类
            const retryAfter = String(response.headers?.['retry-after'] || '').trim();
            if (retryAfter && (target.pathname.includes('/player/') || target.pathname.includes('/video_tab/'))) {
                throw Object.assign(new Error('App 播放服务限流中，请稍后重试'), {
                    code: 'RATE_LIMITED',
                    status: response.status,
                    retryAfter: retryAfter.slice(0, 64),
                    bytes: Buffer.byteLength(raw),
                    logid,
                    requestId,
                });
            }
            // L0 静默拒绝：附带回包字节数与 logid，便于区分签名（L1）/设备（L2）/配额（L3）层
            throw Object.assign(new Error('App 接口返回空响应，可能是签名或设备鉴权问题'), {
                code: 'EMPTY_RESPONSE',
                status: response.status,
                bytes: Buffer.byteLength(raw),
                logid,
                requestId,
            });
        }
        const parsed = parsedEarly;
        if (!parsed || typeof parsed !== 'object') throw Object.assign(new Error('App 接口未返回有效数据'), { code: 'INVALID_RESPONSE' });
        // 附加响应头（不可枚举）：设备注册需读取 set-cookie 捕获 store-region 会话
        if (response.headers) {
            Object.defineProperty(parsed, '_headers', {
                value: response.headers,
                enumerable: false,
                writable: true,
                configurable: true,
            });
        }
        // withHeaders：登录域需捕获 set-cookie（sessionid 兜底）与 x-tt-logid（排障）
        if (options && options.withHeaders) return { data: parsed, headers: response.headers || {} };
        return parsed;
    }
    throw Object.assign(new Error('App 片源跳转次数过多'), { code: 'SECURITY_BLOCKED' });
}

// ===== 行为预热（对照风控分析文档 §L4 与 hongguo-desktop warmup 思路）=====
// 新注册设备若只有"注册"这一条行为，服务端会判定为采集器特征（匿名深集只发第 1 集）。
// 注册成功后按官方冷启动顺序重放少量自然请求，全部使用注册设备身份实时签名。
// 尽力而为：失败静默、不阻塞播放；登录态无需匿名行为预热。
const warmupDone = new Set();
let warmupRunning = false;
async function runWarmup(device) {
    const devKey = String(device?.device_id || '');
    if (loginState.hasToken() || !devKey || warmupDone.has(devKey) || warmupRunning) return;
    warmupDone.add(devKey);
    warmupRunning = true;
    try {
        // ① 搜索浏览（搜索接口携带注册设备身份；风控最严，只打一次）
        const s1 = signedSearchRequest({ keyword: '短剧', page: 1, identity: device });
        await requestJson(s1.url, { headers: s1.headers }, Date.now() + 6000, AbortSignal.timeout(6000));
        // ② 下拉第二页（模拟连续浏览）
        const s2 = signedSearchRequest({ keyword: '短剧', page: 2, identity: device });
        await requestJson(s2.url, { headers: s2.headers }, Date.now() + 6000, AbortSignal.timeout(6000));
        logger.info('AppSource', `行为预热完成: device_id=…${devKey.slice(-4)}（深集匿名授权率提升）`);
    } catch (error) {
        logger.warn('AppSource', `行为预热未完成（不影响播放）: ${error?.code || error?.message}`);
    } finally {
        warmupRunning = false;
    }
}
getPlaybackDevice.setRegistrationHook?.((device) => { void runWarmup(device); });

// 播放取址由 src/server/play 门面提供（v5 移动端签名，PR#106）；此处按原名转发，
// streamService/hongguo/danmaku 等既有调用方零改动
module.exports = {
    fetchAppPlayUrl: play.fetchAppPlayUrl,
    clearEntryCache: play.clearEntryCache,
    isHevcCodec: play.isHevcCodec,
    shortplayRequest: play.shortplayRequest,
    signedSearchRequest, signedMetadataRequest, signedPassportRequest, signedPassportLegacyRequest, signedAccountRequest, parseSearchInteger,
    requestJson, playbackRequest, runWarmup,
    SEARCH_API, SEARCH_UA, ORIGINS, PASSPORT_HOSTS,
};
