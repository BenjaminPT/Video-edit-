'use strict';

/**
 * Шаблоны вертикального монтажа 1080x1920 (TikTok, Reels, Shorts).
 * Каждый шаблон превращает горизонтальный кадр стрима в вертикальный и говорит,
 * где безопасно ставить баннер сверху и субтитры снизу.
 */

const W = 1080;
const H = 1920;

const f3 = (n) => String(Math.round(n * 1000) / 1000);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

const LAYOUTS = {
  blur: {
    name: 'Размытый фон', hint: 'Весь кадр целиком по центру, фон из него же размытый. Ничего не обрезается',
    bannerY: 200, subMarginV: 520,
  },
  crop: {
    name: 'На весь экран', hint: 'Кадр подрезается по бокам и занимает весь экран. Можно выбрать, какую часть оставить',
    bannerY: 200, subMarginV: 470,
  },
  split: {
    name: 'Игра и камера', hint: 'Игра сверху, камера стримера крупно снизу',
    bannerY: 190, subMarginV: 430,
  },
  cam: {
    name: 'Камера и игра', hint: 'Камера стримера крупно сверху, игра снизу',
    bannerY: 190, subMarginV: 690,
  },
  punch: {
    name: 'Наезд', hint: 'Как «Размытый фон», но кадр медленно приближается: клип выглядит динамичнее',
    bannerY: 200, subMarginV: 520,
  },
  title: {
    name: 'С заголовком', hint: 'Размытый фон и заголовок над кадром, как в мемных нарезках',
    bannerY: 110, subMarginV: 520,
  },
};

const LAYOUT_IDS = Object.keys(LAYOUTS);
const CAM_CORNERS = ['tl', 'tr', 'bl', 'br'];

/** Проверка и приведение параметров шаблона. Всё, что приходит из окна, не доверяем. */
function normalizeLayout(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const id = LAYOUT_IDS.includes(r.id) ? r.id : 'blur';
  return {
    id,
    focusX: clamp(Number.isFinite(Number(r.focusX)) ? Number(r.focusX) : 0.5, 0, 1),
    focusY: clamp(Number.isFinite(Number(r.focusY)) ? Number(r.focusY) : 0.5, 0, 1),
    cam: {
      corner: CAM_CORNERS.includes(r.cam && r.cam.corner) ? r.cam.corner : 'br',
      size: clamp(Number.isFinite(Number(r.cam && r.cam.size)) ? Number(r.cam.size) : 0.26, 0.1, 0.6),
    },
    title: typeof r.title === 'string' ? r.title.trim().slice(0, 60) : '',
  };
}

// Заголовок переносится по словам на строки не длиннее max символов.
function wrapTitle(text, max = 20) {
  const lines = [];
  let cur = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (cur && cur.length + 1 + word.length > max) {
      lines.push(cur);
      cur = word;
    } else {
      cur = cur ? `${cur} ${word}` : word;
    }
  }
  if (cur) lines.push(cur);
  return lines.slice(0, 3);
}

const BLUR_BG = (src, out) =>
  `[${src}]scale=270:480:force_original_aspect_ratio=increase,crop=270:480,boxblur=10:2,scale=${W}:${H}:flags=bicubic,eq=brightness=-0.06[${out}]`;

/**
 * Куски фильтра для шаблона. Вход: метка кадра с нужным fps (`vin`). Выход: метка `vl`.
 * dur: длительность клипа (для наезда), titleFile: файл с текстом заголовка (относительный путь),
 * fontFile: путь к шрифту относительно рабочей папки ffmpeg.
 * Возвращает { parts, needsFont }.
 */
function layoutParts(layout, { dur, titleFile, fontFile }) {
  const parts = [];
  let needsFont = false;

  if (layout.id === 'crop') {
    parts.push(
      `[vin]scale=${W}:${H}:force_original_aspect_ratio=increase:flags=lanczos,` +
      `crop=${W}:${H}:(iw-ow)*${f3(layout.focusX)}:(ih-oh)*${f3(layout.focusY)},unsharp=5:5:0.3[vl]`
    );
  } else if (layout.id === 'split' || layout.id === 'cam') {
    // Камера вырезается из угла кадра: ширина size, пропорции 4:3, поля берутся от краёв.
    const s = f3(layout.cam.size);
    const cx = layout.cam.corner.endsWith('l') ? '0' : `iw-iw*${s}`;
    const cy = layout.cam.corner.startsWith('t') ? '0' : `ih-iw*${s}*3/4`;
    const gameFirst = layout.id === 'split';
    const gameY = gameFirst ? 470 : 1262; // верхний край коробки 1080x608 для игры
    const camY = gameFirst ? 1100 : 460; // верхний край коробки 1080x800 для камеры
    parts.push('[vin]split=3[g1][g2][c1]');
    parts.push(BLUR_BG('g1', 'bg'));
    parts.push(`[g2]scale=${W}:608:force_original_aspect_ratio=decrease:flags=lanczos:force_divisible_by=2[gm]`);
    parts.push(`[c1]crop=w='iw*${s}':h='iw*${s}*3/4':x='${cx}':y='${cy}',scale=${W}:800:force_original_aspect_ratio=decrease:flags=lanczos:force_divisible_by=2[cm]`);
    parts.push(`[bg][gm]overlay=(W-w)/2:${gameY}+(608-h)/2:format=auto[t1]`);
    parts.push(`[t1][cm]overlay=(W-w)/2:${camY}+(800-h)/2:format=auto[vl]`);
  } else if (layout.id === 'punch') {
    // Передний план медленно приближается: scale пересчитывается на каждом кадре.
    const D = f3(Math.max(2, dur * 0.8));
    parts.push('[vin]split=2[a][b]');
    parts.push(BLUR_BG('a', 'bg'));
    parts.push(`[b]scale=${W}:${W * 9 / 16}:force_original_aspect_ratio=increase:flags=bicubic,` +
      `scale=w='trunc(${W}*(1+0.22*min(t/${D},1))/2)*2':h=-2:eval=frame:flags=bicubic,` +
      `crop=${W}:${W * 9 / 16}:(iw-ow)/2:(ih-oh)/2[fg]`);
    parts.push('[bg][fg]overlay=(W-w)/2:(H-h)/2:format=auto[vl]');
  } else {
    // blur и title: целый кадр по центру на размытом фоне
    parts.push('[vin]split=2[a][b]');
    parts.push(BLUR_BG('a', 'bg'));
    parts.push(`[b]scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=lanczos:force_divisible_by=2[fg]`);
    if (layout.id === 'title' && layout.title && titleFile && fontFile) {
      needsFont = true;
      const lines = wrapTitle(layout.title);
      const longest = Math.max(...lines.map((l) => l.length));
      const size = Math.round(clamp(900 / Math.max(8, longest) * 1.75, 48, 84));
      parts.push('[bg][fg]overlay=(W-w)/2:(H-h)/2:format=auto[t1]');
      parts.push(
        `[t1]drawtext=fontfile=${fontFile}:textfile=${titleFile}:expansion=none:fontsize=${size}:fontcolor=white:` +
        `line_spacing=10:x=(w-text_w)/2:y=420:box=1:boxcolor=0x000000B0:boxborderw=30[vl]`
      );
    } else {
      parts.push('[bg][fg]overlay=(W-w)/2:(H-h)/2:format=auto[vl]');
    }
  }
  return { parts, needsFont };
}

module.exports = { W, H, LAYOUTS, LAYOUT_IDS, CAM_CORNERS, normalizeLayout, layoutParts, wrapTitle };
