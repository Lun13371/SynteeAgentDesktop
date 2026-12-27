// xml — мини-инструменты для OOXML: экранирование, атрибуты тегов, поиск
// элементов по имени. Полное дерево не строим: OOXML-части бывают на
// мегабайты, а редактору нужны только узлы конкретных типов (w:p, w:t, w:tbl…).

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
}

/** Текст для XML: спецсимволы + управляющие символы, запрещённые в XML 1.0. */
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/** Значение атрибута (кавычки + переводы строк). */
function escAttr(s) {
  return esc(s).replace(/"/g, '&quot;').replace(/\r/g, '&#13;').replace(/\n/g, '&#10;')
}

/** Декодирование сущностей XML/HTML (именованных и числовых). */
function unesc(s) {
  return String(s == null ? '' : s)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-zA-Z]+);/g, (m, name) => (ENTITIES[name] !== undefined ? ENTITIES[name] : m))
}

/** Экранирование regex-строки. */
function reEsc(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Атрибут тега: getAttr('<w:pgSz w:w="11906"/>', 'w:w') → '11906'. */
function getAttr(tag, name) {
  const m = new RegExp('[\\s]' + reEsc(name) + '="([^"]*)"').exec(String(tag))
  return m ? unesc(m[1]) : null
}

/** Установить/добавить атрибут в открывающем теге (строка вида '<w:tag a="1">' или '<w:tag a="1"/>'). */
function setAttr(tag, name, value) {
  const v = escAttr(value)
  const re = new RegExp('([\\s])' + reEsc(name) + '="[^"]*"')
  if (re.test(tag)) return tag.replace(re, '$1' + name + '="' + v + '"')
  const selfClose = /\/>$/.test(tag)
  const head = selfClose ? tag.slice(0, -2) : tag.replace(/>$/, '')
  const tail = selfClose ? '/>' : '>'
  return head + ' ' + name + '="' + v + '"' + tail
}

/** Удалить атрибут из открывающего тега. */
function delAttr(tag, name) {
  return tag.replace(new RegExp('\\s' + reEsc(name) + '="[^"]*"'), '')
}

/**
 * Все элементы tagName верхнего уровня (вложенные одноимённые не ломают
 * выборку: `w:p` внутри текстового поля или `w:tbl` внутри ячейки).
 * Возвращает [{ start, end, xml }] — смещения в исходной строке.
 */
function elements(xml, name) {
  const src = String(xml || '')
  const re = new RegExp('<' + reEsc(name) + '(?=[\\s/>])([^>]*?)(/?)>|</' + reEsc(name) + '\\s*>', 'g')
  const out = []
  let depth = 0
  let start = 0
  let m
  while ((m = re.exec(src))) {
    if (m[0].startsWith('</')) {
      if (depth > 0) depth--
      if (depth === 0) out.push({ start, end: re.lastIndex, xml: src.slice(start, re.lastIndex) })
    } else if (m[2] === '/') {
      if (depth === 0) out.push({ start: m.index, end: re.lastIndex, xml: m[0] })
    } else {
      if (depth === 0) start = m.index
      depth++
    }
  }
  return out
}

/** Несколько имён сразу, в порядке появления в документе. */
function elementsAny(xml, names) {
  const src = String(xml || '')
  const re = new RegExp('<(' + names.map(reEsc).join('|') + ')(?=[\\s/>])([^>]*?)(/?)>|</(' + names.map(reEsc).join('|') + ')\\s*>', 'g')
  const out = []
  const stack = []
  let m
  while ((m = re.exec(src))) {
    const open = m[0].startsWith('</') ? null : m[1]
    if (m[0].startsWith('</')) {
      const closed = stack.pop()
      if (closed && stack.length === 0) out.push({ name: closed.name, start: closed.start, end: re.lastIndex, xml: src.slice(closed.start, re.lastIndex) })
    } else if (m[3] === '/') {
      if (stack.length === 0) out.push({ name: open, start: m.index, end: re.lastIndex, xml: m[0] })
    } else {
      stack.push({ name: open, start: m.index })
    }
  }
  return out
}

/** Внутреннее содержимое первого элемента tagName (или строки-корня). */
function inner(xml, name) {
  if (!name) return String(xml || '').replace(/^<\?[^>]*\?>\s*/, '')
  const first = elements(xml, name)[0]
  if (!first) return ''
  const openEnd = first.xml.indexOf('>') + 1
  if (/\/>$/.test(first.xml) || first.xml.length <= openEnd) return ''
  return first.xml.slice(openEnd, first.xml.lastIndexOf('</'))
}

/** Заменить диапазон [start, end) в строке. */
function splice(xml, start, end, str) {
  return xml.slice(0, start) + str + xml.slice(end)
}

/** Удалить диапазон [start, end). */
function cut(xml, start, end) {
  return xml.slice(0, start) + xml.slice(end)
}

/** Декодированный текст всех элементов name внутри xml (склеенный). */
function textOf(xml, name) {
  return elements(xml, name).map(e => {
    const openEnd = e.xml.indexOf('>') + 1
    const body = e.xml.endsWith('/>') ? '' : e.xml.slice(openEnd, e.xml.lastIndexOf('</'))
    return unesc(body)
  }).join('')
}

module.exports = {
  esc, escAttr, unesc, reEsc,
  getAttr, setAttr, delAttr,
  elements, elementsAny, inner, splice, cut, textOf,
}
