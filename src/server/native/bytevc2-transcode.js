// SPDX-License-Identifier: GPL-3.0-only
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { assertUnencryptedMp4 } = require('./hongguo');

let cachedHevcDecoderBinary;
let cachedHevcDecoderSupport = false;
let cachedTranscoderBinary;
let cachedTranscoderAvailable = false;

function binaryPath() {
  if (process.env.HONGGUO_BVC2_FFMPEG) return process.env.HONGGUO_BVC2_FFMPEG;
  const executable = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  // 任务 106：process.resourcesPath 在 electron dev 模式同样有值（指向
  // node_modules/electron/dist/resources，那里不会有 bytevc2）——旧逻辑被它短路，
  // dev 下 transcoderAvailable() 恒为 false，ByteVC2-only 集误报"播放器暂不支持"。
  // 改为按实际存在性探测：打包态命中 resources 随包副本，dev 命中源码树 build/bytevc2
  const candidates = [];
  if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, 'bytevc2', executable));
  candidates.push(path.resolve(__dirname, '../../../build/bytevc2', process.arch, executable));
  for (const candidate of candidates) {
    try {
      if (fsSync.statSync(candidate).isFile()) return candidate;
    } catch (_) { /* 候选不存在，尝试下一个 */ }
  }
  return candidates[candidates.length - 1];
}

/**
 * 检测当前环境的 ffmpeg 是否具备 HEVC (H.265) 解码能力（结果按二进制路径缓存）。
 * @returns {boolean} ffmpeg 解码器列表中包含 hevc 时返回 true。
 */
function supportsHevcDecoder() {
  const bin = binaryPath();
  if (cachedHevcDecoderBinary === bin) return cachedHevcDecoderSupport;
  cachedHevcDecoderBinary = bin;
  try {
    const res = spawnSync(bin, ['-hide_banner', '-decoders'], {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
    });
    cachedHevcDecoderSupport = res.status === 0 && /\bhevc\b/.test(res.stdout || '');
  } catch (_) {
    cachedHevcDecoderSupport = false;
  }
  return cachedHevcDecoderSupport;
}

/**
 * 检测 ByteVC2 转码器（ffmpeg）二进制是否就位（结果按路径缓存）。
 * 取址分级用：缺失时不接受 ByteVC2 档位（UNSUPPORTED_BYTEVC2 提前给出可读错误，
 * 而非流式播放中途 BYTEVC2_TRANSCODER_UNAVAILABLE）。
 * @returns {boolean} 转码器二进制存在时返回 true。
 */
function transcoderAvailable() {
  const bin = binaryPath();
  if (cachedTranscoderBinary === bin) return cachedTranscoderAvailable;
  cachedTranscoderBinary = bin;
  try {
    cachedTranscoderAvailable = Boolean(fsSync.statSync(bin).isFile());
  } catch (_) {
    cachedTranscoderAvailable = false;
  }
  return cachedTranscoderAvailable;
}

/**
 * 转码输出上限随片源时长缩放（crf25 ultrafast 实测约 0.7MB/s，留 3 倍余量），
 * 最低 128MB、封顶 1GB——原固定 128MB 会让长剧集（>168s）在转码中途被杀（参考 zfdang #140）
 * @param {number} durationSec - 片源时长（秒），无效时回退 128MB 基准
 * @returns {number} 转码输出上限字节数
 */
function transcodeLimitBytes(durationSec) {
  const base = 128 * 1024 * 1024;
  if (!Number.isFinite(durationSec) || durationSec <= 0) return base;
  return Math.min(1024 * 1024 * 1024, Math.max(base, Math.ceil(durationSec * 2.2 * 1024 * 1024)));
}

async function transcodeBytevc2(buffer, key, signal, durationSec) {
  signal?.throwIfAborted();
  if (!Buffer.isBuffer(key) || ![0, 16].includes(key.length)) throw new Error('ByteVC2 片源密钥无效');
  if (!key.length) assertUnencryptedMp4(buffer);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hongguo-bvc2-'));
  const input = path.join(dir, 'input.mp4');
  const output = path.join(dir, 'output.mp4');
  try {
    await fs.writeFile(input, buffer, { mode: 0o600, signal });
    await new Promise((resolve, reject) => {
      let settled = false;
      let errors = '';
      let stoppedReason;
      const done = error => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(sizeCheck);
        signal?.removeEventListener('abort', abort);
        error ? reject(error) : resolve();
      };
      const child = spawn(binaryPath(), ['-hide_banner', '-loglevel', 'error', '-nostdin',
        ...(key.length ? ['-decryption_key', key.toString('hex')] : []),
        '-i', input, '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '25',
        '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', '-y', output],
      { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
      const abort = () => child.kill();
      const timer = setTimeout(() => { stoppedReason = 'ByteVC2 视频转换超时'; child.kill(); }, 5 * 60 * 1000);
      timer.unref?.();
      const sizeCheck = setInterval(() => {
        fs.stat(output).then(stat => {
          if (stat.size >= transcodeLimitBytes(durationSec) && !settled) {
            stoppedReason = 'ByteVC2 视频转换结果过大';
            child.kill();
          }
        }).catch(() => {});
      }, 500);
      sizeCheck.unref?.();
      child.stderr.on('data', data => { if (errors.length < 4096) errors += data.toString().slice(0, 4096 - errors.length); });
      child.on('error', error => done(Object.assign(new Error('ByteVC2 转码器不可用，请重新安装播放器'), { code: 'BYTEVC2_TRANSCODER_UNAVAILABLE', cause: error })));
      child.on('close', code => {
        if (signal?.aborted) return done(signal.reason || new Error('播放已取消'));
        if (stoppedReason) return done(Object.assign(new Error(stoppedReason), { code: 'BYTEVC2_TRANSCODE_FAILED' }));
        if (code !== 0) return done(Object.assign(new Error('ByteVC2 视频转换失败'), { code: 'BYTEVC2_TRANSCODE_FAILED', detail: errors }));
        done();
      });
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
    });
    const stat = await fs.stat(output);
    if (!stat.size || stat.size >= transcodeLimitBytes(durationSec)) throw new Error('ByteVC2 视频转换结果过大或为空');
    return await fs.readFile(output, { signal });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}
async function* streamBytevc2(buffer, key, signal, durationSec) {
  signal?.throwIfAborted();
  if (!Buffer.isBuffer(key) || ![0, 16].includes(key.length)) throw new Error('ByteVC2 片源密钥无效');
  if (!key.length) assertUnencryptedMp4(buffer);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hongguo-bvc2-stream-'));
  let child;
  let completion;
  let timer;
  let abort;
  try {
    const input = path.join(dir, 'input.mp4');
    await fs.writeFile(input, buffer, { mode: 0o600, signal });
    child = spawn(binaryPath(), ['-hide_banner', '-loglevel', 'error', '-nostdin',
      ...(key.length ? ['-decryption_key', key.toString('hex')] : []),
      '-i', input, '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '25',
      '-pix_fmt', 'yuv420p', '-g', '30', '-c:a', 'aac', '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
      '-f', 'mp4', 'pipe:1'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let errors = '';
    child.stderr.on('data', data => { if (errors.length < 4096) errors += data.toString().slice(0, 4096 - errors.length); });
    completion = new Promise(resolve => {
      child.once('error', error => resolve({ error }));
      child.once('close', code => resolve({ code }));
    });
    abort = () => child.kill();
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    timer = setTimeout(abort, 5 * 60 * 1000);
    timer.unref?.();
    let size = 0;
    const limitBytes = transcodeLimitBytes(durationSec);
    for await (const chunk of child.stdout) {
      signal?.throwIfAborted();
      size += chunk.length;
      if (size > limitBytes) throw new Error('ByteVC2 视频转换结果过大');
      yield chunk;
    }
    const result = await completion;
    signal?.throwIfAborted();
    if (result.error || result.code !== 0 || !size) throw Object.assign(new Error('ByteVC2 视频转换失败'), { code: 'BYTEVC2_TRANSCODE_FAILED', detail: errors });
  } finally {
    clearTimeout(timer);
    if (abort) signal?.removeEventListener('abort', abort);
    if (child) { child.kill(); await completion; }
    await fs.rm(dir, { recursive: true, force: true });
  }
}
module.exports = { binaryPath, supportsHevcDecoder, transcoderAvailable, transcodeLimitBytes, transcodeBytevc2, streamBytevc2 };
