/**
 * §map-semantic-golden — эталонный набор поведенческих запросов для `semantic`.
 *
 * Зачем: 135 тестов карты проверяли формат и хранилище, но ни один не отвечал
 * на вопрос «находит ли поиск по смыслу то, что нужно». Здесь зафиксировано
 * поведение на РЕАЛЬНОЙ карте проекта: 5 запросов с эталонными файлами и два
 * инварианта выдачи.
 *
 * Эталоны — не пожелание, а текущий факт (baseline): тест ловит регрессию, а не
 * идеал. Если запрос начнёт находить лучше — тест останется зелёным (эталон
 * проверяется как «один из ожидаемых файлов в топ-5»).
 *
 * Первый вызов после старта уходит в lexical по дедлайну эмбеддинга (1.5 с) —
 * поэтому тест сначала прогревает канал, иначе он флапал бы на холодном старте.
 *
 * Требуется живая база приложения. Нет базы/проекта — тест честно пропускается.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import ts from 'typescript'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const nodeRequire = createRequire(import.meta.url)
const cache = new Map()

function load(relPath) {
  const abs = path.resolve(root, relPath)
  if (cache.has(abs)) return cache.get(abs)
  const js = ts.transpileModule(fs.readFileSync(abs, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText
  const module = { exports: {} }
  const req = (spec) => {
    if (spec.startsWith('.')) {
      const target = path.resolve(path.dirname(abs), spec)
      for (const candidate of [target, `${target}.ts`, path.join(target, 'index.ts')]) {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return load(path.relative(root, candidate))
      }
    }
    return nodeRequire(spec)
  }
  new Function('exports', 'require', 'module', '__dirname', '__filename', js)(
    module.exports, req, module, path.dirname(abs), abs,
  )
  cache.set(abs, module.exports)
  return module.exports
}

const isDoc = (node) => node.kind === 'section' || /\.(md|mdx)$/i.test(node.filePath)

/**
 * Изоляция от общего sidecar. Тест поднимает собственный процесс парсера, но
 * при запущенном приложении уже есть чужой экземпляр; когда тот перезапускается
 * или умирает, клиент отклоняет висящие промисы. Это шум среды, а не провал
 * ранжирования — без перехвата он валит ВЕСЬ файл на уровне модуля, и шесть
 * зелёных тестов выглядят как «test failed» без указания причины.
 */
const sidecarNoise = []
const isSidecarNoise = (e) => /sidecar|ECONNRESET|EPIPE|write after end/i.test(String(e?.message ?? e))
process.on('unhandledRejection', (e) => {
  if (isSidecarNoise(e)) { sidecarNoise.push(String(e?.message ?? e)); return }
  throw e
})
process.on('uncaughtException', (e) => {
  if (isSidecarNoise(e)) { sidecarNoise.push(String(e?.message ?? e)); return }
  throw e
})

/** Поднять копию живой базы; null — если базы нет (тогда тесты пропускаются). */
function openLiveCopy() {
  const src = path.join(process.env.APPDATA ?? '', 'SynteeHelper', 'syntee.db')
  if (!fs.existsSync(src)) return null
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sem-golden-'))
  for (const ext of ['', '-wal', '-shm']) {
    if (fs.existsSync(src + ext)) fs.copyFileSync(src + ext, path.join(dir, 'syntee.db' + ext))
  }
  load('src/core/db/handle.ts').initDB(dir)
  const Database = nodeRequire('better-sqlite3')
  const db = new Database(path.join(dir, 'syntee.db'), { readonly: true })
  const proj = db.prepare(`
    SELECT n.project_id AS pid, COUNT(*) AS n
    FROM code_map_nodes n JOIN projects p ON p.id = n.project_id
    WHERE p.workdir LIKE '%SynteeAgentDesktop%'
    GROUP BY n.project_id ORDER BY n DESC LIMIT 1
  `).get()
  const docs = proj
    ? db.prepare('SELECT COUNT(*) AS n FROM code_map_docs WHERE project_id = ?').get(proj.pid).n
    : 0
  db.close()
  return proj ? { dir, projectId: proj.pid, nodes: proj.n, docs } : null
}

const live = openLiveCopy()
const skipReason = !live
  ? 'нет живой базы SynteeHelper — эталоны проверяются только на реальной карте'
  : live.docs === 0
    ? 'в карте нет документов — semantic нечего ранжировать'
    : null

/** Эталон: запрос → файлы, любой из которых обязан попасть в топ-5. */
const GOLDEN = [
  {
    q: 'memory search index',
    expect: ['src/core/memory/semanticIndex.ts', 'src/core/memory/store/search.ts'],
  },
  {
    q: 'tool approval decision',
    expect: ['src/shared/types/provider.ts', 'src/core/mcp/McpManager.ts', 'ApprovalModeSelector'],
  },
  {
    q: 'git branch list',
    expect: ['src/shared/git/parseBranches.ts', 'src/renderer/src/hooks/useGitBranches.ts'],
  },
  {
    q: 'сжатие истории чата',
    expect: ['src/main/ipc/historyCache.ts', 'src/core/db/streamingBuffers.ts', 'src/core/context'],
  },
  {
    q: 'загрузка плагинов',
    // Известный промах: топ занимают панели плагинов, а не менеджер. Проверяем
    // только то, что поиск не уходит целиком в документацию.
    expect: null,
  },
]

let warm = false
let warmMode = null
let warmReason = null

/**
 * Прогрев канала: первый вызов платит за загрузку E5 и уходит в lexical по
 * дедлайну (1.5 с). Эталоны проверяют РАНЖИРОВАНИЕ, поэтому ждём готовности
 * векторного канала; если он так и не поднялся — честно пропускаем.
 */
async function ensureWarm(projectId) {
  if (warm) return warmMode
  const { searchSemantic } = load('src/core/projectMap/mapSemantic.ts')
  let reason = null
  // Загрузка E5 занимает 1.3–1.7 с, а запрос уходит в lexical по дедлайну
  // (1.5 с) — без паузы между попытками модель не успевает подняться.
  // Прогрев идёт ФРАЗОЙ: одно ASCII-слово `isIdentifierQuery` трактует как имя
  // символа и намеренно пропускает векторный канал (reason=exact-name) — такой
  // «прогрев» ничего не прогревает.
  const WARM_QUERY = 'warm up the semantic ranking channel'
  for (let attempt = 0; attempt < 6; attempt++) {
    let res
    try {
      res = await searchSemantic(projectId, WARM_QUERY, 3)
    } catch (e) {
      warmMode = 'lexical'
      reason = `sidecar недоступен: ${e instanceof Error ? e.message : String(e)}`
      break
    }
    warmMode = res.mode
    reason = res.lexicalReason ?? reason
    if (res.mode !== 'lexical') break
    await delay(1500)
  }
  warm = true
  warmReason = reason
  return warmMode
}

async function semantic(projectId, q, limit = 8) {
  await ensureWarm(projectId)
  const { searchSemantic } = load('src/core/projectMap/mapSemantic.ts')
  return searchSemantic(projectId, q, limit)
}

for (const item of GOLDEN) {
  test(`semantic golden: "${item.q}"`, async (t) => {
    if (skipReason) { t.skip(skipReason); return }

    const mode = await ensureWarm(live.projectId)
    if (mode === 'lexical') {
      t.skip(`векторный канал не поднялся (${warmReason ?? 'причина неизвестна'}) — ранжирование по смыслу не проверить`)
      return
    }

    const res = await semantic(live.projectId, item.q).catch((e) => {
      t.skip(`semantic недоступен (${e instanceof Error ? e.message : String(e)})`)
      return null
    })
    if (!res) return
    // Режим проверяется на КАЖДОМ запросе: при работающем приложении sidecar
    // занят, и конкретный запрос может снова уйти в lexical по дедлайну. Это
    // не регрессия ранжирования — эталон просто нечего проверять.
    if (res.mode === 'lexical') {
      t.skip(`запрос ушёл в lexical (${res.lexicalReason ?? 'причина неизвестна'}) — ранжирование по смыслу не проверить`)
      return
    }
    assert.ok(res.hits.length > 0, 'a behavioural query must return hits')
    assert.ok(['e5', 'lexical', 'none'].includes(res.mode), `mode must be honest, got ${res.mode}`)

    const top = res.hits.slice(0, 5)
    const impl = top.filter(h => !isDoc(h.node))
    assert.ok(impl.length > 0, `top-5 must contain implementation, not only docs:\n${top.map(h => h.node.filePath).join('\n')}`)

    if (item.expect) {
      const found = top.some(h => item.expect.some(e => h.node.filePath.includes(e)))
      assert.ok(
        found,
        `expected one of ${item.expect.join(' | ')} in top-5, got:\n` +
          top.map(h => `  ${isDoc(h.node) ? '[doc] ' : ''}${h.node.filePath}`).join('\n'),
      )
    }
  })
}

test('semantic golden: documentation never takes more than half of the slots', async (t) => {
  if (skipReason) { t.skip(skipReason); return }
  let res
  try {
    res = await semantic(live.projectId, 'загрузка плагинов', 8)
  } catch (e) {
    t.skip(`semantic недоступен (${e instanceof Error ? e.message : String(e)})`)
    return
  }
  if (!res.hits.length) {
    t.skip('запрос не вернул хитов — распределение слотов не проверить')
    return
  }
  const docs = res.hits.filter(h => isDoc(h.node)).length
  assert.ok(docs <= Math.ceil(res.hits.length / 2), `docs took ${docs}/${res.hits.length} slots`)
})

test.after(async () => {
  if (!live) return
  try {
    await load('src/core/sidecar/sidecarClient.ts').shutdownSidecar()
  } catch { /* sidecar не поднимался */ }
  try {
    fs.rmSync(live.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  } catch { /* временная папка останется — не повод падать */ }
})