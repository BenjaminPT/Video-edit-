'use strict';

// Проверка автонарезки по шаблонам на синтетическом стриме, где известно, что и когда происходит:
//   40, 100, 160 с  голосовые реакции (громко в диапазоне голоса), картинка спокойная
//   220-227 с       вспышка движения на экране без изменения звука
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { Job } = require('../src/main/job');
const { computeProfile } = require('../src/main/analyzer');
const { computeVisualProfile, pickMoments } = require('../src/main/moments');
const { LAYOUT_IDS, normalizeLayout, wrapTitle } = require('../src/main/templates');
const { STYLE_IDS, buildAss, groupWords } = require('../src/main/captions');
const { detectBanner, normalizeBanner } = require('../src/main/banner');
const { renderShort, previewShort, probeRenderCaps, probeSource, makeWorkDir, pickFps } = require('../src/main/render');
const { runAuto, validateAuto } = require('../src/main/autoclips');
const { parseWhisperJson, cleanWords } = require('../src/main/transcribe');

function resolveTool(name) {
  try {
    if (name === 'ffmpeg') return require('ffmpeg-static');
    return require('ffprobe-static').path;
  } catch (_) {
    return name;
  }
}
const ffmpeg = process.env.FFMPEG || resolveTool('ffmpeg');
const ffprobe = process.env.FFPROBE || resolveTool('ffprobe');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clipper-auto-'));
const P = (n) => path.join(tmp, n);
const TOTAL = 300;
const REACTIONS = [40, 100, 160];
const ACTION = [220, 227];

function ff(args, what) {
  const r = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, `не удалось создать ${what}: ${r.stderr}`);
}

function probeVideo(file) {
  const r = spawnSync(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,avg_frame_rate,pix_fmt', '-of', 'json', file], { encoding: 'utf8' });
  const s = JSON.parse(r.stdout).streams[0];
  const [a, b] = s.avg_frame_rate.split('/').map(Number);
  return { width: s.width, height: s.height, fps: a / b, pix: s.pix_fmt };
}

// Цвет одного пикселя кадра на секунде t
function pixel(file, t, x, y) {
  const r = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-ss', String(t), '-i', file, '-frames:v', '1', '-vf', `crop=1:1:${x}:${y},format=rgb24`, '-f', 'rawvideo', '-'], { encoding: 'buffer' });
  assert.strictEqual(r.status, 0, 'не удалось прочитать кадр');
  return [r.stdout[0], r.stdout[1], r.stdout[2]];
}

const covers = (m, t) => m.start <= t && m.end >= t;

(async () => {
  // ---- исходники
  const lavfi = (src) => ['-f', 'lavfi', '-i', src];
  ff([
    ...lavfi(`color=c=0x404040:s=320x180:r=10:d=${TOTAL}`),
    ...lavfi(`anoisesrc=d=${TOTAL}:c=pink:a=0.01:r=8000`),
    ...lavfi(`sine=f=300:d=${TOTAL}:r=8000`),
    ...lavfi(`sine=f=500:d=${TOTAL}:r=8000`),
    '-filter_complex', [
      `[0:v]noise=alls=80:allf=t:enable='between(t,${ACTION[0]},${ACTION[1]})'[v]`,
      '[2:a]volume=0.24[bg]',
      `[3:a]volume='4*(${REACTIONS.map((t) => `between(t,${t},${t + 6})`).join('+')})':eval=frame[burst]`,
      '[1:a][bg][burst]amix=inputs=3:normalize=0[a]',
    ].join(';'),
    '-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '10', '-c:a', 'aac', P('stream.mp4'),
  ], 'тестовый стрим');
  ff([...lavfi('color=c=0x303030:s=640x360:r=30:d=12'), ...lavfi('sine=f=440:d=12'), '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', P('plain.mp4')], 'ровный фон');
  // Баннер на зелёном фоне: красный квадрат по центру
  ff([...lavfi('color=c=0x00ff00:s=320x180:r=30:d=3'), ...lavfi('color=c=red:s=100x100:r=30:d=3'),
    '-filter_complex', '[0:v][1:v]overlay=(W-w)/2:(H-h)/2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', P('banner_green.mp4')], 'баннер на зелёном');
  // Баннер с прозрачностью: красный квадрат и прозрачные поля
  ff([...lavfi('color=c=red:s=100x100'), '-frames:v', '1', '-vf', 'format=rgba,pad=320:180:110:40:color=black@0', P('banner_alpha.png')], 'прозрачный баннер');
  // Серый баннер без однотонного фона
  ff([...lavfi('testsrc2=s=320x180:r=30:d=2'), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', P('banner_busy.mp4')], 'баннер с картинкой');

  const job = new Job();
  const caps = await probeRenderCaps({ job, ffmpegPath: ffmpeg });
  assert.ok(caps.ass && caps.chromakey, 'для тестов нужен ffmpeg с libass и chromakey');
  const source = await probeSource({ job, ffprobePath: ffprobe, input: P('stream.mp4') });

  // ---- поиск моментов
  const audio = await computeProfile({ job, ffmpegPath: ffmpeg, input: P('stream.mp4'), duration: source.duration, audioStreams: 1 });
  const visual = await computeVisualProfile({ job, ffmpegPath: ffmpeg, input: P('stream.mp4'), duration: source.duration });
  assert.strictEqual(visual.motion.length, Math.ceil(source.duration));
  assert.ok(visual.motion[223] > visual.motion[200] * 5 + 1, `движение в кадре должно быть заметно (${visual.motion[223]} против ${visual.motion[200]})`);

  const both = pickMoments({ audio, visual, clipLen: 20, count: 8, duration: source.duration });
  assert.strictEqual(both.length, 8, 'должно найтись 8 моментов, найдено ' + both.length);
  [...REACTIONS, 223].forEach((t) => assert.ok(both.slice(0, 6).some((m) => covers(m, t + 2)), `момент на ${t} с должен войти в первые шесть`));
  both.forEach((a, i) => both.forEach((b, j) => {
    if (i < j) assert.ok(a.end <= b.start || b.end <= a.start, `клипы ${i + 1} и ${j + 1} пересекаются`);
  }));
  assert.ok(both.every((m, i) => i === 0 || both[i - 1].score >= m.score), 'момент должны идти по убыванию оценки');
  assert.ok(both.every((m) => m.tag && m.rank >= 1), 'у каждого момента есть подпись и место');
  assert.ok(both.find((m) => covers(m, 225)).tag.includes('экшен'), 'вспышка движения подписана как экшен');

  const audioOnly = pickMoments({ audio, visual: null, clipLen: 20, count: 3, duration: source.duration });
  REACTIONS.forEach((t) => assert.ok(audioOnly.some((m) => covers(m, t + 2)), `без картинки реакция ${t} с тоже находится`));

  const crowded = pickMoments({ audio, visual, clipLen: 20, count: 100, duration: source.duration });
  assert.ok(crowded.length <= 15 && crowded.length >= 10, 'больше клипов, чем помещается, не выдаётся: ' + crowded.length);
  assert.strictEqual(pickMoments({ audio: null, visual, clipLen: 20, count: 2, duration: source.duration }).length, 2, 'без звука можно искать по картинке');
  assert.deepStrictEqual(pickMoments({ audio: null, visual: null, clipLen: 20, count: 5, duration: 100 }), []);

  // ---- шаблоны
  assert.strictEqual(LAYOUT_IDS.length, 6, 'шаблонов должно быть шесть');
  assert.strictEqual(normalizeLayout({ id: 'нет такого' }).id, 'blur');
  assert.strictEqual(normalizeLayout({ id: 'split', cam: { corner: 'xx', size: 9 } }).cam.size, 0.6);
  assert.deepStrictEqual(wrapTitle('Смотри до конца этого видео обязательно', 16), ['Смотри до конца', 'этого видео', 'обязательно']);
  assert.strictEqual(pickFps('auto', 59.94), 60);
  assert.strictEqual(pickFps('auto', 30), 30);
  assert.strictEqual(pickFps(30, 60), 30);

  const work = makeWorkDir();
  const base = { fps: 'auto', quality: 'fast', hw: false, loudnorm: true };
  const plainSrc = await probeSource({ job, ffprobePath: ffprobe, input: P('plain.mp4') });
  for (const id of LAYOUT_IDS) {
    const out = P(`layout_${id}.mp4`);
    const res = await renderShort({
      job, ffmpegPath: ffmpeg, input: P('plain.mp4'), seg: { start: 1, end: 5, peak: 3 }, source: plainSrc, caps, workDir: work, outFile: out, tag: id,
      settings: { ...base, layout: { id, title: 'Смотри до конца', cam: { corner: 'br', size: 0.3 } } },
    });
    const v = probeVideo(out);
    assert.deepStrictEqual([v.width, v.height, v.fps, v.pix], [1080, 1920, 30, 'yuv420p'], `шаблон ${id}: ${JSON.stringify(v)}`);
    // без drawtext в сборке ffmpeg шаблон «С заголовком» честно предупреждает, что заголовка нет
    assert.strictEqual(res.notes.length, id === 'title' && !caps.drawtext ? 1 : 0, `шаблон ${id}: ${res.notes}`);
    const a = spawnSync(ffprobe, ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', out], { encoding: 'utf8' });
    assert.strictEqual(a.stdout.trim(), 'aac', `шаблон ${id}: звук должен сохраниться`);
  }
  // 60 кадров сохраняются, когда исходник 60 кадров
  ff([...lavfi('testsrc2=s=640x360:r=60:d=3'), '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', P('fps60.mp4')], 'видео 60 кадров');
  const src60 = await probeSource({ job, ffprobePath: ffprobe, input: P('fps60.mp4') });
  await renderShort({ job, ffmpegPath: ffmpeg, input: P('fps60.mp4'), seg: { start: 0, end: 2 }, source: src60, caps, workDir: work, outFile: P('out60.mp4'), tag: 'f60', settings: { ...base, layout: { id: 'blur' } } });
  assert.strictEqual(probeVideo(P('out60.mp4')).fps, 60, 'частота 60 кадров должна сохраниться');

  // ---- субтитры
  const words = [
    { w: 'Это', start: 0.2, end: 0.5 }, { w: 'просто', start: 0.5, end: 0.9 }, { w: 'невероятно!', start: 0.9, end: 1.6 },
    { w: 'Смотри', start: 3.0, end: 3.4 }, { w: 'что', start: 3.4, end: 3.6 }, { w: 'дальше', start: 3.6, end: 4.2 },
  ];
  assert.strictEqual(groupWords(words, { perLine: 4, chars: 24 }).length, 2, 'после конца предложения и паузы начинается новая строка');
  assert.strictEqual(STYLE_IDS.length, 6, 'стилей субтитров должно быть шесть');
  for (const id of STYLE_IDS) {
    const ass = buildAss({ words, style: id, marginV: 480 });
    assert.ok(ass.includes('PlayResY: 1920') && ass.includes('Dialogue:'), `стиль ${id}: нет реплик`);
    assert.ok(!/[{}]\s*[{}]/.test(ass.replace(/\{[^}]*\}/g, '')), `стиль ${id}: разметка не закрыта`);
  }
  assert.ok(buildAss({ words, style: 'karaoke' }).includes('{\\k'), 'в караоке есть теги \\k');
  assert.ok(buildAss({ words, style: 'bold' }).includes('ЭТО'), 'крупный стиль пишет заглавными');
  assert.ok(!buildAss({ words: [{ w: 'а{b}\\c', start: 0, end: 1 }], style: 'classic' }).includes('{b}'), 'служебные символы из речи убираются');
  assert.strictEqual(buildAss({ words: [], style: 'classic' }).includes('Dialogue:'), false);
  for (const id of STYLE_IDS) {
    const out = P(`caps_${id}.mp4`);
    await renderShort({ job, ffmpegPath: ffmpeg, input: P('plain.mp4'), seg: { start: 0, end: 5 }, source: plainSrc, caps, workDir: work, outFile: out, tag: 'c' + id, words, settings: { ...base, layout: { id: 'blur' }, captions: { style: id } } });
    assert.strictEqual(probeVideo(out).height, 1920);
  }
  // Субтитры действительно нарисованы: кадр с текстом отличается от кадра без него
  const noCaps = P('nocaps.mp4');
  await renderShort({ job, ffmpegPath: ffmpeg, input: P('plain.mp4'), seg: { start: 0, end: 5 }, source: plainSrc, caps, workDir: work, outFile: noCaps, tag: 'nc', settings: { ...base, layout: { id: 'blur' } } });
  const row = (file) => spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-ss', '0.8', '-i', file, '-frames:v', '1', '-vf', 'crop=1000:140:40:1360,format=gray', '-f', 'rawvideo', '-'], { encoding: 'buffer' }).stdout;
  const withText = row(P('caps_classic.mp4'));
  const without = row(noCaps);
  let diffPixels = 0;
  for (let i = 0; i < withText.length; i++) if (Math.abs(withText[i] - without[i]) > 40) diffPixels++;
  assert.ok(diffPixels > 2000, `субтитры должны быть видны, отличается ${diffPixels} точек`);

  // ---- разбор ответа whisper
  const parsed = parseWhisperJson(JSON.stringify({ transcription: [
    { text: ' Привет', offsets: { from: 120, to: 480 } },
    { text: ' [музыка]', offsets: { from: 500, to: 900 } },
    { text: ' Субтитры сделал DimaTorzok', offsets: { from: 900, to: 1500 } },
    { text: ' мир', offsets: { from: 1500, to: 1900 } },
  ] }));
  assert.deepStrictEqual(parsed.map((x) => x.w), ['Привет', 'мир']);
  assert.strictEqual(parsed[0].start, 0.12);
  const looped = cleanWords(Array.from({ length: 8 }, (_, i) => ({ w: 'да', start: i, end: i + 0.5 })));
  assert.ok(looped.length <= 3, 'зацикливание на одном слове обрезается');

  // ---- баннер
  const green = await detectBanner({ job, ffmpegPath: ffmpeg, ffprobePath: ffprobe, file: P('banner_green.mp4'), caps });
  assert.strictEqual(green.mode, 'chroma', JSON.stringify(green));
  assert.strictEqual(green.despill, 'green');
  const gc = parseInt(green.color.slice(2), 16);
  assert.ok(((gc >> 8) & 255) > 230 && (gc >> 16) < 40 && (gc & 255) < 40, 'цвет ключа должен быть зелёным: ' + green.color);
  const alpha = await detectBanner({ job, ffmpegPath: ffmpeg, ffprobePath: ffprobe, file: P('banner_alpha.png'), caps });
  assert.strictEqual(alpha.mode, 'alpha');
  const busy = await detectBanner({ job, ffmpegPath: ffmpeg, ffprobePath: ffprobe, file: P('banner_busy.mp4'), caps });
  assert.strictEqual(busy.mode, 'none', 'картинка без однотонного фона не должна «вырезаться»: ' + JSON.stringify(busy));
  assert.strictEqual(normalizeBanner({ file: 'x.mp4', seconds: 99, widthPct: 5, mode: 'вздор' }).seconds, 6);
  assert.strictEqual(normalizeBanner({}), null);

  for (const [name, det, file] of [['green', green, 'banner_green.mp4'], ['alpha', alpha, 'banner_alpha.png']]) {
    const out = P(`with_banner_${name}.mp4`);
    const bannerInfo = await require('../src/main/banner').probeBanner({ job, ffprobePath: ffprobe, file: P(file) });
    await renderShort({
      job, ffmpegPath: ffmpeg, input: P('plain.mp4'), seg: { start: 0, end: 8 }, source: plainSrc, caps, workDir: work, outFile: out, tag: 'b' + name, bannerInfo,
      settings: { ...base, layout: { id: 'blur' }, banner: { file: P(file), mode: det.mode, color: det.color, despill: det.despill, sensitivity: det.sensitivity, widthPct: 40, start: 0.8, seconds: 4 } },
    });
    const mid = pixel(out, 2, 540, 321); // центр баннера: красный квадрат
    assert.ok(mid[0] > 180 && mid[1] < 90 && mid[2] < 90, `баннер ${name}: в центре должен быть красный, а там ${mid}`);
    const edge = pixel(out, 2, 340, 215); // угол баннера: фон убран, виден кадр под ним
    assert.ok(edge[1] < 110, `баннер ${name}: зелёный фон должен исчезнуть, а там ${edge}`);
    const before = pixel(out, 0.2, 540, 321);
    assert.ok(before[0] < 120, `баннер ${name}: до его появления красного быть не должно: ${before}`);
    const after = pixel(out, 6, 540, 321);
    assert.ok(after[0] < 120, `баннер ${name}: после 4 секунд он должен исчезнуть: ${after}`);
  }

  // ---- предпросмотр
  const prev = await previewShort({
    job, ffmpegPath: ffmpeg, ffprobePath: ffprobe, input: P('plain.mp4'), at: 2,
    settings: { layout: { id: 'split', cam: { corner: 'tl', size: 0.3 } }, captions: { style: 'bold' }, banner: { file: P('banner_green.mp4'), mode: 'chroma', color: green.color, despill: 'green', sensitivity: 0.12, widthPct: 40 } },
  });
  assert.ok(prev.image.startsWith('data:image/png;base64,') && prev.image.length > 5000, 'предпросмотр отдаёт картинку');

  // ---- проверка параметров
  assert.throws(() => validateAuto({ outDir: tmp, count: 0, clipLen: 30 }), /Количество/);
  assert.throws(() => validateAuto({ outDir: tmp, count: 5, clipLen: 33 }), /Длина/);
  assert.throws(() => validateAuto({ count: 5, clipLen: 30 }), /папк/);
  assert.strictEqual(validateAuto({ outDir: tmp, count: 5, clipLen: 30, captions: { style: 'нет' } }).captions, null);

  // ---- всё вместе: видео -> моменты -> шаблон + субтитры + баннер
  const progress = [];
  const asked = [];
  const result = await runAuto({
    job: new Job(), ffmpegPath: ffmpeg, ffprobePath: ffprobe,
    videos: [{ id: '1', input: P('stream.mp4') }],
    options: {
      outDir: P('out'), count: 4, clipLen: 20, fps: 'auto', quality: 'fast', hw: false,
      layout: { id: 'split', cam: { corner: 'br', size: 0.3 } }, captions: { style: 'karaoke', lang: 'ru' },
      banner: { file: P('banner_green.mp4'), mode: 'chroma', color: green.color, despill: 'green', sensitivity: 0.12, widthPct: 40, start: 0.8, seconds: 4 },
      useVisual: true,
    },
    transcribe: async (req) => { asked.push(req); return words; },
    onProgress: (p) => progress.push(p),
  });
  assert.strictEqual(result.clips.length, 4, 'нужно 4 клипа: ' + result.note);
  assert.strictEqual(asked.length, 4, 'речь распознаётся для каждого клипа');
  assert.ok(progress.some((p) => p.stage === 'analyze') && progress.some((p) => p.stage === 'cut' && p.value === 1), 'прогресс доходит до конца');
  result.clips.forEach((c) => {
    assert.ok(fs.existsSync(c.file), 'клип создан');
    const v = probeVideo(c.file);
    assert.deepStrictEqual([v.width, v.height], [1080, 1920]);
    assert.strictEqual(c.audio, 'ok', 'звук в клипе есть');
    assert.ok(path.basename(c.file).startsWith(String(c.index).padStart(3, '0')), 'имя файла начинается с места в рейтинге');
  });
  assert.ok(fs.existsSync(path.join(result.folder, 'timecodes.txt')));
  [...REACTIONS, 223].forEach((t) => assert.ok(result.clips.some((c) => covers(c, t + 2)), `среди клипов должен быть момент на ${t} с`));
  assert.ok(result.analyses[0].visual, 'анализ картинки отдаётся наружу для повторного использования');

  // Повторный запуск берёт готовый анализ и не считает заново
  const again = await runAuto({
    job: new Job(), ffmpegPath: ffmpeg, ffprobePath: ffprobe,
    videos: [{ id: '1', input: P('stream.mp4'), analysis: result.analyses[0] }],
    options: { outDir: P('out2'), count: 2, clipLen: 20, quality: 'fast', hw: false, layout: { id: 'crop', focusX: 0.3 } },
    onProgress: (p) => assert.notStrictEqual(p.label && p.label.startsWith('Слушаю'), true, 'готовый анализ не должен считаться заново'),
  });
  assert.strictEqual(again.clips.length, 2);

  // Просили субтитры, а распознавания нет: клипы всё равно делаются, а причина названа
  const noStt = await runAuto({
    job: new Job(), ffmpegPath: ffmpeg, ffprobePath: ffprobe,
    videos: [{ id: '1', input: P('stream.mp4'), analysis: result.analyses[0] }],
    options: { outDir: P('out3'), count: 1, clipLen: 20, quality: 'fast', hw: false, layout: { id: 'blur' }, captions: { style: 'classic' } },
    captionsNote: 'Нет движка распознавания.', onProgress() {},
  });
  assert.strictEqual(noStt.clips.length, 1);
  assert.ok(noStt.note.includes('Нет движка распознавания'), 'причина отсутствия субтитров названа: ' + noStt.note);

  // Отмена посреди работы
  const cancelJob = new Job();
  const pending = runAuto({
    job: cancelJob, ffmpegPath: ffmpeg, ffprobePath: ffprobe,
    videos: [{ id: '1', input: P('stream.mp4'), analysis: result.analyses[0] }],
    options: { outDir: P('out4'), count: 6, clipLen: 20, quality: 'max', hw: false, layout: { id: 'punch' } },
    onProgress: (p) => { if (p.stage === 'cut') cancelJob.cancel(); },
  });
  await assert.rejects(pending, (e) => e.name === 'CancelledError');

  fs.rmSync(work, { recursive: true, force: true });
  fs.rmSync(tmp, { recursive: true, force: true });
  // Списки в окне (renderer/auto.js) должны совпадать с движком
  {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'renderer', 'auto.js'), 'utf8');
    const ids = (name) => [...src.match(new RegExp('const ' + name + ' = \\[([\\s\\S]*?)\\n  \\];'))[1].matchAll(/id: '(\w+)'/g)].map((m) => m[1]);
    assert.deepStrictEqual(ids('TEMPLATES'), require('../src/main/templates').LAYOUT_IDS, 'шаблоны окна и движка расходятся');
    assert.deepStrictEqual(ids('CAPTION_STYLES'), require('../src/main/captions').STYLE_IDS, 'стили окна и движка расходятся');
  }

  console.log('auto: все проверки пройдены');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
