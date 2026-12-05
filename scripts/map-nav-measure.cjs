/**
 * map-nav-measure — замер навигации агента по карте кода.
 *
 * Источник: реальная история проекта (чаты + tool-вызовы в `messages.iterations`).
 * Карта — `code_map_nodes`/`code_map_files` того же проекта. Работает с КОПИЕЙ
 * базы: приложение можно не закрывать.
 *
 * ВАЖНО про точность (правки против первой версии скрипта):
 *  1. Диапазон чтения берётся из ФАКТИЧЕСКОГО результата (`[File: … | Lines A-B of N]`
 *     по `callId`), а не из аргументов. Причина: `read_file` с auto-advance
 *     переписывает `offset` ВНУТРИ вызова, и по аргументам видно `offset=1`,
 *     хотя реально отданы строки 401-800. Иначе перекрытия и «лишние строки»
 *     завышаются в разы.
 *  2. `waste` считается по фактически выданным строкам и ограничивается
 *     размером файла — запрошенный `limit` может быть больше файла.
 *  3. `usedMap` — только вызов карты ДО первого чтения целевого файла (или до
 *     правки, если чтений не было). Раньше засчитывался любой вызов в чате,
 *     включая сделанные после правки.
 *  4. «Файла нет в карте» разделено: нет в `code_map_files` (реально не
 *     индексируется) vs есть, но без символьных узлов (пустой/усечённый разбор).
 *
 * Запуск:
 *   node scripts/map-nav-measure.cjs [--project=подстрока] [--limit=200] [--since=2026-12-05T18:00]
 *   node scripts/map-nav-measure.cjs --calls-since=… [--calls-until=…]   # срез по времени вызова
 * Срез «после» (новые задачи): --calls-since=<время последнего релиза карты>
 */
/* global require, process, console, __dirname */
'use strict'

const D = require('better-sqlite3')
const fs = require('fs')
const path = require('path')

const argv = process.argv.slice(2)
const arg = (name, dflt) => {
  const hit = argv.find(a => a.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : dflt
}

const PROJECT_HINT = `%${arg('project', 'SynteeAgentDesktop')}%`
const CHAT_LIMIT = Number(arg('limit', 200))
const SINCE_RAW = arg('since', '')
const SINCE = SINCE_RAW ? Date.parse(SINCE_RAW) : 0
if (SINCE_RAW && Number.isNaN(SINCE)) {
  console.error(`не смог разобрать --since=${SINCE_RAW} (пример: 2026-12-05T18:00)`)
  process.exit(1)
}

/**
 * Срез по времени ВЫЗОВА, а не по созданию чата.
 * `--since` режет по `chats.created_at`: длинная сессия, начатая до правки и
 * продолженная после, целиком попадала в «до» — сравнение было невозможно.
 * Здесь окно применяется к `steps[].timestamp`, поэтому одна и та же задача
 * корректно делится на «до» и «после» правки.
 */
const CALLS_SINCE_RAW = arg('calls-since', '')
const CALLS_UNTIL_RAW = arg('calls-until', '')
const CALLS_SINCE = CALLS_SINCE_RAW ? Date.parse(CALLS_SINCE_RAW) : 0
const CALLS_UNTIL = CALLS_UNTIL_RAW ? Date.parse(CALLS_UNTIL_RAW) : Infinity
for (const [raw, ms, name] of [[CALLS_SINCE_RAW, CALLS_SINCE, 'calls-since'], [CALLS_UNTIL_RAW, CALLS_UNTIL, 'calls-until']]) {
  if (raw && Number.isNaN(ms)) {
    console.error(`не смог разобрать --${name}=${raw} (пример: 2026-12-05T18:00)`)
    process.exit(1)
  }
}
const inWindow = (ts) => ts >= CALLS_SINCE && ts < CALLS_UNTIL
const WINDOWED = Boolean(CALLS_SINCE_RAW || CALLS_UNTIL_RAW)

const pct = (a, b) => (b ? `${((a / b) * 100).toFixed(1)}%` : '—')
/** Медиана с интерполяцией: на чётном n верхний элемент смещает оценку вверх. */
const median = (arr) => {
  if (!arr.length) return 0
  const s = [...arr].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2)
}
const avg = (arr) => (arr.length ? arr.reduce((s, v) => s + v, 0) / arr.length : 0)
/** Число из args: агент иногда присылает строкой, `Number.isFinite('400')` = false. */
const num = (v) => {
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

// ── БД (копия) ─────────────────────────────────────────────────────────────
const src = path.join(process.env.APPDATA, 'SynteeHelper', 'syntee.db')
const tmpDir = path.join(process.env.TEMP, 'syntee-navmeasure')
fs.mkdirSync(tmpDir, { recursive: true })
const tmp = path.join(tmpDir, 'syntee.db')
for (const ext of ['', '-wal', '-shm']) {
  if (fs.existsSync(src + ext)) fs.copyFileSync(src + ext, tmp + ext)
}
const db = new D(tmp, { readonly: true })

const proj = db.prepare(`SELECT id, name, workdir FROM projects WHERE workdir LIKE ?`).get(PROJECT_HINT)
if (!proj) {
  console.error(`нет проекта под подстрокой ${PROJECT_HINT}`)
  process.exit(1)
}
const workdir = proj.workdir.replace(/\\/g, '/').replace(/\/$/, '')

// ── Карта ──────────────────────────────────────────────────────────────────
const nodes = db.prepare(`
  SELECT file_path AS f, kind, name, line_start AS s, line_end AS e
  FROM code_map_nodes WHERE project_id = ? AND kind NOT IN ('file','package')
`).all(proj.id)

const mapFiles = new Map()
for (const r of db.prepare(`SELECT path, truncated FROM code_map_files WHERE project_id = ?`).all(proj.id)) {
  mapFiles.set(r.path, { truncated: Boolean(r.truncated) })
}

const nodeByFile = new Map()
for (const n of nodes) {
  if (!nodeByFile.has(n.f)) nodeByFile.set(n.f, [])
  nodeByFile.get(n.f).push(n)
}

function normalize(raw) {
  if (!raw || typeof raw !== 'string') return null
  let s = raw.trim().replace(/\\/g, '/')
  if (/^[A-Za-z]:\//.test(s)) {
    const lower = s.toLowerCase()
    const wd = workdir.toLowerCase()
    if (lower.startsWith(wd)) s = s.slice(workdir.length).replace(/^\//, '')
    else return null // чужой проект
  } else {
    s = s.replace(/^\.\//, '')
  }
  return s
}

// ── История ────────────────────────────────────────────────────────────────
// При оконном срезе чат берётся не по дате создания, а по факту активности
// внутри окна: иначе длинная сессия «до/после» выпадает из одной из половин.
const chats = WINDOWED
  ? db.prepare(`
      SELECT id, title, created_at FROM chats
      WHERE project_id = ?
        AND id IN (SELECT DISTINCT chat_id FROM messages WHERE created_at >= ?)
      ORDER BY created_at DESC LIMIT ?
    `).all(proj.id, Number.isFinite(CALLS_SINCE) ? CALLS_SINCE : 0, CHAT_LIMIT)
  : db.prepare(`
      SELECT id, title, created_at FROM chats
      WHERE project_id = ? AND created_at >= ? ORDER BY created_at DESC LIMIT ?
    `).all(proj.id, SINCE, CHAT_LIMIT)

const chatIds = new Set(chats.map(c => c.id))
const stepsByChat = new Map()
for (const c of chats) stepsByChat.set(c.id, [])

const msgRows = db.prepare(`
  SELECT chat_id, iterations, created_at, rowid AS rid FROM messages
  WHERE iterations IS NOT NULL AND iterations <> ''
  ORDER BY created_at ASC, rowid ASC
`).all()

for (const m of msgRows) {
  if (!chatIds.has(m.chat_id)) continue
  let iters
  try { iters = JSON.parse(m.iterations) } catch { continue }
  const list = stepsByChat.get(m.chat_id)
  for (const it of iters ?? []) {
    for (const st of it?.steps ?? []) {
      list.push(st)
    }
  }
}

/**
 * Результаты по callId: `[File: <abs> | Lines A-B of N]` — единственный
 * источник истины о том, что реально попало в контекст.
 */
function buildResults(steps) {
  const byCall = new Map()
  for (const st of steps) {
    if (st?.type !== 'tool_result' || !st.callId) continue
    const c = String(st.content ?? '')
    const m = c.match(/\| Lines (\d+)-(\d+) of (\d+)\]/)
    if (!m) continue
    byCall.set(st.callId, { from: Number(m[1]), to: Number(m[2]), total: Number(m[3]) })
  }
  return byCall
}

/** Поток вызовов чата: только tool_call, с фактическим диапазоном результата. */
function buildCalls(steps) {
  const results = buildResults(steps)
  const out = []
  for (const st of steps) {
    if (st?.type !== 'tool_call') continue
    const args = st.toolArgs ?? {}
    const res = st.callId ? results.get(st.callId) : null
    out.push({
      tool: st.toolName ?? '?',
      args,
      path: normalize(args.path),
      result: res,
      ts: Number(st.timestamp) || 0,
    })
  }
  return out
}

// ── Разбор по задачам ──────────────────────────────────────────────────────
const tasks = []
const globalReads = []
let totalCalls = 0

for (const chat of chats) {
  const steps = stepsByChat.get(chat.id)
  if (!steps.length) continue
  let calls = buildCalls(steps)
  if (!calls.length) continue
  // Оконный срез: одна и та же задача делится на «до» и «после» правки.
  if (WINDOWED) calls = calls.filter(c => c.ts > 0 && inWindow(c.ts))
  if (!calls.length) continue
  totalCalls += calls.length

  // Глобальная статистика чтений (внутри проекта)
  for (const c of calls) {
    if (c.tool !== 'read_file' || c.args.full === true) continue
    if (!c.path) continue
    const offArg = num(c.args.offset)
    const limArg = num(c.args.limit)
    const from = c.result ? c.result.from : Math.max(1, offArg ?? 1)
    const to = c.result
      ? c.result.to
      : Math.min(Math.max(1, offArg ?? 1) + (limArg ?? 400) - 1, offArg ?? 1 + (limArg ?? 400) - 1)
    globalReads.push({
      rel: c.path,
      from,
      to,
      lim: to - from + 1,
      explicit: limArg !== null,
      fromResult: !!c.result,
      total: c.result?.total ?? null,
    })
  }

  // Задача = от первой правки; новый сегмент начинается на user-сообщении,
  // но для простоты считаем первую правку чата целью (как и раньше), при этом
  // карта и чтения ограничены «до этой правки».
  const firstEditIdx = calls.findIndex(c => c.tool === 'edit_file' && c.path)
  if (firstEditIdx < 0) continue
  const target = calls[firstEditIdx].path

  let touchIdx = -1
  for (let i = 0; i < firstEditIdx; i++) {
    if (calls[i].path === target) { touchIdx = i; break }
  }

  const targetReads = calls
    .map((c, i) => ({ c, i }))
    .filter(({ c, i }) => i < firstEditIdx && c.tool === 'read_file' && c.path === target)

  const ranges = targetReads.map(({ c }) => {
    const offArg = num(c.args.offset)
    const limArg = num(c.args.limit)
    const from = c.result ? c.result.from : Math.max(1, offArg ?? 1)
    const to = c.result ? c.result.to : (offArg ?? 1) + (limArg ?? 400) - 1
    return { from, to, lim: to - from + 1, total: c.result?.total ?? null }
  })

  let repeats = 0
  for (let i = 1; i < ranges.length; i++) {
    for (let j = 0; j < i; j++) {
      if (Math.min(ranges[i].to, ranges[j].to) >= Math.max(ranges[i].from, ranges[j].from)) { repeats++; break }
    }
  }

  // Лишние строки: выданные строки первого чтения, не попавшие ни в один узел
  let waste = 0
  const first = ranges[0]
  const fileNodes = nodeByFile.get(target)
  if (first && fileNodes?.length) {
    const covered = new Set()
    for (const n of fileNodes) {
      const end = n.e > n.s ? n.e : n.s
      for (let L = Math.max(first.from, n.s); L <= Math.min(first.to, end); L++) covered.add(L)
    }
    waste = Math.max(0, first.lim - covered.size)
  }

  // Карта до чтения целевого файла (или до правки, если чтений не было)
  const boundary = touchIdx >= 0 ? touchIdx : firstEditIdx
  const mapIdx = calls.findIndex((c, i) => i < boundary && c.tool === 'project_map')

  tasks.push({
    chat: chat.id.slice(0, 8),
    title: (chat.title || '').slice(0, 44),
    target,
    stepsToTouch: touchIdx >= 0 ? touchIdx : null,
    callsBeforeEdit: firstEditIdx,
    readsBefore: ranges.length,
    repeats,
    waste,
    usedMap: mapIdx >= 0,
    inMapFiles: mapFiles.has(target),
    inMapNodes: !!fileNodes,
  })
}

// ── Вывод ──────────────────────────────────────────────────────────────────
const line = '═'.repeat(78)
console.log(line)
console.log(`ЗАМЕР НАВИГАЦИИ — проект «${proj.name}»`)
console.log(`чатов=${chats.length}  задач-с-правкой=${tasks.length}  вызовов в срезе=${totalCalls}  символов в карте=${nodes.length}  файлов в карте=${mapFiles.size}`)
if (SINCE_RAW) console.log(`срез: только чаты после ${new Date(SINCE).toISOString()}`)
if (WINDOWED) {
  const from = CALLS_SINCE_RAW ? new Date(CALLS_SINCE).toISOString() : '—'
  const to = CALLS_UNTIL_RAW ? new Date(CALLS_UNTIL).toISOString() : '—'
  console.log(`срез по времени вызова: ${from} … ${to}`)
}
console.log(line)

const touched = tasks.filter(t => t.stepsToTouch !== null)
console.log('\n1) ПУТЬ ДО ЦЕЛЕВОГО ФАЙЛА')
console.log(`   касание до правки было: ${touched.length} (${pct(touched.length, tasks.length)}), не было: ${tasks.length - touched.length}`)
if (touched.length) {
  console.log(`   шагов до касания: медиана=${median(touched.map(t => t.stepsToTouch))}, среднее=${avg(touched.map(t => t.stepsToTouch)).toFixed(1)}, max=${Math.max(...touched.map(t => t.stepsToTouch))}`)
}
console.log(`   вызовов до первой правки: медиана=${median(tasks.map(t => t.callsBeforeEdit))}`)

const withReads = tasks.filter(t => t.readsBefore > 0)
console.log('\n2) ЧТЕНИЕ ЦЕЛЕВОГО ФАЙЛА ДО ПРАВКИ')
console.log(`   файл читался до правки: ${withReads.length} (${pct(withReads.length, tasks.length)})`)
if (withReads.length) {
  console.log(`   чтений на задачу: медиана=${median(withReads.map(t => t.readsBefore))}, max=${Math.max(...withReads.map(t => t.readsBefore))}`)
  const rep = withReads.filter(t => t.repeats > 0)
  console.log(`   задач с перекрывающимися перечтениями: ${rep.length} (${pct(rep.length, withReads.length)})`)
  console.log(`   лишних строк в первом чтении (вне узлов): медиана=${median(withReads.map(t => t.waste))}, сумма=${withReads.reduce((s, t) => s + t.waste, 0)}`)
}

const mapUsed = tasks.filter(t => t.usedMap)
console.log('\n3) ИСПОЛЬЗОВАНИЕ КАРТЫ (до чтения/правки, не «когда-нибудь в чате»)')
console.log(`   project_map до первого чтения цели: ${mapUsed.length} (${pct(mapUsed.length, tasks.length)})`)

const explicitShare = globalReads.filter(r => r.explicit).length
const fromResult = globalReads.filter(r => r.fromResult).length
console.log('\n4) ВЫБОР ДИАПАЗОНА (все чтения проекта)')
console.log(`   чтений=${globalReads.length}, из них с фактическим результатом=${fromResult} (${pct(fromResult, globalReads.length)})`)
console.log(`   с явным limit: ${explicitShare} (${pct(explicitShare, globalReads.length)})`)

let exact = 0, inside = 0, window = 0, outside = 0, noNodes = 0, notIndexed = 0, wasteGlobal = 0
for (const r of globalReads) {
  const fn = nodeByFile.get(r.rel)
  if (!mapFiles.has(r.rel)) { notIndexed++; continue }
  if (!fn) { noNodes++; continue }
  const covering = fn.filter(n => {
    const end = n.e > n.s ? n.e : n.s
    return n.s <= r.to && end >= r.from
  })
  const isExact = fn.some(n => {
    const end = n.e > n.s ? n.e : n.s
    return Math.abs(r.from - n.s) <= 2 && Math.abs(r.to - end) <= 2
  })
  if (isExact) exact++
  else if (covering.length === 1) inside++
  else if (covering.length > 1) window++
  else outside++

  const covered = new Set()
  for (const n of fn) {
    const end = n.e > n.s ? n.e : n.s
    for (let L = Math.max(r.from, n.s); L <= Math.min(r.to, end); L++) covered.add(L)
  }
  wasteGlobal += Math.max(0, r.lim - covered.size)
}

const mapped = globalReads.length - notIndexed - noNodes
console.log('\n5) ТИП ЧТЕНИЯ ОТНОСИТЕЛЬНО УЗЛОВ КАРТЫ')
console.log(`   ровно по границам (±2):  ${exact} (${pct(exact, mapped)} из ${mapped} измеримых)`)
console.log(`   внутри одного узла:      ${inside} (${pct(inside, mapped)})`)
console.log(`   окно по нескольким:      ${window} (${pct(window, mapped)})`)
console.log(`   вне узлов (шапка/хвост): ${outside} (${pct(outside, mapped)})`)
console.log(`   лишних строк при адресных чтениях: ${wasteGlobal} (верхняя оценка: строки вне узлов, включая шапки и файлы с редкими символами)`)
console.log(`   медиана на задачу — надёжнее: см. п.2 (${median(withReads.map(t => t.waste))} строк)`)

console.log('\n6) ПОЧЕМУ ЧТЕНИЕ ВНЕ УЗЛОВ')
console.log(`   файла нет в code_map_files: ${notIndexed} (${pct(notIndexed, globalReads.length)}) — нет грамматики/исключён`)
console.log(`   файл в индексе, но без символов: ${noNodes} (${pct(noNodes, globalReads.length)}) — усечённый/пустой разбор`)

const worst = withReads.filter(t => t.waste > 0).sort((a, b) => b.waste - a.waste).slice(0, 8)
console.log('\n7) КРУПНЕЙШИЕ ПРОМАХИ (строк зря в первом чтении)')
if (!worst.length) console.log('   нет')
for (const t of worst) {
  console.log(`   ${String(t.waste).padStart(4)}  ${t.target}  шагов=${t.stepsToTouch ?? '—'} чтений=${t.readsBefore} повторов=${t.repeats}  «${t.title}»`)
}

const notIndexedDirs = new Map()
for (const r of globalReads.filter(x => !mapFiles.has(x.rel))) {
  const dir = r.rel.includes('/') ? r.rel.slice(0, r.rel.lastIndexOf('/')) : '.'
  notIndexedDirs.set(dir, (notIndexedDirs.get(dir) ?? 0) + 1)
}
const emptyDirs = new Map()
for (const r of globalReads.filter(x => mapFiles.has(x.rel) && !nodeByFile.has(x.rel))) {
  const dir = r.rel.includes('/') ? r.rel.slice(0, r.rel.lastIndexOf('/')) : '.'
  emptyDirs.set(dir, (emptyDirs.get(dir) ?? 0) + 1)
}
console.log('\n8) ГДЕ ИМЕННО')
console.log('   вне индекса по каталогам:', [...notIndexedDirs.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([d, n]) => `${d}=${n}`).join('  ') || '—')
console.log('   без символов по каталогам:', [...emptyDirs.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([d, n]) => `${d}=${n}`).join('  ') || '—')

console.log('\n9) ЗАДАЧИ В СРЕЗЕ (какая задача, что читалось, сколько зря)')
if (!tasks.length) console.log('   нет задач с правкой в этом окне')
for (const t of tasks.slice(0, 40)) {
  const steps = t.stepsToTouch === null ? '—' : t.stepsToTouch
  console.log(`   ${t.usedMap ? 'карта' : '  —  '} шагов=${String(steps).padStart(3)} чтений=${t.readsBefore} повторов=${t.repeats} зря=${String(t.waste).padStart(4)}  ${t.target}`)
  console.log(`        «${t.title}»${t.inMapFiles ? '' : '  [файла нет в карте]'}`)
}

const suffix = CALLS_SINCE_RAW && CALLS_UNTIL_RAW ? '-window' : (CALLS_SINCE_RAW ? '-after' : (CALLS_UNTIL_RAW ? '-before' : ''))
const outFile = path.join(__dirname, `nav-measure-result${suffix}.json`)
fs.writeFileSync(outFile, JSON.stringify({
  project: proj.name,
  workdir,
  since: SINCE_RAW || null,
  callsSince: CALLS_SINCE_RAW || null,
  callsUntil: CALLS_UNTIL_RAW || null,
  chats: chats.length,
  totalCalls,
  tasks,
  reads: globalReads.length,
  readsWithResult: fromResult,
  exact, inside, window, outside, notIndexed, noNodes, wasteGlobal,
}, null, 2))
console.log(`\nсырые данные: ${outFile}`)

db.close()