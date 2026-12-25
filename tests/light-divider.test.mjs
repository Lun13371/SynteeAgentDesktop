/**
 * Плашка лёгкой очистки инструментов в ленте.
 *
 * Лёгкая очистка показывает ту же плашку-разделитель, что и полная компакция
 * (иконка, статистика в токенах, кнопка «Вернуть контекст»), НО она не должна
 * двигать границу live-истории: иначе после очистки из контекста модели выпал
 * бы весь диалог. Отличается она по slashCommand.args === 'light'.
 *
 * Тест интеграционный: настоящая SQLite (файл во временном каталоге),
 * настоящие миграции и db-функции — без моков.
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

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'syntee-light-divider-'))
const { initDBFromPath } = require(path.join(root, 'src/core/db/handle.ts'))
const db = require(path.join(root, 'src/core/db/index.ts'))
const compaction = require(path.join(root, 'src/main/ipc/chatCompaction.ts'))
const { restoreCompact } = require(path.join(root, 'src/main/ipc/chatCompactRestore.ts'))
if (previousLoader) Module._extensions['.ts'] = previousLoader
else delete Module._extensions['.ts']

initDBFromPath(path.join(tmpDir, 'syntee.db'), { runMigrations: true })

const {
  chatFeedTailAt, createCompactDivider, createLightCleanupDivider, getLiveMessages,
  isCompactBoundaryDivider, isCompactDividerMessage, isLightCleanupDivider,
} = compaction

const CHAT = 'chat-light-divider'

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

test('плашка лёгкой очистки: тот же вид разделителя, но не граница истории', () => {
  seedChat()
  saveRaw({ id: 'u1', role: 'user', content: 'первое', createdAt: 1000 })
  saveRaw({ id: 'a1', role: 'assistant', content: 'ответ', createdAt: 1001 })

  const plaque = createLightCleanupDivider(CHAT, {
    collapsedCount: 3, tokensBefore: 220_000, tokensAfter: 180_000, createdAt: 1002,
  })
  db.saveMessage(plaque)

  // Тот же семейный маркер → renderer рисует такую же плашку, как у сжатия.
  assert.equal(plaque.role, 'system')
  assert.equal(plaque.slashCommand.name, 'compact')
  assert.equal(plaque.slashCommand.args, 'light')
  assert.equal(plaque.compactStats.tokensSaved, 40_000)
  assert.equal(plaque.compactStats.removedCount, 3)
  assert.match(plaque.content, /Результаты инструментов очищены/)
  assert.match(plaque.content, /220k→180k/)
  // Резюме у лёгкой очистки нет → в UI не будет кнопки «Развернуть».
  assert.equal(plaque.compactSummary, undefined)

  // Классификация: плашка семейства compact, но НЕ граница.
  assert.equal(isCompactDividerMessage(plaque), true)
  assert.equal(isLightCleanupDivider(plaque), true)
  assert.equal(isCompactBoundaryDivider(plaque), false)

  // Диалог целиком остаётся в контексте: граница не сдвинулась.
  const live = db.getMessagesAfterLatestCompact(CHAT)
  assert.deepEqual(live.map(m => m.id), ['u1', 'a1'], 'плашка не должна отрезать историю')
  // Сама плашка в контекст модели не попадает (это UI-маркер).
  assert.equal(live.some(m => m.id === plaque.id), false)
  // Эфемерная (side/incognito) история — так же.
  assert.deepEqual(getLiveMessages([...live, plaque]).map(m => m.id), ['u1', 'a1'])
})

test('полная компакция после очистки всё ещё задаёт границу', () => {
  seedChat()
  saveRaw({ id: 'u1', role: 'user', content: 'старое', createdAt: 1000 })
  const plaque = createLightCleanupDivider(CHAT, {
    collapsedCount: 1, tokensBefore: 200_000, tokensAfter: 190_000, createdAt: 1001,
  })
  db.saveMessage(plaque)
  saveRaw({ id: 'u2', role: 'user', content: 'новое', createdAt: 1002 })

  // Полный divider уходит на границу middle|tail (createdAt первого tail − 1).
  const divider = createCompactDivider(CHAT, {
    removedCount: 1, tokensBefore: 200_000, tokensAfter: 40_000,
    summaryContent: 'резюме', createdAt: 1001,
  })
  db.saveMessage(divider)
  assert.equal(isCompactBoundaryDivider(divider), true)

  const live = db.getMessagesAfterLatestCompact(CHAT)
  assert.deepEqual(live.map(m => m.id), ['u2'], 'границу задал полный divider')
})

test('«Вернуть контекст» с плашки очистки убирает плашку и возвращает tool_steps', () => {
  seedChat()
  saveRaw({
    id: 'm1', role: 'assistant', content: '',
    createdAt: 1000,
    toolSteps: [
      { id: 's1', type: 'tool_call', toolName: 'read_file', toolArgs: {}, content: '', timestamp: 0, callId: 'call1' },
      { id: 's2', type: 'tool_result', content: 'сжатый результат', timestamp: 0, callId: 'call1' },
    ],
  })
  const plaque = createLightCleanupDivider(CHAT, {
    collapsedCount: 1, tokensBefore: 90_000, tokensAfter: 80_000, createdAt: 1001,
  })
  db.saveMessage(plaque)
  db.recordCompactHistory({
    id: 'light:1',
    chatId: CHAT,
    dividerMessageId: plaque.id,
    createdAt: plaque.createdAt,
    trigger: 'auto',
    prevSummary: '',
    newSummary: '',
    tokensBefore: 90_000,
    tokensAfter: 80_000,
    trimmedToolSteps: JSON.stringify([{
      id: 'm1',
      toolSteps: [
        { id: 's1', type: 'tool_call', toolName: 'read_file', toolArgs: {}, content: '', timestamp: 0, callId: 'call1' },
        { id: 's2', type: 'tool_result', content: 'полный результат', timestamp: 0, callId: 'call1' },
      ],
      iterations: null,
    }]),
  })

  assert.equal(db.canRestoreCompact(CHAT, plaque.id), true)

  const result = restoreCompact(CHAT, plaque.id)
  assert.equal(result.error, undefined, result.error)
  assert.equal(result.restored.toolStepsRestored, 1)
  assert.equal(db.getMessageById(plaque.id), undefined, 'плашка удалена')
  assert.equal(db.getMessageById('m1').toolSteps[1].content, 'полный результат')
})

test('откатить можно только самое свежее сжатие (старая плашка не рушит новое состояние)', () => {
  seedChat()
  saveRaw({ id: 'u1', role: 'user', content: 'x', createdAt: 1000 })
  const plaque = createLightCleanupDivider(CHAT, {
    collapsedCount: 1, tokensBefore: 100_000, tokensAfter: 90_000, createdAt: 1001,
  })
  db.saveMessage(plaque)
  db.recordCompactHistory({
    id: 'light:old', chatId: CHAT, dividerMessageId: plaque.id, createdAt: 1001,
    trigger: 'auto', prevSummary: '', newSummary: '', tokensBefore: 100_000,
    tokensAfter: 90_000, trimmedToolSteps: null,
  })
  const divider = createCompactDivider(CHAT, {
    removedCount: 1, tokensBefore: 100_000, tokensAfter: 30_000,
    summaryContent: 'новое резюме', createdAt: 1002,
  })
  db.saveMessage(divider)
  db.recordCompactHistory({
    id: 'full:new', chatId: CHAT, dividerMessageId: divider.id, createdAt: 1002,
    trigger: 'auto', prevSummary: '', newSummary: 'новое резюме',
    tokensBefore: 100_000, tokensAfter: 30_000, trimmedToolSteps: null,
  })

  // Старая плашка больше не предлагает откат: поверх неё уже есть сжатие.
  assert.equal(db.canRestoreCompact(CHAT, plaque.id), false)
  // А свежий divider — предлагает.
  assert.equal(db.canRestoreCompact(CHAT, divider.id), true)
  assert.equal(restoreCompact(CHAT, plaque.id).error !== undefined, true)
})

test('авто-плашка помечена light-auto: прячется настройкой и тоже не граница', () => {
  const auto = createLightCleanupDivider(CHAT, {
    collapsedCount: 2, tokensBefore: 300_000, tokensAfter: 260_000, trigger: 'auto', createdAt: 500,
  })
  assert.equal(auto.slashCommand.args, 'light-auto')
  assert.equal(isLightCleanupDivider(auto), true)
  assert.equal(isCompactBoundaryDivider(auto), false)

  const manual = createLightCleanupDivider(CHAT, {
    collapsedCount: 1, tokensBefore: 1000, tokensAfter: 900, trigger: 'manual', createdAt: 501,
  })
  assert.equal(manual.slashCommand.args, 'light')

  // SQL границы игнорирует оба варианта плашки.
  const dbSrc = fs.readFileSync(path.join(root, 'src/core/db/messages.ts'), 'utf8')
  assert.match(dbSrc, /NOT LIKE 'light%'/)
  // Renderer: плашка рисуется разделителем; авто-вариант уважает showCompactResult.
  const divider = fs.readFileSync(path.join(root, 'src/renderer/src/components/ui/MessageBubble/SystemDivider.tsx'), 'utf8')
  assert.match(divider, /compactArgs\.startsWith\('light'\)/)
  assert.match(divider, /compactArgs === 'light-auto'/)
})

test('плашка сжатия стоит В КОНЦЕ ленты, а граница контекста — отдельно', () => {
  seedChat()
  saveRaw({ id: 'u1', role: 'user', content: 'старое', createdAt: 1000 })
  saveRaw({ id: 'a1', role: 'assistant', content: 'старый ответ', createdAt: 1001 })
  saveRaw({ id: 'u2', role: 'user', content: 'живое', createdAt: 1002 })
  saveRaw({ id: 'a2', role: 'assistant', content: 'живой ответ', createdAt: 1003 })

  // Граница middle|tail = первый tail-Message минус 1; сама плашка — в конец.
  const divider = createCompactDivider(CHAT, {
    removedCount: 2, tokensBefore: 300_000, tokensAfter: 40_000,
    summaryContent: 'резюме',
    boundaryAt: 1001,
    createdAt: chatFeedTailAt(CHAT),
  })
  assert.equal(divider.compactBoundaryAt, 1001)
  assert.ok(divider.createdAt > 1003, 'плашка обязана быть последней в ленте')
  db.saveMessage(divider)

  // Лента: плашка — последним сообщением (там, где смотрит пользователь).
  const feed = db.getMessages(CHAT)
  assert.equal(feed[feed.length - 1].id, divider.id)

  // AI-контекст: граница отсекла старое, tail+новое на месте.
  assert.deepEqual(db.getMessagesAfterLatestCompact(CHAT).map(m => m.id), ['u2', 'a2'])
  // Эфемерная история считает границу так же.
  assert.deepEqual(getLiveMessages(feed).map(m => m.id), ['u2', 'a2'])
})

test('старый разделитель без compactBoundaryAt границей считает свой createdAt', () => {
  seedChat()
  saveRaw({ id: 'u1', role: 'user', content: 'старое', createdAt: 1000 })
  saveRaw({ id: 'u2', role: 'user', content: 'живое', createdAt: 1002 })

  // Как в базе до миграции: границы нет, divider стоит на стыке.
  const legacy = createCompactDivider(CHAT, {
    removedCount: 1, tokensBefore: 100_000, tokensAfter: 10_000,
    summaryContent: 'резюме', createdAt: 1001,
  })
  assert.equal(legacy.compactBoundaryAt, undefined)
  db.saveMessage(legacy)

  assert.deepEqual(db.getMessagesAfterLatestCompact(CHAT).map(m => m.id), ['u2'])
  assert.deepEqual(getLiveMessages(db.getMessages(CHAT)).map(m => m.id), ['u2'])
})

test('chatFeedTailAt строго новее последнего сообщения (две плашки подряд)', () => {
  seedChat()
  saveRaw({ id: 'u1', role: 'user', content: 'x', createdAt: Date.now() })
  const first = chatFeedTailAt(CHAT)
  saveRaw({ id: 'p1', role: 'system', content: 'плашка', createdAt: first, slashCommand: { name: 'compact', args: 'light' } })
  const second = chatFeedTailAt(CHAT)
  assert.ok(second > first, 'следующая плашка не должна делить createdAt с предыдущей')
})
