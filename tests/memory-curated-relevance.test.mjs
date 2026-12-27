/**
 * §curated-relevance — сводка памяти не тащит мусор в системный промпт.
 *
 * Гарантии:
 *  - при известном запросе записи без совпадений отбрасываются;
 *  - закреплённые, ручные и постоянные предпочтения сохраняются всегда и не
 *    вытесняются лимитом группы;
 *  - русские запросы находят словоформы («тесты» → «тестирование»);
 *  - короткие продолжения и служебные сообщения не вытаскивают несвязанные
 *    записи и задачи;
 *  - scope и лимиты групп остаются в SQL-выборке.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const nodeRequire = createRequire(import.meta.url)

function load(relPath) {
  const abs = path.resolve(root, relPath)
  const js = nodeRequire('typescript').transpileModule(fs.readFileSync(abs, 'utf8'), {
    compilerOptions: { module: 'commonjs', target: 'es2022', esModuleInterop: true },
  }).outputText
  const module = { exports: {} }
  new Function('exports', 'require', 'module', js)(module.exports, nodeRequire, module)
  return module.exports
}

const sel = load('src/core/memory/store/curatedSelection.ts')

test('rows without query matches are dropped instead of being sorted to the bottom', () => {
  const rows = [
    { title: 'Кэш на Redis', content: 'Используем Redis для кэша сессий', source: 'agent_tool' },
    { title: 'Оплата', content: 'Исправить ошибку оплаты картой', source: 'auto_extract' },
  ]
  const terms = sel.curatedQueryTerms('почини ошибку оплаты')
  assert.ok(terms.includes('ошибк'))
  assert.ok(terms.includes('оплат'))
  const picked = sel.selectCuratedRows(rows, terms, true)
  assert.equal(picked.length, 1)
  assert.equal(picked[0].title, 'Оплата')
})

test('pinned, manual and permanent preferences survive an unrelated query and stay first', () => {
  const rows = [
    { title: 'Обычная заметка', content: 'Репозиторий на GitHub', source: 'auto_extract' },
    { title: 'Предпочтения: отвечать кратко', kind: 'user_fact', category: 'preferences', source: 'auto_extract' },
    { title: 'Ручное правило', source: 'user_manual' },
    { title: 'Закреплённое решение', pinned: 1, source: 'agent_tool' },
    { title: 'Обязательное', source: 'agent_tool', metadata: '{"required":true}' },
  ]
  const terms = sel.curatedQueryTerms('расскажи про excel')
  const picked = sel.selectCuratedRows(rows, terms, true)
  assert.deepEqual(picked.map(row => row.title), [
    'Предпочтения: отвечать кратко',
    'Ручное правило',
    'Закреплённое решение',
    'Обязательное',
  ])
  assert.ok(!picked.some(row => row.title === 'Обычная заметка'))
  // Лимит группы срезает хвост, но защищённые записи остаются впереди.
  assert.equal(picked.slice(0, 2).length, 2)
})

test('Russian morphology matches inflected query words', () => {
  const terms = sel.curatedQueryTerms('проверь тесты памяти')
  assert.ok(terms.includes('тест'), `terms: ${terms.join(', ')}`)
  assert.ok(terms.includes('памят'), `terms: ${terms.join(', ')}`)
  const hits = sel.curatedHits({ title: 'Тестирование памяти', content: '' }, terms)
  assert.ok(hits >= 2)
  const other = sel.curatedHits({ title: 'Настройка сети', content: 'Порты и прокси' }, terms)
  assert.equal(other, 0)
  assert.ok(sel.curatedQueryTerms('ошибки авторизации').some(term => 'авторизация'.includes(term)))
})

test('short continuations and service messages keep only protected rows', () => {
  for (const query of ['продолжай', 'дальше', 'continue', 'ок', 'спасибо']) {
    assert.deepEqual(sel.curatedQueryTerms(query), [], query)
  }
  const rows = [
    { title: 'Обычное решение', content: 'Перейти на Postgres', source: 'agent_tool' },
    { title: 'Предпочтения', kind: 'user_fact', category: 'preferences', source: 'agent_tool' },
  ]
  const picked = sel.selectCuratedRows(rows, [], true)
  assert.deepEqual(picked.map(row => row.title), ['Предпочтения'])
  // Без запроса (первый вход/диагностика) поведение прежнее — важные записи остаются.
  assert.equal(sel.selectCuratedRows(rows, [], false).length, 2)
})

test('a continuation does not drag unrelated active tasks, a topical query keeps matching ones', () => {
  const tasks = [
    { title: 'Рефакторинг оплаты → починить вебхук (active)', nextAction: 'починить вебхук' },
    { title: 'Настройка логирования (paused)', nextAction: null },
  ]
  assert.deepEqual(sel.selectCuratedTasks(tasks, [], true), [])
  assert.equal(sel.selectCuratedTasks(tasks, [], false).length, 2)
  const terms = sel.curatedQueryTerms('продолжай рефакторинг оплаты')
  assert.deepEqual(sel.selectCuratedTasks(tasks, terms, true).map(task => task.title), [tasks[0].title])
  // Тематический запрос без слова «продолжай» тоже оставляет только связанную задачу.
  assert.deepEqual(
    sel.selectCuratedTasks(tasks, sel.curatedQueryTerms('настрой логирование'), true).map(task => task.title),
    [tasks[1].title],
  )
})

test('search summary keeps scope filters, candidate limits and wiring to the pure selector', () => {
  const source = fs.readFileSync(path.join(root, 'src/core/memory/store/search.ts'), 'utf8')
  assert.ok(source.includes('selectCuratedRows(rows, terms, hasQuery)'))
  assert.ok(source.includes('selectCuratedTasks(taskRows, terms, hasQuery)'))
  assert.ok(source.includes('extractTechnicalTokens(options.query)'))
  assert.ok(source.includes("WHERE scope = 'project' AND project_id = ?"))
  assert.ok(source.includes("WHERE scope = 'global'"))
  assert.ok(source.includes('LIMIT 200'), 'relevant candidates are searched beyond the top few')
  assert.ok(source.includes('.slice(0, 5)') && source.includes('.slice(0, 6)'), 'group caps stay in place')
  assert.ok(source.includes('composeCuratedSummary(groups, budget)'))
})

function loadSearchWithDb(db, tasks = []) {
  const source = fs.readFileSync(path.join(root, 'src/core/memory/store/search.ts'), 'utf8')
  const js = nodeRequire('typescript').transpileModule(source, {
    compilerOptions: { module: 'commonjs', target: 'es2022', esModuleInterop: true },
  }).outputText
  const module = { exports: {} }
  const overrides = {
    '../../db/handle': { getDB: () => db },
    '../globalMemorySettings': {
      getMemorySettings: () => ({ enabled: true, global: true, project: true, chat: true, auto: true }),
      getGlobalMemoryEnabled: () => true,
    },
    './curatedBudget': load('src/core/memory/store/curatedBudget.ts'),
    '../../context/embeddings': { cosineSimilarity: () => 0, bufferToEmbedding: () => [] },
    '../chatSearch': {},
    '../semanticIndex': { searchSemanticSources: async () => [] },
    '../projectTasks': { getActiveProjectTasks: () => tasks },
    './_shared': {},
    './curatedSelection': sel,
  }
  new Function('exports', 'require', 'module', js)(module.exports, name => (
    Object.prototype.hasOwnProperty.call(overrides, name) ? overrides[name] : nodeRequire(name)
  ), module)
  return module.exports
}

test('runtime SQL: buildCuratedSummary drops unrelated rows and keeps protected preferences', () => {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE memory_items (
      id TEXT PRIMARY KEY, scope TEXT NOT NULL, project_id TEXT, chat_id TEXT,
      kind TEXT NOT NULL, category TEXT, key TEXT, title TEXT, content TEXT NOT NULL,
      source TEXT NOT NULL, confidence REAL NOT NULL DEFAULT 1.0,
      importance REAL NOT NULL DEFAULT 0.5, access_count INTEGER NOT NULL DEFAULT 0,
      last_accessed_at INTEGER, pinned INTEGER NOT NULL DEFAULT 0, embedding BLOB, metadata TEXT,
      status TEXT NOT NULL DEFAULT 'active', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
  `)
  const insert = db.prepare(`INSERT INTO memory_items
    (id, scope, project_id, kind, category, title, content, source, importance, pinned, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1)`)
  insert.run('d1', 'project', 'proj-a', 'project_decision', null, 'Кэш на Redis', 'Используем Redis для кэша сессий', 'agent_tool', 0.9, 0)
  insert.run('d2', 'project', 'proj-a', 'project_decision', null, 'Оплата картой', 'Исправить ошибку оплаты картой', 'agent_tool', 0.4, 0)
  insert.run('d3', 'project', 'proj-b', 'project_decision', null, 'Чужой проект', 'Ошибка оплаты в другом проекте', 'agent_tool', 0.9, 0)
  insert.run('f1', 'global', null, 'user_fact', 'preferences', 'Отвечать кратко', 'Предпочтения: кратко и по делу', 'auto_extract', 0.3, 0)
  insert.run('f2', 'global', null, 'user_fact', 'facts', 'Город', 'Живёт в Москве', 'auto_extract', 0.9, 0)

  const search = loadSearchWithDb(db, [{ title: 'Чужая задача', nextAction: null, status: 'active' }])
  const topical = search.buildCuratedSummary('proj-a', { query: 'почини ошибку оплаты' })
  assert.ok(topical.includes('Оплата картой'), 'relevant project decision is included')
  assert.ok(topical.includes('Отвечать кратко'), 'permanent preference survives')
  assert.ok(!topical.includes('Redis'), 'unrelated project decision is dropped')
  assert.ok(!topical.includes('Чужой проект'), 'other project scope is not included')
  assert.ok(!topical.includes('Москве'), 'unrelated user fact is dropped')
  assert.ok(!topical.includes('Чужая задача'), 'unrelated active task is not dragged in')

  const continuation = search.buildCuratedSummary('proj-a', { query: 'продолжай' })
  assert.ok(continuation.includes('Отвечать кратко'), 'preferences survive a short continuation')
  assert.ok(!continuation.includes('Redis') && !continuation.includes('Чужая задача'))
  db.close()
})
