'use strict';

/**
 * Субтитры в формате ASS: рисуются ffmpeg через фильтр `ass` (libass), всё считается локально.
 * Шрифт Fira Sans (лицензия OFL, лежит в src/assets/fonts) умеет кириллицу.
 * Слова приходят с таймингами: [{ w: 'слово', start: секунды, end: секунды }], время от начала клипа.
 */

const PLAY_W = 1080;
const PLAY_H = 1920;

const FONT_FILES = ['FiraSans-Black.ttf', 'FiraSans-ExtraBold.ttf', 'FiraSans-Bold.ttf'];

// Цвета ASS: &HAABBGGRR (альфа 00 = непрозрачно).
const WHITE = '&H00FFFFFF';
const BLACK = '&H00000000';
const YELLOW = '&H0000E5FF'; // RGB FFE500
const CYAN = '&H00FFFF00'; // RGB 00FFFF
const MAGENTA = '&H00C800FF'; // RGB FF00C8

/**
 * Стили. perLine: сколько слов вместе на экране, chars: предел длины строки.
 * mode: 'static'  весь отрезок показывается разом;
 *       'karaoke' слова подсвечиваются по мере произнесения (тег \k);
 *       'pop'     по событию на слово: весь отрезок виден, активное слово цветное и «подпрыгивает».
 */
const STYLES = {
  classic: {
    name: 'Классика', hint: 'Белый текст с чёрной обводкой',
    font: 'Fira Sans ExtraBold', size: 76, primary: WHITE, secondary: WHITE, outlineColour: BLACK, back: '&H80000000',
    borderStyle: 1, outline: 7, shadow: 2, perLine: 4, chars: 24, mode: 'static', upper: false,
  },
  karaoke: {
    name: 'Караоке', hint: 'Слова загораются жёлтым по мере речи',
    font: 'Fira Sans ExtraBold', size: 78, primary: YELLOW, secondary: WHITE, outlineColour: BLACK, back: '&H80000000',
    borderStyle: 1, outline: 7, shadow: 2, perLine: 4, chars: 24, mode: 'karaoke', upper: false,
  },
  boxed: {
    name: 'Плашка', hint: 'Текст на тёмной подложке',
    font: 'Fira Sans Bold', size: 64, primary: WHITE, secondary: WHITE, outlineColour: '&H33000000', back: '&H33000000',
    borderStyle: 3, outline: 16, shadow: 0, perLine: 3, chars: 20, mode: 'static', upper: false,
  },
  bold: {
    name: 'Крупный', hint: 'Заглавные, активное слово жёлтое',
    font: 'Fira Sans Black', size: 108, primary: WHITE, secondary: WHITE, outlineColour: BLACK, back: '&H80000000',
    borderStyle: 1, outline: 9, shadow: 3, perLine: 2, chars: 16, mode: 'pop', upper: true, active: YELLOW,
  },
  minimal: {
    name: 'Минимализм', hint: 'Небольшой аккуратный текст',
    font: 'Fira Sans Bold', size: 58, primary: WHITE, secondary: WHITE, outlineColour: '&H40000000', back: '&H60000000',
    borderStyle: 1, outline: 3, shadow: 1, perLine: 5, chars: 30, mode: 'static', upper: false, fade: true,
  },
  neon: {
    name: 'Неон', hint: 'Яркая обводка с свечением',
    font: 'Fira Sans Black', size: 80, primary: WHITE, secondary: WHITE, outlineColour: CYAN, back: MAGENTA,
    borderStyle: 1, outline: 5, shadow: 7, perLine: 3, chars: 20, mode: 'static', upper: true, glow: true,
  },
};

const STYLE_IDS = Object.keys(STYLES);

function assTime(sec) {
  const cs = Math.max(0, Math.round(sec * 100));
  const h = Math.floor(cs / 360000);
  const m = Math.floor((cs % 360000) / 6000);
  const s = Math.floor((cs % 6000) / 100);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`;
}

// Фигурные скобки и обратные слеши в тексте ASS служебные: заменяем, чтобы речь не ломала разметку.
function clean(text) {
  return String(text).replace(/[{}\\]/g, '').replace(/\s+/g, ' ').trim();
}

/** Делит слова на короткие отрезки: по числу слов, длине строки, паузе и концу предложения. */
function groupWords(words, { perLine, chars, gap = 0.7 }) {
  const groups = [];
  let cur = [];
  const len = (list) => list.reduce((s, x) => s + x.w.length, 0) + Math.max(0, list.length - 1);
  words.forEach((word, i) => {
    const prev = cur[cur.length - 1];
    const pause = prev && word.start - prev.end > gap;
    const full = cur.length >= perLine || (cur.length > 0 && len(cur) + 1 + word.w.length > chars);
    if (cur.length > 0 && (pause || full)) {
      groups.push(cur);
      cur = [];
    }
    cur.push(word);
    if (/[.!?…]$/.test(word.w) && i < words.length - 1) {
      groups.push(cur);
      cur = [];
    }
  });
  if (cur.length) groups.push(cur);
  return groups;
}

function prepareWords(words) {
  return (words || [])
    .map((x) => ({ w: clean(x.w), start: Number(x.start), end: Number(x.end) }))
    .filter((x) => x.w && Number.isFinite(x.start) && Number.isFinite(x.end) && x.end >= x.start)
    .sort((a, b) => a.start - b.start);
}

/**
 * Собирает файл ASS. marginV: расстояние от нижнего края кадра до текста (в пикселях кадра 1080x1920).
 * Возвращает строку; пустой список слов даёт файл без реплик.
 */
function buildAss({ words, style = 'classic', marginV = 480, clipLength = Infinity }) {
  const st = STYLES[style] || STYLES.classic;
  const list = prepareWords(words);
  const text = (s) => (st.upper ? s.toLocaleUpperCase('ru') : s);

  const head = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${PLAY_W}`,
    `PlayResY: ${PLAY_H}`,
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Default,${st.font},${st.size},${st.primary},${st.secondary},${st.outlineColour},${st.back},0,0,0,0,100,100,0,0,${st.borderStyle},${st.outline},${st.shadow},2,110,110,${marginV},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];

  const lines = [];
  const groups = groupWords(list, st);
  const glow = st.glow ? '{\\blur3}' : '';

  groups.forEach((group, gi) => {
    const next = groups[gi + 1];
    const start = group[0].start;
    // Отрезок держится до следующего, но не дольше 0,4 с после последнего слова.
    let end = group[group.length - 1].end + 0.4;
    if (next) end = Math.min(end, next[0].start);
    end = Math.min(Math.max(end, start + 0.2), clipLength);
    if (start >= clipLength) return;

    if (st.mode === 'karaoke') {
      let body = '';
      group.forEach((word, i) => {
        const nextStart = i + 1 < group.length ? group[i + 1].start : Math.max(word.end, end - 0.1);
        const cs = Math.max(1, Math.round((nextStart - word.start) * 100));
        body += `{\\k${cs}}${text(word.w)}${i + 1 < group.length ? ' ' : ''}`;
      });
      lines.push(`Dialogue: 0,${assTime(start)},${assTime(end)},Default,,0,0,0,,${glow}${body}`);
    } else if (st.mode === 'pop') {
      group.forEach((word, wi) => {
        const wStart = word.start;
        const wEnd = wi + 1 < group.length ? group[wi + 1].start : end;
        if (wEnd <= wStart || wStart >= clipLength) return;
        const body = group
          .map((x, i) => (i === wi ? `{\\c${st.active}\\fscx112\\fscy112}${text(x.w)}{\\r}` : text(x.w)))
          .join(' ');
        const pop = '{\\fscx78\\fscy78\\t(0,90,\\fscx106\\fscy106)\\t(90,170,\\fscx100\\fscy100)}';
        lines.push(`Dialogue: 0,${assTime(wStart)},${assTime(Math.min(wEnd, clipLength))},Default,,0,0,0,,${pop}${body}`);
      });
    } else {
      const fade = st.fade ? '{\\fad(90,90)}' : '';
      lines.push(`Dialogue: 0,${assTime(start)},${assTime(end)},Default,,0,0,0,,${glow}${fade}${group.map((x) => text(x.w)).join(' ')}`);
    }
  });

  return head.concat(lines, ['']).join('\n');
}

/** Образец для предпросмотра стиля, когда настоящей речи ещё нет. */
function sampleWords() {
  const text = ['Это', 'просто', 'невероятно,', 'смотри', 'что', 'будет!'];
  return text.map((w, i) => ({ w, start: 0.1 + i * 0.35, end: 0.1 + i * 0.35 + 0.32 }));
}

module.exports = { STYLES, STYLE_IDS, FONT_FILES, PLAY_W, PLAY_H, buildAss, groupWords, prepareWords, sampleWords, assTime };
