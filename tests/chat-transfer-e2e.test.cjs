/* global require, Buffer */
/* eslint-disable @typescript-eslint/no-require-imports -- load main-process TS with a stubbed electron */
const { test, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')
const ts = require('typescript')
const AdmZip = require('adm-zip')

// ── Electron stub: реальные окна/диалоги подменяются, IPC-каналы ловятся ────
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'syntee-transfer-e2e-'))
const state = {
  saveImpl: () => ({ canceled: true }),
  openImpl: () => ({ canceled: true }),
}
const handlers = new Map()
const electronStub = {
  app: { getPath: () => userData, isPackaged: false, getVersion: () => '0.0.0-test' },
  ipcMain: { handle: (channel, fn) => { handlers.set(channel, fn) } },
  dialog: {
    showSaveDialog: async (...args) => state.saveImpl(args.length > 1 ? args[1] : args[0]),
    showOpenDialog: async (...args) => state.openImpl(args.length > 1 ? args[1] : args[0]),
  },
  BrowserWindow: class {},
}

const tsLoader = (module_, filename) => {
  const result = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  })
  module_._compile(result.outputText, filename)
}
const originalLoad = Module._load
const originalTsLoader = Module._extensions['.ts']
Module._extensions['.ts'] = tsLoader
Module._load = function (request, ...rest) {
  if (request === 'electron') return electronStub
  return originalLoad.call(this, request, ...rest)
}
let handle, db, registerChatTransferIPC
try {
  handle = require('../src/core/db/handle.ts')
  db = require('../src/core/db/index.ts')
  registerChatTransferIPC = require('../src/main/ipc/chatTransfer.ipc.ts').registerChatTransferIPC
  Module._load = originalLoad
} finally {
  Module._load = originalLoad
  if (originalTsLoader) Module._extensions['.ts'] = originalTsLoader
  else delete Module._extensions['.ts']
}
registerChatTransferIPC({ getWindow: () => null })
const invoke = (channel, ...args) => handlers.get(channel)({}, ...args)

handle.initDBFromPath(path.join(userData, 'syntee.db'), { runMigrations: true })

after(() => {
  try { handle.getDB().close() } catch { /* уже закрыта тестом очистки */ }
  try {
    fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5 })
  } catch { /* tmp-каталог уберёт ОС */ }
})

// ── Исходный чат с вложениями (одно — app-stored, одно — вне app-storage) ───
const attachmentDir = path.join(userData, 'draft-attachments', 'source-chat')
fs.mkdirSync(attachmentDir, { recursive: true })
const insideFile = path.join(attachmentDir, 'shot.png')
const outsideFile = path.join(userData, 'outside-secret.txt')
fs.writeFileSync(insideFile, 'png-bytes')
fs.writeFileSync(outsideFile, 'secret-of-other-machine')

const project = db.createProject(path.join(userData, 'project-dir'))
const sourceChat = db.createChat(false, 'code', project.id)
db.renameChat(sourceChat.id, 'Экспортный чат')
db.saveMessage({
  id: 'm1', chatId: sourceChat.id, role: 'user', content: 'привет', createdAt: Date.now() - 2_000,
  isPinned: 1,
  attachments: [
    { id: 'a1', kind: 'image', name: 'shot.png', path: insideFile, mime: 'image/png', size: 9, source: 'dialog', attachedAt: Date.now() - 2_000 },
    { id: 'a2', kind: 'file', name: 'outside-secret.txt', path: outsideFile, mime: 'text/plain', size: 23, source: 'dialog', attachedAt: Date.now() - 2_000 },
  ],
})
db.saveMessage({
  id: 'm2', chatId: sourceChat.id, role: 'assistant', content: 'ответ', createdAt: Date.now() - 1_000,
  replyTo: [{ id: 'm1', role: 'user', content: 'привет', attachmentsCount: 2 }],
})
db.setWorkingMemory(sourceChat.id, 'рабочая память')
db.setChatSummary(sourceChat.id, 'резюме чата')

const archivePath = path.join(userData, 'exported.syntee-chat')

test('export writes a valid archive with history, pin, reply and only app-stored files', async () => {
  state.saveImpl = () => ({ canceled: false, filePath: archivePath })
  const created = await invoke('chat:exportPortable', sourceChat.id, true)
  assert.equal(created, true)
  assert.equal(fs.existsSync(archivePath), true)

  const zip = new AdmZip(archivePath)
  const manifest = JSON.parse(zip.getEntry('chat.json').getData().toString('utf8'))
  assert.equal(manifest.format, 'syntee-chat')
  assert.equal(manifest.chat.title, 'Экспортный чат')
  assert.equal(manifest.chat.projectName, path.basename(project.workdir))
  assert.equal(manifest.chat.workingMemory, 'рабочая память')
  assert.equal(manifest.chat.summary, 'резюме чата')
  assert.equal(manifest.messages.length, 2)
  assert.equal(manifest.messages[0].isPinned, true)
  assert.equal(manifest.messages[1].replyToIndex, 0)

  const attachments = manifest.messages[0].attachments
  assert.equal(attachments.length, 2)
  const included = attachments.filter(a => a.entry)
  assert.equal(included.length, 1, 'only the file inside userData/draft-attachments is exported')
  assert.match(included[0].entry, /^attachments\/0-shot\.png$/)
  // Файл вне app-storage не попадает в архив ни как запись, ни как путь.
  const entryNames = zip.getEntries().map(entry => entry.entryName)
  assert.equal(entryNames.some(name => name.includes('outside')), false)
  assert.equal(zip.getEntry(included[0].entry).getData().toString('utf8'), 'png-bytes')
  // Имя файла остаётся (чип «файл не приедет»), но никаких путей источника.
  assert.equal(JSON.stringify(manifest).includes(outsideFile.replace(/\\/g, '\\\\')), false)
  assert.equal(JSON.stringify(manifest).includes(insideFile.replace(/\\/g, '\\\\')), false)
  assert.equal(JSON.stringify(manifest).includes(userData.replace(/\\/g, '\\\\')), false, 'no absolute local paths in the manifest')
})

test('export is refused for incognito chats', async () => {
  const incognito = db.createChat(true, 'code')
  await assert.rejects(() => invoke('chat:exportPortable', incognito.id, false), /Инкогнито/)
})

test('pick builds a preview without touching the database', async () => {
  state.openImpl = () => ({ canceled: false, filePaths: [archivePath] })
  const chatsBefore = db.getAllChats().length
  const preview = await invoke('chat:import:pick')
  assert.equal(preview.title, 'Экспортный чат')
  assert.equal(preview.messageCount, 2)
  assert.equal(preview.missingAttachmentCount, 1, 'the file outside app-storage is reported as missing')
  assert.equal(typeof preview.token, 'string')
  assert.equal(db.getAllChats().length, chatsBefore)
  await invoke('chat:import:discard', preview.token)
  await assert.rejects(() => invoke('chat:import:run', preview.token, { kind: 'none' }), /устарел/)
})

test('import recreates the chat atomically and materialises attachments into app-storage', async () => {
  state.openImpl = () => ({ canceled: false, filePaths: [archivePath] })
  const preview = await invoke('chat:import:pick')
  const result = await invoke('chat:import:run', preview.token, { kind: 'none' })
  assert.equal(typeof result.chatId, 'string')

  const messages = db.getMessages(result.chatId)
  assert.equal(messages.length, 2)
  assert.equal(messages[0].content, 'привет')
  assert.equal(messages[0].isPinned, 1)
  assert.equal(messages[1].replyTo[0].id, messages[0].id, 'reply is remapped to the new message id')
  assert.equal(db.getWorkingMemory(result.chatId), 'рабочая память')
  assert.equal(db.getChatSummary(result.chatId), 'резюме чата')

  const attachments = messages[0].attachments
  assert.equal(attachments.length, 2)
  const materialised = attachments.find(a => a.path)
  assert.ok(materialised.path.startsWith(path.join(userData, 'draft-attachments', result.chatId)), 'file is stored under the new chat id')
  assert.equal(fs.readFileSync(materialised.path, 'utf8'), 'png-bytes')
  assert.equal(attachments.find(a => !a.path).name, 'outside-secret.txt')
  assert.equal(fs.existsSync(outsideFile), true, 'import never reads/writes source-machine paths')
})

// ── Roundtrip: мультиреплай, generated/tool/steer raster-картинки, подпись тулов ──
const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const generatedBytes = Buffer.concat([PNG_HEADER, Buffer.from('generated-image-payload')])
const steerBytes = Buffer.concat([PNG_HEADER, Buffer.from('steer-image-payload')])
const generatedDir = path.join(userData, 'generated-images')
fs.mkdirSync(generatedDir, { recursive: true })
const generatedImage = path.join(generatedDir, 'img-1.png')
fs.writeFileSync(generatedImage, generatedBytes)
const roundtripChat = db.createChat(false, 'code')
const roundtripAttachmentDir = path.join(userData, 'draft-attachments', roundtripChat.id)
fs.mkdirSync(roundtripAttachmentDir, { recursive: true })
const steerImage = path.join(roundtripAttachmentDir, 'steer.png')
fs.writeFileSync(steerImage, steerBytes)
// Картинка вне app-storage: байты не поедут, путь не должен просочиться.
const foreignImage = path.join(userData, 'foreign-generated.png')
fs.writeFileSync(foreignImage, generatedBytes)
const roundtripArchivePath = path.join(userData, 'roundtrip.syntee-chat')
const rtBase = Date.now() - 60_000
db.saveMessage({ id: 'rt1', chatId: roundtripChat.id, role: 'user', content: 'первый вопрос', createdAt: rtBase })
db.saveMessage({ id: 'rt2', chatId: roundtripChat.id, role: 'assistant', content: 'первый ответ', createdAt: rtBase + 1_000 })
db.saveMessage({
  id: 'rt3', chatId: roundtripChat.id, role: 'user', content: 'мультиреплай', createdAt: rtBase + 2_000,
  replyTo: [
    { id: 'rt1', role: 'user', content: 'первый вопрос', attachmentsCount: 3 },
    { id: 'rt2', role: 'assistant', content: 'первый ответ' },
    // Цель удалена (rewind) — в архиве её нет, цитата обязана остаться снимком.
    { id: 'rt-deleted', role: 'user', content: 'удалённое сообщение' },
  ],
})
db.saveMessage({
  id: 'rt4', chatId: roundtripChat.id, role: 'assistant', content: 'тулы', createdAt: rtBase + 3_000,
  iterations: [{
    textBefore: 'перед',
    steps: [
      {
        id: 's1', type: 'tool_result', toolName: 'generate_image', content: 'Image generated',
        timestamp: rtBase + 3_000, imageUrl: generatedImage, imagePaths: [generatedImage, foreignImage],
        serverName: 'images', visualAnalysis: { status: 'responded', findings: 'видно' },
      },
      {
        id: 's2', type: 'tool_call', toolName: 'execute_code', content: 'code', timestamp: rtBase + 3_100,
        codeMode: { code: 'await tools.read()', trace: [{ name: 'read_file', args: { path: foreignImage }, result: 'ok', status: 'success', diff: '@@ x' }] },
      },
      {
        id: 's3', type: 'steer', content: 'реплика', timestamp: rtBase + 3_200,
        attachments: [{ id: 'sa1', kind: 'image', name: 'steer.png', path: steerImage, mime: 'image/png', size: steerBytes.length }],
      },
      {
        id: 's4', type: 'tool_result', toolName: 'analyze_image', content: 'ждёт ответа',
        timestamp: rtBase + 3_300, visualAnalysis: { status: 'pending' },
      },
    ],
  }],
})

test('roundtrip keeps all quotes, app-stored raster images and tool metadata', async () => {
  state.saveImpl = () => ({ canceled: false, filePath: roundtripArchivePath })
  assert.equal(await invoke('chat:exportPortable', roundtripChat.id, true), true)

  const zip = new AdmZip(roundtripArchivePath)
  const manifest = JSON.parse(zip.getEntry('chat.json').getData().toString('utf8'))
  const serialized = JSON.stringify(manifest)
  assert.equal(serialized.includes(userData.replace(/\\/g, '\\\\')), false, 'no source-machine paths in the manifest')
  assert.equal(serialized.includes(foreignImage.replace(/\\/g, '\\\\')), false)

  const quotes = manifest.messages[2].replyQuotes
  assert.equal(quotes.length, 3, 'переносятся все цитаты, а не только первая')
  assert.equal(quotes[0].index, 0)
  assert.equal(quotes[0].attachmentsCount, 3)
  assert.equal(quotes[1].index, 1)
  assert.equal(quotes[1].content, 'первый ответ')
  assert.equal(quotes[2].index, undefined, 'удалённая цель не даёт индекса')
  assert.equal(quotes[2].content, 'удалённое сообщение')

  const steps = manifest.messages[3].iterations[0].steps
  assert.equal(steps[0].imageUrl, undefined)
  assert.equal(steps[0].imagePaths, undefined)
  const included = steps[0].images.filter(image => image.entry)
  assert.equal(included.length, 1, 'картинка из generated-images уехала байтами')
  assert.match(included[0].entry, /^attachments\/\d+-img-1\.png$/)
  assert.equal(zip.getEntry(included[0].entry).getData().equals(generatedBytes), true)
  assert.equal(steps[0].images.filter(image => !image.entry).length, 1, 'чужая картинка едет только именем')
  assert.equal(steps[0].serverName, 'images')
  assert.equal(steps[0].visualAnalysis.status, 'responded')
  assert.equal(steps[1].codeMode.code, 'await tools.read()')
  assert.equal(steps[1].codeMode.trace[0].args, undefined, 'args вложенных вызовов не уезжают')
  assert.equal(steps[2].steerAttachments.filter(image => image.entry).length, 1)
  assert.equal(steps[3].visualAnalysis, undefined, "'pending' не переносится")

  state.openImpl = () => ({ canceled: false, filePaths: [roundtripArchivePath] })
  const preview = await invoke('chat:import:pick')
  assert.equal(preview.missingAttachmentCount, 0)
  assert.equal(preview.missingImageCount, 1, 'картинка вне app-storage не приедет')

  const result = await invoke('chat:import:run', preview.token, { kind: 'none' })
  const messages = db.getMessages(result.chatId)
  assert.equal(messages.length, 4)
  const chatDir = path.join(userData, 'draft-attachments', result.chatId)

  const reply = messages[2].replyTo
  assert.equal(reply.length, 3, 'мультиреплай импортирован целиком')
  assert.equal(reply[0].id, messages[0].id)
  assert.equal(reply[0].attachmentsCount, 3)
  assert.equal(reply[1].id, messages[1].id)
  assert.equal(reply[1].content, 'первый ответ')
  assert.equal(reply[2].content, 'удалённое сообщение', 'цитата-снимок выжила без цели')
  assert.notEqual(reply[2].id, messages[0].id)
  assert.notEqual(reply[2].id, messages[1].id)

  const importedSteps = messages[3].iterations[0].steps
  assert.equal(importedSteps[0].imagePaths.length, 1)
  assert.ok(importedSteps[0].imagePaths[0].startsWith(chatDir), 'картинка материализована под новый chatId')
  assert.equal(fs.readFileSync(importedSteps[0].imagePaths[0]).equals(generatedBytes), true)
  assert.equal(importedSteps[0].imageUrl, importedSteps[0].imagePaths[0])
  assert.equal(importedSteps[0].serverName, 'images')
  assert.equal(importedSteps[0].visualAnalysis.status, 'responded')
  assert.equal(importedSteps[1].codeMode.trace[0].args, undefined)
  assert.ok(importedSteps[2].attachments[0].path.startsWith(chatDir))
  assert.equal(fs.readFileSync(importedSteps[2].attachments[0].path).equals(steerBytes), true)
  assert.equal(importedSteps[3].visualAnalysis, undefined)
})

test('newFolder target creates the folder and reuses/creates the project', async () => {
  state.openImpl = () => ({ canceled: false, filePaths: [archivePath] })
  const preview = await invoke('chat:import:pick')
  const target = path.join(userData, 'fresh-folder')
  state.saveImpl = () => ({ canceled: false, filePath: target })
  const result = await invoke('chat:import:run', preview.token, { kind: 'newFolder' })
  assert.equal(fs.existsSync(target), true)
  const project_ = db.getProjectById(result.projectId)
  assert.equal(project_.workdir, target)
  assert.equal(db.getAllChats().some(chat => chat.id === result.chatId), true)
})

test('cancelled dialogs return null/false and leave no state behind', async () => {
  state.saveImpl = () => ({ canceled: true })
  assert.equal(await invoke('chat:exportPortable', sourceChat.id, false), false)
  state.openImpl = () => ({ canceled: true })
  assert.equal(await invoke('chat:import:pick'), null)
})

test('failed DB transaction rolls back the created folder and project', async () => {
  const chatsBefore = db.getAllChats().length
  const projectsBefore = db.getAllProjects().length
  state.openImpl = () => ({ canceled: false, filePaths: [archivePath] })
  const preview = await invoke('chat:import:pick')
  const target = path.join(userData, 'doomed-folder')
  state.saveImpl = () => ({ canceled: false, filePath: target })
  // Ломаем запись чата: транзакция упадёт уже ПОСЛЕ создания папки и проекта.
  handle.getDB().exec("CREATE TRIGGER fail_import BEFORE INSERT ON chats BEGIN SELECT RAISE(ABORT, 'boom'); END")
  try {
    await assert.rejects(() => invoke('chat:import:run', preview.token, { kind: 'newFolder' }), /Импорт не удался/)
  } finally {
    handle.getDB().exec('DROP TRIGGER fail_import')
  }
  assert.equal(fs.existsSync(target), false, 'created folder is removed on failure')
  assert.equal(db.getAllChats().length, chatsBefore, 'no half-written chat remains')
  assert.equal(db.getAllProjects().length, projectsBefore, 'project created by the failed import is removed')
})

// ── Безопасность НЕДОВЕРЕННЫХ архивов ──────────────────────────────────────

function minimalManifest(messages) {
  const now = Date.now()
  return {
    format: 'syntee-chat',
    version: 1,
    exportedAt: now,
    chat: { title: 'Архивный чат', mode: 'code', createdAt: now - 10_000, updatedAt: now - 1_000 },
    messages,
  }
}

/** Собирает .syntee-chat как обычный zip (для проверки враждебных вариантов). */
function writeArchive(filePath, manifest, files) {
  const zip = new AdmZip()
  zip.addFile('chat.json', Buffer.from(JSON.stringify(manifest), 'utf8'))
  for (const [entry, data] of files) zip.addFile(entry, data)
  const buffer = zip.toBuffer()
  fs.writeFileSync(filePath, buffer)
  return buffer
}

/** Подмена ЗАЯВЛЕННОГО размера в central directory (header size врать умеет). */
function patchCentralDeclaredSize(zipBuffer, entryName, declaredSize) {
  const signature = Buffer.from([0x50, 0x4b, 0x01, 0x02])
  let pos = 0
  while ((pos = zipBuffer.indexOf(signature, pos)) >= 0) {
    const nameLength = zipBuffer.readUInt16LE(pos + 28)
    const extraLength = zipBuffer.readUInt16LE(pos + 30)
    const commentLength = zipBuffer.readUInt16LE(pos + 32)
    const name = zipBuffer.toString('utf8', pos + 46, pos + 46 + nameLength)
    if (name === entryName) {
      zipBuffer.writeUInt32LE(declaredSize >>> 0, pos + 24)
      return zipBuffer
    }
    pos += 46 + nameLength + extraLength + commentLength
  }
  throw new Error(`entry not found: ${entryName}`)
}

test('deflate bomb is rejected before it can be inflated (bounded decompression)', async () => {
  const bombPath = path.join(userData, 'bomb.syntee-chat')
  // 40 МБ нулей жмутся в десятки килобайт: заявленный размер врёт (32 байта).
  const buffer = writeArchive(bombPath, minimalManifest([{
    role: 'user', content: 'большой файл', createdAt: Date.now() - 5_000,
    attachments: [{ kind: 'file', name: 'bomb.bin', entry: 'attachments/0-bomb.bin' }],
  }]), [['attachments/0-bomb.bin', Buffer.alloc(40 * 1024 * 1024)]])
  patchCentralDeclaredSize(buffer, 'attachments/0-bomb.bin', 32)
  fs.writeFileSync(bombPath, buffer)

  const chatsBefore = db.getAllChats().length
  state.openImpl = () => ({ canceled: false, filePaths: [bombPath] })
  await assert.rejects(() => invoke('chat:import:pick'), /превышает допустимый размер/)
  assert.equal(db.getAllChats().length, chatsBefore, 'бомба не создаёт ни чата, ни файлов')
})

test('declared sizes are summed before any decompression', async () => {
  const heavyPath = path.join(userData, 'declared-heavy.syntee-chat')
  const manifest = minimalManifest([{
    role: 'user', content: 'много', createdAt: Date.now() - 5_000,
    attachments: [
      { kind: 'file', name: 'a.bin', entry: 'attachments/0-a.bin' },
      { kind: 'file', name: 'b.bin', entry: 'attachments/1-b.bin' },
      { kind: 'file', name: 'c.bin', entry: 'attachments/2-c.bin' },
      { kind: 'file', name: 'd.bin', entry: 'attachments/3-d.bin' },
    ],
  }])
  const buffer = writeArchive(heavyPath, manifest, [
    ['attachments/0-a.bin', Buffer.alloc(1024, 1)],
    ['attachments/1-b.bin', Buffer.alloc(1024, 2)],
    ['attachments/2-c.bin', Buffer.alloc(1024, 3)],
    ['attachments/3-d.bin', Buffer.alloc(1024, 4)],
  ])
  // Каждая запись «заявляет» 15 МБ: 4 × 15 МБ > суммарный лимит (48 МБ → нельзя).
  for (const name of ['attachments/0-a.bin', 'attachments/1-b.bin', 'attachments/2-c.bin', 'attachments/3-d.bin']) {
    patchCentralDeclaredSize(buffer, name, 15 * 1024 * 1024)
  }
  fs.writeFileSync(heavyPath, buffer)

  state.openImpl = () => ({ canceled: false, filePaths: [heavyPath] })
  await assert.rejects(() => invoke('chat:import:pick'), /превышает лимит/)
})

test('a shared archive entry is materialised exactly once', async () => {
  const sharedBytes = Buffer.concat([PNG_HEADER, Buffer.from('shared-image-payload')])
  const dedupePath = path.join(userData, 'dedupe.syntee-chat')
  const messages = []
  for (let index = 0; index < 12; index++) {
    messages.push({
      role: 'user',
      content: `сообщение ${index}`,
      createdAt: Date.now() - 20_000 + index,
      images: [{ name: 'shared.png', mime: 'image/png', size: sharedBytes.length, entry: 'attachments/0-shared.png' }],
    })
  }
  writeArchive(dedupePath, minimalManifest(messages), [['attachments/0-shared.png', sharedBytes]])

  state.openImpl = () => ({ canceled: false, filePaths: [dedupePath] })
  const preview = await invoke('chat:import:pick')
  assert.equal(preview.missingImageCount, 0)
  const result = await invoke('chat:import:run', preview.token, { kind: 'none' })

  const chatDir = path.join(userData, 'draft-attachments', result.chatId)
  const written = fs.readdirSync(chatDir)
  assert.equal(written.length, 1, '12 ссылок на одну запись → один файл на диске')

  const imported = db.getMessages(result.chatId)
  const paths = imported.map(message => message.attachments[0].path)
  assert.equal(new Set(paths).size, 1, 'все ссылки указывают на один материализованный файл')
  assert.equal(fs.readFileSync(paths[0]).equals(sharedBytes), true)
})

test('non-raster image bytes are reported as missing by the preview and never materialised', async () => {
  const svgPath = path.join(userData, 'nonraster.syntee-chat')
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
  writeArchive(svgPath, minimalManifest([{
    role: 'user', content: 'иконка', createdAt: Date.now() - 5_000,
    images: [{ name: 'icon.svg', mime: 'image/svg+xml', size: svg.length, entry: 'attachments/0-icon.svg' }],
  }]), [['attachments/0-icon.svg', svg]])

  state.openImpl = () => ({ canceled: false, filePaths: [svgPath] })
  const preview = await invoke('chat:import:pick')
  // Превью честно считает картинку отсутствующей: на импорте она не материализуется.
  assert.equal(preview.missingImageCount, 1)

  const result = await invoke('chat:import:run', preview.token, { kind: 'none' })
  const chatDir = path.join(userData, 'draft-attachments', result.chatId)
  assert.equal(fs.existsSync(chatDir), false, 'не-raster байты не попадают в app-storage')
  const imported = db.getMessages(result.chatId)
  assert.equal((imported[0].attachments ?? []).length, 0, 'путь к svg не сохраняется')
})

test('newFolder never writes into a non-empty folder and keeps user files intact', async () => {
  const target = path.join(userData, 'occupied-folder')
  fs.mkdirSync(target, { recursive: true })
  const userFile = path.join(target, 'user-file.txt')
  fs.writeFileSync(userFile, 'keep me')

  state.openImpl = () => ({ canceled: false, filePaths: [archivePath] })
  const preview = await invoke('chat:import:pick')
  state.saveImpl = () => ({ canceled: false, filePath: target })
  await assert.rejects(() => invoke('chat:import:run', preview.token, { kind: 'newFolder' }), /не пуста/)
  assert.equal(fs.readFileSync(userFile, 'utf8'), 'keep me', 'чужая папка не тронута')
  assert.equal(fs.readdirSync(target).length, 1)
})