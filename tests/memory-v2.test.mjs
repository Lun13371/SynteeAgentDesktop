import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const root = new URL('../', import.meta.url)

function loadProjectTasks(db) {
  const source = readFileSync(new URL('src/core/memory/projectTasks.ts', root), 'utf8')
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
  const module = { exports: {} }
  new Function('require', 'module', 'exports', js)(name => {
    if (name === '../db/handle') return { getDB: () => db }
    if (name === 'uuid') return { v4: () => `id-${Math.random().toString(36).slice(2)}` }
    return require(name)
  }, module, module.exports)
  return module.exports
}

function createDb() {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec(`
    CREATE TABLE chats(id TEXT PRIMARY KEY, title TEXT);
    INSERT INTO chats VALUES ('chat-1', 'Переработка памяти');
    INSERT INTO chats VALUES ('chat-2', 'Новый чат');
    CREATE TABLE project_tasks (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      chat_id TEXT,
      title TEXT NOT NULL,
      goal TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      completed TEXT NOT NULL DEFAULT '[]',
      remaining TEXT NOT NULL DEFAULT '[]',
      decisions TEXT NOT NULL DEFAULT '[]',
      modified_files TEXT NOT NULL DEFAULT '[]',
      verification TEXT NOT NULL DEFAULT '{}',
      next_action TEXT,
      branch TEXT,
      source_chats TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `)
  return db
}

test('project task tracks todo progress, survives chats and closes when plan is done', () => {
  const db = createDb()
  const tasks = loadProjectTasks(db)

  const created = tasks.upsertTaskFromTodo({
    projectId: 'proj-1',
    chatId: 'chat-1',
    items: [
      { text: 'Изоляция проектов', status: 'done' },
      { text: 'Project Tasks', status: 'in_progress' },
      { text: 'Диагностика', status: 'pending' },
    ],
  })
  assert.ok(created)
  assert.equal(created.title, 'Переработка памяти')
  assert.deepEqual(created.completed, ['Изоляция проектов'])
  assert.deepEqual(created.remaining, ['Project Tasks', 'Диагностика'])
  assert.equal(created.nextAction, 'Project Tasks')
  assert.equal(created.status, 'active')

  // Файлы и решения прикрепляются к активной задаче проекта.
  tasks.appendTaskFiles('proj-1', 'chat-1', ['src\\core\\memory\\store\\items.ts', './src/a.ts'])
  tasks.appendTaskDecision('proj-1', 'chat-1', 'Не смешивать глобальную и проектную память')
  const afterEdits = tasks.getActiveProjectTasks('proj-1', 5)[0]
  assert.deepEqual(afterEdits.modifiedFiles, ['src/core/memory/store/items.ts', 'src/a.ts'])
  assert.deepEqual(afterEdits.decisions, ['Не смешивать глобальную и проектную память'])

  // Новый чат видит ту же незавершённую задачу проекта и продолжает её.
  const latest = tasks.getLatestActiveProjectTask('proj-1')
  assert.equal(latest.id, created.id)
  const briefing = tasks.formatProjectTaskBriefing(latest, true)
  assert.match(briefing, /Осталось: Project Tasks; Диагностика/)
  assert.match(briefing, /Следующий шаг: Project Tasks/)

  // Завершение плана закрывает задачу → она пропадает из активных.
  tasks.upsertTaskFromTodo({
    projectId: 'proj-1',
    chatId: 'chat-1',
    items: [
      { text: 'Изоляция проектов', status: 'done' },
      { text: 'Project Tasks', status: 'done' },
      { text: 'Диагностика', status: 'done' },
    ],
  })
  assert.equal(tasks.getActiveProjectTasks('proj-1', 5).length, 0)
  assert.equal(tasks.getProjectTask(created.id).status, 'done')
  db.close()
})

test('continuation detection recognises follow-up phrasing', () => {
  const db = createDb()
  const tasks = loadProjectTasks(db)
  assert.equal(tasks.isContinuationQuery('Продолжай с того места, где остановились'), true)
  assert.equal(tasks.isContinuationQuery('continue'), true)
  assert.equal(tasks.isContinuationQuery('что осталось доделать?'), true)
  assert.equal(tasks.isContinuationQuery('Сделай новую страницу настроек'), false)
  assert.equal(tasks.isContinuationQuery(''), false)
  db.close()
})

test('memory items isolate dedup by project and protect manual/pinned entries', () => {
  const items = readFileSync(new URL('src/core/memory/store/items.ts', root), 'utf8')
  assert.ok(items.includes("AND COALESCE(project_id, '') = COALESCE(?, '')"), 'key dedup scoped to project owner')
  assert.ok(items.includes("AND COALESCE(chat_id, '') = COALESCE(?, '')"), 'key dedup scoped to chat owner')
  assert.ok(items.includes('if (incomingIsAuto && isProtectedFromAuto(existing))'), 'auto extraction cannot overwrite manual/pinned items')
  assert.ok(items.includes('Math.max((existing.pinned as number) ?? 0, pinnedInt)'), 'update keeps pinned flag')
  assert.ok(items.includes('mergedEmb'), 'semantic merge recomputes embedding from merged content')
  assert.ok(items.includes("MAX(0.05, importance - 0.1)"), 'decay floor allows reaching prune threshold')
  assert.ok(items.includes("source IN ('auto_extract', 'agent_log', 'compaction')"), 'decay covers all auto sources')
})

test('forget policy: display does not raise importance; prune does not use access_count gate', () => {
  const utils = readFileSync(new URL('src/core/memory/store/utils.ts', root), 'utf8')
  assert.ok(!utils.includes('importance = MIN(1.0, importance + 0.05)'), 'showing an entry no longer raises importance')
  assert.ok(!utils.includes('AND access_count = 0'), 'prune no longer protects anything ever displayed')
  assert.ok(utils.includes("source NOT IN ('user_explicit', 'user_manual')"), 'manual entries are protected from prune')
})

test('search gates relevance, honours scope toggles and excludes non-active statuses', () => {
  const search = readFileSync(new URL('src/core/memory/store/search.ts', root), 'utf8')
  assert.ok(search.includes('if (tfidfCos <= 0.03 && !hasSubstring && !isFtsHit) continue'), 'importance alone cannot satisfy a search')
  assert.ok(search.includes("COALESCE(status, 'active') NOT IN ('archived', 'superseded', 'rejected')"), 'non-active statuses excluded')
  assert.ok(search.includes('const chatSourcesAllowed = memSettings.chat'), 'chat sources respect memory toggles')
  assert.ok(search.includes('perSourceResults.flat().sort((a, b) => b.score - a.score)'), 'dedup happens after score sorting')
  assert.ok(search.includes('Math.max(1, Math.min(params.limit ?? 20, 30))'), 'limit is clamped to schema max')
  assert.ok(search.includes("params.scope === 'project'"), 'project scope does not fall back to all')
  assert.ok(search.includes('[Активная задача проекта]'), 'curated summary includes active project task')
})

test('russian lexical search: word OR for all query lengths, absolute bm25 quality', () => {
  const chat = readFileSync(new URL('src/core/memory/chatSearch.ts', root), 'utf8')
  assert.ok(chat.includes("return words.map(w => `\"${w}\"`).join(' OR ')"), 'multi-word query becomes OR even when short')
  assert.ok(!chat.includes('cleaned.length > 60'), 'no sudden behaviour switch at 60 characters')
  assert.ok(chat.includes('function bm25Quality'), 'absolute bm25 normalisation')
  assert.ok(!chat.includes('normalized = (inverted - invertedMin) / (invertedMax - invertedMin)'), 'relative min-max normalisation removed')
})

test('graph rebuild is non-destructive and links to project map', () => {
  const builder = readFileSync(new URL('src/core/memory/graphBuilder.ts', root), 'utf8')
  assert.ok(!builder.includes('deleteProjectGraph(projectId)'), 'rebuild no longer wipes the graph')
  assert.ok(builder.includes('source_id NOT IN (SELECT id FROM memory_items)'), 'only orphans of removed memory items are pruned')
  const extractor = readFileSync(new URL('src/core/memory/graphExtractor.ts', root), 'utf8')
  assert.ok(extractor.includes('linkDecisionToCodeMap'), 'decision links to code map files/symbols')
  const search = readFileSync(new URL('src/core/memory/store/search.ts', root), 'utf8')
  assert.ok(search.includes("n.direction === 'in' ? '←' : '→'"), 'incoming edge direction is preserved')
})

test('recall tool exposes read/resume modes and entry ids', () => {
  const schema = readFileSync(new URL('src/shared/toolSchemas/memory.ts', root), 'utf8')
  assert.ok(schema.includes("enum: ['search', 'read', 'resume', 'tasks', 'recent']"))
  assert.ok(schema.includes("'graph'"), 'graph source is selectable')
  const dispatcher = readFileSync(new URL('src/core/agent/toolDispatcher.ts', root), 'utf8')
  assert.ok(dispatcher.includes('const contentCap = mode === \'read\' ? 12_000 : 900'))
  assert.ok(dispatcher.includes('{id: ${r.id}}'), 'search hits show id for follow-up read')
  const recall = readFileSync(new URL('src/main/ipc/memoryRecall.ts', root), 'utf8')
  assert.ok(recall.includes("mode === 'resume' || mode === 'tasks'"))
  assert.ok(recall.includes('isContinuationQuery(query)'), 'continuation query surfaces unfinished tasks first')
})

test('auto-extraction is unified: immediate for all substantive turns, idle only for outcomes', () => {
  const engine = readFileSync(new URL('src/main/ipc/chatSendEngine.ts', root), 'utf8')
  assert.ok(!engine.includes('if (!hadToolCalls) {'), 'agentic turns are not excluded from immediate extraction')
  assert.ok(engine.includes('void runTurnMemoryExtraction(store, {'), 'single extraction path')
  const shared = readFileSync(new URL('src/main/ipc/chatShared.ts', root), 'utf8')
  assert.ok(!shared.includes('if (!ran) return'), 'idle outcomes still run when facts were extracted earlier')
  const outcome = readFileSync(new URL('src/core/memory/outcomeExtractor.ts', root), 'utf8')
  assert.ok(outcome.includes('OUTCOME_THROTTLE_MS'), 'outcome extraction is throttled')
})

test('briefing continuity keeps leading space of porcelain status', () => {
  const briefing = readFileSync(new URL('src/main/assistants/gitBriefingCache.ts', root), 'utf8')
  assert.ok(!briefing.includes('const status = statusOut.trim()'), 'trim no longer eats the first path letter')
  assert.ok(briefing.includes("statusOut.split('\\n').filter(l => l.length >= 4)"), 'empty status lines are ignored')
})

// ─── Runtime-проверка SQL: изоляция проектов, защита ручных записей, forget-policy ──

function loadTsModule(relPath, overrides) {
  const source = readFileSync(new URL(relPath, root), 'utf8')
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  }).outputText
  const module = { exports: {} }
  new Function('require', 'module', 'exports', js)(name => {
    if (Object.prototype.hasOwnProperty.call(overrides, name)) return overrides[name]
    return require(name)
  }, module, module.exports)
  return module.exports
}

function createMemoryDb() {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE projects(id TEXT PRIMARY KEY, name TEXT);
    INSERT INTO projects VALUES ('proj-a', 'A'), ('proj-b', 'B');
    CREATE TABLE chats(id TEXT PRIMARY KEY, title TEXT);
    INSERT INTO chats VALUES ('chat-1', 'чат');
    CREATE TABLE memory_items (
      id TEXT PRIMARY KEY, scope TEXT NOT NULL, project_id TEXT, chat_id TEXT,
      kind TEXT NOT NULL, category TEXT, key TEXT, title TEXT, content TEXT NOT NULL,
      source TEXT NOT NULL, confidence REAL NOT NULL DEFAULT 1.0,
      importance REAL NOT NULL DEFAULT 0.5, access_count INTEGER NOT NULL DEFAULT 0,
      last_accessed_at INTEGER, pinned INTEGER NOT NULL DEFAULT 0, embedding BLOB, metadata TEXT,
      status TEXT NOT NULL DEFAULT 'active', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
  `)
  return db
}

function loadStoreModules(db, options = {}) {
  const embeddings = {
    getEmbedder: async () => ({ embed: () => [1, 0, 0] }),
    bufferToEmbedding: b => Array.from(new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4)),
    embeddingToBuffer: e => Buffer.from(new Float32Array(e).buffer),
    cosineSimilarity: (a, b) => {
      let dot = 0, na = 0, nb = 0
      for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i] }
      return na && nb ? dot / Math.sqrt(na * nb) : 0
    },
    setActiveProjectId: () => {},
    updateTfidfIdf: () => {},
  }
  const shared = loadTsModule('src/core/memory/store/_shared.ts', {
    '../../db/handle': { getDB: () => db },
    '../../context/embeddings': embeddings,
  })
  const settings = options.settings ?? { enabled: true, global: true, project: true, chat: true, auto: true }
  const items = loadTsModule('src/core/memory/store/items.ts', {
    '../../db/handle': { getDB: () => db },
    '../../context/embeddings': embeddings,
    '../globalMemorySettings': { getGlobalMemoryEnabled: () => settings.global, getMemorySettings: () => settings },
    './_shared': shared,
    uuid: { v4: () => `id-${Math.random().toString(36).slice(2)}` },
  })
  const utils = loadTsModule('src/core/memory/store/utils.ts', {
    '../../db/handle': { getDB: () => db },
    './_shared': shared,
  })
  return { items, utils, shared }
}

test('runtime SQL: same key in two projects stays isolated, semantic merge does not cross projects', async () => {
  const db = createMemoryDb()
  const { items } = loadStoreModules(db)

  await items.saveMemoryItem({ title: 'DB A', content: 'Проект A использует SQLite', kind: 'project_decision', scope: 'project', projectId: 'proj-a', key: 'database', source: 'agent_tool' })
  await items.saveMemoryItem({ title: 'DB B', content: 'Проект B использует PostgreSQL', kind: 'project_decision', scope: 'project', projectId: 'proj-b', key: 'database', source: 'agent_tool' })
  const rows = db.prepare('SELECT project_id, content FROM memory_items ORDER BY project_id').all()
  assert.equal(rows.length, 2, 'key dedup is isolated per project')
  assert.equal(rows.find(r => r.project_id === 'proj-a').content, 'Проект A использует SQLite')
  assert.equal(rows.find(r => r.project_id === 'proj-b').content, 'Проект B использует PostgreSQL')

  // Одинаковый эмбеддинг (cosine=1) — но merge не должен перетекать в другой проект.
  await items.saveMemoryItem({ title: 'X', content: 'Решение один', kind: 'convention', scope: 'project', projectId: 'proj-a', source: 'auto_extract' })
  await items.saveMemoryItem({ title: 'Y', content: 'Решение два', kind: 'convention', scope: 'project', projectId: 'proj-b', source: 'auto_extract' })
  const perProject = db.prepare("SELECT project_id, COUNT(*) AS n FROM memory_items WHERE kind = 'convention' GROUP BY project_id").all()
  assert.deepEqual(perProject.map(r => `${r.project_id}:${r.n}`), ['proj-a:1', 'proj-b:1'])

  // Повторный save в том же проекте сливается (не плодит копии).
  await items.saveMemoryItem({ title: 'X2', content: 'Решение один', kind: 'convention', scope: 'project', projectId: 'proj-a', source: 'auto_extract' })
  const merged = db.prepare("SELECT COUNT(*) AS n FROM memory_items WHERE kind = 'convention' AND project_id = 'proj-a'").get()
  assert.equal(merged.n, 1)
  db.close()
})

test('runtime SQL: auto extraction cannot overwrite a pinned/manual entry and keeps pinned flag', async () => {
  const db = createMemoryDb()
  const { items } = loadStoreModules(db)
  const manual = await items.saveMemoryItem({ title: 'Имя', content: 'Пользователя зовут Алексей', kind: 'user_fact', scope: 'global', key: 'имя', source: 'user_explicit' })
  assert.equal(manual.pinned, true)
  await items.saveMemoryItem({ title: 'Имя', content: 'Пользователя зовут Боб', kind: 'user_fact', scope: 'global', key: 'имя', source: 'auto_extract' })
  const row = db.prepare('SELECT content, pinned, source FROM memory_items WHERE id = ?').get(manual.id)
  assert.equal(row.content, 'Пользователя зовут Алексей')
  assert.equal(row.pinned, 1)
  assert.equal(row.source, 'user_explicit')
  // Агентский save (не авто) обновляет значение, но не снимает закрепление.
  await items.saveMemoryItem({ title: 'Имя', content: 'Пользователя зовут Алексей К.', kind: 'user_fact', scope: 'global', key: 'имя', source: 'agent_tool', importance: 0.4 })
  const row2 = db.prepare('SELECT content, pinned, importance FROM memory_items WHERE id = ?').get(manual.id)
  assert.equal(row2.content, 'Пользователя зовут Алексей К.')
  assert.equal(row2.pinned, 1, 'pinned flag is preserved on update')
  assert.ok(row2.importance >= 0.5, 'agent update does not down-rank a manual entry')
  db.close()
})

test('runtime SQL: forget policy loop actually reaches prune threshold', async () => {
  const db = createMemoryDb()
  const { items, utils } = loadStoreModules(db)
  const old = Date.now() - 40 * 24 * 60 * 60 * 1000
  const id = 'auto-1'
  db.prepare(`INSERT INTO memory_items (id, scope, kind, title, content, source, importance, created_at, updated_at)
              VALUES (?, 'global', 'agent_outcome', 'урок', 'бесполезный авто-урок', 'auto_extract', 0.3, ?, ?)`).run(id, old, old)
  // 3 цикла decay: 0.3 → 0.2 → 0.1 → 0.05 (раньше пол 0.2 делал шаг 0.2→0.1 невозможным)
  items.decayAutoFacts()
  items.decayAutoFacts()
  items.decayAutoFacts()
  const imp = db.prepare('SELECT importance FROM memory_items WHERE id = ?').get(id).importance
  assert.ok(imp < 0.2, `importance dropped below prune threshold (got ${imp})`)
  const pruned = utils.decayPrune(30, 0.2)
  assert.equal(pruned, 1, 'auto item is actually pruned')

  // Ручная запись не удаляется никогда.
  const manual = await items.saveMemoryItem({ title: 'Правило', content: 'Всегда проверять сборку', kind: 'convention', scope: 'global', source: 'user_manual', importance: 0.05, pinned: false })
  db.prepare('UPDATE memory_items SET created_at = ?, last_accessed_at = NULL, importance = 0.01 WHERE id = ?').run(old, manual.id)
  assert.equal(utils.decayPrune(30, 0.2), 0)
  assert.ok(db.prepare('SELECT 1 FROM memory_items WHERE id = ?').get(manual.id))

  // Показ записи (bumpMemoryHit) больше не поднимает важность.
  const before = db.prepare('SELECT importance FROM memory_items WHERE id = ?').get(manual.id).importance
  utils.bumpMemoryHit([manual.id])
  const after = db.prepare('SELECT importance, access_count FROM memory_items WHERE id = ?').get(manual.id)
  assert.equal(after.importance, before)
  assert.equal(after.access_count, 1)
  db.close()
})

test('runtime SQL: status change excludes entry from search results', async () => {
  const db = createMemoryDb()
  const { items } = loadStoreModules(db)
  const item = await items.saveMemoryItem({ title: 'Старое решение', content: 'Использовали подход X', kind: 'project_decision', scope: 'project', projectId: 'proj-a', source: 'agent_tool' })
  assert.equal(items.setMemoryItemStatus(item.id, 'superseded'), true)
  assert.equal(items.getMemoryItem(item.id).status, 'superseded')
  const search = readFileSync(new URL('src/core/memory/store/search.ts', root), 'utf8')
  assert.ok(search.includes("COALESCE(status, 'active') NOT IN ('archived', 'superseded', 'rejected')"))
  db.close()
})

test('runtime SQL: replacing a decision keeps previous wording in metadata history', async () => {
  const db = createMemoryDb()
  const { items } = loadStoreModules(db)
  const first = await items.saveMemoryItem({ title: 'Auth', content: 'Используем JWT v1', kind: 'project_decision', scope: 'project', projectId: 'proj-a', key: 'auth', source: 'agent_tool' })
  const second = await items.saveMemoryItem({ title: 'Auth', content: 'Используем JWT v2 с refresh-токеном', kind: 'project_decision', scope: 'project', projectId: 'proj-a', key: 'auth', source: 'agent_tool' })
  assert.equal(second.id, first.id, 'одна актуальная запись, без дубля в поиске')
  assert.equal(second.content, 'Используем JWT v2 с refresh-токеном')
  const history = second.metadata?.previous
  assert.ok(Array.isArray(history) && history.length === 1, 'прежняя формулировка сохранена в истории')
  assert.equal(history[0].content, 'Используем JWT v1')
  db.close()
})
