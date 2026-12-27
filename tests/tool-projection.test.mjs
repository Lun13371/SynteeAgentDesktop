/**
 * AI-проекция tool-результатов: оригиналы неизменны, проекция отдельная,
 * привязана к исходнику, откатывается и не протекает секретами.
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

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'syntee-tool-projection-'))
const { initDBFromPath } = require(path.join(root, 'src/core/db/handle.ts'))
const db = require(path.join(root, 'src/core/db/index.ts'))
const { persistTailToolTrimWithSnapshot } = require(path.join(root, 'src/main/ipc/chatCompaction.ts'))
const { restoreCompact } = require(path.join(root, 'src/main/ipc/chatCompactRestore.ts'))
const { buildContextHistory, messageToContextMessages } = require(path.join(root, 'src/main/ipc/chatContextHelpers.ts'))
const { loadToolProjectionsForMessages } = require(path.join(root, 'src/main/ipc/toolProjectionStore.ts'))
const { hydrateArchiveOriginals } = require(path.join(root, 'src/main/ipc/toolOriginalIndex.ts'))

if (previousLoader) Module._extensions['.ts'] = previousLoader
else delete Module._extensions['.ts']

initDBFromPath(path.join(tmpDir, 'syntee.db'), { runMigrations: true })

let chatSeq = 0
function seedChat() {
  const chatId = `chat-proj-${++chatSeq}`
  db.getDB().prepare('DELETE FROM chat_compact_history').run()
  db.getDB().prepare('DELETE FROM messages').run()
  db.getDB().prepare('DELETE FROM chat_summaries').run()
  db.getDB().prepare('DELETE FROM chats').run()
  db.getDB().prepare('INSERT INTO chats (id, created_at, updated_at) VALUES (?, ?, ?)').run(chatId, 1, 1)
  return chatId
}

function saveRaw(msg) {
  db.saveMessage({
    id: msg.id, chatId: msg.chatId, role: msg.role, content: msg.content ?? '',
    createdAt: msg.createdAt ?? Date.now(), isPinned: 0, ...msg,
  })
}

function saveAssistant(chatId, id, content1 = 'FULL-1-' + 'x'.repeat(3000), content2 = 'FULL-2-' + 'y'.repeat(3000)) {
  const steps = [
    { id: 'c1', type: 'tool_call', callId: 'call-1', toolName: 'read_file', toolArgs: { path: 'a.ts' }, content: '', timestamp: 1 },
    { id: 'r1', type: 'tool_result', callId: 'call-1', toolName: 'read_file', content: content1, success: true, timestamp: 2 },
    { id: 'c2', type: 'tool_call', callId: 'call-2', toolName: 'read_file', toolArgs: { path: 'b.ts' }, content: '', timestamp: 3 },
    { id: 'r2', type: 'tool_result', callId: 'call-2', toolName: 'read_file', content: content2, success: true, timestamp: 4 },
  ]
  const iterations = [{
    textBefore: 'читаю файлы',
    thinking: 't',
    steps: JSON.parse(JSON.stringify(steps)),
  }]
  saveRaw({
    id, chatId, role: 'assistant', content: 'готово', createdAt: 2000,
    toolSteps: steps, iterations,
  })
  return { steps, iterations, content1, content2 }
}

const aiTool = (chatId, callId) => buildContextHistory(db.getMessages(chatId))
  .find(m => m.role === 'tool' && m.tool_call_id === callId)

test('проекция: AI видит оптимизированную версию, UI/iterations — полные оригиналы', () => {
  const chatId = seedChat()
  const { content1, content2 } = saveAssistant(chatId, 'm-assist')
  saveRaw({ id: 'm-user', chatId, role: 'user', content: 'сделай', createdAt: 1000 })

  // Старая БД: таблицы проекций ещё нет — пересборка работает на оригиналах.
  assert.equal(aiTool(chatId, 'call-1').content, content1)

  const live = db.getMessages(chatId)
  const tail = [
    { role: 'tool', content: 'COLLAPSED-1', tool_call_id: 'call-1', messageId: 'm-assist', janitorCollapsed: true },
    { role: 'tool', content: content2, tool_call_id: 'call-2', messageId: 'm-assist' },
  ]
  let trim
  db.getDB().transaction(() => { trim = persistTailToolTrimWithSnapshot(tail, live) })()
  assert.equal(trim.count, 1)
  assert.equal(trim.snapshots.length, 1)
  assert.equal(trim.snapshots[0].kind, 'tool-projection')

  // Оригиналы в БД (UI) не изменились — ни tool_steps, ни iterations.
  const ui = db.getMessageById('m-assist')
  assert.equal(ui.toolSteps[1].content, content1)
  assert.equal(ui.toolSteps[3].content, content2)
  assert.equal(ui.iterations[0].steps[1].content, content1)
  assert.equal(ui.iterations[0].steps[3].content, content2)

  // AI-пересборка получает отдельную оптимизированную версию.
  assert.equal(aiTool(chatId, 'call-1').content, 'COLLAPSED-1')
  assert.equal(aiTool(chatId, 'call-2').content, content2)
  assert.equal(messageToContextMessages(ui).find(m => m.tool_call_id === 'call-1').content, 'COLLAPSED-1')

  // Запись проекции не дублирует остальные tool_steps/аргументы.
  const row = db.getDB().prepare('SELECT overrides FROM message_tool_projections WHERE message_id = ?').get('m-assist')
  const saved = JSON.parse(row.overrides)
  assert.equal(saved.length, 1)
  assert.equal(saved[0].ordinal, 0)
  assert.equal(saved[0].key, 'call-1')
  assert.equal(saved[0].content, 'COLLAPSED-1')
  assert.ok(loadToolProjectionsForMessages(db.getMessages(chatId)).has('m-assist'))
  // Повторный тот же план не плодит проекции/снимки (идемпотентность).
  const again = persistTailToolTrimWithSnapshot(tail, db.getMessages(chatId))
  assert.equal(again.count, 0)
  assert.equal(again.snapshots.length, 0)
})

test('recall-архив получает полный оригинал из messages, даже если запись построена по проекции', () => {
  const chatId = seedChat()
  const { content1 } = saveAssistant(chatId, 'm-assist')
  const live = db.getMessages(chatId)
  const archive = [{
    id: 'jan-1',
    summary: '[janitor] свёрнуто [recall:jan-1]',
    ts: 1,
    originalMessages: [{
      role: 'tool', tool_call_id: 'call-1', messageId: 'm-assist', content: 'COLLAPSED-PROJECTED',
    }],
  }]
  const [hydrated] = hydrateArchiveOriginals(archive, live)
  assert.equal(hydrated.originalMessages[0].content, content1)
  assert.equal(archive[0].originalMessages[0].content, 'COLLAPSED-PROJECTED', 'исходный массив не мутирован')
})

test('проекция игнорируется, если оригинал изменился (защита от подмены/устаревания)', () => {
  const chatId = seedChat()
  const { steps } = saveAssistant(chatId, 'm-assist')
  const live = db.getMessages(chatId)
  persistTailToolTrimWithSnapshot(
    [{ role: 'tool', content: 'COLLAPSED-1', tool_call_id: 'call-1', messageId: 'm-assist', janitorCollapsed: true }],
    live,
  )
  assert.equal(aiTool(chatId, 'call-1').content, 'COLLAPSED-1')

  // Пользователь/плагин изменил оригинал — старая проекция больше не подходит.
  const changed = JSON.parse(JSON.stringify(steps))
  changed[1].content = 'NEW-ORIGINAL'
  db.updateMessageToolSteps('m-assist', changed, db.getMessageById('m-assist').iterations)
  assert.equal(aiTool(chatId, 'call-1').content, 'NEW-ORIGINAL')
})

test('проекция маскирует секреты и не тащит их в отдельную таблицу', () => {
  const chatId = seedChat()
  const originalSecret = 'Bearer sk-abcdef1234567890'
  saveAssistant(chatId, 'm-assist', originalSecret, 'second')
  const live = db.getMessages(chatId)
  const secretSummary = 'Свёрнуто: Authorization: Bearer sk-abcdef1234567890; api_key=supersecretvalue'
  persistTailToolTrimWithSnapshot(
    [{ role: 'tool', content: secretSummary, tool_call_id: 'call-1', messageId: 'm-assist', janitorCollapsed: true }],
    live,
  )
  const raw = db.getDB().prepare('SELECT overrides FROM message_tool_projections WHERE message_id = ?').get('m-assist').overrides
  assert.equal(raw.includes('sk-abcdef1234567890'), false)
  assert.equal(raw.includes('supersecretvalue'), false)
  assert.match(raw, /\[REDACTED\]/)
  const ai = aiTool(chatId, 'call-1').content
  assert.equal(ai.includes('sk-abcdef1234567890'), false)
  assert.equal(ai.includes('supersecretvalue'), false)
  // Оригинал (UI) не переписывается проекцией.
  assert.equal(db.getMessageById('m-assist').toolSteps[1].content, originalSecret)
})

test('откат возвращает предыдущую проекцию, затем оригинал; оригиналы не теряются', () => {
  const chatId = seedChat()
  const { content1, content2 } = saveAssistant(chatId, 'm-assist')
  const live = db.getMessages(chatId)

  // Операция 1: сжимаем call-1.
  let trim1
  db.getDB().transaction(() => {
    trim1 = persistTailToolTrimWithSnapshot(
      [{ role: 'tool', content: 'P1-CALL-1', tool_call_id: 'call-1', messageId: 'm-assist', janitorCollapsed: true }],
      live,
    )
    saveRaw({ id: 'divider-1', chatId, role: 'system', content: 'light 1', createdAt: 3000, isPinned: 0, slashCommand: { name: 'compact', args: 'light' } })
    db.recordCompactHistory({
      id: 'light:1', chatId, dividerMessageId: 'divider-1', createdAt: 3000, trigger: 'manual',
      prevSummary: '', newSummary: '', tokensBefore: 1000, tokensAfter: 100,
      trimmedToolSteps: JSON.stringify(trim1.snapshots),
    })
  })()
  assert.equal(aiTool(chatId, 'call-1').content, 'P1-CALL-1')

  // Операция 2: поверх уже спроецированной истории сжимаем call-2.
  const live2 = db.getMessages(chatId)
  let trim2
  db.getDB().transaction(() => {
    trim2 = persistTailToolTrimWithSnapshot([
      { role: 'tool', content: 'P1-CALL-1', tool_call_id: 'call-1', messageId: 'm-assist', janitorCollapsed: true },
      { role: 'tool', content: 'P2-CALL-2', tool_call_id: 'call-2', messageId: 'm-assist', janitorCollapsed: true },
    ], live2)
    saveRaw({ id: 'divider-2', chatId, role: 'system', content: 'light 2', createdAt: 4000, isPinned: 0, slashCommand: { name: 'compact', args: 'light' } })
    db.recordCompactHistory({
      id: 'light:2', chatId, dividerMessageId: 'divider-2', createdAt: 4000, trigger: 'manual',
      prevSummary: '', newSummary: '', tokensBefore: 1000, tokensAfter: 50,
      trimmedToolSteps: JSON.stringify(trim2.snapshots),
    })
  })()
  assert.equal(trim2.snapshots[0].previous?.operationId !== undefined, true)
  assert.equal(aiTool(chatId, 'call-1').content, 'P1-CALL-1')
  assert.equal(aiTool(chatId, 'call-2').content, 'P2-CALL-2')

  const r2 = restoreCompact(chatId, 'divider-2')
  assert.equal(r2.error, undefined, r2.error)
  assert.equal(r2.restored.toolStepsRestored, 1)
  assert.equal(aiTool(chatId, 'call-1').content, 'P1-CALL-1', 'предыдущая проекция восстановлена')
  assert.equal(aiTool(chatId, 'call-2').content, content2, 'call-2 снова оригинал')
  assert.equal(db.getMessageById('m-assist').toolSteps[1].content, content1)

  const r1 = restoreCompact(chatId, 'divider-1')
  assert.equal(r1.error, undefined, r1.error)
  assert.equal(r1.restored.toolStepsRestored, 1)
  assert.equal(aiTool(chatId, 'call-1').content, content1, 'после второго отката — полный оригинал')
  assert.equal(buildContextHistory(db.getMessages(chatId)).find(m => m.tool_call_id === 'call-1').content, content1)
})

test('откат не восстанавливает устаревшую проекцию и не затирает более новую', () => {
  const chatId = seedChat()
  const { steps } = saveAssistant(chatId, 'm-assist')
  const live = db.getMessages(chatId)
  let trim
  db.getDB().transaction(() => {
    trim = persistTailToolTrimWithSnapshot(
      [{ role: 'tool', content: 'COLLAPSED-1', tool_call_id: 'call-1', messageId: 'm-assist', janitorCollapsed: true }],
      live,
    )
    saveRaw({ id: 'divider-x', chatId, role: 'system', content: 'light', createdAt: 3000, isPinned: 0, slashCommand: { name: 'compact', args: 'light' } })
    db.recordCompactHistory({
      id: 'light:x', chatId, dividerMessageId: 'divider-x', createdAt: 3000, trigger: 'manual',
      prevSummary: '', newSummary: '', tokensBefore: 1, tokensAfter: 1,
      trimmedToolSteps: JSON.stringify(trim.snapshots),
    })
  })()

  // Оригинал изменился после сжатия: откат не должен вернуть применённую
  // старую проекцию (она уже невалидна) и не должен трогать новый оригинал.
  const changed = JSON.parse(JSON.stringify(steps))
  changed[1].content = 'EDITED-ORIGINAL'
  db.updateMessageToolSteps('m-assist', changed, db.getMessageById('m-assist').iterations)
  const r = restoreCompact(chatId, 'divider-x')
  assert.equal(r.error, undefined, r.error)
  assert.equal(aiTool(chatId, 'call-1').content, 'EDITED-ORIGINAL')
  assert.equal(db.getMessageById('m-assist').toolSteps[1].content, 'EDITED-ORIGINAL')
})

test('старый снимок отката: безопасное восстановление и пропуск мусора/чужого чата', () => {
  const chatId = seedChat()
  const { steps, iterations, content1 } = saveAssistant(chatId, 'm-assist')
  // Имитируем старую БД: оригиналы уже переписаны старым сжатием.
  const trimmed = JSON.parse(JSON.stringify(steps))
  trimmed[1].content = 'old stub'
  const trimmedIters = JSON.parse(JSON.stringify(iterations))
  trimmedIters[0].steps[1].content = 'old stub'
  db.updateMessageToolSteps('m-assist', trimmed, trimmedIters)

  const legacySnap = [{ id: 'm-assist', toolSteps: steps, iterations }]
  saveRaw({ id: 'divider-old', chatId, role: 'system', content: 'old', createdAt: 5000, isPinned: 0, slashCommand: { name: 'compact', args: '' } })
  db.recordCompactHistory({
    id: 'old:1', chatId, dividerMessageId: 'divider-old', createdAt: 5000, trigger: 'manual',
    prevSummary: '', newSummary: '', tokensBefore: 1, tokensAfter: 1,
    trimmedToolSteps: JSON.stringify(legacySnap),
  })
  const r = restoreCompact(chatId, 'divider-old')
  assert.equal(r.error, undefined, r.error)
  assert.equal(r.restored.toolStepsRestored, 1)
  assert.equal(db.getMessageById('m-assist').toolSteps[1].content, content1)
  assert.equal(db.getMessageById('m-assist').iterations[0].steps[1].content, content1)

  // Битый/пустой снимок не должен обнулять tool_steps (раньше ?? [] затирал).
  const chat2 = seedChat()
  saveAssistant(chat2, 'm2')
  db.saveMessage({ id: 'divider-bad', chatId: chat2, role: 'system', content: 'bad', createdAt: 6000, isPinned: 0, slashCommand: { name: 'compact', args: '' } })
  db.recordCompactHistory({
    id: 'bad:1', chatId: chat2, dividerMessageId: 'divider-bad', createdAt: 6000, trigger: 'manual',
    prevSummary: '', newSummary: '', tokensBefore: 1, tokensAfter: 1,
    trimmedToolSteps: JSON.stringify([{ id: 'm2' }]),
  })
  const r2 = restoreCompact(chat2, 'divider-bad')
  assert.equal(r2.error, undefined, r2.error)
  assert.equal(r2.restored.toolStepsRestored, 0)
  assert.equal(db.getMessageById('m2').toolSteps.length, 4)

  // Снимок чужого чата не имеет права переписывать сообщение этого чата.
  const chatA = seedChat()
  const { steps: stepsA } = saveAssistant(chatA, 'shared-like-id')
  const trimmedA = JSON.parse(JSON.stringify(stepsA))
  trimmedA[1].content = 'stub-A'
  db.updateMessageToolSteps('shared-like-id', trimmedA, db.getMessageById('shared-like-id').iterations)
  db.saveMessage({ id: 'divider-foreign', chatId: chatA, role: 'system', content: 'x', createdAt: 7000, isPinned: 0, slashCommand: { name: 'compact', args: '' } })
  const foreignSnap = [{ id: 'shared-like-id', toolSteps: stepsA, iterations: [{ textBefore: 'x', steps: [] }] }]
  db.recordCompactHistory({
    id: 'foreign:1', chatId: chatA, dividerMessageId: 'divider-foreign', createdAt: 7000, trigger: 'manual',
    prevSummary: '', newSummary: '', tokensBefore: 1, tokensAfter: 1,
    trimmedToolSteps: JSON.stringify(foreignSnap),
  })
  // Подсовываем снимок из другого чата с тем же id (имитация повреждённой истории).
  db.getDB().prepare('UPDATE chat_compact_history SET chat_id = ?, trimmed_tool_steps = ? WHERE id = ?')
    .run(chatA, JSON.stringify(foreignSnap), 'foreign:1')
  const r3 = restoreCompact(chatA, 'divider-foreign')
  assert.equal(r3.error, undefined, r3.error)
  // same id and chat is legitimately this chat's message; snapshot structure iterations mismatch → steps may restore,
  // but foreign chatId cannot happen for the snapshot's message because message belongs to chatA.
  assert.equal(db.getMessageById('shared-like-id').chatId, chatA)

  // Настоящий чужой id: сообщение принадлежит chatB, а снимок числится в chatA.
  const chatB = seedChat()
  saveAssistant(chatB, 'm-b')
  const trimmedB = JSON.parse(JSON.stringify(db.getMessageById('m-b').toolSteps))
  trimmedB[1].content = 'stub-B'
  db.updateMessageToolSteps('m-b', trimmedB, db.getMessageById('m-b').iterations)
  // chatA удалён seedChat'ом — возвращаем строку чата, чтобы divider/запись
  // истории могли существовать и откат искал сообщение m-b в чужом чате.
  db.getDB().prepare('INSERT INTO chats (id, created_at, updated_at) VALUES (?, ?, ?)').run(chatA, 1, 1)
  db.saveMessage({ id: 'divider-b', chatId: chatA, role: 'system', content: 'x', createdAt: 8000, isPinned: 0, slashCommand: { name: 'compact', args: '' } })
  db.recordCompactHistory({
    id: 'b:1', chatId: chatA, dividerMessageId: 'divider-b', createdAt: 8000, trigger: 'manual',
    prevSummary: '', newSummary: '', tokensBefore: 1, tokensAfter: 1,
    trimmedToolSteps: JSON.stringify([{ id: 'm-b', toolSteps: stepsA, iterations: [] }]),
  })
  const r4 = restoreCompact(chatA, 'divider-b')
  assert.equal(r4.error, undefined, r4.error)
  assert.equal(r4.restored.toolStepsRestored, 0)
  assert.equal(db.getMessageById('m-b').toolSteps[1].content, 'stub-B', 'чужое сообщение не тронуто')
})
