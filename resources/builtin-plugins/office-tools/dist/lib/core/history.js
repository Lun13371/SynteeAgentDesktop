// history — версии документа до/после каждой правки.
//
// Раньше рядом с файлом лежал один <file>.bak и он перезаписывался каждым
// редактированием: после серии правок вернуться к исходнику было нельзя.
// Теперь каждая правка кладёт копию в отдельную папку истории (последние N
// версий), а .bak больше не нужен.

const fs = require('fs')
const os = require('os')
const nodePath = require('path')
const crypto = require('crypto')

const DEFAULT_KEEP = 10

/** Где хранить историю: LOCALAPPDATA/SynteeHelper/office-tools/versions (fallback tmp). */
function rootDir() {
  const base = process.env.LOCALAPPDATA || process.env.XDG_DATA_HOME || (process.env.HOME ? nodePath.join(process.env.HOME, '.local', 'share') : '') || os.tmpdir()
  return nodePath.join(base, 'SynteeHelper', 'office-tools', 'versions')
}

function fileKey(path) {
  const norm = nodePath.resolve(String(path)).toLowerCase()
  const hash = crypto.createHash('sha1').update(norm).digest('hex').slice(0, 16)
  return hash
}

function dirFor(path, rootOverride) {
  const root = rootOverride || rootDir()
  return nodePath.join(root, fileKey(path))
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
}

/**
 * Сохранить текущее содержимое файла как версию.
 * @returns {{id: string, file: string, at: string, size: number}}
 */
function saveVersion(path, opts) {
  opts = opts || {}
  const src = fs.readFileSync(path)
  const dir = dirFor(path, opts.root)
  ensureDir(dir)
  const id = String(Date.now()).padStart(14, '0') + '-' + crypto.randomBytes(3).toString('hex')
  const ext = nodePath.extname(path) || '.bin'
  const file = nodePath.join(dir, id + ext)
  fs.writeFileSync(file, src)
  prune(path, opts.keep || DEFAULT_KEEP, opts.root)
  return { id, file, at: new Date().toISOString(), size: src.length }
}

/** Список версий, новые сверху. */
function list(path, opts) {
  opts = opts || {}
  const dir = dirFor(path, opts.root)
  let names
  try { names = fs.readdirSync(dir) } catch { return [] }
  const out = []
  for (const name of names) {
    if (name.startsWith('.') || !/\.(docx|xlsx|pptx|bin)$/i.test(name)) continue
    const file = nodePath.join(dir, name)
    let st
    try { st = fs.statSync(file) } catch { continue }
    const m = /^(\d{14})-([0-9a-f]+)/.exec(name)
    out.push({
      id: name.replace(/\.[^.]+$/, ''),
      file,
      size: st.size,
      at: st.mtime.toISOString(),
      ts: m ? Number(m[1]) : st.mtimeMs,
    })
  }
  out.sort((a, b) => b.ts - a.ts)
  return out.map(({ ts, ...rest }) => rest)
}

/** Содержимое версии по id. */
function read(path, id, opts) {
  const dir = dirFor(path, opts && opts.root)
  const hit = list(path, opts).find(v => v.id === String(id))
  if (!hit) throw new Error('Версия не найдена: ' + id + (list(path, opts).length ? ' (доступны: ' + list(path, opts).map(v => v.id).slice(0, 5).join(', ') + ')' : ' — история для файла пуста'))
  return fs.readFileSync(hit.file)
}

/** Оставить только последние keep версий. */
function prune(path, keep, rootOverride) {
  const dir = dirFor(path, rootOverride)
  const versions = list(path, { root: rootOverride })
  for (const v of versions.slice(keep)) {
    try { fs.unlinkSync(v.file) } catch { /* уже удалена */ }
  }
  return versions.length
}

module.exports = { saveVersion, list, read, prune, rootDir, dirFor, DEFAULT_KEEP }
