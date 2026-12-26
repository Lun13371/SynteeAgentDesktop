// docstate — какая версия файла была прочитана последней.
//
// Модель адресует блоки по id, полученным при чтении. Если файл изменился
// извне (пользователь поправил его в Word), id могут указывать на другие
// абзацы — тогда правки надо остановить и попросить перечитать документ.
// После собственной правки версия обновляется: id соседних блоков
// по-прежнему находятся по хешу содержимого (см. core/ids.resolve).

const state = require('../../state')

const KEY = 'readVersions'
const MAX = 40

let cache = null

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
  all[String(path)] = { version, at: Date.now(), ...(meta || {}) }
  await persist()
}

async function current(path) {
  const all = await load()
  return all[String(path)] || null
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
  delete all[String(path)]
  await persist()
}

function resetCache() { cache = null }

module.exports = { record, check, current, forget, resetCache }
