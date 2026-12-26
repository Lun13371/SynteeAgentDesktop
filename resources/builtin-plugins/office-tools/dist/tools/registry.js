// registry — реестр тулов плагина с группами по требованию.
//
// Office Tools 2.0 отдаёт модели 9 базовых тулов вместо 29: чтение, создание,
// справка, история, загрузчик групп. Остальные (правка Word/Excel/PPT,
// конвертация, шаблоны, проверки) подключаются вызовом office_tools, когда
// задача действительно про них — контекст не забивается чужими схемами.
// Выбранные группы запоминаются между запусками плагина.

const state = require('../state')

const STORAGE_KEY = 'loadedGroups'

const groups = new Map() // name → { name, description, defs: [] }
const coreDefs = []
const registered = new Set()

function defineCore(defs) {
  for (const d of defs) {
    if (!d || !d.name) throw new Error('Тул без имени')
    if (!coreDefs.some(x => x.name === d.name)) coreDefs.push(d)
  }
}

function defineGroup(name, description, defs) {
  if (groups.has(name)) throw new Error('Группа уже определена: ' + name)
  for (const d of defs) if (!d || !d.name) throw new Error('Тул без имени в группе ' + name)
  groups.set(name, { name, description, defs })
}

function groupNames() { return [...groups.keys()] }

/** Краткое описание групп: [{ name, description, tools, loaded }] */
function overview() {
  return [...groups.values()].map(g => ({
    name: g.name,
    description: g.description,
    tools: g.defs.map(d => d.name),
    loaded: g.defs.every(d => registered.has(d.name)),
  }))
}

function coreToolNames() { return coreDefs.map(d => d.name) }

function registerOne(syntee, def) {
  if (registered.has(def.name)) return false
  syntee.registerTool(def)
  registered.add(def.name)
  return true
}

function registerCore(syntee) {
  for (const def of coreDefs) registerOne(syntee, def)
}

function group(name) { return groups.get(name) || null }

/** Подключить группу. Возвращает список добавленных тулов. */
function registerGroup(syntee, name) {
  const g = groups.get(name)
  if (!g) throw new Error('Неизвестная группа "' + name + '". Доступны: ' + groupNames().join(', '))
  const added = []
  for (const def of g.defs) if (registerOne(syntee, def)) added.push(def.name)
  return added
}

/** Отключить группу (базовые тулы не трогаем). */
function unregisterGroup(syntee, name) {
  const g = groups.get(name)
  if (!g) throw new Error('Неизвестная группа "' + name + '". Доступны: ' + groupNames().join(', '))
  const removed = []
  for (const def of g.defs) {
    if (!registered.has(def.name)) continue
    if (coreDefs.some(c => c.name === def.name)) continue
    if (typeof syntee.unregisterTool === 'function') syntee.unregisterTool(def.name)
    registered.delete(def.name)
    removed.push(def.name)
  }
  return removed
}

async function loadedNames() {
  try {
    const saved = await state.api.storage.get(STORAGE_KEY)
    return Array.isArray(saved) ? saved.filter(n => groups.has(n)) : []
  } catch { return [] }
}

async function saveLoaded(names) {
  try { await state.api.storage.set(STORAGE_KEY, names) } catch { /* не критично */ }
}

/** Восстановить выбранные ранее группы при активации плагина. */
async function restoreLoaded(syntee) {
  const names = await loadedNames()
  for (const n of names) {
    try { registerGroup(syntee, n) } catch { /* группа исчезла в новой версии — пропускаем */ }
  }
  return names
}

async function persistLoaded(syntee) {
  const names = overview().filter(g => g.loaded).map(g => g.name)
  await saveLoaded(names)
  return names
}

function reset() {
  groups.clear()
  coreDefs.length = 0
  registered.clear()
}

module.exports = {
  defineCore, defineGroup, groupNames, overview, coreToolNames, registerCore,
  registerGroup, unregisterGroup, restoreLoaded, persistLoaded, loadedNames, group, reset,
  STORAGE_KEY,
}
