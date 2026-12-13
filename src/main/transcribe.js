'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');

/**
 * Распознавание речи для субтитров, полностью на компьютере пользователя.
 * Движок: whisper.cpp (программа whisper-cli). Готовых сборок для Mac у проекта нет,
 * поэтому приложение собирает whisper-cli в GitHub Actions и кладёт рядом с собой
 * (папка resources/whisper). Модель речи скачивается один раз при первом использовании.
 */

const MODELS = {
  fast: { file: 'ggml-small-q5_1.bin', label: 'Быстро (small, около 190 МБ)', size: 190 },
  accurate: { file: 'ggml-large-v3-turbo-q5_0.bin', label: 'Точнее (turbo, около 570 МБ)', size: 574 },
};
const MODEL_URL = (file) => `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${file}`;
const exe = process.platform === 'win32' ? '.exe' : '';
const LANGS = ['ru', 'en', 'auto'];

/** Где может лежать whisper-cli: рядом с приложением, в данных приложения, в системе. */
function whisperCandidates({ resourcesPath, userDataDir }) {
  const list = [];
  if (resourcesPath) list.push(path.join(resourcesPath, 'whisper', 'whisper-cli' + exe));
  if (userDataDir) list.push(path.join(userDataDir, 'tools', 'whisper', 'whisper-cli' + exe));
  if (process.platform === 'darwin') list.push('/opt/homebrew/bin/whisper-cli', '/usr/local/bin/whisper-cli');
  if (process.env.WHISPER_CLI) list.unshift(process.env.WHISPER_CLI);
  return list;
}

function findWhisper(where) {
  return whisperCandidates(where).find((p) => {
    try { return fs.statSync(p).isFile(); } catch (_) { return false; }
  }) || null;
}

function downloadFile(url, dest, onProgress, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 8) { reject(new Error('Слишком много перенаправлений при загрузке модели')); return; }
    https
      .get(url, { headers: { 'User-Agent': 'clipper-app' } }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          downloadFile(new URL(res.headers.location, url).toString(), dest, onProgress, redirects + 1).then(resolve, reject);
          return;
        }
        if (res.statusCode !== 200) { res.resume(); reject(new Error(`Не удалось скачать модель речи (HTTP ${res.statusCode})`)); return; }
        const total = Number(res.headers['content-length']) || 0;
        let got = 0;
        const tmp = dest + '.part';
        const out = fs.createWriteStream(tmp);
        res.on('data', (d) => { got += d.length; if (onProgress && total) onProgress(Math.min(1, got / total)); });
        res.pipe(out);
        out.on('finish', () => out.close(() => { fs.renameSync(tmp, dest); resolve(); }));
        out.on('error', reject);
        res.on('error', reject);
      })
      .on('error', reject);
  });
}

/** Находит модель на диске или скачивает её. Возвращает путь к файлу модели. */
async function ensureModel({ userDataDir, quality, onProgress }) {
  const model = MODELS[quality] || MODELS.fast;
  const dir = path.join(userDataDir, 'models');
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, model.file);
  // Файл меньше ожидаемого значит, что прошлая загрузка оборвалась.
  const ok = fs.existsSync(dest) && fs.statSync(dest).size > model.size * 0.9 * 1024 * 1024;
  if (!ok) await downloadFile(MODEL_URL(model.file), dest, onProgress);
  return dest;
}

// Типичные «галлюцинации» whisper на тишине и музыке: их в субтитрах быть не должно.
const JUNK = /(субтитр|dimatorzok|продолжение следует|подписывайтесь|спасибо за просмотр|thanks for watching|amara\.org)/i;

/** Убирает мусор из результата: служебные пометки, выдуманные фразы, зацикливание на одном слове. */
function cleanWords(words) {
  const out = [];
  let repeats = 0;
  for (const word of words) {
    const w = word.w.trim();
    if (!w || /^[\[(].*[\])]$/.test(w) || /^[♪♫*]+$/.test(w)) continue;
    if (JUNK.test(w)) continue;
    const last = out[out.length - 1];
    if (last && last.w.toLowerCase() === w.toLowerCase()) {
      repeats += 1;
      if (repeats >= 3) continue;
    } else {
      repeats = 0;
    }
    out.push({ ...word, w });
  }
  return out;
}

/** Разбор JSON whisper-cli (запуск с -ml 1 -sow: каждое слово отдельной записью). */
function parseWhisperJson(text) {
  const data = JSON.parse(text);
  const rows = Array.isArray(data.transcription) ? data.transcription : [];
  const words = rows
    .map((r) => ({ w: String(r.text || ''), start: Number(r.offsets && r.offsets.from) / 1000, end: Number(r.offsets && r.offsets.to) / 1000 }))
    .filter((x) => x.w.trim() && Number.isFinite(x.start) && Number.isFinite(x.end));
  return cleanWords(words);
}

/**
 * Распознаёт речь в отрезке видео. Берёт все звуковые дорожки (у стримов голос и игра бывают
 * отдельно), готовит моно 16 кГц и запускает whisper-cli.
 * Возвращает слова [{ w, start, end }] со временем от начала отрезка.
 */
async function transcribeSegment({ job, ffmpegPath, whisperPath, modelPath, input, start, end, audioStreams, lang = 'ru', tmpDir }) {
  if (audioStreams <= 0) return [];
  const dir = tmpDir || fs.mkdtempSync(path.join(os.tmpdir(), 'clipper-stt-'));
  const base = path.join(dir, `seg_${Math.round(start * 1000)}`);
  const wav = base + '.wav';
  try {
    const n = Math.min(audioStreams, 4);
    const prep = [];
    for (let i = 0; i < n; i++) prep.push(`[0:a:${i}]aformat=channel_layouts=mono,aresample=16000[s${i}]`);
    const mix = n > 1
      ? `${Array.from({ length: n }, (_, i) => `[s${i}]`).join('')}amix=inputs=${n}:duration=longest:dropout_transition=0[m]`
      : '[s0]anull[m]';
    const ex = await job.run(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-y', '-ss', String(start), '-t', String(end - start), '-i', input,
      '-vn', '-filter_complex', [...prep, mix].join(';'), '-map', '[m]', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav,
    ]);
    if (ex.code !== 0) throw new Error('Не удалось подготовить звук для субтитров');

    const run = await job.run(whisperPath, [
      '-m', modelPath, '-f', wav, '-l', LANGS.includes(lang) ? lang : 'ru',
      '-ml', '1', '-sow', '-oj', '-of', base, '-np', '-t', String(Math.max(2, Math.min(8, os.cpus().length - 1))),
    ]);
    if (run.code !== 0) throw new Error('Распознавание речи не удалось: ' + (run.stderr.trim().split('\n').pop() || 'код ' + run.code));
    return parseWhisperJson(fs.readFileSync(base + '.json', 'utf8'));
  } finally {
    if (!tmpDir) fs.rmSync(dir, { recursive: true, force: true });
    else for (const f of [wav, base + '.json']) fs.rmSync(f, { force: true });
  }
}

module.exports = { MODELS, LANGS, findWhisper, whisperCandidates, ensureModel, transcribeSegment, parseWhisperJson, cleanWords };
