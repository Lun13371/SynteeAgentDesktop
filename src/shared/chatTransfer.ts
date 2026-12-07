// ── Portable chat transfer (.syntee-chat) ────────────────────────────────────
//
// Контракт переноса ОДНОГО чата между установками Syntee Helper.
//
// Файл .syntee-chat — это ZIP-архив:
//   chat.json                — манифест (этот формат + version + данные чата)
//   attachments/<n>-<name>   — только те файлы, которые приложение хранит
//                              само (userData/draft-attachments/...).
//
// Принципы (важно для ревью безопасности):
//   • Пути с чужой машины НИКОГДА не используются для доступа к ФС: при
//     экспорте файлы читаются только из app-storage корня, при импорте они
//     заново материализуются в app-storage под новым chatId.
//   • Всё содержимое архива — НЕДОВЕРЕННЫЙ ввод. Модуль валидирует схему,
//     режет размеры/вложенность/число элементов и выбрасывает всё, что не
//     является описательным: system-сообщения становятся display-only
//     (hiddenFromContext), абсолютные пути/локальные URL картинок,
//     thinkingBlocks (чужие подписи), orchestration, статы токенов и любые
//     конфиги/настройки не переносятся.
//   • Импортированные tool-логи — только для отображения: никакой
//     автоподстановки в контекст, никакого auto-execution.
//
// Модуль намеренно чистый (типы + валидация, без node/electron), чтобы
// покрываться юнит-тестом tests/chat-transfer.test.cjs.
//
// ────────────────────────────────────────────────────────────────────────────

/** Маркер формата в chat.json. */
export const CHAT_TRANSFER_FORMAT = 'syntee-chat'
/** Текущая версия схемы манифеста. */
export const CHAT_TRANSFER_VERSION = 1
/** Расширение файла (для native save/open dialog и фильтров). */
export const CHAT_TRANSFER_EXTENSION = 'syntee-chat'
/** Имя манифеста внутри архива. */
export const CHAT_TRANSFER_MANIFEST = 'chat.json'
/** Префикс каталога вложений внутри архива. */
export const CHAT_TRANSFER_ATTACHMENT_DIR = 'attachments/'

/** Жёсткие лимиты: проверяются ДО любых мутаций БД/ФС. */
export const CHAT_TRANSFER_LIMITS = {
  /** Максимальный размер файла .syntee-chat на диске. */
  archiveBytes: 64 * 1024 * 1024,
  /** Максимальный размер chat.json. */
  manifestBytes: 32 * 1024 * 1024,
  /** Максимальный размер одного распакованного вложения. */
  entryBytes: 16 * 1024 * 1024,
  /** Суммарный размер распакованных вложений. */
  totalAttachmentBytes: 48 * 1024 * 1024,
  /** Максимум сообщений в одном чате. */
  messages: 5_000,
  /** Максимум символов в content одного сообщения. */
  messageChars: 500_000,
  /** Максимум символов в тексте tool-шага / diff. */
  toolStepChars: 100_000,
  /** Максимум символов thinking. */
  thinkingChars: 200_000,
  /** Максимум tool-шагов на сообщение (в т.ч. внутри одной итерации). */
  toolStepsPerMessage: 400,
  /** Максимум итераций на сообщение. */
  iterations: 200,
  /** Максимум вложений на сообщение. */
  attachmentsPerMessage: 100,
  /** Максимум символов в одной reply-цитате (снимок текста исходника). */
  replyQuoteChars: 500,
  /** Максимум reply-цитат на сообщение (мультиреплай). */
  replyQuotesPerMessage: 8,
  /** Максимум raster-изображений (tool/generated/steer) на сообщение. */
  imagesPerMessage: 24,
  /** Максимум вложенных вызовов в trace Code Mode. */
  codeTraceSteps: 50,
  workingMemoryChars: 8_000,
  summaryChars: 12_000,
  titleChars: 200,
  projectNameChars: 120,
  /** Максимум символов для одного имени файла/вложения. */
  nameChars: 120,
  /** Сколько пиковых токенов живёт staged-импорт в main (см. chatTransfer.ipc). */
  stagedTtlMs: 10 * 60 * 1000,
  /** Максимум одновременно staged импортов. */
  stagedMax: 2,
} as const

// ── Public IPC contract (window.syntee.chat.*) ───────────────────────────────

/**
 * Превью выбранного архива. Возвращается ДО любых мутаций БД: renderer
 * показывает диалог выбора цели импорта и счётчик недостающих файлов.
 */
export interface ChatImportPreview {
  /** Одноразовый токен staged-импорта (живёт ~10 минут). */
  token: string
  title: string
  messageCount: number
  /** Имя проекта из архива (машины-источника) — только для отображения. */
  projectName?: string
  /**
   * Сколько вложений НЕ приедет: файл не был включён в архив (экспорт без
   * вложений) либо был недоступен на машине-источнике.
   */
  missingAttachmentCount: number
  /**
   * Сколько raster-изображений (generated-images / tool-history / §steer) НЕ
   * приедет по той же причине. Отдельно от вложений: у них другой корень
   * app-storage и своя логика показа в истории.
   */
  missingImageCount?: number
}

/**
 * Куда положить импортированный чат:
 *   none     — без проекта;
 *   project  — в существующий проект (projectId);
 *   folder   — пользователь выбирает существующую папку → проект (reuse по workdir);
 *   newFolder — пользователь выбирает расположение/имя новой пустой папки.
 */
export type ChatImportTarget =
  | { kind: 'none' }
  | { kind: 'project'; projectId: string }
  | { kind: 'folder' }
  | { kind: 'newFolder' }

/** Результат импорта: null = пользователь отменил native-диалог. */
export interface ChatImportResult {
  chatId: string
  projectId?: string
}

// ── Archive schema (chat.json) ───────────────────────────────────────────────

export type PortableRole = 'user' | 'assistant' | 'system'
export type PortableAttachmentKind = 'file' | 'image' | 'audio' | 'video'

/** Описательный tool-шаг. Никаких абсолютных путей/локальных URL. */
export interface PortableToolStep {
  type: 'tool_call' | 'tool_result' | 'steer'
  toolName?: string
  /** Только примитивы (без path-ключей и вложенности > 2). Для показа. */
  toolArgs?: Record<string, unknown>
  content: string
  success?: boolean
  timestamp: number
  diff?: string
  callId?: string
  /** MCP-сервер шага — историческая подпись, не подключение/исполнение. */
  serverName?: string
  /**
   * Терминальный статус нативного визуального анализа. 'pending' не переносится:
   * карточка «анализ ещё идёт» навсегда застряла бы в чужой установке.
   */
  visualAnalysis?: { status: 'responded' | 'failed'; findings?: string }
  /**
   * История вложенных вызовов TypeScript Code Mode — только для отображения.
   * args не переносятся (в них бывают чужие пути/URL).
   */
  codeMode?: {
    code: string
    trace?: Array<{ name: string; status: 'success' | 'failure'; result: string; diff?: string }>
  }
  /**
   * Raster-изображения шага (imageUrl/imagePaths), которые приложение хранит
   * САМО. В архиве лежат байтами; при импорте получают новые пути.
   * Абсолютный path/imageUrl машины-источника сюда не попадает никогда.
   */
  images?: PortableImageRef[]
  /** §steer: raster-вложения реплики из app-storage (новые пути при импорте). */
  steerAttachments?: PortableImageRef[]
}

/**
 * Raster-изображение из app-storage (userData/generated-images или
 * userData/draft-attachments). Только basename + запись в архиве.
 */
export interface PortableImageRef {
  name: string
  mime?: string
  size?: number
  /** Имя файла внутри архива; undefined = байтов в архиве нет (missing). */
  entry?: string
}

/**
 * Одна reply-цитата. Текст цитаты персистится в БД (messages.reply_to) на
 * момент ответа, поэтому даже если сообщение-цель удалено/не попало в архив
 * цитата остаётся как исторический снимок (index = undefined).
 */
export interface PortableReplyQuote {
  role: 'user' | 'assistant'
  content: string
  attachmentsCount?: number
  /** Индекс сообщения-цели в messages. undefined = цель отсутствует в архиве. */
  index?: number
}

export interface PortableAttachmentMeta {
  /** Только basename — путь машины-источника не переносится. */
  name: string
  kind: PortableAttachmentKind
  mime?: string
  size?: number
  /** Имя файла внутри архива; undefined = файла в архиве нет. */
  entry?: string
}

export interface PortablePlanData {
  title: string
  content: string
  summary: string
}

export interface PortableTodoItem {
  text: string
  status: 'pending' | 'in_progress' | 'done' | 'skipped'
}

export interface PortableIteration {
  label?: string
  textBefore: string
  thinking?: string
  thinkingMs?: number
  steps: PortableToolStep[]
}

export interface PortableAttachmentResult {
  files: Array<{
    name: string
    kind: string
    status: string
    size?: number
    detail?: string
    description?: string
  }>
  totalProcessed: number
  totalErrors: number
  totalImages: number
  ms: number
  hasErrors: boolean
}

export interface PortableMessage {
  role: PortableRole
  content: string
  createdAt: number
  isPinned?: boolean
  /** Модель, которой был сгенерирован ответ (только отображение). */
  model?: string
  thinking?: string
  thinkingMs?: number
  /** Только безопасный allowlist ('compact' | 'rewind'). */
  slashCommand?: { name: string; args: string }
  iterations?: PortableIteration[]
  planData?: PortablePlanData
  todo?: PortableTodoItem[]
  compactSummary?: string
  compactStats?: { removedCount: number; tokensBefore: number; tokensAfter: number; tokensSaved: number }
  attachments?: PortableAttachmentMeta[]
  attachmentResult?: PortableAttachmentResult
  /** Все reply-цитаты сообщения (снимок текста персистится в БД). */
  replyQuotes?: PortableReplyQuote[]
  /** Индекс сообщения в массиве messages, на которое отвечает это сообщение. */
  replyToIndex?: number
  /** Сгенерированные изображения сообщения из app-storage (generated-images). */
  images?: PortableImageRef[]
  /** Все system-сообщения импорта принудительно display-only. */
  hiddenFromContext?: boolean
}

export interface PortableChatMeta {
  title: string
  mode: 'code' | 'work'
  createdAt: number
  updatedAt: number
  isPinned: boolean
  /** Имя проекта машины-источника (только для превью/предложения имени). */
  projectName?: string
  /** Рабочая память чата (≤ 8000 символов). */
  workingMemory?: string
  /** Сжатое резюме чата (≤ 12000 символов). */
  summary?: string
}

export interface PortableChatArchive {
  format: string
  version: number
  exportedAt: number
  chat: PortableChatMeta
  messages: PortableMessage[]
}

export type ChatArchiveParseResult =
  | { ok: true; archive: PortableChatArchive; missingAttachmentCount: number; missingImageCount: number }
  | { ok: false; error: string }

// ── Sanitizers ───────────────────────────────────────────────────────────────

const SLASH_COMMAND_ALLOWLIST = new Set(['compact', 'rewind'])
/** Только физические файлы можно переносить; skill/command/chat/mcp/plugin — нет. */
const PHYSICAL_ATTACHMENT_KINDS = new Set<PortableAttachmentKind>(['file', 'image', 'audio', 'video'])
const TODO_STATUSES = new Set(['pending', 'in_progress', 'done', 'skipped'])
/** Терминальные статусы визуального анализа: 'pending' — активная UI-карточка. */
const VISUAL_TERMINAL_STATUSES = new Set(['responded', 'failed'])
const CODE_TRACE_STATUSES = new Set(['success', 'failure'])
const MIME_RE = /^[A-Za-z0-9.+-]{1,40}\/[A-Za-z0-9.+-]{1,60}$/
const TOOL_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,63}$/
const CALL_ID_RE = /^[A-Za-z0-9_.:-]{1,80}$/
const MODEL_RE = /^[\w.:/@+\- ]{1,120}$/
const ENTRY_RE = /^attachments\/[A-Za-z0-9._-]{1,180}$/
/** Ключи tool-args, которые описывают путь/URL: в архив (и из архива) не идут. */
const UNSAFE_ARG_KEYS = new Set([
  'path', 'paths', 'file', 'files', 'filepath', 'filepaths', 'abspath', 'absolutepath',
  'dir', 'dirs', 'directory', 'cwd', 'workdir', 'root', 'rootdir', 'imageurl', 'imagepaths',
  'url', 'urls', 'uri', 'target', 'source', 'src', 'destination', 'dest', 'output', 'outputpath',
])
const ARG_KEY_RE = /^[A-Za-z0-9_.:-]{1,64}$/

const MAX_TS = 8.64e15 // Number.MAX_SAFE-ish предел Date
const MIN_TS = 0

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Убирает управляющие символы (кроме \t \n \r) — защита рендера от мусора. */
function stripControl(value: string): string {
  let out = ''
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0
    if (code === 9 || code === 10 || code === 13) { out += ch; continue }
    if (code < 32 || code === 127) continue
    out += ch
  }
  return out
}

function clampText(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined
  const cleaned = stripControl(value)
  return cleaned.length > maxChars ? cleaned.slice(0, maxChars) : cleaned
}

function clampNumber(value: unknown, def: number, min = MIN_TS, max = MAX_TS): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return def
  return Math.min(max, Math.max(min, Math.round(value)))
}

function clampBool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function safeName(value: unknown, fallback: string): string {
  const raw = typeof value === 'string' ? value : ''
  // basename без path-сепараторов любой платформы + запрещённые для Windows символы.
  const base = raw.split(/[\\/]/).pop() ?? ''
  const cleaned = stripControl(base)
    // stripControl уже убрал управляющие символы — остались только запрещённые Windows-символы.
    .replace(/[<>:"|?*]/g, '')
    .replace(/^\.+/, '')
    .replace(/\s+/g, ' ')
    .trim()
  const limited = cleaned.slice(0, CHAT_TRANSFER_LIMITS.nameChars)
  return limited.length > 0 ? limited : fallback
}

function sanitizeArgs(value: unknown, depth = 0): Record<string, unknown> | undefined {
  if (!isRecord(value) || depth > 2) return undefined
  const out: Record<string, unknown> = {}
  let keys = 0
  for (const [key, raw] of Object.entries(value)) {
    if (keys >= 30) break
    if (!ARG_KEY_RE.test(key)) continue
    if (UNSAFE_ARG_KEYS.has(key.toLowerCase())) continue
    const scalar = sanitizeScalar(raw)
    if (scalar === undefined) {
      const nested = sanitizeArgs(raw, depth + 1)
      if (nested) { out[key] = nested; keys++ }
      continue
    }
    out[key] = scalar
    keys++
  }
  return keys > 0 ? out : undefined
}

function sanitizeScalar(value: unknown): string | number | boolean | undefined {
  if (typeof value === 'string') return clampText(value, 500)
  if (typeof value === 'boolean') return value
  if (typeof value === 'number' && Number.isFinite(value)) return value
  return undefined
}

/**
 * Raster-изображения из app-storage. Запись в архиве (entry) валидируется по
 * фактическому содержимому ZIP: байтов нет → ref отбрасывается и считается
 * missing (никаких чужих путей).
 */
function sanitizeImageRefs(
  value: unknown,
  availableEntries: Set<string>,
): { images?: PortableImageRef[]; missing: number } {
  if (!Array.isArray(value)) return { missing: 0 }
  const images: PortableImageRef[] = []
  let missing = 0
  for (const raw of value) {
    if (images.length >= CHAT_TRANSFER_LIMITS.imagesPerMessage) break
    if (!isRecord(raw)) continue
    const ref: PortableImageRef = { name: safeName(raw.name, 'image.png') }
    const mime = clampText(raw.mime, 120)
    if (mime && MIME_RE.test(mime)) ref.mime = mime
    const size = clampNumber(raw.size, 0, 0)
    if (size > 0) ref.size = size
    const entry = typeof raw.entry === 'string' && ENTRY_RE.test(raw.entry) && availableEntries.has(raw.entry)
      ? raw.entry
      : undefined
    // Как и у вложений: имя остаётся (UI/превью покажет «файла нет»), но байты
    // не подставляются, а счётчик missing растёт.
    if (entry) ref.entry = entry
    else missing++
    images.push(ref)
  }
  return images.length > 0 ? { images, missing } : { missing }
}

/** Терминальный визуальный анализ. 'pending' не переносим (активная карточка). */
function sanitizeVisualAnalysis(value: unknown): PortableToolStep['visualAnalysis'] | undefined {
  if (!isRecord(value)) return undefined
  const status = typeof value.status === 'string' && VISUAL_TERMINAL_STATUSES.has(value.status)
    ? value.status as 'responded' | 'failed'
    : null
  if (!status) return undefined
  const findings = clampText(value.findings, 4_000)
  return { status, ...(findings ? { findings } : {}) }
}

/** История Code Mode: args вложенных вызовов НЕ переносим (в них бывают пути). */
function sanitizeCodeMode(value: unknown): PortableToolStep['codeMode'] | undefined {
  if (!isRecord(value)) return undefined
  const code = clampText(value.code, 20_000) ?? ''
  const trace: NonNullable<PortableToolStep['codeMode']>['trace'] = []
  if (Array.isArray(value.trace)) {
    for (const raw of value.trace) {
      if (trace.length >= CHAT_TRANSFER_LIMITS.codeTraceSteps) break
      if (!isRecord(raw)) continue
      if (typeof raw.name !== 'string' || !TOOL_NAME_RE.test(raw.name)) continue
      const status = typeof raw.status === 'string' && CODE_TRACE_STATUSES.has(raw.status)
        ? raw.status as 'success' | 'failure'
        : 'success'
      const result = clampText(raw.result, 4_000) ?? ''
      const diff = clampText(raw.diff, CHAT_TRANSFER_LIMITS.toolStepChars)
      trace.push({ name: raw.name, status, result, ...(diff ? { diff } : {}) })
    }
  }
  if (!code && trace.length === 0) return undefined
  return { code, ...(trace.length > 0 ? { trace } : {}) }
}

function sanitizeToolSteps(
  value: unknown,
  availableEntries: Set<string>,
): { steps?: PortableToolStep[]; missingImages: number } {
  if (!Array.isArray(value)) return { missingImages: 0 }
  const steps: PortableToolStep[] = []
  let missingImages = 0
  for (const raw of value) {
    if (steps.length >= CHAT_TRANSFER_LIMITS.toolStepsPerMessage) break
    if (!isRecord(raw)) continue
    const type = raw.type === 'tool_result' || raw.type === 'steer' ? raw.type : 'tool_call'
    const step: PortableToolStep = {
      type,
      content: clampText(raw.content, CHAT_TRANSFER_LIMITS.toolStepChars) ?? '',
      timestamp: clampNumber(raw.timestamp, 0),
    }
    if (typeof raw.toolName === 'string' && TOOL_NAME_RE.test(raw.toolName)) step.toolName = raw.toolName
    const args = sanitizeArgs(raw.toolArgs)
    if (args) step.toolArgs = args
    const success = clampBool(raw.success)
    if (success !== undefined) step.success = success
    const diff = clampText(raw.diff, CHAT_TRANSFER_LIMITS.toolStepChars)
    if (diff) step.diff = diff
    if (typeof raw.callId === 'string' && CALL_ID_RE.test(raw.callId)) step.callId = raw.callId
    // Историческая подпись MCP-сервера — только для показа, никакого исполнения.
    if (typeof raw.serverName === 'string' && TOOL_NAME_RE.test(raw.serverName)) step.serverName = raw.serverName
    const visualAnalysis = sanitizeVisualAnalysis(raw.visualAnalysis)
    if (visualAnalysis) step.visualAnalysis = visualAnalysis
    const codeMode = sanitizeCodeMode(raw.codeMode)
    if (codeMode) step.codeMode = codeMode
    const images = sanitizeImageRefs(raw.images, availableEntries)
    missingImages += images.missing
    if (images.images) step.images = images.images
    if (type === 'steer') {
      const steer = sanitizeImageRefs(raw.steerAttachments, availableEntries)
      missingImages += steer.missing
      if (steer.images) step.steerAttachments = steer.images
    }
    // imageUrl/imagePaths НЕ переносим: это абсолютные пути чужой машины,
    // которые renderer мог бы загрузить как file:// → утечка локальных файлов.
    // Безопасная замена — images (байты в архиве + новые пути при импорте).
    steps.push(step)
  }
  return { steps: steps.length > 0 ? steps : undefined, missingImages }
}

function sanitizeIterations(
  value: unknown,
  availableEntries: Set<string>,
): { iterations?: PortableIteration[]; missingImages: number } {
  if (!Array.isArray(value)) return { missingImages: 0 }
  const iterations: PortableIteration[] = []
  let missingImages = 0
  for (const raw of value) {
    if (iterations.length >= CHAT_TRANSFER_LIMITS.iterations) break
    if (!isRecord(raw)) continue
    const iteration: PortableIteration = {
      textBefore: clampText(raw.textBefore, CHAT_TRANSFER_LIMITS.messageChars) ?? '',
      steps: [],
    }
    const label = clampText(raw.label, 120)
    if (label) iteration.label = label
    const thinking = clampText(raw.thinking, CHAT_TRANSFER_LIMITS.thinkingChars)
    if (thinking) iteration.thinking = thinking
    const thinkingMs = clampNumber(raw.thinkingMs, 0, 0)
    if (thinkingMs > 0) iteration.thinkingMs = thinkingMs
    const steps = sanitizeToolSteps(raw.steps, availableEntries)
    missingImages += steps.missingImages
    if (steps.steps) iteration.steps = steps.steps
    iterations.push(iteration)
  }
  return { iterations: iterations.length > 0 ? iterations : undefined, missingImages }
}

function sanitizeTodo(value: unknown): PortableTodoItem[] | undefined {
  if (!Array.isArray(value)) return undefined
  const todo: PortableTodoItem[] = []
  for (const raw of value) {
    if (todo.length >= 200) break
    if (!isRecord(raw)) continue
    const text = clampText(raw.text, 500)
    const status = typeof raw.status === 'string' && TODO_STATUSES.has(raw.status) ? raw.status : null
    if (!text || !status) continue
    todo.push({ text, status: status as PortableTodoItem['status'] })
  }
  return todo.length > 0 ? todo : undefined
}

function sanitizePlanData(value: unknown): PortablePlanData | undefined {
  if (!isRecord(value)) return undefined
  const title = clampText(value.title, 200)
  const content = clampText(value.content, CHAT_TRANSFER_LIMITS.messageChars)
  if (!title && !content) return undefined
  return {
    title: title ?? '',
    content: content ?? '',
    summary: clampText(value.summary, 2_000) ?? '',
    // filePath НЕ переносим: путь чужой машины, кнопка «открыть файл» не должна
    // вести за пределы проекта.
  }
}

function sanitizeCompactStats(value: unknown): PortableMessage['compactStats'] | undefined {
  if (!isRecord(value)) return undefined
  return {
    removedCount: clampNumber(value.removedCount, 0, 0),
    tokensBefore: clampNumber(value.tokensBefore, 0, 0),
    tokensAfter: clampNumber(value.tokensAfter, 0, 0),
    tokensSaved: clampNumber(value.tokensSaved, 0, 0),
  }
}

function sanitizeAttachments(
  value: unknown,
  availableEntries: Set<string>,
): { attachments?: PortableAttachmentMeta[]; missing: number } {
  if (!Array.isArray(value)) return { missing: 0 }
  const attachments: PortableAttachmentMeta[] = []
  let missing = 0
  for (const raw of value) {
    if (attachments.length >= CHAT_TRANSFER_LIMITS.attachmentsPerMessage) break
    if (!isRecord(raw)) continue
    const kind = typeof raw.kind === 'string' && PHYSICAL_ATTACHMENT_KINDS.has(raw.kind as PortableAttachmentKind)
      ? raw.kind as PortableAttachmentKind
      : null
    if (!kind) continue // skill/command/chat/project/mcp/plugin не переносим
    const meta: PortableAttachmentMeta = { kind, name: safeName(raw.name, 'attachment') }
    const mime = clampText(raw.mime, 120)
    if (mime) meta.mime = mime
    const size = clampNumber(raw.size, 0, 0)
    if (size > 0) meta.size = size
    const entry = typeof raw.entry === 'string' && ENTRY_RE.test(raw.entry) && availableEntries.has(raw.entry)
      ? raw.entry
      : undefined
    if (entry) meta.entry = entry
    else missing++
    attachments.push(meta)
  }
  return attachments.length > 0 ? { attachments, missing } : { missing: 0 }
}

function sanitizeAttachmentResult(value: unknown): PortableAttachmentResult | undefined {
  if (!isRecord(value)) return undefined
  const files: PortableAttachmentResult['files'] = []
  if (Array.isArray(value.files)) {
    for (const raw of value.files) {
      if (files.length >= 200) break
      if (!isRecord(raw)) continue
      const name = clampText(raw.name, CHAT_TRANSFER_LIMITS.nameChars)
      if (!name) continue
      files.push({
        name: safeName(name, 'file'),
        kind: clampText(raw.kind, 40) ?? 'file',
        status: clampText(raw.status, 40) ?? 'skipped',
        size: clampNumber(raw.size, 0, 0) || undefined,
        detail: clampText(raw.detail, 2_000),
        description: clampText(raw.description, 2_000),
      })
    }
  }
  return {
    files,
    totalProcessed: clampNumber(value.totalProcessed, files.length, 0),
    totalErrors: clampNumber(value.totalErrors, 0, 0),
    totalImages: clampNumber(value.totalImages, 0, 0),
    ms: clampNumber(value.ms, 0, 0),
    hasErrors: value.hasErrors === true,
  }
}

function sanitizeSlashCommand(value: unknown): { name: string; args: string } | undefined {
  if (!isRecord(value)) return undefined
  const name = typeof value.name === 'string' ? value.name : ''
  // Только служебные разделители самой ленты (отображение). Любая другая
  // «команда» из архива не должна притворяться действием приложения.
  if (!SLASH_COMMAND_ALLOWLIST.has(name)) return undefined
  return { name, args: clampText(value.args, 2_000) ?? '' }
}

/**
 * Reply-цитаты сообщения.
 *
 * Текст цитаты персистится в БД (messages.reply_to) на момент ответа, поэтому
 * цитата переносится даже тогда, когда сообщение-цель удалено/не попало в
 * архив: тогда index = undefined и остаётся исторический снимок текста.
 * Индекс цели валиден только «назад» и только на user/assistant.
 */
function sanitizeReplyQuotes(
  value: unknown,
  rawMessages: unknown[],
  index: number,
): PortableReplyQuote[] | undefined {
  if (!Array.isArray(value)) return undefined
  const quotes: PortableReplyQuote[] = []
  for (const raw of value) {
    if (quotes.length >= CHAT_TRANSFER_LIMITS.replyQuotesPerMessage) break
    if (!isRecord(raw)) continue
    const role = raw.role === 'user' || raw.role === 'assistant' ? raw.role : null
    if (!role) continue
    const quote: PortableReplyQuote = {
      role,
      content: clampText(raw.content, CHAT_TRANSFER_LIMITS.replyQuoteChars) ?? '',
    }
    const count = clampNumber(raw.attachmentsCount, 0, 0)
    if (count > 0) quote.attachmentsCount = count
    const target = raw.index
    if (typeof target === 'number' && Number.isInteger(target) && target >= 0 && target < index) {
      const targetRole = (rawMessages[target] as Record<string, unknown> | undefined)?.role
      if (targetRole === 'user' || targetRole === 'assistant') quote.index = target
    }
    quotes.push(quote)
  }
  return quotes.length > 0 ? quotes : undefined
}

/** v1-совместимость: единственная цитата из replyToIndex (снимок берём из цели). */
function replyQuotesFromLegacyIndex(
  value: unknown,
  rawMessages: unknown[],
  index: number,
): PortableReplyQuote[] | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value >= index) return undefined
  const target = rawMessages[value] as Record<string, unknown> | undefined
  if (!target || (target.role !== 'user' && target.role !== 'assistant')) return undefined
  return [{
    role: target.role,
    content: clampText(target.content, CHAT_TRANSFER_LIMITS.replyQuoteChars) ?? '',
    index: value,
  }]
}

// ── Parser / validator ───────────────────────────────────────────────────────

/**
 * Полная валидация и нормализация манифеста.
 *
 * @param raw              распарсенный chat.json (недоверенный)
 * @param availableEntries имена файлов, реально присутствующих в архиве
 *                         (см. chatTransfer.ipc). Вложения без записи в архиве
 *                         остаются как «missing» и считаются в счётчике.
 */
export function parsePortableArchive(
  raw: unknown,
  availableEntries: Iterable<string> = [],
): ChatArchiveParseResult {
  if (!isRecord(raw)) return { ok: false, error: 'Файл повреждён: chat.json не является объектом.' }
  if (raw.format !== CHAT_TRANSFER_FORMAT) {
    return { ok: false, error: 'Это не файл чата Syntee Helper (.syntee-chat).' }
  }
  const version = typeof raw.version === 'number' && Number.isFinite(raw.version) ? Math.round(raw.version) : -1
  if (version < 1) return { ok: false, error: 'В файле не указана версия формата.' }
  if (version > CHAT_TRANSFER_VERSION) {
    return {
      ok: false,
      error: `Файл создан более новой версией Syntee Helper (формат v${version}, поддерживается v${CHAT_TRANSFER_VERSION}). Обновите приложение.`,
    }
  }

  const chatRaw = isRecord(raw.chat) ? raw.chat : undefined
  if (!chatRaw) return { ok: false, error: 'Файл повреждён: отсутствует блок chat.' }
  if (!Array.isArray(raw.messages)) return { ok: false, error: 'Файл повреждён: отсутствует список сообщений.' }
  if (raw.messages.length > CHAT_TRANSFER_LIMITS.messages) {
    return { ok: false, error: `Слишком много сообщений (${raw.messages.length} > ${CHAT_TRANSFER_LIMITS.messages}).` }
  }

  const entries = new Set<string>(availableEntries)
  const now = Date.now()
  // Часы машины-источника могут врать (или быть выставлены намеренно): не
  // даём архиву уехать в будущее и переставить порядок в сайдбаре.
  const maxTs = now + 24 * 60 * 60 * 1000
  const createdAt = clampNumber(chatRaw.createdAt, now, MIN_TS, maxTs)
  const updatedAt = clampNumber(chatRaw.updatedAt, createdAt, createdAt, maxTs)

  const chat: PortableChatMeta = {
    title: clampText(chatRaw.title, CHAT_TRANSFER_LIMITS.titleChars) ?? 'Импортированный чат',
    mode: chatRaw.mode === 'work' ? 'work' : 'code',
    createdAt,
    updatedAt,
    isPinned: chatRaw.isPinned === true,
  }
  const projectName = clampText(chatRaw.projectName, CHAT_TRANSFER_LIMITS.projectNameChars)
  if (projectName) chat.projectName = projectName
  const workingMemory = clampText(chatRaw.workingMemory, CHAT_TRANSFER_LIMITS.workingMemoryChars)
  if (workingMemory) chat.workingMemory = workingMemory
  const summary = clampText(chatRaw.summary, CHAT_TRANSFER_LIMITS.summaryChars)
  if (summary) chat.summary = summary

  const messages: PortableMessage[] = []
  let missingAttachmentCount = 0
  let missingImageCount = 0
  for (let index = 0; index < raw.messages.length; index++) {
    const rawMessage = raw.messages[index]
    if (!isRecord(rawMessage)) return { ok: false, error: `Сообщение №${index + 1} повреждено.` }
    const role = rawMessage.role
    if (role !== 'user' && role !== 'assistant' && role !== 'system') {
      return { ok: false, error: `Сообщение №${index + 1}: неизвестная роль.` }
    }
    if (typeof rawMessage.content !== 'string') {
      return { ok: false, error: `Сообщение №${index + 1}: отсутствует текст.` }
    }
    const message: PortableMessage = {
      role,
      content: clampText(rawMessage.content, CHAT_TRANSFER_LIMITS.messageChars) ?? '',
      createdAt: clampNumber(rawMessage.createdAt, createdAt + index, MIN_TS, maxTs),
    }
    if (rawMessage.isPinned === true) message.isPinned = true
    if (typeof rawMessage.model === 'string' && MODEL_RE.test(rawMessage.model)) message.model = rawMessage.model
    const thinking = clampText(rawMessage.thinking, CHAT_TRANSFER_LIMITS.thinkingChars)
    if (thinking) message.thinking = thinking
    const thinkingMs = clampNumber(rawMessage.thinkingMs, 0, 0)
    if (thinkingMs > 0) message.thinkingMs = thinkingMs
    const slashCommand = sanitizeSlashCommand(rawMessage.slashCommand)
    if (slashCommand) message.slashCommand = slashCommand
    const iterations = sanitizeIterations(rawMessage.iterations, entries)
    missingImageCount += iterations.missingImages
    if (iterations.iterations) message.iterations = iterations.iterations
    const planData = sanitizePlanData(rawMessage.planData)
    if (planData) message.planData = planData
    const todo = sanitizeTodo(rawMessage.todo)
    if (todo) message.todo = todo
    if (slashCommand?.name === 'compact') {
      const compactSummary = clampText(rawMessage.compactSummary, CHAT_TRANSFER_LIMITS.summaryChars)
      if (compactSummary) message.compactSummary = compactSummary
      const compactStats = sanitizeCompactStats(rawMessage.compactStats)
      if (compactStats) message.compactStats = compactStats
    }
    const { attachments, missing } = sanitizeAttachments(rawMessage.attachments, entries)
    missingAttachmentCount += missing
    if (attachments) message.attachments = attachments
    const images = sanitizeImageRefs(rawMessage.images, entries)
    missingImageCount += images.missing
    if (images.images) message.images = images.images
    const attachmentResult = sanitizeAttachmentResult(rawMessage.attachmentResult)
    if (attachmentResult && attachmentResult.files.length > 0) message.attachmentResult = attachmentResult
    const replyQuotes = sanitizeReplyQuotes(rawMessage.replyQuotes, raw.messages, index)
      ?? replyQuotesFromLegacyIndex(rawMessage.replyToIndex, raw.messages, index)
    if (replyQuotes) {
      message.replyQuotes = replyQuotes
      // Поле v1 оставляем заполненным: старые сборки и старые тесты читают его.
      const firstIndex = replyQuotes.find(quote => typeof quote.index === 'number')?.index
      if (typeof firstIndex === 'number') message.replyToIndex = firstIndex
    }
    // System-сообщения из архива — ТОЛЬКО отображение: в AI-контекст они не
    // попадают (иначе чужой текст получил бы авторитет системной инструкции).
    if (role === 'system') message.hiddenFromContext = true
    else if (rawMessage.hiddenFromContext === true) message.hiddenFromContext = true
    messages.push(message)
  }

  return {
    ok: true,
    archive: { format: CHAT_TRANSFER_FORMAT, version: CHAT_TRANSFER_VERSION, exportedAt: clampNumber(raw.exportedAt, now), chat, messages },
    missingAttachmentCount,
    missingImageCount,
  }
}

// ── Safe file/folder names for native dialogs ────────────────────────────────

function safeDialogBase(input: string | undefined, fallback: string, maxChars: number): string {
  // Только последний сегмент: defaultPath с сепараторами увёл бы диалог в
  // другую папку, а имя папки проекта обязано быть basename.
  const segment = (input ?? '').split(/[\\/]/).pop() ?? ''
  const cleaned = stripControl(segment)
    .replace(/[<>:"/\\|?*]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    // Windows: имена не могут заканчиваться точкой/пробелом.
    .replace(/[. ]+$/g, '')
  const limited = cleaned.slice(0, maxChars).trim()
  return limited.length > 0 ? limited : fallback
}

/** Имя по умолчанию для native save dialog экспорта. */
export function portableArchiveFileName(title: string | undefined): string {
  return `${safeDialogBase(title, 'syntee-chat', 80)}.${CHAT_TRANSFER_EXTENSION}`
}

/** Безопасное имя новой папки проекта для импорта (только basename). */
export function portableProjectFolderName(projectName: string | undefined, title: string | undefined): string {
  const base = safeDialogBase(projectName ?? title, 'imported-chat', 60)
  // Точка в начале/имя '.'/'..' невозможны после sanitize, но проверим явно.
  if (base === '.' || base === '..') return 'imported-chat'
  return base
}