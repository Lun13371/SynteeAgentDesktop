// textcol — цвета текста и подсветки в WordprocessingML.
//
// В OOXML w:highlight — это ПЕРЕЧИСЛЕНИЕ (ST_HighlightColor): yellow, green,
// cyan, magenta, blue, red, darkBlue, darkCyan, darkGreen, darkMagenta,
// darkRed, darkYellow, darkGray, lightGray, black, white, none. HEX туда
// писать нельзя: Word считает такой документ повреждённым и не открывает
// его («Файл повреждён»), хотя ZIP и XML синтаксически корректны.
//
// Для произвольного цвета фона текста используется <w:shd w:val="clear"
// w:color="auto" w:fill="RRGGBB"/> — он идёт после w:u и до w:vertAlign.

const HIGHLIGHT_ENUM = [
  'yellow', 'green', 'cyan', 'magenta', 'blue', 'red',
  'darkBlue', 'darkCyan', 'darkGreen', 'darkMagenta', 'darkRed', 'darkYellow',
  'darkGray', 'lightGray', 'black', 'white', 'none',
]

/** '#D9E2F3' | 'D9E2F3' | 'fff' → 'RRGGBB' (или null, если не цвет). */
function normHex(value) {
  const s = String(value == null ? '' : value).trim().replace(/^#/, '')
  if (/^[0-9a-fA-F]{6}$/.test(s)) return s.toUpperCase()
  if (/^[0-9a-fA-F]{3}$/.test(s)) return s.split('').map((c) => c + c).join('').toUpperCase()
  return null
}

/** Цвет текста: HEX или 'auto'. Недопустимое значение → понятная ошибка. */
function parseTextColor(value) {
  const raw = String(value == null ? '' : value).trim()
  if (/^auto$/i.test(raw)) return 'auto'
  const hex = normHex(raw)
  if (hex) return hex
  throw new Error('color: недопустимое значение "' + raw + '" — нужен HEX-цвет (например FF0000) или "auto"')
}

/**
 * Подсветка/фон текста.
 * Возвращает { kind: 'highlight' | 'shading' | 'none', value? }.
 */
function parseHighlight(value) {
  const raw = String(value == null ? '' : value).trim()
  if (!raw) return { kind: 'none' }
  const lower = raw.toLowerCase()
  const named = HIGHLIGHT_ENUM.find((x) => x.toLowerCase() === lower)
  if (named) return named === 'none' ? { kind: 'none' } : { kind: 'highlight', value: named }
  const hex = normHex(raw)
  if (hex) return { kind: 'shading', value: hex }
  throw new Error(
    'highlight: недопустимое значение "' + raw + '". Фон текста — именованная подсветка Word ('
    + HIGHLIGHT_ENUM.filter((x) => x !== 'none').join(', ')
    + ') или HEX-цвет, например "D9E2F3"'
  )
}

/** Объект shading для docx TextRun ({ type:'clear', fill, color }) — только для HEX. */
function shadingOption(parsed) {
  if (!parsed || parsed.kind !== 'shading') return null
  return { type: 'clear', color: 'auto', fill: parsed.value }
}

/**
 * Пары [тег, xml|null] для rPr (создание/правка). null = удалить тег.
 * При переходе на именованную подсветку старый w:shd снимается, при HEX —
 * снимается w:highlight (иначе Word рисует подсветку поверх заливки).
 */
function highlightProps(value) {
  const h = parseHighlight(value)
  if (h.kind === 'highlight') {
    return [
      ['w:highlight', '<w:highlight w:val="' + h.value + '"/>'],
      ['w:highlightCs', '<w:highlightCs w:val="' + h.value + '"/>'],
      ['w:shd', null],
    ]
  }
  if (h.kind === 'shading') {
    return [
      ['w:highlight', null],
      ['w:highlightCs', null],
      ['w:shd', '<w:shd w:val="clear" w:color="auto" w:fill="' + h.value + '"/>'],
    ]
  }
  return [['w:highlight', null], ['w:highlightCs', null], ['w:shd', null]]
}

module.exports = { HIGHLIGHT_ENUM, normHex, parseTextColor, parseHighlight, shadingOption, highlightProps }
