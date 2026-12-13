// Нарезка по шаблону: окно настроек и очередь автозапуска.
// Окно открывается, когда вставлены ссылки (перед скачиванием) или по кнопке «Вертикальные клипы по шаблону».
// Выбранные настройки сохраняются, поэтому настраивать шаблон нужно один раз.
(() => {
  'use strict';

  const bridge = window.clipper;
  const $ = (id) => document.getElementById(id);
  const dlg = $('auto-dialog');
  if (!dlg || typeof dlg.showModal !== 'function') return;

  // Названия и подсказки шаблонов и стилей. Идентификаторы совпадают с src/main/templates.js и captions.js.
  const TEMPLATES = [
    { id: 'blur', name: 'Размытый фон', hint: 'Весь кадр целиком по центру, фон из него же размытый. Ничего не обрезается' },
    { id: 'crop', name: 'На весь экран', hint: 'Кадр подрезается по бокам и занимает весь экран. Можно выбрать, какую часть оставить' },
    { id: 'split', name: 'Игра и камера', hint: 'Игра сверху, камера стримера крупно снизу' },
    { id: 'cam', name: 'Камера и игра', hint: 'Камера стримера крупно сверху, игра снизу' },
    { id: 'punch', name: 'Наезд', hint: 'Как «Размытый фон», но кадр медленно приближается: клип выглядит динамичнее' },
    { id: 'title', name: 'С заголовком', hint: 'Размытый фон и заголовок над кадром, как в мемных нарезках' },
  ];
  const CAPTION_STYLES = [
    { id: 'classic', name: 'Классика: белый текст с обводкой' },
    { id: 'karaoke', name: 'Караоке: слова загораются жёлтым' },
    { id: 'boxed', name: 'Плашка: текст на тёмной подложке' },
    { id: 'bold', name: 'Крупный: заглавные, активное слово жёлтое' },
    { id: 'minimal', name: 'Минимализм: небольшой аккуратный текст' },
    { id: 'neon', name: 'Неон: яркая обводка со свечением' },
  ];

  const DEFAULTS = {
    layout: 'blur', focus: 0.5, camCorner: 'br', camSize: 0.26, title: 'Смотри до конца',
    capStyle: 'karaoke', capLang: 'ru', capQuality: 'fast',
    banner: null,
    count: 60, clipLen: 30, useVisual: true, fps: 'auto', quality: 'good',
  };
  const BANNER_DEFAULTS = { sensitivity: 0.12, widthPct: 40, start: 0.8, seconds: 6, when: 'start' };

  let cfg = { ...DEFAULTS };
  let ctx = null; // { mode: 'links' | 'library', urls, onStart, items }
  let loaded = false;
  let caps = null;
  const syncers = [];

  const pct = (v) => Math.round(v * 100) + '%';
  const secs = (v) => (Math.round(v * 10) / 10).toString().replace('.', ',') + ' с';

  // ---- Построение окна ----

  function buildTemplates() {
    $('tpl-grid').replaceChildren(
      ...TEMPLATES.map((t) => {
        const label = document.createElement('label');
        label.className = 'tpl-card';
        const input = document.createElement('input');
        input.type = 'radio';
        input.name = 'a-layout';
        input.value = t.id;
        const mini = document.createElement('span');
        mini.className = 'tpl-mini mini-' + t.id;
        mini.setAttribute('aria-hidden', 'true');
        const name = document.createElement('span');
        name.className = 'tpl-name';
        name.textContent = t.name;
        label.append(input, mini, name);
        return label;
      })
    );
    const select = $('a-cap');
    select.replaceChildren(
      new Option('Без субтитров', ''),
      ...CAPTION_STYLES.map((s) => new Option(s.name, s.id))
    );
  }

  function slider(host, { label, min, max, step, get, set, fmt }) {
    const wrap = document.createElement('div');
    const row = document.createElement('div');
    row.className = 'field-row';
    const lab = document.createElement('label');
    const out = document.createElement('output');
    const input = document.createElement('input');
    input.type = 'range';
    input.min = min; input.max = max; input.step = step;
    input.id = 'as' + Math.random().toString(36).slice(2, 8);
    lab.htmlFor = input.id;
    lab.textContent = label;
    row.append(lab, out);
    wrap.append(row, input);
    host.append(wrap);
    const sync = () => {
      const v = get();
      if (v === undefined || v === null) return;
      input.value = v;
      out.textContent = fmt(Number(v));
    };
    input.addEventListener('input', () => { set(Number(input.value)); out.textContent = fmt(Number(input.value)); });
    syncers.push(sync);
    return wrap;
  }

  function buildSliders() {
    slider($('cam-sliders'), {
      label: 'Размер камеры в кадре стрима', min: 0.12, max: 0.5, step: 0.01, fmt: (v) => pct(v) + ' ширины',
      get: () => cfg.camSize, set: (v) => (cfg.camSize = v),
    });
    slider($('cnt-sliders'), {
      label: 'Сколько клипов с каждого видео', min: 60, max: 200, step: 5, fmt: (v) => String(v),
      get: () => cfg.count, set: (v) => (cfg.count = v),
    });
    const b = () => cfg.banner;
    const chromaSens = slider($('bn-sliders'), {
      label: 'Сколько цвета фона убрать', min: 0.03, max: 0.4, step: 0.01, fmt: (v) => v.toFixed(2),
      get: () => (b() ? b().sensitivity : undefined), set: (v) => (b().sensitivity = v),
    });
    chromaSens.id = 'bn-sens';
    slider($('bn-sliders'), {
      label: 'Размер баннера', min: 15, max: 80, step: 1, fmt: (v) => v + '% ширины',
      get: () => (b() ? b().widthPct : undefined), set: (v) => (b().widthPct = v),
    });
    const start = slider($('bn-sliders'), {
      label: 'Появляется на секунде', min: 0, max: 10, step: 0.1, fmt: secs,
      get: () => (b() ? b().start : undefined), set: (v) => (b().start = v),
    });
    start.id = 'bn-start';
    slider($('bn-sliders'), {
      label: 'Сколько секунд виден', min: 1, max: 6, step: 0.5, fmt: secs,
      get: () => (b() ? b().seconds : undefined), set: (v) => (b().seconds = v),
    });
  }

  // ---- Форма и настройки ----

  const radio = (name) => document.querySelector(`input[name="${name}"]:checked`);
  const setRadio = (name, value) => {
    const input = document.querySelector(`input[name="${name}"][value="${value}"]`);
    if (input) input.checked = true;
  };

  function writeForm() {
    setRadio('a-layout', cfg.layout);
    setRadio('a-focus', cfg.focus);
    setRadio('a-corner', cfg.camCorner);
    setRadio('a-len', cfg.clipLen);
    setRadio('a-fps', cfg.fps);
    setRadio('a-q', cfg.quality);
    setRadio('a-when', cfg.banner ? cfg.banner.when : 'start');
    $('a-title').value = cfg.title;
    $('a-cap').value = cfg.capStyle;
    $('a-lang').value = cfg.capLang;
    $('a-capq').value = cfg.capQuality;
    $('a-visual').checked = cfg.useVisual;
    syncers.forEach((s) => s());
    showParts();
  }

  function readForm() {
    cfg.layout = radio('a-layout').value;
    cfg.focus = Number(radio('a-focus').value);
    cfg.camCorner = radio('a-corner').value;
    cfg.clipLen = Number(radio('a-len').value);
    cfg.fps = radio('a-fps').value;
    cfg.quality = radio('a-q').value;
    cfg.title = $('a-title').value.trim();
    cfg.capStyle = $('a-cap').value;
    cfg.capLang = $('a-lang').value;
    cfg.capQuality = $('a-capq').value;
    cfg.useVisual = $('a-visual').checked;
    if (cfg.banner) cfg.banner.when = radio('a-when').value;
  }

  const QUALITY_HINTS = {
    max: 'Лучшая картинка, но каждый клип собирается заметно дольше. Подойдёт, если спешить некуда',
    good: 'Хорошая картинка и разумная скорость. Подходит почти всегда',
    fast: 'Собирается быстрее всего, картинка чуть мягче. Хорошо для проверки шаблона',
  };

  function showParts() {
    const layout = (radio('a-layout') || { value: cfg.layout }).value;
    $('tpl-hint').textContent = (TEMPLATES.find((t) => t.id === layout) || TEMPLATES[0]).hint;
    $('tpl-crop').hidden = layout !== 'crop';
    $('tpl-cam').hidden = layout !== 'split' && layout !== 'cam';
    $('tpl-title').hidden = layout !== 'title';
    $('cap-box').hidden = !$('a-cap').value;
    $('bn-box').hidden = !cfg.banner;
    $('bn-clear').hidden = !cfg.banner;
    $('bn-name').textContent = cfg.banner ? cfg.banner.name : 'Не выбран';
    const chroma = cfg.banner && cfg.banner.mode === 'chroma';
    const sens = $('bn-sens');
    if (sens) sens.hidden = !chroma;
    const start = $('bn-start');
    if (start) start.hidden = Boolean(cfg.banner) && radio('a-when') && radio('a-when').value === 'peak';
    $('q-hint').textContent = QUALITY_HINTS[(radio('a-q') || { value: cfg.quality }).value];
    refreshCapsHint();
    if (typeof syncSegments === 'function') syncSegments();
  }

  function refreshCapsHint() {
    const hint = $('cap-hint');
    if (!$('a-cap').value) { hint.textContent = ''; return; }
    const accurate = $('a-capq').value === 'accurate';
    const size = accurate ? '570 МБ' : '190 МБ';
    if (!caps) hint.textContent = '';
    else if (!caps.ass) hint.textContent = 'В этой копии приложения нет отрисовки субтитров, поэтому клипы получатся без них.';
    else if (!caps.whisper) hint.textContent = 'В этой копии приложения нет движка распознавания речи, поэтому клипы получатся без субтитров. В готовой сборке он есть.';
    else hint.textContent = `Речь распознаётся на твоём компьютере. Модель (около ${size}) скачается один раз при первом запуске.`;
  }

  function describeBanner(info) {
    if (info.warn) return info.warn;
    if (info.mode === 'alpha') return 'У баннера уже есть прозрачный фон, убирать нечего.';
    if (info.mode === 'chroma') return 'Однотонный фон найден и будет убран сам. Если остаётся кайма, добавь «Сколько цвета фона убрать».';
    return 'Однотонного фона не найдено: баннер покажется прямоугольником. Для вырезания фона нужен ролик на зелёном или синем фоне, либо файл с прозрачностью.';
  }

  async function pickBanner() {
    const res = await bridge.pickMedia('background', false);
    if (!res.ok || !res.data) return;
    $('a-error').textContent = '';
    $('bn-pick').disabled = true;
    $('bn-info').textContent = 'Смотрю на баннер…';
    cfg.banner = null;
    showParts();
    const info = await bridge.autoBanner(res.data);
    $('bn-pick').disabled = false;
    if (!info.ok) {
      $('a-error').textContent = info.error;
      showParts();
      return;
    }
    const d = info.data;
    cfg.banner = {
      ...BANNER_DEFAULTS,
      file: d.file, name: d.name, mode: d.mode, color: d.color, despill: d.despill || 'green',
      sensitivity: d.sensitivity || BANNER_DEFAULTS.sensitivity,
      seconds: Math.min(6, Math.max(1, d.isImage || !d.duration ? 6 : Math.round(d.duration * 2) / 2)),
    };
    $('bn-info').textContent = describeBanner(d);
    setRadio('a-when', 'start');
    syncers.forEach((s) => s());
    showParts();
  }

  // Настройки для основного процесса. folder добавляет вызывающий.
  function buildOptions() {
    const o = {
      count: cfg.count,
      clipLen: cfg.clipLen,
      fps: cfg.fps === 'auto' ? 'auto' : Number(cfg.fps),
      quality: cfg.quality,
      useVisual: cfg.useVisual,
      layout: { id: cfg.layout, focusX: cfg.focus, focusY: 0.5, cam: { corner: cfg.camCorner, size: cfg.camSize }, title: cfg.title },
      captions: cfg.capStyle ? { style: cfg.capStyle, lang: cfg.capLang, quality: cfg.capQuality } : null,
      banner: null,
    };
    if (cfg.banner) {
      const b = cfg.banner;
      o.banner = {
        file: b.file, mode: b.mode, color: b.color, despill: b.despill, sensitivity: b.sensitivity,
        widthPct: b.widthPct, start: b.start, seconds: b.seconds, when: b.when,
      };
    }
    return o;
  }

  // ---- Предпросмотр ----

  let previewing = false;
  async function preview() {
    if (previewing) return;
    const sample = (state.items || []).find((i) => ready(i) && i.file);
    const hint = $('a-preview-hint');
    if (!sample) {
      hint.hidden = false;
      hint.textContent = 'Кадр можно показать, когда в списке есть скачанное видео.';
      return;
    }
    previewing = true;
    $('a-error').textContent = '';
    hint.hidden = false;
    hint.textContent = 'Собираю кадр…';
    $('a-preview').disabled = true;
    readForm();
    const o = buildOptions();
    const res = await bridge.autoPreview(sample.file, { layout: o.layout, captions: o.captions, banner: o.banner }, sample.duration ? sample.duration * 0.15 : 0);
    previewing = false;
    $('a-preview').disabled = false;
    if (!res.ok) {
      hint.hidden = true;
      $('a-error').textContent = res.error;
      return;
    }
    $('a-frame').src = res.data.image;
    $('a-frame').hidden = false;
    hint.hidden = !res.data.notes.length;
    hint.textContent = res.data.notes.join(' ');
  }

  // ---- Открытие и закрытие ----

  async function open(options) {
    ctx = options;
    if (!loaded) {
      loaded = true;
      const saved = await bridge.getPrefs('auto');
      if (saved.ok && saved.data && typeof saved.data === 'object') {
        cfg = { ...DEFAULTS, ...saved.data };
        if (cfg.banner) cfg.banner = { ...BANNER_DEFAULTS, ...cfg.banner };
      }
      bridge.autoCaps().then((r) => { if (r.ok) { caps = r.data; refreshCapsHint(); } });
    }
    const links = ctx.mode === 'links';
    $('auto-sub').textContent = links
      ? `Ссылок: ${ctx.urls.length}. Видео скачается, прослушается и нарежется само.`
      : `Видео: ${ctx.items.length}. Из каждого выберу лучшие моменты и смонтирую вертикальные клипы.`;
    $('a-go').textContent = links ? 'Скачать и нарезать' : 'Нарезать';
    $('a-only').hidden = !links;
    $('a-error').textContent = '';
    $('a-frame').hidden = true;
    $('a-preview-hint').hidden = true;
    writeForm();
    if (cfg.banner) $('bn-info').textContent = `Файл: ${cfg.banner.name}`;
    dlg.showModal();
  }

  function close() {
    dlg.close();
  }

  async function start() {
    readForm();
    $('a-error').textContent = '';
    if (typeof state !== 'undefined' && !state.outDir) {
      $('a-error').textContent = 'Сначала выбери папку для клипов.';
      return;
    }
    if (cfg.layout === 'title' && !cfg.title) {
      $('a-error').textContent = 'Напиши заголовок или выбери другой шаблон.';
      return;
    }
    bridge.setPrefs('auto', cfg);
    const settings = buildOptions();
    close();
    if (ctx.mode === 'links') ctx.onStart(ctx.urls, settings);
    else enqueue(ctx.items, settings);
  }

  // ---- Очередь: видео идут в нарезку по одному ----

  const queue = [];
  let pumping = false;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function enqueue(items, settings) {
    queue.push({ items, settings });
    pump();
  }

  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      while (queue.length) {
        if (state.busy) { await sleep(500); continue; } // идёт другая нарезка: ждём
        await runOne(queue.shift());
      }
    } finally {
      pumping = false;
    }
  }

  async function runOne({ items, settings }) {
    const list = items.filter((i) => find(i.id));
    if (!list.length) return;
    state.busy = true;
    refresh();
    el.run.disabled = false;
    el.results.hidden = true;
    setStatus('');
    showProgress({ value: 0, label: 'Начинаю' });
    const res = await bridge.autoRun(list.map((i) => ({ id: i.id, file: i.file })), { ...settings, outDir: state.outDir });
    state.busy = false;
    hideProgress();
    refresh();
    if (!res.ok) {
      if (res.cancelled) queue.length = 0; // «Отмена» останавливает и всё, что ждало своей очереди
      setStatus(res.cancelled ? 'Отменено' : res.error, res.cancelled ? '' : 'error');
      return;
    }
    list.forEach((i) => { if (i.audioStreams > 0) i.analysis = 'done'; });
    refresh();
    renderResults(res.data, list.length > 1);
  }

  // ---- Подключение ----

  buildTemplates();
  buildSliders();

  $('tpl-grid').addEventListener('change', showParts);
  dlg.addEventListener('change', () => {
    showParts();
    if (typeof syncSegments === 'function') syncSegments();
  });
  $('a-cap').addEventListener('change', showParts);
  $('bn-pick').addEventListener('click', pickBanner);
  $('bn-clear').addEventListener('click', () => { cfg.banner = null; $('bn-info').textContent = ''; showParts(); });
  $('a-preview').addEventListener('click', preview);
  $('a-cancel').addEventListener('click', close);
  $('a-go').addEventListener('click', start);
  $('a-only').addEventListener('click', () => {
    close();
    ctx.onStart(ctx.urls, null);
  });

  el.autoRun.addEventListener('click', () => {
    const items = selectedItems();
    if (items.length) open({ mode: 'library', items });
  });

  // Видео, пришедшее по ссылке с выбранным шаблоном, нарезается само, когда готов анализ звука.
  document.addEventListener('clipper:video-ready', (e) => {
    const item = e.detail;
    if (item && item.auto) enqueue([item], item.auto);
  });

  window.autoFlow = { open };
})();
