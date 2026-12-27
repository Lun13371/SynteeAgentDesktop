// ── Portable chat transfer: main-process IPC ────────────────────────────────
//
// IPC (см. src/shared/chatTransfer.ts — контракт, preload — проброс):
//   chat:exportPortable        → native save dialog + ZIP .syntee-chat
//   chat:import:pick           → native open dialog → staged-превью (без мутаций)
//   chat:import:run            → native pick(s) или существующий проект → атомарный импорт
//   chat:import:discard        → выбросить staged-импорт по токену
//
// Безопасность:
//   • Пути из архива НИКОГДА не используются для чтения/записи ФС. На экспорте
//     читаются только файлы внутри app-storage (userData/draft-attachments,
//     проверка через realpath), на импорте вложения пишутся в НОВУЮ папку
//     userData/draft-attachments/<newChatId>/ под сгенерированными именами.
//   • Размер/схема/версия проверяются ДО любых мутаций (лимиты — shared).
//   • ZIP-энтри: отклоняем абсолютные пути, '..' и всё вне chat.json/attachments/.
//   • Импорт атомарен: одна транзакция БД + откат созданных файлов, папки и
//     проекта при любой ошибке. Откат папки — только rmdir пустого каталога:
//     если в нём успело что-то появиться, чужие данные не удаляются.
//   • Распаковка НЕДОВЕРЕННОГО архива ограничена лимитом ВЫХОДА до выделения
//     памяти (src/core/archive/safeZip.ts: zlib с maxOutputLength). adm-zip
//     используется только на экспорте — его getData() не ограничивает inflation.
//   • Размер файла импорта проверяется по fstat ДО выделения буфера, а
//     фактическая прочитанная длина — после чтения (файл мог измениться).
//   • Одна запись архива материализуется ОДИН раз (кэш entry → путь) и с общим
//     капом выхода: манифест не может амплифицировать запись в тысячи файлов.
//   • Ошибки не глотаются: ipcMain.handle бросает → renderer показывает причину.

import { app, BrowserWindow, dialog, ipcMain } from 'electron'
import {
  closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync,
  realpathSync, rmdirSync, rmSync, statSync, writeFileSync,
} from 'fs'
import { isAbsolute, join, relative, resolve } from 'path'
import AdmZip from 'adm-zip'
import { v4 as uuid } from 'uuid'
import { listZipEntries, readZipEntryData, type SafeZipEntry } from '../../core/archive/safeZip'
import {
  CHAT_TRANSFER_ATTACHMENT_DIR, CHAT_TRANSFER_EXTENSION, CHAT_TRANSFER_LIMITS, CHAT_TRANSFER_MANIFEST,
  parsePortableArchive, portableArchiveFileName, portableProjectFolderName,
  type ChatImportPreview, type ChatImportResult, type ChatImportTarget,
  type PortableAttachmentMeta, type PortableChatArchive, type PortableImageRef, type PortableMessage,
  type PortableReplyQuote, type PortableToolStep,
} from '../../shared/chatTransfer'
import {
  insertImportedChat, readChatTransferSource,
  type ImportedChatAttachment, type ImportedChatMessage,
} from '../../core/db/chatTransfer'
import { createProject, deleteProject, getAllProjects, getProjectById } from '../../core/db'
import { log } from '../../core/logger'

interface TransferIPCWindow {
  getWindow: () => BrowserWindow | null
}

// ── Staged imports (превью без мутаций БД) ──────────────────────────────────

interface StagedImport {
  token: string
  filePath: string
  archive: PortableChatArchive
  /** Только реально нужные вложения (manifest → attachments/...). */
  entries: Map<string, Buffer>
  createdAt: number
}

const stagedImports = new Map<string, StagedImport>()

function pruneStagedImports(): void {
  const now = Date.now()
  for (const [token, staged] of stagedImports) {
    if (now - staged.createdAt > CHAT_TRANSFER_LIMITS.stagedTtlMs) stagedImports.delete(token)
  }
  // Держим не больше N архивов в памяти — вытесняем самые старые.
  while (stagedImports.size > CHAT_TRANSFER_LIMITS.stagedMax) {
    const oldest = stagedImports.keys().next().value
    if (typeof oldest !== 'string') break
    stagedImports.delete(oldest)
  }
}

// ── Path safety helpers ─────────────────────────────────────────────────────

/** Корень файлов, которые приложение хранит САМО (portable-часть вложений). */
function attachmentRoot(): string {
  return join(app.getPath('userData'), 'draft-attachments')
}

/** Корень сгенерированных картинок (image-тул): тоже app-storage. */
function generatedImagesRoot(): string {
  return join(app.getPath('userData'), 'generated-images')
}

/**
 * Все app-storage корни, из которых разрешено читать байты при экспорте.
 * Черный список путей машины-источника: только эти два каталога.
 */
function appStorageRoots(): string[] {
  const roots: string[] = []
  for (const dir of [attachmentRoot(), generatedImagesRoot()]) {
    try { roots.push(realpathSync(dir)) } catch { /* каталога ещё нет — пропускаем */ }
  }
  return roots
}

// ── Raster safety ──────────────────────────────────────────────────────────

interface RasterSignature { mime: string; test: (data: Buffer) => boolean }

/** Только настоящие raster-байты: никакого SVG/HTML/скриптов в истории. */
const RASTER_SIGNATURES: RasterSignature[] = [
  { mime: 'image/png', test: d => d.length > 8 && d[0] === 0x89 && d[1] === 0x50 && d[2] === 0x4e && d[3] === 0x47 },
  { mime: 'image/jpeg', test: d => d.length > 3 && d[0] === 0xff && d[1] === 0xd8 && d[2] === 0xff },
  { mime: 'image/gif', test: d => d.length > 6 && d.subarray(0, 4).toString('ascii') === 'GIF8' },
  {
    mime: 'image/webp',
    test: d => d.length > 12
      && d.subarray(0, 4).toString('ascii') === 'RIFF'
      && d.subarray(8, 12).toString('ascii') === 'WEBP',
  },
  { mime: 'image/bmp', test: d => d.length > 2 && d[0] === 0x42 && d[1] === 0x4d },
]

function rasterMime(data: Buffer): string | undefined {
  return RASTER_SIGNATURES.find(signature => signature.test(data))?.mime
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)
}

function samePath(a: string, b: string): boolean {
  const na = resolve(a)
  const nb = resolve(b)
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb
}

/** Имя файла внутри архива: только безопасный базовый набор символов. */
function archiveEntryFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? 'attachment'
  const cleaned = base.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._]+/, '').slice(0, 80)
  return cleaned.length > 0 ? cleaned : 'attachment'
}

/** Имя файла на диске при импорте: без разделителей/управляющих символов. */
function safeFsFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? 'attachment'
  // eslint-disable-next-line no-control-regex -- Windows: управляющие символы запрещены в имени
  const cleaned = base.replace(/[<>:"|?*\u0000-\u001f]+/g, '_').replace(/^[._ ]+/, '').slice(0, 80).trim()
  return cleaned.length > 0 ? cleaned : 'attachment'
}

/** ZIP-энтри → нормализованное относительное имя или null (недоверенный ввод). */
function normalizeZipEntryName(raw: string): string | null {
  const name = raw.replace(/\\/g, '/')
  if (name.length === 0 || name.endsWith('/')) return null
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) return null
  const segments = name.split('/')
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) return null
  return name
}

// ── Export ──────────────────────────────────────────────────────────────────

interface ExportFile {
  entry: string
  data: Buffer
}

interface AppStoredFile {
  /** realpath файла: ключ кэша «одна запись архива на один файл». */
  real: string
  data: Buffer
}

/**
 * Байты файла из app-storage. Путь приходит из БД (недоверенный), поэтому:
 * только абсолютный путь, только после realpath внутри разрешённого корня,
 * только обычный файл, и размер проверяется ДО и ПОСЛЕ чтения — файл могли
 * подменить/разрастить между stat и readFileSync.
 */
function readAppStoredFile(rawPath: unknown, realRoots: string[]): AppStoredFile | null {
  if (realRoots.length === 0) return null
  if (typeof rawPath !== 'string' || !rawPath || !isAbsolute(rawPath)) return null
  try {
    // realpath защищает от симлинков, ведущих за пределы app-storage.
    const real = realpathSync(rawPath)
    if (!realRoots.some(root => isInside(root, real))) return null
    const stat = statSync(real)
    if (!stat.isFile() || stat.size <= 0) return null
    if (stat.size > CHAT_TRANSFER_LIMITS.entryBytes) return null
    const data = readFileSync(real)
    // Фактический размер: файл мог вырасти после stat.
    if (data.length === 0 || data.length > CHAT_TRANSFER_LIMITS.entryBytes) return null
    return { real, data }
  } catch {
    return null
  }
}

function buildPortableArchive(
  chatId: string,
  includeAttachments: boolean,
): { archive: PortableChatArchive; files: ExportFile[] } {
  const source = readChatTransferSource(chatId)
  if (!source) throw new Error('Чат не найден')
  if (source.isIncognito) {
    throw new Error('Инкогнито-чаты нельзя экспортировать: их история не сохраняется на диск.')
  }

  const realRoots = appStorageRoots()

  /**
   * Кэш файлов по realpath: одна и та же картинка нередко висит и в
   * imageUrl, и в imagePaths нескольких шагов — байты кладём в архив один раз,
   * а все ссылки переиспользуют один entry (иначе размер архива = ref × байты).
   */
  const fileByReal = new Map<string, ExportFile>()
  let totalAttachmentBytes = 0
  const idToIndex = new Map<string, number>()
  source.messages.forEach((message, index) => idToIndex.set(message.id, index))

  /** Регистрирует байты один раз на realpath и держит общий лимит выхода. */
  const storeFile = (stored: AppStoredFile, nameForEntry: string): ExportFile | null => {
    const cached = fileByReal.get(stored.real)
    if (cached) return cached
    if (totalAttachmentBytes + stored.data.length > CHAT_TRANSFER_LIMITS.totalAttachmentBytes) return null
    const file: ExportFile = {
      entry: `${CHAT_TRANSFER_ATTACHMENT_DIR}${fileByReal.size}-${nameForEntry}`,
      data: stored.data,
    }
    fileByReal.set(stored.real, file)
    totalAttachmentBytes += stored.data.length
    return file
  }

  /** file://-URL → путь (image-тул хранит и так, и так). */
  const pathFromUrlLike = (raw: string): string => {
    if (!raw.startsWith('file://')) return raw
    const stripped = raw.slice('file://'.length)
    if (/^\/[A-Za-z]:\//.test(stripped)) return stripped.slice(1).replace(/\//g, '\\')
    return decodeURIComponent(stripped)
  }

  /**
   * Кладёт байты app-stored raster-изображения в архив и возвращает ref для
   * манифеста. Если байтов нет (файла нет / он не raster / не app-storage /
   * лимит) — возвращается ref БЕЗ entry: имя для показа останется, а
   * принимающая сторона посчитает его в missingImageCount.
   */
  const addImage = (rawPath: unknown): PortableImageRef | null => {
    if (typeof rawPath !== 'string' || rawPath.length === 0) return null
    const localPath = pathFromUrlLike(rawPath)
    const name = safeFsFileName(localPath)
    if (!includeAttachments) return { name }
    const stored = readAppStoredFile(localPath, realRoots)
    if (!stored) return { name }
    const mime = rasterMime(stored.data)
    if (!mime) return { name }
    const file = storeFile(stored, archiveEntryFileName(name))
    if (!file) return { name }
    return { name, mime, size: file.data.length, entry: file.entry }
  }

  const collectImages = (paths: unknown[]): PortableImageRef[] | undefined => {
    const refs: PortableImageRef[] = []
    // imageUrl обычно дублирует imagePaths[0] — дедуп по нормализованному пути.
    const seen = new Set<string>()
    for (const rawPath of paths) {
      if (refs.length >= CHAT_TRANSFER_LIMITS.imagesPerMessage) break
      if (typeof rawPath !== 'string' || rawPath.length === 0) continue
      const key = pathFromUrlLike(rawPath).replace(/\\/g, '/')
      const normalized = process.platform === 'win32' ? key.toLowerCase() : key
      if (seen.has(normalized)) continue
      seen.add(normalized)
      const ref = addImage(rawPath)
      if (ref) refs.push(ref)
    }
    return refs.length > 0 ? refs : undefined
  }

  const messages: PortableMessage[] = source.messages.map((message) => {
    const portable: PortableMessage = {
      role: message.role,
      content: message.content,
      createdAt: message.createdAt,
    }
    if (message.isPinned) portable.isPinned = true
    if (message.model) portable.model = message.model
    if (message.thinking) portable.thinking = message.thinking
    if (message.thinkingMs) portable.thinkingMs = message.thinkingMs
    if (message.slashCommand) portable.slashCommand = { name: message.slashCommand.name, args: message.slashCommand.args }
    if (message.iterations && message.iterations.length > 0) {
      portable.iterations = message.iterations.map(iteration => ({
        ...(iteration.label ? { label: iteration.label } : {}),
        textBefore: iteration.textBefore,
        ...(iteration.thinking ? { thinking: iteration.thinking } : {}),
        ...(iteration.thinkingMs ? { thinkingMs: iteration.thinkingMs } : {}),
        steps: (iteration.steps ?? []).map((step): PortableToolStep => {
          const exported: PortableToolStep = { type: step.type, content: step.content, timestamp: step.timestamp }
          if (step.toolName) exported.toolName = step.toolName
          if (step.toolArgs) exported.toolArgs = step.toolArgs
          if (typeof step.success === 'boolean') exported.success = step.success
          if (step.diff) exported.diff = step.diff
          if (step.callId) exported.callId = step.callId
          // Историческая подпись MCP-сервера: только текст, без оживления соединения.
          if (step.serverName) exported.serverName = step.serverName
          // Терминальный визуальный анализ переносим как историю, 'pending' — нет
          // (навсегда «в процессе» в чужой установке = активная UI-карточка).
          if (step.visualAnalysis && step.visualAnalysis.status !== 'pending') {
            exported.visualAnalysis = {
              status: step.visualAnalysis.status,
              ...(step.visualAnalysis.findings ? { findings: step.visualAnalysis.findings } : {}),
            }
          }
          if (step.codeMode) {
            exported.codeMode = {
              code: step.codeMode.code,
              ...(step.codeMode.trace && step.codeMode.trace.length > 0
                ? {
                    trace: step.codeMode.trace.map(entry => ({
                      name: entry.name,
                      status: entry.status,
                      result: entry.result,
                      ...(entry.diff ? { diff: entry.diff } : {}),
                    })),
                  }
                : {}),
            }
          }
          // imageUrl/imagePaths как ПУТИ не переносим: только байты из
          // app-storage (generated-images/draft-attachments) + новые пути при импорте.
          const stepImages = collectImages([
            ...(step.imageUrl ? [step.imageUrl] : []),
            ...(step.imagePaths ?? []),
          ])
          if (stepImages) exported.images = stepImages
          if (step.type === 'steer' && step.attachments && step.attachments.length > 0) {
            const steerImages = collectImages(step.attachments.map(attachment => attachment.path))
            if (steerImages) exported.steerAttachments = steerImages
          }
          return exported
        }),
      }))
    }
    if (message.planData) {
      portable.planData = {
        title: message.planData.title,
        content: message.planData.content,
        summary: message.planData.summary,
      }
    }
    if (message.todo && message.todo.length > 0) {
      portable.todo = message.todo.map(item => ({ text: item.text, status: item.status }))
    }
    if (message.compactSummary) portable.compactSummary = message.compactSummary
    if (message.compactStats) portable.compactStats = message.compactStats
    if (message.attachmentResult) {
      portable.attachmentResult = {
        files: message.attachmentResult.files.map(file => ({
          name: file.name, kind: file.kind, status: file.status,
          ...(file.size ? { size: file.size } : {}),
          ...(file.detail ? { detail: file.detail } : {}),
          ...(file.description ? { description: file.description } : {}),
        })),
        totalProcessed: message.attachmentResult.totalProcessed,
        totalErrors: message.attachmentResult.totalErrors,
        totalImages: message.attachmentResult.totalImages,
        ms: message.attachmentResult.ms,
        hasErrors: message.attachmentResult.hasErrors,
      }
    }
    if (message.hiddenFromContext) portable.hiddenFromContext = true
    // Все reply-цитаты (мультиреплай): текст уже персистится снимком в
    // messages.reply_to, поэтому цель могла быть удалена — тогда цитата едет
    // без индекса и остаётся историческим снимком.
    if (message.replyTo && message.replyTo.length > 0) {
      const quotes: PortableReplyQuote[] = message.replyTo.map((target): PortableReplyQuote => {
        const quote: PortableReplyQuote = {
          role: target.role === 'user' ? 'user' : 'assistant',
          content: target.content ?? '',
        }
        if (target.attachmentsCount && target.attachmentsCount > 0) quote.attachmentsCount = target.attachmentsCount
        const targetIndex = idToIndex.get(target.id)
        if (typeof targetIndex === 'number' && targetIndex >= 0) quote.index = targetIndex
        return quote
      })
      portable.replyQuotes = quotes
      const firstIndex = quotes.find(quote => typeof quote.index === 'number')?.index
      if (typeof firstIndex === 'number') portable.replyToIndex = firstIndex
    }

    if (message.attachments && message.attachments.length > 0) {
      const exportedAttachments: PortableAttachmentMeta[] = []
      for (const attachment of message.attachments) {
        if (attachment.kind !== 'file' && attachment.kind !== 'image' && attachment.kind !== 'audio' && attachment.kind !== 'video') {
          continue // skill/command/chat/project/mcp/plugin не переносим
        }
        const meta: PortableAttachmentMeta = {
          name: safeFsFileName(attachment.name),
          kind: attachment.kind,
        }
        if (attachment.mime) meta.mime = attachment.mime
        if (attachment.size && attachment.size > 0) meta.size = attachment.size
        const stored = includeAttachments ? readAppStoredFile(attachment.path, realRoots) : null
        if (stored) {
          const file = storeFile(stored, archiveEntryFileName(attachment.name))
          if (file) {
            meta.entry = file.entry
            meta.size = file.data.length
          }
        }
        exportedAttachments.push(meta)
      }
      if (exportedAttachments.length > 0) portable.attachments = exportedAttachments
    }
    return portable
  })

  // Финальная нормализация тем же валидатором, что и на импорте: архив
  // гарантированно проходит parsePortableArchive (без чужих путей/статов).
  const parsed = parsePortableArchive(
    {
      format: 'syntee-chat',
      version: 1,
      exportedAt: Date.now(),
      chat: {
        title: source.title,
        mode: source.mode,
        createdAt: source.createdAt,
        updatedAt: source.updatedAt,
        isPinned: source.isPinned,
        projectName: source.projectName,
        workingMemory: source.workingMemory,
        summary: source.summary,
      },
      messages,
    },
    new Set([...fileByReal.values()].map(file => file.entry)),
  )
  if (!parsed.ok) throw new Error(`Не удалось собрать архив: ${parsed.error}`)

  // parsePortableArchive вычищает вложения/картинки без entry — если он что-то
  // выкинул, соответствующий файл больше не нужен.
  const used = new Set<string>()
  const useRefs = (refs: Array<{ entry?: string }> | undefined): void => {
    for (const ref of refs ?? []) if (ref.entry) used.add(ref.entry)
  }
  for (const message of parsed.archive.messages) {
    useRefs(message.attachments)
    useRefs(message.images)
    for (const iteration of message.iterations ?? []) {
      for (const step of iteration.steps) {
        useRefs(step.images)
        useRefs(step.steerAttachments)
      }
    }
  }
  return {
    archive: parsed.archive,
    files: [...fileByReal.values()].filter(file => used.has(file.entry)),
  }
}

// ── Import: staged parsing ─────────────────────────────────────────────────

/**
 * Чтение файла импорта с жёсткой границей. Размер берётся из fstat уже
 * открытого дескриптора и проверяется ДО allocate: подменённый/разросшийся
 * файл не съест память. Фактическая длина чтения проверяется тоже — файл мог
 * измениться между fstat и read.
 */
function readFileBounded(filePath: string, maxBytes: number): Buffer {
  let fd: number | undefined
  try {
    fd = openSync(filePath, 'r')
    const stat = fstatSync(fd)
    if (!stat.isFile()) throw new Error('Выбранный путь не является файлом.')
    if (stat.size <= 0) throw new Error('Файл импорта пуст.')
    if (stat.size > maxBytes) {
      const mb = Math.round(maxBytes / 1024 / 1024)
      throw new Error(`Файл слишком большой (максимум ${mb} МБ).`)
    }
    const buffer = Buffer.allocUnsafe(stat.size)
    let read = 0
    while (read < buffer.length) {
      const chunk = readSync(fd, buffer, read, buffer.length - read, read)
      if (chunk <= 0) break
      read += chunk
    }
    if (read === 0) throw new Error('Файл импорта пуст.')
    if (read > maxBytes) throw new Error('Файл импорта изменился во время чтения.')
    // Файл уменьшился между fstat и чтением — работаем с фактическими байтами.
    return read === buffer.length ? buffer : buffer.subarray(0, read)
  } catch (error) {
    if (error instanceof Error && (error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error('Не удалось открыть файл импорта.')
    }
    throw error
  } finally {
    if (typeof fd === 'number') {
      try { closeSync(fd) } catch { /* дескриптор уже закрыт */ }
    }
  }
}

function loadArchiveFile(filePath: string): {
  archive: PortableChatArchive
  missingAttachmentCount: number
  missingImageCount: number
  entries: Map<string, Buffer>
} {
  const buffer = readFileBounded(filePath, CHAT_TRANSFER_LIMITS.archiveBytes)

  // Только central directory: распаковки на этом шаге нет.
  let zipEntries: SafeZipEntry[]
  try {
    zipEntries = listZipEntries(buffer)
  } catch (error) {
    throw new Error((error as Error).message)
  }

  const accepted = new Map<string, SafeZipEntry>()
  let declaredTotal = 0
  for (const zipEntry of zipEntries) {
    if (zipEntry.name.endsWith('/')) continue
    const name = normalizeZipEntryName(zipEntry.name)
    if (!name) continue
    if (name !== CHAT_TRANSFER_MANIFEST && !name.startsWith(CHAT_TRANSFER_ATTACHMENT_DIR)) continue
    if (accepted.has(name)) throw new Error('Архив повреждён: повторяющиеся записи.')
    const declared = zipEntry.declaredSize
    if (name === CHAT_TRANSFER_MANIFEST) {
      if (declared > CHAT_TRANSFER_LIMITS.manifestBytes) throw new Error('Манифест chat.json слишком большой.')
    } else {
      if (declared > CHAT_TRANSFER_LIMITS.entryBytes) throw new Error(`Вложение «${name}» слишком большое.`)
      declaredTotal += declared
      if (declaredTotal > CHAT_TRANSFER_LIMITS.totalAttachmentBytes) {
        throw new Error('Суммарный размер вложений в архиве превышает лимит.')
      }
    }
    accepted.set(name, zipEntry)
  }

  /** Распаковка записи с лимитом ВЫХОДА (zlib.maxOutputLength в safeZip). */
  const readEntry = (entry: SafeZipEntry, limit: number, label: string): Buffer => {
    try {
      return readZipEntryData(buffer, entry, limit)
    } catch (error) {
      throw new Error(`${label}: ${(error as Error).message}`)
    }
  }

  // Манифест читаем первым: без него остальные записи всё равно не нужны.
  const manifestEntry = accepted.get(CHAT_TRANSFER_MANIFEST)
  if (!manifestEntry) throw new Error('В архиве нет chat.json — это не файл чата Syntee.')
  const manifestData = readEntry(manifestEntry, CHAT_TRANSFER_LIMITS.manifestBytes, 'Манифест chat.json')

  let raw: unknown
  try {
    raw = JSON.parse(manifestData.toString('utf8'))
  } catch {
    throw new Error('Манифест chat.json повреждён (некорректный JSON).')
  }

  // Наличие записей проверяем по именам: байты ещё не распакованы.
  const parsed = parsePortableArchive(raw, new Set(accepted.keys()))
  if (!parsed.ok) throw new Error(parsed.error)

  // Вложения и raster-картинки разведены: картинке нужны не просто байты, а
  // raster-сигнатура, иначе превью обещало бы то, что не материализуется.
  const neededAttachments = new Set<string>()
  const neededImages = new Set<string>()
  for (const message of parsed.archive.messages) {
    for (const ref of message.attachments ?? []) if (ref.entry) neededAttachments.add(ref.entry)
    for (const ref of message.images ?? []) if (ref.entry) neededImages.add(ref.entry)
    for (const iteration of message.iterations ?? []) {
      for (const step of iteration.steps) {
        for (const ref of step.images ?? []) if (ref.entry) neededImages.add(ref.entry)
        for (const ref of step.steerAttachments ?? []) if (ref.entry) neededImages.add(ref.entry)
      }
    }
  }

  const kept = new Map<string, Buffer>()
  let unpackedTotal = 0
  const loadEntry = (name: string): Buffer | null => {
    const cached = kept.get(name)
    if (cached) return cached
    const zipEntry = accepted.get(name)
    if (!zipEntry) return null
    const data = readEntry(zipEntry, CHAT_TRANSFER_LIMITS.entryBytes, `Вложение «${name}»`)
    unpackedTotal += data.length
    if (unpackedTotal > CHAT_TRANSFER_LIMITS.totalAttachmentBytes) {
      throw new Error('Суммарный размер вложений в архиве превышает лимит.')
    }
    kept.set(name, data)
    return data
  }

  for (const name of neededAttachments) loadEntry(name)

  // Общая запись может быть и вложением, и картинкой — растровость считаем один раз.
  const rasterEntries = new Map<string, boolean>()
  for (const name of neededImages) {
    const data = kept.get(name) ?? loadEntry(name)
    rasterEntries.set(name, !!data && rasterMime(data) !== undefined)
  }

  // Превью: не-raster байты на импорте не материализуются, поэтому такие
  // картинки честно попадают в missingImageCount (иначе счётчик врёт).
  let missingImageCount = parsed.missingImageCount
  const countMissingImages = (refs: Array<{ entry?: string }> | undefined): void => {
    for (const ref of refs ?? []) {
      if (ref.entry && rasterEntries.get(ref.entry) !== true) missingImageCount += 1
    }
  }
  for (const message of parsed.archive.messages) {
    countMissingImages(message.images)
    for (const iteration of message.iterations ?? []) {
      for (const step of iteration.steps) {
        countMissingImages(step.images)
        countMissingImages(step.steerAttachments)
      }
    }
  }

  // Не-raster записи, на которые ссылаются ТОЛЬКО картинки, в памяти не держим.
  for (const name of neededImages) {
    if (neededAttachments.has(name)) continue
    if (rasterEntries.get(name) !== true) kept.delete(name)
  }

  return {
    archive: parsed.archive,
    missingAttachmentCount: parsed.missingAttachmentCount,
    missingImageCount,
    entries: kept,
  }
}

// ── Import: target resolution ──────────────────────────────────────────────

interface TargetResolution {
  projectId?: string
  /** Проект, созданный ЭТИМ импортом (удаляется при откате). */
  createdProjectId?: string
  /** Пустая папка, созданная ЭТИМ импортом (удаляется при откате). */
  createdFolderPath?: string
}

/** Предел материализованных ФАЙЛОВ на один импорт (защита от амплификации). */
const IMPORT_MAX_MATERIALIZED_FILES = 2048
/** Предел материализованных БАЙТ на один импорт (= лимит вложений в архиве). */
const IMPORT_MAX_MATERIALIZED_BYTES = CHAT_TRANSFER_LIMITS.totalAttachmentBytes

/**
 * Состояние материализации одного импорта. Контекст общий на все сообщения:
 * поэтому одна запись архива пишется на диск РОВНО ОДИН РАЗ, сколько бы
 * сообщений/шагов на неё ни ссылалось (иначе манифест с 5 000 ссылок на одну
 * запись раздувается в 5 000 файлов).
 */
interface MaterializeContext {
  chatDir: string
  entries: Map<string, Buffer>
  dirCreated: boolean
  /** entry архива → путь уже записанного файла. */
  entryFiles: Map<string, string>
  files: number
  bytes: number
}

function ensureChatDir(ctx: MaterializeContext): void {
  if (ctx.dirCreated) return
  mkdirSync(ctx.chatDir, { recursive: true })
  ctx.dirCreated = true
}

/**
 * Пишет байты записи архива в app-storage один раз на entry.
 * null = байтов нет либо исчерпан кап файлов/байт: ссылка остаётся без пути
 * (никаких чужих путей на диск не попадает).
 */
function materializeEntry(
  ctx: MaterializeContext,
  entry: string | undefined,
  displayName: string,
): { path: string; size: number } | null {
  if (!entry) return null
  const cached = ctx.entryFiles.get(entry)
  if (cached) {
    const data = ctx.entries.get(entry)
    return data ? { path: cached, size: data.length } : null
  }
  const data = ctx.entries.get(entry)
  if (!data) return null
  if (ctx.files >= IMPORT_MAX_MATERIALIZED_FILES) {
    log('[chat:import:run] materialize cap: files=%d', IMPORT_MAX_MATERIALIZED_FILES)
    return null
  }
  if (ctx.bytes + data.length > IMPORT_MAX_MATERIALIZED_BYTES) {
    log('[chat:import:run] materialize cap: bytes=%d', IMPORT_MAX_MATERIALIZED_BYTES)
    return null
  }
  ensureChatDir(ctx)
  const dest = join(ctx.chatDir, `${uuid()}_${safeFsFileName(displayName)}`)
  writeFileSync(dest, data, { flag: 'wx' })
  ctx.entryFiles.set(entry, dest)
  ctx.files += 1
  ctx.bytes += data.length
  return { path: dest, size: data.length }
}

function materializeAttachments(
  metas: PortableAttachmentMeta[] | undefined,
  ctx: MaterializeContext,
): ImportedChatAttachment[] | undefined {
  if (!metas || metas.length === 0) return undefined
  const out: ImportedChatAttachment[] = []
  for (const meta of metas) {
    const stored = materializeEntry(ctx, meta.entry, meta.name)
    if (!stored) {
      // Файла в архиве нет — сохраняем только метаданные (UI покажет «нет файла»),
      // никаких путей машины-источника не пишем.
      out.push({ kind: meta.kind, name: meta.name })
      continue
    }
    out.push({ kind: meta.kind, name: meta.name, mime: meta.mime, size: stored.size, path: stored.path })
  }
  return out
}

/**
 * Откат папки, созданной ЭТИМ импортом. rmdir (НЕ recursive) бросает
 * ENOTEMPTY, если в папке что-то появилось: чужие/новые данные никогда не
 * удаляются рекурсивно по пути из native-диалога.
 */
function rollbackCreatedFolder(path: string): void {
  try {
    rmdirSync(path)
  } catch {
    log('[chat:import] созданную папку не убрал (не пуста или уже удалена): %s', path)
  }
}

interface MaterializedImage {
  name: string
  path: string
  mime?: string
  size: number
}

/**
 * Материализует raster-картинки из архива в НОВУЮ папку чата.
 * Байты проверяются на raster-сигнатуру: даже если экспорт собрала другая
 * сборка, в app-storage не попадёт svg/html/скрипт под видом картинки.
 * Запись архива переиспользуется (entry-кэш контекста), дубликатов нет.
 */
function materializeImageRefs(
  refs: PortableImageRef[] | undefined,
  ctx: MaterializeContext,
): MaterializedImage[] {
  if (!refs || refs.length === 0) return []
  const out: MaterializedImage[] = []
  for (const ref of refs) {
    const data = ref.entry ? ctx.entries.get(ref.entry) : undefined
    if (!data) continue
    const mime = rasterMime(data)
    if (!mime) continue
    const stored = materializeEntry(ctx, ref.entry, ref.name)
    if (!stored) continue
    out.push({ name: ref.name, path: stored.path, mime, size: stored.size })
  }
  return out
}

/**
 * Portable-сообщение → строка БД. Единственное место, где картинки архива
 * получают пути: всё, что не материализовалось, остаётся без пути (и без
 * чужих путей), а tool-история сохраняет свою подпись без «живого» состояния.
 */
function prepareImportedMessages(
  archive: PortableChatArchive,
  ctx: MaterializeContext,
): ImportedChatMessage[] {
  return archive.messages.map((message) => {
    const imported: ImportedChatMessage = {
      role: message.role,
      content: message.content,
      createdAt: message.createdAt,
      isPinned: message.isPinned,
      model: message.model,
      thinking: message.thinking,
      thinkingMs: message.thinkingMs,
      slashCommand: message.slashCommand,
      planData: message.planData,
      todo: message.todo,
      compactSummary: message.compactSummary,
      compactStats: message.compactStats,
      attachmentResult: message.attachmentResult,
      hiddenFromContext: message.hiddenFromContext,
      attachments: materializeAttachments(message.attachments, ctx),
      replyQuotes: message.replyQuotes?.map(quote => ({
        role: quote.role,
        content: quote.content,
        ...(quote.attachmentsCount ? { attachmentsCount: quote.attachmentsCount } : {}),
        ...(typeof quote.index === 'number' ? { index: quote.index } : {}),
      })),
    }
    if (!imported.replyQuotes && typeof message.replyToIndex === 'number') {
      imported.replyToIndex = message.replyToIndex
    }

    const messageImages = materializeImageRefs(message.images, ctx)
    if (messageImages.length > 0) {
      imported.images = messageImages.map(image => ({
        name: image.name, path: image.path, mime: image.mime, size: image.size,
      }))
    }

    if (message.iterations && message.iterations.length > 0) {
      imported.iterations = message.iterations.map(iteration => ({
        ...(iteration.label ? { label: iteration.label } : {}),
        textBefore: iteration.textBefore,
        ...(iteration.thinking ? { thinking: iteration.thinking } : {}),
        ...(iteration.thinkingMs ? { thinkingMs: iteration.thinkingMs } : {}),
        steps: (iteration.steps ?? []).map((step) => {
          const images = materializeImageRefs(step.images, ctx)
          const steerAttachments = materializeImageRefs(step.steerAttachments, ctx)
          return {
            type: step.type,
            ...(step.toolName ? { toolName: step.toolName } : {}),
            ...(step.toolArgs ? { toolArgs: step.toolArgs } : {}),
            content: step.content,
            ...(typeof step.success === 'boolean' ? { success: step.success } : {}),
            timestamp: step.timestamp,
            ...(step.diff ? { diff: step.diff } : {}),
            ...(step.callId ? { callId: step.callId } : {}),
            // История остаётся подписью: serverName/visualAnalysis/codeMode — текст
            // для отображения, ничего не перезапускает и не «оживает».
            ...(step.serverName ? { serverName: step.serverName } : {}),
            ...(step.visualAnalysis ? { visualAnalysis: step.visualAnalysis } : {}),
            ...(step.codeMode ? { codeMode: step.codeMode } : {}),
            ...(images.length > 0 ? { imagePaths: images.map(image => image.path) } : {}),
            ...(steerAttachments.length > 0
              ? {
                  attachments: steerAttachments.map(image => ({
                    kind: 'image' as const,
                    name: image.name,
                    path: image.path,
                    ...(image.mime ? { mime: image.mime } : {}),
                    size: image.size,
                  })),
                }
              : {}),
          }
        }),
      }))
    }
    return imported
  })
}

// ── IPC registration ───────────────────────────────────────────────────────

export function registerChatTransferIPC(mainWindow: TransferIPCWindow): void {
  const getWindow = (): BrowserWindow | null => {
    const win = mainWindow.getWindow()
    return win && !win.isDestroyed() ? win : null
  }

  // ── Экспорт чата в .syntee-chat ──────────────────────────────────────
  ipcMain.handle('chat:exportPortable', async (_, chatId: string, includeAttachments: boolean): Promise<boolean> => {
    if (typeof chatId !== 'string' || !chatId) throw new Error('Некорректный чат')
    const { archive, files } = buildPortableArchive(chatId, includeAttachments === true)

    const options = {
      title: 'Экспорт чата Syntee',
      buttonLabel: 'Экспортировать',
      defaultPath: portableArchiveFileName(archive.chat.title),
      filters: [{ name: 'Чат Syntee', extensions: [CHAT_TRANSFER_EXTENSION] }],
    }
    const win = getWindow()
    const result = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options)
    if (result.canceled || !result.filePath) return false

    const zip = new AdmZip()
    zip.addFile(CHAT_TRANSFER_MANIFEST, Buffer.from(JSON.stringify(archive, null, 2), 'utf8'))
    for (const file of files) zip.addFile(file.entry, file.data)
    const buffer = zip.toBuffer()
    if (buffer.length > CHAT_TRANSFER_LIMITS.archiveBytes) {
      const mb = Math.round(CHAT_TRANSFER_LIMITS.archiveBytes / 1024 / 1024)
      throw new Error(`Архив получился больше ${mb} МБ. Экспортируйте без вложений.`)
    }
    const targetPath = result.filePath.toLowerCase().endsWith(`.${CHAT_TRANSFER_EXTENSION}`)
      ? result.filePath
      : `${result.filePath}.${CHAT_TRANSFER_EXTENSION}`
    try {
      writeFileSync(targetPath, buffer)
    } catch (error) {
      try { rmSync(targetPath, { force: true }) } catch { /* частичный файл уже удалён */ }
      throw new Error(`Не удалось записать файл: ${(error as Error).message}`)
    }
    log('[chat:exportPortable] chat=%s → %s (messages=%d, files=%d, bytes=%d)',
      chatId, targetPath, archive.messages.length, files.length, buffer.length)
    return true
  })

  // ── Выбор файла импорта → превью (НЕ мутирует БД) ───────────────────
  ipcMain.handle('chat:import:pick', async (): Promise<ChatImportPreview | null> => {
    pruneStagedImports()
    const options = {
      title: 'Импорт чата Syntee',
      properties: ['openFile' as const],
      filters: [{ name: 'Чат Syntee', extensions: [CHAT_TRANSFER_EXTENSION] }, { name: 'Все файлы', extensions: ['*'] }],
    }
    const win = getWindow()
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    if (result.canceled || result.filePaths.length === 0) return null

    const filePath = result.filePaths[0]
    let loaded: ReturnType<typeof loadArchiveFile>
    try {
      loaded = loadArchiveFile(filePath)
    } catch (error) {
      log('[chat:import:pick] %s: %s', filePath, (error as Error).message)
      throw error
    }
    pruneStagedImports()
    const token = uuid()
    stagedImports.set(token, {
      token,
      filePath,
      archive: loaded.archive,
      entries: loaded.entries,
      createdAt: Date.now(),
    })
    log('[chat:import:pick] %s staged token=%s (messages=%d, missing=%d, missingImages=%d)',
      filePath, token, loaded.archive.messages.length, loaded.missingAttachmentCount, loaded.missingImageCount)
    return {
      token,
      title: loaded.archive.chat.title,
      messageCount: loaded.archive.messages.length,
      projectName: loaded.archive.chat.projectName,
      missingAttachmentCount: loaded.missingAttachmentCount,
      missingImageCount: loaded.missingImageCount,
    }
  })

  // ── Импорт staged-архива в выбранную цель ───────────────────────────
  ipcMain.handle('chat:import:run', async (_, token: string, target: ChatImportTarget): Promise<ChatImportResult | null> => {
    if (typeof token !== 'string' || !token) throw new Error('Некорректный токен импорта')
    pruneStagedImports()
    const staged = stagedImports.get(token)
    if (!staged) throw new Error('Импорт устарел — выберите файл заново.')

    // 1. Цель импорта (может включать native-диалоги; null = отмена).
    let resolution: TargetResolution | null
    try {
      resolution = await resolveTarget(target, staged.archive)
    } catch (error) {
      throw new Error(`Не удалось подготовить цель импорта: ${(error as Error).message}`)
    }
    if (!resolution) return null

    const chatId = uuid()
    const chatDir = join(attachmentRoot(), chatId)
    const ctx: MaterializeContext = {
      chatDir,
      entries: staged.entries,
      dirCreated: false,
      entryFiles: new Map(),
      files: 0,
      bytes: 0,
    }
    try {
      // 2. Материализация вложений и raster-картинок (generated/tool/steer) в
      //    app-storage — ДО транзакции, под наш собственный chatId.
      const messages: ImportedChatMessage[] = prepareImportedMessages(staged.archive, ctx)

      // 3. Атомарная запись чата + сообщений + памяти + summary.
      insertImportedChat({
        chatId,
        title: staged.archive.chat.title,
        mode: staged.archive.chat.mode,
        createdAt: staged.archive.chat.createdAt,
        updatedAt: staged.archive.chat.updatedAt,
        isPinned: staged.archive.chat.isPinned,
        projectId: resolution.projectId,
        workingMemory: staged.archive.chat.workingMemory,
        summary: staged.archive.chat.summary,
        messages,
      })
    } catch (error) {
      // 4. Откат созданных артефактов: файлы вложений, пустая папка, проект.
      if (ctx.dirCreated) {
        try { rmSync(chatDir, { recursive: true, force: true }) } catch { /* уже удалено */ }
      }
      if (resolution.createdProjectId) {
        try { deleteProject(resolution.createdProjectId, false) } catch { /* проекта уже нет */ }
      }
      if (resolution.createdFolderPath) rollbackCreatedFolder(resolution.createdFolderPath)
      log('[chat:import:run] failed token=%s: %s', token, (error as Error).message)
      throw new Error(`Импорт не удался: ${(error as Error).message}`)
    }

    stagedImports.delete(token)
    log('[chat:import:run] token=%s → chat=%s project=%s messages=%d files=%d bytes=%d',
      token, chatId, resolution.projectId ?? 'none', staged.archive.messages.length, ctx.files, ctx.bytes)
    return { chatId, projectId: resolution.projectId }
  })

  // ── Отказ от импорта (закрытие диалога в UI) ────────────────────────
  ipcMain.handle('chat:import:discard', (_, token: string): void => {
    if (typeof token === 'string' && token) stagedImports.delete(token)
  })

  // ── Разрешение цели импорта ─────────────────────────────────────────
  async function resolveTarget(target: ChatImportTarget, archive: PortableChatArchive): Promise<TargetResolution | null> {
    const kind = target?.kind
    if (kind === undefined || kind === 'none') return {}
    const win = getWindow()

    if (kind === 'project') {
      const projectId = target.kind === 'project' ? target.projectId : ''
      if (typeof projectId !== 'string' || !projectId) throw new Error('проект не выбран')
      if (!getProjectById(projectId)) throw new Error('проект не найден')
      return { projectId }
    }

    if (kind === 'folder') {
      const options = { title: 'Выберите папку для импортированного чата', properties: ['openDirectory' as const] }
      const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
      if (result.canceled || result.filePaths.length === 0) return null
      const dir = result.filePaths[0]
      // Существующая папка → переиспользуем проект с тем же workdir (как projects:create).
      const existing = getAllProjects().find(project => samePath(project.workdir, dir))
      if (existing) return { projectId: existing.id }
      const project = createProject(dir)
      return { projectId: project.id, createdProjectId: project.id }
    }

    if (kind === 'newFolder') {
      const options = {
        title: 'Новая папка для импортированного чата',
        buttonLabel: 'Импортировать',
        defaultPath: portableProjectFolderName(archive.chat.projectName, archive.chat.title),
        properties: ['createDirectory' as const],
      }
      const result = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options)
      if (result.canceled || !result.filePath) return null
      const dir = resolve(result.filePath)
      // Проект с тем же workdir уже есть — переиспользуем его (и папку не трогаем).
      const existing = getAllProjects().find(project => samePath(project.workdir, dir))
      if (existing) return { projectId: existing.id }
      let createdFolderPath: string | undefined
      try {
        if (existsSync(dir)) {
          // Импорт не должен превращаться в скан/перезапись чужого содержимого.
          if (readdirSync(dir).length > 0) throw new Error('папка уже существует и не пуста')
        } else {
          mkdirSync(dir, { recursive: true })
          createdFolderPath = dir
        }
        const project = createProject(dir)
        return { projectId: project.id, createdProjectId: project.id, createdFolderPath }
      } catch (error) {
        // Папку создали мы — если проект создать не удалось, убираем её сразу,
        // не дожидаясь общего отката импорта (он ещё не начинался).
        if (createdFolderPath) rollbackCreatedFolder(createdFolderPath)
        throw error
      }
    }

    throw new Error('неизвестный тип цели импорта')
  }
}