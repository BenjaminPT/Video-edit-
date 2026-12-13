'use strict';

const path = require('path');

/**
 * Баннер сверху клипа: короткое видео или картинка, которая появляется на несколько секунд.
 * Фон убирается автоматически: либо у файла уже есть прозрачность, либо это однотонный
 * (зелёный/синий) фон, цвет которого берётся по углам первого кадра.
 */

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif']);
const f3 = (n) => String(Math.round(n * 1000) / 1000);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const num = (v, lo, hi, def) => (Number.isFinite(Number(v)) && v !== '' && v !== null ? clamp(Number(v), lo, hi) : def);

const MAX_SECONDS = 6;
const ALPHA_FORMATS = /^(yuva|rgba|bgra|argb|abgr|gbrap|ya8|ya16)/;

function isImageFile(file) {
  return IMAGE_EXT.has(path.extname(file).toLowerCase());
}

async function probeBanner({ job, ffprobePath, file }) {
  let out = '';
  const { code, stderr } = await job.run(
    ffprobePath,
    ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,codec_name,pix_fmt,width,height:stream_tags=alpha_mode', '-of', 'json', file],
    { onStdout: (d) => (out += d.toString()) }
  );
  let parsed = null;
  try { parsed = JSON.parse(out); } catch (_) { /* ниже */ }
  if (code !== 0 || !parsed) throw new Error('Не удалось прочитать баннер: ' + (stderr.trim().split('\n').pop() || path.basename(file)));
  const video = (parsed.streams || []).find((s) => s.codec_type === 'video');
  if (!video) throw new Error('В файле баннера нет картинки');
  const duration = parsed.format ? parseFloat(parsed.format.duration) : NaN;
  const tagAlpha = video.tags && String(video.tags.alpha_mode) === '1';
  return {
    codec: video.codec_name,
    width: video.width,
    height: video.height,
    duration: Number.isFinite(duration) ? duration : 0,
    isImage: isImageFile(file),
    // У VP8/VP9 в WebM прозрачность лежит отдельным каналом: pix_fmt при этом показывает yuv420p.
    hasAlpha: ALPHA_FORMATS.test(video.pix_fmt || '') || Boolean(tagAlpha),
    webmAlpha: Boolean(tagAlpha) && (video.codec_name === 'vp9' || video.codec_name === 'vp8'),
  };
}

/** Средний цвет квадрата 8x8 в указанном углу первого кадра. */
async function cornerColor({ job, ffmpegPath, file, inputArgs, crop }) {
  const chunks = [];
  const { code } = await job.run(
    ffmpegPath,
    ['-hide_banner', '-loglevel', 'error', ...inputArgs, '-i', file, '-frames:v', '1', '-vf', `${crop},scale=1:1:flags=area,format=rgb24`, '-f', 'rawvideo', '-'],
    { onStdout: (d) => chunks.push(d) }
  );
  const buf = Buffer.concat(chunks);
  if (code !== 0 || buf.length < 3) return null;
  return [buf[0], buf[1], buf[2]];
}

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const hex = (c) => '0x' + c.map((v) => v.toString(16).padStart(2, '0')).join('');

/**
 * Определяет, как убирать фон баннера.
 * mode 'alpha': прозрачность уже есть; 'chroma': однотонный фон, color и sensitivity подобраны;
 * 'none': фон не однотонный, баннер будет виден целиком (прямоугольником).
 */
async function detectBanner({ job, ffmpegPath, ffprobePath, file, caps = {} }) {
  const info = await probeBanner({ job, ffprobePath, file });
  const inputArgs = bannerInputArgs(info, caps, { loop: false });
  const result = { ...info, mode: 'none', color: null, sensitivity: 0.12, warn: '' };

  if (info.webmAlpha && !caps.libvpx) {
    result.warn = 'Прозрачность WebM в этой сборке ffmpeg не читается. Сохрани баннер как PNG-анимацию или ролик на зелёном фоне';
  } else if (info.hasAlpha) {
    result.mode = 'alpha';
    return result;
  }

  const corners = await Promise.all(
    ['crop=8:8:0:0', 'crop=8:8:iw-8:0', 'crop=8:8:0:ih-8', 'crop=8:8:iw-8:ih-8'].map((crop) =>
      cornerColor({ job, ffmpegPath, file, inputArgs, crop })
    )
  );
  const found = corners.filter(Boolean);
  if (found.length < 3) return result;
  const mean = [0, 1, 2].map((i) => Math.round(found.reduce((s, c) => s + c[i], 0) / found.length));
  const spread = Math.max(...found.map((c) => dist(c, mean)));
  // Углы должны быть почти одного цвета, и цвет должен быть насыщенным (зелёный, синий), а не серым.
  const saturated = Math.max(...mean) - Math.min(...mean) > 60;
  if (spread < 40 && saturated) {
    result.mode = 'chroma';
    result.color = hex(mean);
    result.despill = mean[1] >= mean[2] ? 'green' : 'blue';
  }
  return result;
}

/** Параметры ввода для баннера: видео в зацикленном виде не нужно, картинка «растягивается» на нужное время. */
function bannerInputArgs(info, caps, { loop, seconds } = {}) {
  const args = [];
  if (info.webmAlpha && caps.libvpx) args.push('-c:v', 'libvpx-vp9');
  if (loop && info.isImage) args.push('-loop', '1');
  if (seconds) args.push('-t', f3(seconds));
  return args;
}

/** Проверка и приведение настроек баннера. */
function normalizeBanner(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.file !== 'string' || !raw.file) return null;
  return {
    file: raw.file,
    mode: ['alpha', 'chroma', 'none'].includes(raw.mode) ? raw.mode : 'none',
    color: /^0x[0-9a-f]{6}$/i.test(raw.color || '') ? raw.color : '0x00ff00',
    despill: raw.despill === 'blue' ? 'blue' : 'green',
    sensitivity: num(raw.sensitivity, 0.03, 0.4, 0.12),
    widthPct: num(raw.widthPct, 15, 80, 40),
    start: num(raw.start, 0, 30, 0.8),
    seconds: num(raw.seconds, 1, MAX_SECONDS, MAX_SECONDS),
    when: raw.when === 'peak' ? 'peak' : 'start',
  };
}

/**
 * Цепочка фильтров баннера. Вход: метка баннера (`inLabel`), выход: `outLabel`.
 * start: когда появляется (секунды клипа), shown: сколько секунд виден, fade: длительность плавного появления.
 */
function bannerFilter({ banner, inLabel, outLabel, W, fps, start, shown, fade = 0.3 }) {
  const parts = [`${inLabel}fps=${fps}`, `setpts=PTS-STARTPTS+${f3(start)}/TB`, 'format=rgba'];
  if (banner.mode === 'chroma') {
    parts.push(`chromakey=color=${banner.color}:similarity=${f3(banner.sensitivity)}:blend=${f3(banner.sensitivity / 2)}`);
    parts.push(`despill=type=${banner.despill}`);
  }
  parts.push(`scale=${Math.round((W * banner.widthPct) / 100 / 2) * 2}:-2:flags=lanczos`);
  parts.push('format=yuva420p');
  if (fade > 0) {
    const d = Math.min(fade, shown / 3);
    parts.push(`fade=t=in:st=${f3(start)}:d=${f3(d)}:alpha=1`);
    parts.push(`fade=t=out:st=${f3(start + shown - d)}:d=${f3(d)}:alpha=1`);
  }
  return parts.join(',') + `[${outLabel}]`;
}

module.exports = { MAX_SECONDS, probeBanner, detectBanner, bannerInputArgs, normalizeBanner, bannerFilter, isImageFile };
