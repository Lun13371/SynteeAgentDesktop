/**
 * Откат сжатия контекста (chat_compact_history → «Вернуть контекст»).
 *
 * Сжатие не удаляет сообщения из БД, поэтому откат обязан быть полным и
 * атомарным:
 *   • вернуть прежнее резюме (или убрать его, если до сжатия резюме не было);
 *   • удалить compact-divider — граница live-истории возвращается к прежней;
 *   • вернуть tool_steps, переписанные персистентным тримом tail'а;
 *   • пометить запись restored_at, чтобы второй откат не вернул чужое состояние.
 *
 * Тест интеграционный: настоящая SQLite (файл во временном каталоге),
 * настоящие миграции и настоящие db-функции — без моков.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Module from 'node:module'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)

const previousLoader = Module._extensions['.ts']
Module._extensions['.ts'] = (mod, filename) => {
  const out = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  })
  mod._compile(out.outputText, filename)
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'syntee-compact-restore-'))
const { initDBFromPath } = require(path.join(root, 'src/core/db/handle.ts'))
const db = require(path.join(root, 'src/core/db/index.ts'))
const { restoreCompact } = require(path.join(root, 'src/main/ipc/chatCompactRestore.ts'))
const { persistTailToolTrimWithSnapshot } = require(path.join(root, 'src/main/ipc/chatCompaction.ts'))
if (previousLoader) Module._extensions['.ts'] = previousLoader
else delete Module._extensions['.ts']

initDBFromPath(path.join(tmpDir, 'syntee.db'), { runMigrations: true })

const CHAT = 'chat-restore-1'

function seedChat() {
  const raw = db.getDB()
  raw.prepare('DELETE FROM chat_compact_history').run()
  raw.prepare('DELETE FROM messages').run()
  raw.prepare('DELETE FROM chat_summaries').run()
  raw.prepare('DELETE FROM chats').run()
  raw.prepare('INSERT INTO chats (id, created_at, updated_at) VALUES (?, ?, ?)').run(CHAT, 1, 1)
}

function saveRaw(msg) {
  db.saveMessage({
    id: msg.id,
    chatId: CHAT,
    role: msg.role,
    content: msg.content ?? '',
    createdAt: msg.createdAt ?? Date.now(),
    isPinned: 0,
    ...msg,
  })
}

test('откат сжатия возвращает резюме, divider и AI-проекцию, не теряя оригиналы', () => {
  seedChat()

  // История ДО сжатия: user → assistant с tool-шагом, который потом ужмёт трим.
  const originalContent = 'x'.repeat(5000)
  saveRaw({
    id: 'm-user', role: 'user', content: 'сделай задачу', createdAt: 1000,
  })
  saveRaw({
    id: 'm-assist', role: 'assistant', content: 'готово', createdAt: 2000,
    toolSteps: [
      { type: 'tool_call', callId: 'call-1', toolName: 'read_file', toolArgs: {} },
      { type: 'tool_result', callId: 'call-1', toolName: 'read_file', content: originalContent, success: true },
    ],
    iterations: [{ steps: [] }],
  })
  db.setChatSummary(CHAT, 'старое резюме')

  // ── Сжатие: divider на границе + новое резюме + персистентный трим ──────
  const divider = {
    id: 'divider-1', chatId: CHAT, role: 'system', content: 'Контекст сжат (авто)',
    createdAt: 1500, isPinned: 0,
    slashCommand: { name: 'compact', args: 'smart' },
    compactSummary: 'новое резюме',
    compactStats: { removedCount: 1, tokensBefore: 1000, tokensAfter: 200, tokensSaved: 800 },
  }

  const liveMessages = db.getMessages(CHAT)
  const trimmedTail = [{ role: 'tool', content: 'ужатый результат', tool_call_id: 'call-1', messageId: 'm-assist' }]
  const trim = persistTailToolTrimWithSnapshot(trimmedTail, liveMessages)
  assert.equal(trim.count, 1, 'трим tail`а создал AI-проекцию')
  assert.equal(trim.snapshots.length, 1, 'снимок прежней проекции сохранён')

  db.recordCompactHistory({
    id: divider.id,
    chatId: CHAT,
    dividerMessageId: divider.id,
    createdAt: 3000,
    trigger: 'auto',
    prevSummary: 'старое резюме',
    newSummary: 'новое резюме',
    tokensBefore: 1000,
    tokensAfter: 200,
    trimmedToolSteps: JSON.stringify(trim.snapshots),
  })
  db.setChatSummary(CHAT, 'новое резюме')
  db.saveMessage(divider)

  // Состояние ПОСЛЕ сжатия: резюме новое, оригиналы в БД целы (UI видит
  // полный текст), AI-проекция лежит отдельно, divider есть.
  assert.equal(db.getChatSummary(CHAT), 'новое резюме')
  assert.equal(db.getMessageById('m-assist').toolSteps[1].content, originalContent, 'оригинал не переписан')
  const projection = db.getDB().prepare('SELECT overrides FROM message_tool_projections WHERE message_id = ?').get('m-assist')
  assert.ok(projection, 'AI-проекция сохранена отдельно')
  assert.match(String(projection.overrides), /ужатый результат/)
  assert.ok(db.getMessageById('divider-1'))
  assert.equal(db.canRestoreCompact(CHAT, 'divider-1'), true)
  // Live-история ограничена divider`ом: сообщения старше него уже не видны.
  assert.equal(db.getMessagesAfterLatestCompact(CHAT).some(m => m.id === 'm-user'), false)

  // ── Откат ───────────────────────────────────────────────────────────────
  const result = restoreCompact(CHAT, 'divider-1')
  assert.equal(result.error, undefined, result.error)
  assert.ok(result.restored)
  assert.equal(result.restored.summaryRestored, true)
  assert.equal(result.restored.toolStepsRestored, 1)

  assert.equal(db.getChatSummary(CHAT), 'старое резюме', 'резюме вернулось к прежнему')
  assert.equal(db.getMessageById('divider-1'), undefined, 'divider удалён')
  assert.equal(db.getMessageById('m-assist').toolSteps[1].content, originalContent, 'оригинал остался полным')
  const projectionAfter = db.getDB().prepare('SELECT 1 AS ok FROM message_tool_projections WHERE message_id = ?').get('m-assist')
  assert.equal(projectionAfter, undefined, 'AI-проекция удалена — контекст снова на оригинале')
  // Границы сжатия больше нет — модель снова видит всю историю чата.
  assert.equal(db.getMessagesAfterLatestCompact(CHAT).some(m => m.id === 'm-user'), true)

  // Запись помечена откатанной: второй откат невозможен.
  assert.equal(db.canRestoreCompact(CHAT, 'divider-1'), false)
  assert.equal(restoreCompact(CHAT, 'divider-1').error != null, true)
})

test('откат на сжатии, у которого не было прежнего резюме, удаляет резюме', () => {
  seedChat()
  saveRaw({ id: 'm-1', role: 'user', content: 'привет', createdAt: 100 })
  db.saveMessage({
    id: 'divider-2', chatId: CHAT, role: 'system', content: 'Контекст сжат', createdAt: 200,
    isPinned: 0, slashCommand: { name: 'compact', args: '' }, compactSummary: 'первое резюме',
  })
  db.recordCompactHistory({
    id: 'divider-2', chatId: CHAT, dividerMessageId: 'divider-2', createdAt: 300,
    trigger: 'manual', prevSummary: '', newSummary: 'первое резюме',
    tokensBefore: 10, tokensAfter: 5, trimmedToolSteps: null,
  })
  db.setChatSummary(CHAT, 'первое резюме')

  const result = restoreCompact(CHAT, 'divider-2')
  assert.equal(result.error, undefined, result.error)
  assert.equal(result.restored.summaryRestored, false)
  assert.equal(db.getChatSummary(CHAT), '', 'резюме убрано — до сжатия его не было')
  assert.equal(db.getMessageById('divider-2'), undefined)
})

test('без записи в истории откатывать нечего (понятная ошибка, не исключение)', () => {
  seedChat()
  const result = restoreCompact(CHAT, 'divider-x')
  assert.match(String(result.error), /Откатывать нечего/)
})
