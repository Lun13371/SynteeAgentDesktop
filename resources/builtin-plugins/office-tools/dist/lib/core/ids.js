// ids — адресуемые идентификаторы блоков документа.
//
// Формат: <kind><ordinal>-<fp>, например `p12-3f9a` (абзац №12) или
// `tbl3-77c1` (таблица №3). ordinal — позиция блока в теле документа на
// момент чтения, fp — короткий хеш текста блока.
//
// Зачем хеш: после вставки/удаления блоков порядковые номера сдвигаются, а
// модель ещё помнит старые id. Хеш позволяет либо подтвердить, что блок на
// месте, либо найти его по содержимому и не тронуть чужой абзац.

const crypto = require('crypto')

/** Короткий хеш (4 hex) от нормализованного текста. */
function fp(text) {
  const norm = String(text == null ? '' : text).replace(/\s+/g, ' ').trim()
  return crypto.createHash('sha1').update(norm, 'utf8').digest('hex').slice(0, 4)
}

function makeId(kind, index, text) {
  return kind + index + '-' + fp(text)
}

const ID_RE = /^([a-z]{1,4})(\d+)-([0-9a-f]{4})$/

function parseId(id) {
  const m = ID_RE.exec(String(id == null ? '' : id).trim())
  if (!m) return null
  return { kind: m[1], index: Number(m[2]), fp: m[3] }
}

/**
 * Найти элемент по id среди списка блоков [{ id, kind, index, … }].
 * 1) точное совпадение id; 2) блок того же kind с тем же хешем (индекс
 * сдвинулся) — только если такой блок ровно один.
 * @returns {{item: object, moved: boolean}|null}
 */
function resolve(list, id) {
  const want = String(id == null ? '' : id).trim()
  const direct = list.find(b => b.id === want)
  if (direct) return { item: direct, moved: false }
  const parsed = parseId(want)
  if (!parsed) return null
  const candidates = list.filter(b => b.kind === parsed.kind && b.fp === parsed.fp)
  if (candidates.length === 1) return { item: candidates[0], moved: true }
  return null
}

/** Короткий id версии файла (для отчётов и истории). */
function shortHash(buf) {
  return crypto.createHash('sha1').update(buf).digest('hex').slice(0, 8)
}

module.exports = { fp, makeId, parseId, resolve, shortHash }
