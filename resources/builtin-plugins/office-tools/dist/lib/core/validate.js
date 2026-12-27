// validate — проверка собранного пакета Office ДО записи на диск.
//
// verify() в safefile проверяет только «это ZIP и в нём есть главная часть».
// Архив может быть синтаксически целым, а документ — непригодным для Word:
// невалидный enum-атрибут (например HEX в w:highlight), незакрытый тег в
// части, связь на несуществующую часть, часть без Content_Types. Word в
// таких случаях говорит «Файл повреждён» и не открывает документ вообще.
// Эти проверки ловят такое до записи и без установленного Office.

const XML_PART_RE = /\.(xml|rels)$/i
const REL_PART_RE = /_rels\/[^/]*\.rels$/i

/**
 * Синтаксическая проверка XML: баланс тегов, отсутствие «<» в тексте,
 * незакрытых тегов и лишних закрывающих.
 * @returns {{ok: boolean, error?: string}}
 */
function xmlWellFormed(src) {
  const xml = String(src == null ? '' : src)
  if (!xml.trim()) return { ok: false, error: 'пустой XML' }
  const re = /<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<!DOCTYPE[^>]*>|<\/([A-Za-z_][\w.:-]*)\s*>|<([A-Za-z_][\w.:-]*)(?:"[^"]*"|'[^']*'|[^>"'])*>/g
  const stack = []
  let last = 0
  let m
  while ((m = re.exec(xml))) {
    if (m.index > last) {
      const text = xml.slice(last, m.index)
      const lt = text.indexOf('<')
      if (lt >= 0) return { ok: false, error: 'неэкранированный "<" в тексте' }
    }
    last = re.lastIndex
    const tok = m[0]
    if (tok.startsWith('<?') || tok.startsWith('<!--') || tok.startsWith('<![CDATA[') || tok.startsWith('<!DOCTYPE')) continue
    if (m[1]) {
      const top = stack.pop()
      if (top !== m[1]) {
        return { ok: false, error: 'закрывающий тег </' + m[1] + '> не совпадает с <' + (top || '—') + '>' }
      }
      continue
    }
    if (tok.endsWith('/>')) continue
    stack.push(m[2])
  }
  if (last < xml.length) {
    const tail = xml.slice(last)
    if (tail.indexOf('<') >= 0) return { ok: false, error: 'неэкранированный "<" в тексте' }
  }
  if (stack.length) return { ok: false, error: 'не закрыт тег <' + stack[stack.length - 1] + '>' }
  return { ok: true }
}

/** Покрыта ли часть типом содержимого ([Content_Types].xml). */
function contentTypeCoverage(pkg) {
  const ct = pkg.text('[Content_Types].xml') || ''
  const defaults = new Set()
  const overrides = new Set()
  let m
  const dRe = /<Default\b[^>]*Extension="([^"]+)"/g
  while ((m = dRe.exec(ct))) defaults.add(m[1].toLowerCase())
  const oRe = /<Override\b[^>]*PartName="([^"]+)"/g
  while ((m = oRe.exec(ct))) overrides.add(m[1].toLowerCase())
  const missing = []
  for (const name of pkg.names()) {
    if (name === '[Content_Types].xml') continue
    if (name.endsWith('/')) continue // папка (запись архива), а не часть
    const lower = name.toLowerCase()
    if (overrides.has('/' + lower)) continue
    const ext = (name.split('.').pop() || '').toLowerCase()
    if (defaults.has(ext)) continue
    missing.push(name)
  }
  return missing
}

/**
 * Проверка пакета Office целиком (без семантики конкретного приложения).
 * @returns {{errors: Array<{code: string, part?: string, message: string}>}}
 */
function validatePackage(pkg) {
  const errors = []
  const names = pkg.names()
  // 1. все XML-части синтаксически корректны
  for (const name of names) {
    if (!XML_PART_RE.test(name)) continue
    const xml = pkg.text(name)
    const w = xmlWellFormed(xml)
    if (!w.ok) errors.push({ code: 'BAD_XML', part: name, message: w.error })
  }
  // 2. внутренние связи ссылаются на существующие части
  for (const name of names) {
    if (!REL_PART_RE.test(name)) continue
    const base = name.replace(/_rels\/[^/]*\.rels$/i, '').replace(/_rels\/$/, '')
    const xml = pkg.text(name) || ''
    const re = /<Relationship\b[^>]*\/?>/g
    let m
    while ((m = re.exec(xml))) {
      const target = (/Target="([^"]*)"/.exec(m[0]) || [])[1] || ''
      const mode = (/TargetMode="([^"]*)"/.exec(m[0]) || [])[1] || ''
      if (!target || mode === 'External' || /^[a-z]+:\/\//i.test(target)) continue
      const abs = require('./ooxml').Package.resolveTarget(base || 'x', target)
      // связи верхнего уровня (от «пакета») ищем как есть
      const resolved = base ? abs : target.replace(/^\//, '')
      if (!pkg.has(resolved)) {
        errors.push({ code: 'BROKEN_REL', part: name, message: 'связь ведёт на несуществующую часть ' + resolved })
      }
    }
  }
  // 3. каждая часть покрыта [Content_Types].xml
  if (pkg.has('[Content_Types].xml')) {
    for (const name of contentTypeCoverage(pkg)) {
      errors.push({ code: 'NO_CONTENT_TYPE', part: name, message: 'часть не описана в [Content_Types].xml' })
    }
  }
  return { errors }
}

module.exports = { xmlWellFormed, validatePackage, contentTypeCoverage }
