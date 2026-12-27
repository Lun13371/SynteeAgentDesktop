// docstate — какая версия файла была прочитана последней.
//
// Модель адресует блоки по id, полученным при чтении. Если файл изменился
// извне (пользователь поправил его в Word), id могут указывать на другие
// абзацы — тогда правки надо остановить и попросить перечитать документ.
// После собственной правки версия обновляется: id соседних блоков
// по-прежнему находятся по хешу содержимого (см. core/ids.resolve).
//
// ВАЖНО: версию обновляет КАЖДОЕ успешное чтение (touch) — в любом режиме.
// Раньше после внешнего сохранения файла word_read отдавал новую версию, но
// не записывал её: правки навсегда упирались в «документ изменён после
// последнего чтения», и повторное чтение не помогало.

const nodePath = require('path')
const state = require('../../state')

const KEY = 'readVersions'
const MAX = 40

let cache = null

/** Ключ записи: абсолютный путь, на Windows — без учёта регистра. */
function keyOf(path) {
  let s = String(path || '')
  try { s = nodePath.resolve(s) } catch { /* оставляем как есть */ }
  return process.platform === 'win32' ? s.toLowerCase() : s
}

async function load() {
  if (cache) return cache
  try { cache = (await state.api.storage.get(KEY)) || {} } catch { cache = {} }
  return cache
}

async function persist() {
  const all = await load()
  const keys = Object.keys(all).sort((a, b) => (all[b].at || 0) - (all[a].at || 0)).slice(0, MAX)
  const next = {}
  for (const k of keys) next[k] = all[k]
  cache = next
  try { await state.api.storage.set(KEY, next) } catch { /* журнал версий не критичен */ }
}

/** Запомнить версию, которая сейчас соответствует выданным id. */
async function record(path, version, meta) {
  const all = await load()
  all[keyOf(path)] = { version, at: Date.now(), ...(meta || {}) }
  await persist()
}

/**
 * Отметить, что файл прочитан в этой версии. Если версия та же — сохраняем
 * псевдонимы id и просто обновляем время. Если файл изменился извне —
 * старые псевдонимы становятся недействительны и сбрасываются.
 * @returns {Promise<{version: string, external?: boolean}>}
 */
async function touch(path, version, meta) {
  const all = await load()
  const key = keyOf(path)
  const cur = all[key]
  if (cur && cur.version === version) {
    cur.at = Date.now()
    await persist()
    return { version, external: false }
  }
  const meta0 = { ...(meta || {}) }
  delete meta0.aliases
  all[key] = { version, at: Date.now(), ...meta0 }
  await persist()
  return { version, external: !!cur }
}

async function current(path) {
  const all = await load()
  return all[keyOf(path)] || null
}

/**
 * Проверить актуальность id.
 * @returns {{fresh: boolean, recorded: string|null}}
 */
async function check(path, version) {
  const cur = await current(path)
  if (!cur) return { fresh: true, recorded: null }
  return { fresh: cur.version === version, recorded: cur.version || null }
}

async function forget(path) {
  const all = await load()
  delete all[keyOf(path)]
  await persist()
}

function resetCache() { cache = null }

module.exports = { record, touch, check, current, forget, resetCache, keyOf }
