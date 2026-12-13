'use strict';

const { rollingMedian, movingAverage, percentile, median } = require('./analyzer');

/**
 * Поиск лучших моментов по звуку и картинке одновременно.
 *
 * Звук (то, что уже умеет analyzer): громкость голоса относительно обычного уровня в этой записи.
 * Картинка: «энергия движения» кадра (разница соседних кадров, считается по маленькой копии видео).
 * Оба сигнала переводятся в «типичные разбросы» (устойчивый z-score по медиане и MAD), поэтому
 * складываются честно и не зависят от громкости конкретного стримера и яркости игры.
 *
 * Число клипов задаётся рангом, а не порогом: берётся ровно столько лучших, сколько заказано,
 * лишь бы им хватило места в видео. Веса стартовые: они выбраны по описанным в исследованиях
 * подходам, а не обучены на разметке, и их стоит подстроить на своих стримах.
 */

const VIS_W = 64;
const VIS_H = 36;
const VIS_FPS = 2;

const WEIGHTS = { audioWithVisual: 0.75, visual: 0.25 };

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/**
 * Считает движение и яркость на каждую секунду видео. Картинка берётся по 2 кадра в секунду
 * в размере 64x36: этого хватает, чтобы заметить экшен, а декодирование остаётся единственной
 * заметной нагрузкой (для двухчасового 1080p это минуты, а не часы).
 * Возвращает { motion, luma }: два Float32Array, индекс = секунда видео.
 */
async function computeVisualProfile({ job, ffmpegPath, input, duration, onProgress }) {
  const seconds = Math.max(1, Math.ceil(duration));
  const motion = new Float32Array(seconds);
  const luma = new Float32Array(seconds);
  const counts = new Uint8Array(seconds);
  const frameBytes = VIS_W * VIS_H;

  const args = [
    '-hide_banner', '-loglevel', 'error', '-i', input,
    '-an', '-sn', '-dn',
    '-vf', `fps=${VIS_FPS},scale=${VIS_W}:${VIS_H}:flags=area,format=gray`,
    '-f', 'rawvideo', '-pix_fmt', 'gray', '-',
  ];

  let carry = Buffer.alloc(0);
  let prev = null;
  let index = 0;
  let lastReport = 0;

  const onFrame = (frame) => {
    const sec = Math.min(seconds - 1, Math.floor(index / VIS_FPS));
    let sum = 0;
    let diff = 0;
    for (let i = 0; i < frameBytes; i++) {
      sum += frame[i];
      if (prev) diff += Math.abs(frame[i] - prev[i]);
    }
    luma[sec] += sum / frameBytes;
    counts[sec] += 1;
    if (prev) motion[sec] = Math.max(motion[sec], diff / frameBytes);
    prev = Buffer.from(frame);
    index += 1;
  };

  const onData = (chunk) => {
    carry = carry.length ? Buffer.concat([carry, chunk]) : chunk;
    let offset = 0;
    while (carry.length - offset >= frameBytes) {
      onFrame(carry.subarray(offset, offset + frameBytes));
      offset += frameBytes;
    }
    carry = carry.subarray(offset);
    const second = Math.floor(index / VIS_FPS);
    if (onProgress && second - lastReport >= 30) {
      lastReport = second;
      onProgress(Math.min(1, second / seconds));
    }
  };

  const { code, stderr } = await job.run(ffmpegPath, args, { onStdout: onData });
  if (code !== 0) throw new Error('ffmpeg не смог прочитать картинку: ' + (stderr.trim().split('\n').pop() || 'код ' + code));
  for (let s = 0; s < seconds; s++) if (counts[s] > 0) luma[s] /= counts[s];
  if (onProgress) onProgress(1);
  return { motion, luma };
}

// Устойчивый разброс: 1,4826 * MAD (медианное абсолютное отклонение).
function robustSigma(values, floor) {
  const arr = Array.from(values).sort((a, b) => a - b);
  const mid = median(arr);
  const dev = arr.map((v) => Math.abs(v - mid)).sort((a, b) => a - b);
  return Math.max(floor, 1.4826 * median(dev));
}

function meanOver(values, from, to) {
  const a = Math.max(0, from);
  const b = Math.min(values.length, to);
  if (b <= a) return 0;
  let s = 0;
  for (let i = a; i < b; i++) s += values[i];
  return s / (b - a);
}

/**
 * Оценка каждой секунды. Возвращает { score, parts }, где parts: вклад каждого сигнала
 * (по ним потом подписывается момент).
 */
function scoreSeconds({ audio, visual }) {
  const n = Math.max(audio ? audio.voice.length : 0, visual ? visual.motion.length : 0);
  const score = new Float32Array(n);
  const parts = { loud: new Float32Array(n), sustain: new Float32Array(n), jump: new Float32Array(n), motion: new Float32Array(n) };

  let speechFloor = -90;
  let activeAt = () => true;
  if (audio) {
    const voice = audio.voice;
    const smooth = movingAverage(voice, 1);
    const baseline = rollingMedian(voice, 90); // «обычный» голос за ~3 минуты
    const diff = new Float32Array(voice.length);
    for (let i = 0; i < voice.length; i++) diff[i] = smooth[i] - baseline[i];
    const sigma = robustSigma(diff, 1);

    const quiet = percentile(voice, 0.1);
    const loud = percentile(voice, 0.9);
    speechFloor = Math.min(-35, Math.max(-60, quiet + 0.35 * (loud - quiet)));
    activeAt = (i) => voice[i] >= speechFloor;

    const z = new Float32Array(voice.length);
    for (let i = 0; i < voice.length; i++) z[i] = activeAt(i) ? clamp(diff[i] / sigma, 0, 6) : 0;
    for (let i = 0; i < voice.length; i++) {
      parts.loud[i] = z[i];
      parts.sustain[i] = meanOver(z, i, i + 7); // смех и долгая реакция держатся несколько секунд
      const before = meanOver(voice, i - 12, i - 3);
      parts.jump[i] = activeAt(i) ? clamp((smooth[i] - before) / sigma, 0, 6) : 0; // голос резко выше, чем был
    }
  }

  if (visual) {
    const m = movingAverage(visual.motion, 1);
    const base = rollingMedian(m, 60);
    const diff = new Float32Array(m.length);
    for (let i = 0; i < m.length; i++) diff[i] = m[i] - base[i];
    const sigma = robustSigma(diff, 0.3);
    for (let i = 0; i < m.length; i++) {
      // Чёрный экран и заставки с почти нулевой яркостью не считаются экшеном.
      parts.motion[i] = visual.luma[i] < 6 ? 0 : clamp(diff[i] / sigma, 0, 6);
    }
  }

  for (let i = 0; i < n; i++) {
    const a = 0.5 * parts.loud[i] + 0.3 * parts.sustain[i] + 0.2 * parts.jump[i];
    let s;
    if (audio && visual) s = WEIGHTS.audioWithVisual * a + WEIGHTS.visual * parts.motion[i];
    else if (audio) s = a;
    else s = parts.motion[i];
    // Участки без речи и без картинки-экшена слабее: уходят в конец списка, но не пропадают совсем.
    if (audio && i < audio.voice.length && !activeAt(i)) s *= 0.3;
    score[i] = s;
  }
  return { score, parts };
}

function tagFor(parts, i, hasVisual) {
  const options = [
    ['долгая реакция', 0.3 * parts.sustain[i]],
    ['внезапный всплеск', 0.2 * parts.jump[i] * 1.5],
    ['громкий голос', 0.5 * parts.loud[i]],
  ];
  if (hasVisual) options.push(['экшен на экране', 0.4 * parts.motion[i]]);
  options.sort((a, b) => b[1] - a[1]);
  return options[0][0];
}

/**
 * Выбор моментов.
 *   audio: профиль звука (computeProfile) или null; visual: computeVisualProfile или null;
 *   clipLen: длина клипа; count: сколько нужно; duration: длина видео.
 * Правила:
 *  - клипы не пересекаются;
 *  - сначала берём лучшие с квотой на каждые bucketSec секунд, чтобы топ не состоял из одной горячей минуты;
 *  - если квота не дала нужного числа, добираем лучшими из оставшихся;
 *  - клипов не больше, чем помещается в видео.
 * Возвращает список по убыванию рейтинга: { start, end, peak, score, tag, rank, weak }.
 */
function pickMoments({ audio, visual, clipLen, count, duration, preRoll = 0.35, bucketSec = 300 }) {
  if (!audio && !visual) return [];
  const { score, parts } = scoreSeconds({ audio, visual });
  const n = score.length;
  if (n === 0 || duration < 1) return [];

  const len = Math.min(clipLen, duration);
  const maxStart = Math.max(0, duration - len);
  const fits = Math.max(1, Math.floor(duration / len));
  const want = Math.min(count, fits);

  const cands = [];
  for (let i = 0; i < n; i++) {
    const start = Math.min(maxStart, Math.max(0, Math.round(i - len * preRoll)));
    cands.push({ peak: i, start, end: start + len, score: score[i] });
  }
  cands.sort((a, b) => b.score - a.score);

  const buckets = Math.max(1, Math.ceil(duration / bucketSec));
  const perBucket = Math.max(1, Math.ceil((want / buckets) * 1.2));
  const picked = [];
  const perBucketCount = new Map();
  const overlaps = (c) => picked.some((p) => c.start < p.end && c.end > p.start);

  for (const strict of [true, false]) {
    for (const c of cands) {
      if (picked.length >= want) break;
      if (picked.includes(c) || overlaps(c)) continue;
      const key = Math.floor(c.peak / bucketSec);
      if (strict && (perBucketCount.get(key) || 0) >= perBucket) continue;
      picked.push(c);
      perBucketCount.set(key, (perBucketCount.get(key) || 0) + 1);
    }
  }

  const strong = percentile(score, 0.9);
  return picked
    .sort((a, b) => b.score - a.score)
    .map((c, i) => ({
      start: c.start,
      end: c.end,
      peak: c.peak,
      score: Math.round(c.score * 10) / 10,
      tag: tagFor(parts, c.peak, Boolean(visual)),
      rank: i + 1,
      weak: c.score < strong * 0.35,
    }));
}

module.exports = { computeVisualProfile, scoreSeconds, pickMoments, WEIGHTS, VIS_FPS };
