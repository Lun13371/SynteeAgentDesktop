// safefile — безопасная запись документа: проверка результата, версия в
// истории, временный файл и атомарная замена. Оригинал либо заменяется
// целиком, либо остаётся нетронутым — «полузаписанных» файлов не бывает.

const fs = require('fs')
const nodePath = require('path')
const crypto = require('crypto')
const { Package } = require('./ooxml')
const history = require('./history')

const KIND_PARTS = {
  docx: 'word/document.xml',
  xlsx: 'xl/workbook.xml',
  pptx: 'ppt/presentation.xml',
}

function kindOf(path) {
  const ext = nodePath.extname(String(path)).slice(1).toLowerCase()
  return KIND_PARTS[ext] ? ext : null
}

/** Проверка, что буфер — целый пакет Office нужного типа. */
function verify(buffer, kind) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return { ok: false, error: 'пустой файл' }
  try {
    const pkg = Package.fromBuffer(buffer)
    const need = KIND_PARTS[kind]
    if (need && !pkg.has(need)) return { ok: false, error: 'в архиве нет части ' + need }
    if (!pkg.has('[Content_Types].xml')) return { ok: false, error: 'в архиве нет [Content_Types].xml' }
    // Целостность пакета: XML-части синтаксически корректны, связи ведут на
    // существующие части, все части описаны в [Content_Types].xml. Без этого
    // ZIP «целый», а Office говорит «Файл повреждён».
    const { validatePackage } = require('./validate')
    const bad = validatePackage(pkg).errors
    if (bad.length) {
      const e = bad[0]
      return { ok: false, error: e.message + (e.part ? ' (' + e.part + ')' : '') }
    }
    return { ok: true }
  } catch (e) {
    return { ok: false, error: e.message }
  }
}

function versionOf(buffer) {
  return crypto.createHash('sha1').update(buffer).digest('hex').slice(0, 12)
}

/** Понятная ошибка для типовых сбоев записи в Windows. */
function explainWriteError(e, path) {
  const code = e && e.code
  if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
    return new Error('Файл занят или защищён от записи: ' + path + '. Если он открыт в Word/Excel/PowerPoint — закройте его и повторите. (' + code + ')')
  }
  if (code === 'ENOSPC') return new Error('На диске нет места для сохранения ' + path)
  return e
}

/**
 * Записать буфер во временный файл рядом с целевым и атомарно заменить.
 * @returns {{tmp: string}}
 */
function writeAtomic(path, buffer) {
  const dir = nodePath.dirname(path)
  const tmp = nodePath.join(dir, '.' + nodePath.basename(path) + '.tmp-' + process.pid + '-' + crypto.randomBytes(3).toString('hex'))
  let fd
  try {
    fd = fs.openSync(tmp, 'w')
    fs.writeSync(fd, buffer, 0, buffer.length, 0)
    try { fs.fsyncSync(fd) } catch { /* fsync может быть недоступен на сетевых дисках */ }
    fs.closeSync(fd)
    fd = undefined
    fs.renameSync(tmp, path)
    return { tmp }
  } catch (e) {
    if (fd !== undefined) { try { fs.closeSync(fd) } catch { /* ignore */ } }
    try { fs.unlinkSync(tmp) } catch { /* ignore */ }
    throw explainWriteError(e, path)
  }
}

/**
 * Сохранить новый буфер документа с историей и проверками.
 * @param {string} path целевой файл
 * @param {Buffer} buffer новое содержимое
 * @param {object} [opts] { keepVersions, requireBackup (по умолчанию true), historyRoot, note }
 * @returns {{version: string, backup: object|null, warnings: string[]}}
 */
function commit(path, buffer, opts) {
  opts = opts || {}
  const kind = kindOf(path)
  const warnings = []
  if (kind) {
    const v = verify(buffer, kind)
    if (!v.ok) throw new Error('Результат не сохранён: собранный файл повреждён (' + v.error + '). Оригинал не изменён.')
  }
  if (!fs.existsSync(path)) throw new Error('Файл не найден: ' + path)

  // 1. Версия оригинала в историю. Без резервной копии не пишем: молча
  //    потерять оригинал хуже, чем отказать в правке.
  let backup = null
  try {
    backup = history.saveVersion(path, { keep: opts.keepVersions, root: opts.historyRoot })
  } catch (e) {
    if (opts.requireBackup === false) warnings.push('резервная копия не создана: ' + e.message)
    else throw new Error('Не удалось создать резервную копию (' + e.message + '). Файл не изменён.')
  }

  // 2. Атомарная замена.
  writeAtomic(path, buffer)

  // 3. Контрольное чтение: файл на диске должен открываться как пакет Office.
  if (kind) {
    let check
    try { check = verify(fs.readFileSync(path), kind) } catch (e) { check = { ok: false, error: e.message } }
    if (!check.ok) {
      // откат — файл уже заменён, возвращаем версию из истории
      if (backup) { try { writeAtomic(path, fs.readFileSync(backup.file)) } catch { /* отдаём ошибку ниже */ } }
      throw new Error('Запись не удалась: файл не прошёл проверку после сохранения (' + check.error + '). Оригинал восстановлен из истории.')
    }
  }
  return { version: versionOf(buffer), backup, warnings }
}

module.exports = { kindOf, verify, versionOf, commit, writeAtomic, KIND_PARTS }
