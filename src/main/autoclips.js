'use strict';

const fs = require('fs');
const path = require('path');

const { analyzeVideo } = require('./pipeline');
const { computeVisualProfile, pickMoments } = require('./moments');
const { renderShort, probeRenderCaps, probeSource, makeWorkDir } = require('./render');
const { probeBanner, normalizeBanner } = require('./banner');
const { normalizeLayout } = require('./templates');
const { STYLE_IDS } = require('./captions');
const { checkAudio, clock, clockForFile, safeName, uniqueDir, pad } = require('./cutter');
const { LANGS } = require('./transcribe');

const MIN_CLIPS = 1;
const MAX_CLIPS = 200;
const LENGTHS = [20, 30, 45, 60];

function validateAuto(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('Не заданы параметры нарезки');
  if (typeof raw.outDir !== 'string' || !raw.outDir) throw new Error('Не выбрана папка для клипов');
  const count = Number(raw.count);
  if (!Number.isInteger(count) || count < MIN_CLIPS || count > MAX_CLIPS) throw new Error(`Количество клипов: от ${MIN_CLIPS} до ${MAX_CLIPS}`);
  const clipLen = Number(raw.clipLen);
  if (!LENGTHS.includes(clipLen)) throw new Error('Длина клипа: 20, 30, 45 или 60 секунд');
  const cap = raw.captions && STYLE_IDS.includes(raw.captions.style) ? raw.captions : null;
  return {
    outDir: raw.outDir,
    count,
    clipLen,
    layout: normalizeLayout(raw.layout),
    captions: cap && { style: cap.style, lang: LANGS.includes(cap.lang) ? cap.lang : 'ru', quality: cap.quality === 'accurate' ? 'accurate' : 'fast' },
    banner: raw.banner ? normalizeBanner(raw.banner) : null,
    fps: raw.fps === 30 || raw.fps === 60 || raw.fps === '30' || raw.fps === '60' ? Number(raw.fps) : 'auto',
    quality: ['max', 'good', 'fast'].includes(raw.quality) ? raw.quality : 'good',
    useVisual: raw.useVisual !== false,
    loudnorm: raw.loudnorm !== false,
    hw: raw.hw !== false,
  };
}

const stamp = () => {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
};

/**
 * Автонарезка по шаблону: для каждого видео находит лучшие моменты (звук и картинка),
 * монтирует из них вертикальные клипы выбранного шаблона, при желании добавляет
 * субтитры и баннер.
 *
 *   videos: [{ id, input, analysis? }]  analysis: готовый результат analyzeVideo (его можно переиспользовать);
 *   transcribe: async ({ input, start, end, audioStreams, lang }) => слова, либо null (без субтитров);
 *   captionsNote: почему субтитров нет, если их просили, а transcribe не дали.
 * onProgress({ stage: 'analyze' | 'cut', value, label })
 * Возвращает { folder, clips, note, analyses }.
 */
async function runAuto({ job, ffmpegPath, ffprobePath, videos, options, transcribe = null, captionsNote = '', onProgress }) {
  const opts = validateAuto(options);
  if (!Array.isArray(videos) || videos.length === 0) throw new Error('Не выбрано видео');
  videos.forEach((v) => {
    if (!v || typeof v.input !== 'string' || !v.input) throw new Error('Не выбрано видео');
  });

  const caps = await probeRenderCaps({ job, ffmpegPath });
  const notes = [];
  let bannerInfo = null;
  if (opts.banner) {
    if (!fs.existsSync(opts.banner.file)) throw new Error('Файл баннера не найден: ' + path.basename(opts.banner.file));
    bannerInfo = await probeBanner({ job, ffprobePath, file: opts.banner.file });
  }
  if (opts.captions && !transcribe) {
    notes.push(captionsNote || 'Субтитры не добавлены: нет движка распознавания речи.');
  }

  const analyses = [];
  const plans = [];
  const many = videos.length > 1;

  for (let v = 0; v < videos.length; v++) {
    const input = videos[v].input;
    const tag = many ? ` (${v + 1} из ${videos.length})` : '';
    const step = (label, f) => onProgress({ stage: 'analyze', value: (v + f) / videos.length, label: label + tag });

    let info = videos[v].analysis;
    if (!info) {
      step('Слушаю звук', 0);
      info = await analyzeVideo({ job, ffmpegPath, ffprobePath, input, onProgress: (f) => step('Слушаю звук', f) });
    }
    if (opts.useVisual && !info.visual) {
      step('Смотрю картинку', 0);
      info.visual = await computeVisualProfile({ job, ffmpegPath, input, duration: info.duration, onProgress: (f) => step('Смотрю картинку', f) });
    }
    analyses.push(info);

    const audio = info.profile || null;
    const visual = opts.useVisual ? info.visual : null;
    if (!audio && !visual) {
      notes.push(`${path.basename(input)}: нет звука, а анализ картинки выключен. Видео пропущено.`);
      plans.push([]);
      continue;
    }
    step('Ищу лучшие моменты', 1);
    const moments = pickMoments({ audio, visual, clipLen: opts.clipLen, count: opts.count, duration: info.duration });
    if (moments.length < opts.count) {
      const maxFit = Math.max(1, Math.floor(info.duration / opts.clipLen));
      notes.push(
        moments.length < Math.min(opts.count, maxFit)
          ? `${path.basename(input)}: нашлось ${moments.length} из ${opts.count}.`
          : `${path.basename(input)}: в видео помещается только ${moments.length} клипов по ${opts.clipLen} с (заказано ${opts.count}).`
      );
    }
    plans.push(moments);
  }

  const total = plans.reduce((s, p) => s + p.length, 0);
  if (total === 0) {
    return { folder: null, clips: [], note: notes.join(' ') || 'Подходящих моментов не нашлось', analyses };
  }

  const workDir = makeWorkDir();
  const clips = [];
  const folders = [];
  let done = 0;
  let captionFailed = 0;
  const noteSet = new Set();
  try {
    for (let v = 0; v < videos.length; v++) {
      if (plans[v].length === 0) continue;
      const input = videos[v].input;
      const name = safeName(path.parse(input).name);
      const source = await probeSource({ job, ffprobePath, input });
      const folder = uniqueDir(opts.outDir, many ? `${name}_${opts.layout.id}` : `${name}_${opts.layout.id}_${stamp()}`);
      folders.push(folder);
      const lines = [];

      for (const m of plans[v]) {
        job.throwIfCancelled();
        const file = path.join(folder, `${pad(m.rank, 3)}_${name}_${clockForFile(m.start)}.mp4`);
        const label = (what) => onProgress({ stage: 'cut', value: (done + 0.5) / total, label: `${what} ${done + 1} из ${total}` });

        let words = null;
        if (opts.captions && transcribe) {
          label('Распознаю речь, клип');
          try {
            words = await transcribe({ input, start: m.start, end: m.end, audioStreams: source.audioStreams, lang: opts.captions.lang });
          } catch (err) {
            if (err && err.name === 'CancelledError') throw err;
            captionFailed += 1;
            noteSet.add(`Субтитры: ${err.message}`);
          }
        }

        label('Монтирую клип');
        const res = await renderShort({
          job, ffmpegPath, input, seg: m, source, caps, workDir, outFile: file, words, bannerInfo, tag: `${v}_${m.rank}`,
          settings: { layout: opts.layout, captions: opts.captions, banner: opts.banner, fps: opts.fps, quality: opts.quality, loudnorm: opts.loudnorm, hw: opts.hw },
          onProgress: (f) => onProgress({ stage: 'cut', value: (done + f) / total, label: `Монтирую клип ${done + 1} из ${total}` }),
        });
        res.notes.forEach((n) => noteSet.add(n));

        let audio = source.audioStreams > 0 ? 'ok' : 'none';
        if (source.audioStreams > 0) audio = await checkAudio({ job, ffmpegPath, file, length: m.end - m.start });
        const mark = { ok: '', partial: '  [звук пропадает]', none: '  [нет звука]' }[audio];
        lines.push(`${pad(m.rank, 3)}  ${clock(m.start)} - ${clock(m.end)}  ${path.basename(file)}  ${m.tag}${mark}`);
        clips.push({ index: m.rank, start: m.start, end: m.end, peak: m.peak, file, score: m.score, tag: m.weak ? `${m.tag} (слабый)` : m.tag, audio, video: name });
        done += 1;
        onProgress({ stage: 'cut', value: done / total, label: `Готово ${done} из ${total}` });
      }
      fs.writeFileSync(path.join(folder, 'timecodes.txt'), lines.join('\n') + '\n', 'utf8');
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }

  if (captionFailed > 0) notes.push(`У ${captionFailed} клипов нет субтитров: речь не распозналась.`);
  notes.push(...noteSet);
  const noSound = clips.filter((c) => c.audio !== 'ok').length;
  if (noSound > 0) notes.push(`В ${noSound} клипах звук пропадает: они отмечены в списке.`);

  return { folder: folders.length === 1 ? folders[0] : opts.outDir, clips, note: notes.join(' '), analyses };
}

module.exports = { runAuto, validateAuto, MAX_CLIPS, LENGTHS };
