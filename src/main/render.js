'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { W, H, LAYOUTS, normalizeLayout, layoutParts } = require('./templates');
const { STYLES, STYLE_IDS, FONT_FILES, buildAss, sampleWords } = require('./captions');
const { normalizeBanner, bannerFilter, bannerInputArgs, probeBanner, isImageFile } = require('./banner');
const montage = require('./montage');

const MAX_TRACKS = 4;
const f3 = (n) => String(Math.round(n * 1000) / 1000);
const FONT_DIR = path.join(__dirname, '..', 'assets', 'fonts');
const TITLE_FONT = 'FiraSans-Black.ttf';

/** Папка с шрифтами внутри asar недоступна для ffmpeg: берём распакованную копию. */
function fontSourceDir() {
  return FONT_DIR.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
}

/** Какие возможности есть в ffmpeg: от них зависят субтитры, заголовок и баннер. */
const capsCache = new Map();
function probeRenderCaps({ job, ffmpegPath }) {
  if (!capsCache.has(ffmpegPath)) {
    const p = (async () => {
      let filters = '';
      await job.run(ffmpegPath, ['-hide_banner', '-filters'], { onStdout: (d) => (filters += d.toString()) });
      let decoders = '';
      await job.run(ffmpegPath, ['-hide_banner', '-decoders'], { onStdout: (d) => (decoders += d.toString()) });
      const has = (name) => new RegExp(`\\s${name}\\s`).test(filters);
      const base = await montage.probeCapabilities({ job, ffmpegPath });
      return {
        ...base,
        ass: has('ass'),
        drawtext: has('drawtext'),
        chromakey: has('chromakey'),
        libvpx: /\slibvpx-vp9\s/.test(decoders),
      };
    })().catch((e) => { capsCache.delete(ffmpegPath); throw e; });
    capsCache.set(ffmpegPath, p);
  }
  return capsCache.get(ffmpegPath);
}

/** Размеры, частота кадров и звук исходного видео одним вызовом ffprobe. */
async function probeSource({ job, ffprobePath, input }) {
  let out = '';
  const { code, stderr } = await job.run(
    ffprobePath,
    ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height,avg_frame_rate', '-of', 'json', input],
    { onStdout: (d) => (out += d.toString()) }
  );
  let parsed = null;
  try { parsed = JSON.parse(out); } catch (_) { /* ниже */ }
  if (code !== 0 || !parsed) throw new Error('Не удалось прочитать видео: ' + (stderr.trim().split('\n').pop() || input));
  const streams = parsed.streams || [];
  const video = streams.find((s) => s.codec_type === 'video');
  let fps = 30;
  if (video && /^\d+\/\d+$/.test(video.avg_frame_rate || '')) {
    const [a, b] = video.avg_frame_rate.split('/').map(Number);
    if (b > 0 && a / b > 1) fps = a / b;
  }
  return {
    duration: parsed.format ? parseFloat(parsed.format.duration) || 0 : 0,
    width: video ? video.width : 0,
    height: video ? video.height : 0,
    fps,
    audioStreams: streams.filter((s) => s.codec_type === 'audio').length,
  };
}

function pickFps(mode, sourceFps) {
  if (mode === 30 || mode === 60) return mode;
  return sourceFps >= 48 ? 60 : 30; // «авто»: 60 только если исходник правда 60 кадров
}

const QUALITY = {
  max: { preset: 'slow', crf: 17, hq: 'high' },
  good: { preset: 'medium', crf: 19, hq: 'balanced' },
  fast: { preset: 'veryfast', crf: 21, hq: 'fast' },
};

function encodeArgs(quality, fps, caps, useHw) {
  const q = QUALITY[quality] || QUALITY.good;
  const color = ['-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709'];
  if (useHw && caps.hwEncoder) {
    return [...montage.encoderArgs({ quality: q.hq, codec: 'h264' }, caps, true), ...color];
  }
  return [
    '-c:v', 'libx264', '-preset', q.preset, '-crf', String(q.crf), '-profile:v', 'high',
    '-maxrate', '16M', '-bufsize', '32M', '-g', String(fps * 2), '-bf', '2', '-pix_fmt', 'yuv420p', '-threads', '0',
    ...color,
    '-c:a', 'aac', '-b:a', '192k', '-ar', '48000',
  ];
}

function audioGraph(tracks, loudnorm) {
  const n = Math.min(tracks, MAX_TRACKS);
  const parts = [];
  let label;
  if (n === 1) {
    parts.push('[0:a:0]aresample=async=1:first_pts=0[ap]');
    label = 'ap';
  } else {
    for (let i = 0; i < n; i++) parts.push(`[0:a:${i}]aformat=channel_layouts=stereo,aresample=48000[am${i}]`);
    parts.push(`${Array.from({ length: n }, (_, i) => `[am${i}]`).join('')}amix=inputs=${n}:duration=longest:dropout_transition=0,aresample=async=1:first_pts=0[ap]`);
    label = 'ap';
  }
  if (loudnorm) {
    parts.push(`[${label}]loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000[ao]`);
    label = 'ao';
  }
  return { parts, label };
}

/**
 * Рабочая папка для одного запуска: сюда копируются шрифты, субтитры и заголовок.
 * ffmpeg запускается в ней, поэтому в фильтрах только короткие относительные пути
 * (на Windows двоеточия и обратные слеши в путях ломают разбор фильтров).
 */
function makeWorkDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipper-render-'));
  const fonts = path.join(dir, 'fonts');
  fs.mkdirSync(fonts);
  for (const f of FONT_FILES) fs.copyFileSync(path.join(fontSourceDir(), f), path.join(fonts, f));
  return dir;
}

/**
 * Собирает аргументы ffmpeg для одного вертикального клипа.
 *   source: результат probeSource; seg: { start, end, peak };
 *   settings: { layout, captions: { style }, banner (после normalizeBanner), fps, quality, loudnorm, hw }
 *   assFile: имя файла субтитров в workDir или null; bannerInfo: результат probeBanner или null.
 *   preview: { at } даёт один кадр PNG вместо видео.
 */
function buildShortArgs({ input, seg, source, settings, caps, workDir, outFile, assFile = null, bannerInfo = null, useHw = false, preview = null, tag = '0' }) {
  const layout = normalizeLayout(settings.layout);
  const fps = pickFps(settings.fps, source.fps);
  const start = preview ? preview.at : seg.start;
  const dur = preview ? 2 : seg.end - seg.start;
  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-ss', f3(start), '-t', f3(dur), '-i', input];

  const graph = [];
  const notes = [];
  const titleFile = `title_${tag}.txt`;
  const wantTitle = layout.id === 'title' && layout.title;
  const titleOk = wantTitle && caps.drawtext;
  if (wantTitle && !caps.drawtext) notes.push('Заголовок не нарисован: в этой сборке ffmpeg нет drawtext');
  if (titleOk) {
    const { wrapTitle } = require('./templates');
    fs.writeFileSync(path.join(workDir, titleFile), wrapTitle(layout.title).join('\n'), 'utf8');
  }

  graph.push(`[0:v:0]fps=${fps},setpts=PTS-STARTPTS[vin]`);
  const lp = layoutParts(layout, { dur, titleFile: titleOk ? titleFile : null, fontFile: titleOk ? `fonts/${TITLE_FONT}` : null });
  graph.push(...lp.parts);
  let vLabel = 'vl';

  const banner = settings.banner ? normalizeBanner(settings.banner) : null;
  if (banner && bannerInfo) {
    if (banner.mode === 'chroma' && !caps.chromakey) {
      notes.push('Баннер пропущен: в этой сборке ffmpeg нет хромакея');
    } else {
      const shown = Math.min(banner.seconds, bannerInfo.isImage || !bannerInfo.duration ? banner.seconds : bannerInfo.duration, Math.max(1, dur - 0.5));
      const peakAt = seg.peak !== undefined && !preview ? seg.peak - seg.start : 0;
      const at = preview ? 0 : banner.when === 'peak' ? Math.max(0, Math.min(peakAt, dur - shown)) : Math.min(banner.start, Math.max(0, dur - shown));
      args.push(...bannerInputArgs(bannerInfo, caps, { loop: true, seconds: shown }), '-i', banner.file);
      graph.push(bannerFilter({ banner, inLabel: '[1:v]', outLabel: 'ban', W, fps, start: at, shown, fade: preview ? 0 : 0.3 }));
      const y = LAYOUTS[layout.id].bannerY;
      graph.push(`[${vLabel}][ban]overlay=x=(W-w)/2:y=${y}:eof_action=pass:format=auto[vb]`);
      vLabel = 'vb';
    }
  }

  if (assFile) {
    graph.push(`[${vLabel}]ass=${assFile}:fontsdir=fonts[vs]`);
    vLabel = 'vs';
  }
  graph.push(`[${vLabel}]format=yuv420p[vout]`);

  if (preview) {
    args.push('-filter_complex', graph.join(';'), '-map', '[vout]', '-frames:v', '1', '-an', outFile);
    return { args, notes, fps };
  }

  const tracks = source.audioStreams;
  let audioLabel = null;
  if (tracks > 0) {
    const a = audioGraph(tracks, settings.loudnorm !== false);
    graph.push(...a.parts);
    audioLabel = a.label;
  }
  args.push('-filter_complex', graph.join(';'), '-map', '[vout]');
  if (audioLabel) args.push('-map', `[${audioLabel}]`); else args.push('-an');
  args.push(
    '-t', f3(dur), ...encodeArgs(settings.quality, fps, caps, useHw), '-r', String(fps),
    '-movflags', '+faststart', '-progress', 'pipe:1', '-nostats', outFile
  );
  return { args, notes, fps };
}

/**
 * Рендер одного клипа. words: слова речи (время от начала клипа) для субтитров или null.
 * Возвращает { file, notes }.
 */
async function renderShort({ job, ffmpegPath, input, seg, source, settings, caps, workDir, outFile, words = null, bannerInfo = null, tag, onProgress }) {
  const layout = normalizeLayout(settings.layout);
  let assFile = null;
  const notes = [];
  const style = settings.captions && settings.captions.style;
  if (style && STYLE_IDS.includes(style) && words && words.length > 0) {
    if (!caps.ass) {
      notes.push('Субтитры не нарисованы: в этой сборке ffmpeg нет libass');
    } else {
      assFile = `subs_${tag}.ass`;
      fs.writeFileSync(path.join(workDir, assFile), buildAss({ words, style, marginV: LAYOUTS[layout.id].subMarginV, clipLength: seg.end - seg.start }), 'utf8');
    }
  }

  const dur = seg.end - seg.start;
  const attempt = async (useHw) => {
    const built = buildShortArgs({ input, seg, source, settings, caps, workDir, outFile, assFile, bannerInfo, useHw, tag });
    let buf = '';
    const res = await job.run(ffmpegPath, built.args, {
      cwd: workDir,
      onStdout: (d) => {
        buf += d.toString();
        const lines = buf.split('\n');
        buf = lines.pop();
        for (const line of lines) {
          const m = /^out_time_us=(\d+)/.exec(line);
          if (m && onProgress) onProgress(Math.min(1, Number(m[1]) / 1e6 / dur));
        }
      },
    });
    return { ...res, built };
  };

  const wantHw = settings.hw !== false && Boolean(caps.hwEncoder) && settings.quality !== 'max';
  let { code, stderr, built } = await attempt(wantHw);
  if (code !== 0 && wantHw && !job.cancelled) ({ code, stderr, built } = await attempt(false));
  if (code !== 0) {
    fs.rmSync(outFile, { force: true });
    throw new Error('Не удалось собрать клип: ' + (stderr.trim().split('\n').slice(-3).join(' | ') || 'код ' + code));
  }
  return { file: outFile, notes: [...built.notes, ...notes] };
}

/**
 * Один кадр в том виде, как он попадёт в ролик: шаблон, баннер и образец субтитров.
 * Возвращает PNG в виде data: URL.
 */
async function previewShort({ job, ffmpegPath, ffprobePath, input, settings, at }) {
  const caps = await probeRenderCaps({ job, ffmpegPath });
  const source = await probeSource({ job, ffprobePath, input });
  const workDir = makeWorkDir();
  const png = path.join(workDir, 'frame.png');
  try {
    const layout = normalizeLayout(settings.layout);
    const t = Math.min(Math.max(0, Number(at) || source.duration * 0.1), Math.max(0, source.duration - 3));
    const banner = settings.banner ? normalizeBanner(settings.banner) : null;
    const bannerInfo = banner ? await probeBanner({ job, ffprobePath, file: banner.file }) : null;
    let assFile = null;
    const style = settings.captions && settings.captions.style;
    if (style && STYLE_IDS.includes(style) && caps.ass) {
      assFile = 'subs_preview.ass';
      fs.writeFileSync(path.join(workDir, assFile), buildAss({ words: sampleWords(), style, marginV: LAYOUTS[layout.id].subMarginV }), 'utf8');
    }
    // В кадре с субтитрами нужна секунда речи: показываем кадр на 0,4 с клипа, когда уже видны первые слова.
    const built = buildShortArgs({
      input, seg: { start: t, end: t + 2 }, source, settings, caps, workDir, outFile: png, assFile, bannerInfo,
      preview: { at: t }, tag: 'preview',
    });
    if (assFile) {
      // Первый кадр выходит на 0 с, когда слов ещё нет: сдвигаем показ на 0,5 с.
      const i = built.args.indexOf('-frames:v');
      built.args.splice(i, 0, '-ss', '0.5');
    }
    const { code, stderr } = await job.run(ffmpegPath, built.args, { cwd: workDir });
    if (code !== 0 || !fs.existsSync(png)) {
      throw new Error('Не удалось показать кадр: ' + (stderr.trim().split('\n').pop() || 'код ' + code));
    }
    return { image: 'data:image/png;base64,' + fs.readFileSync(png).toString('base64'), notes: built.notes };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

module.exports = {
  probeRenderCaps, probeSource, pickFps, buildShortArgs, renderShort, previewShort, makeWorkDir, encodeArgs, STYLES, isImageFile,
};
