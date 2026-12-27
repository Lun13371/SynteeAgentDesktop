/**
 * projectExperience.ts — обучение на подтверждённом опыте проекта.
 *
 * Практика проекта (короткая команда, которая уже успешно работала) попадает
 * в память только после повторяющихся успехов в разных чатах проекта. Один
 * провал той же практики снижает счёт и снимает её с выдачи (contradicted),
 * пока новые успехи снова не подтвердят её. Никаких дополнительных LLM-вызовов:
 * всё выводится из agent_logs детерминированно.
 *
 * Безопасность:
 *  - пишем/читаем только по project_id, подтверждённому строкой чата;
 *  - инкогнито-чаты и чужие проекты игнорируются;
 *  - сырые аргументы и результаты команд не сохраняются — только короткая
 *    сигнатура команды, прошедшая проверку на секреты.
 *
 * Адаптивный профиль инструментов `projectToolProfile` читает историю вызовов
 * проекта и возвращает неядровые встроенные инструменты, которые в этом
 * проекте почти не используются — кандидатов на deferred discovery.
 */

import type Database from 'better-sqlite3'
import { getDB } from '../db/handle'
import { OPTIONAL_TOOL_GROUPS, PROTECTED_CORE_TOOLS } from '../../shared/toolSettings'

export type ProjectPracticeStatus = 'candidate' | 'verified' | 'contradicted'

export interface ProjectPractice {
  projectId: string
  key: string
  kind: 'command'
  title: string
  content: string
  tool: string | null
  successCount: number
  failureCount: number
  sessionCount: number
  score: number
  confidence: number
  status: ProjectPracticeStatus
  updatedAt: number
}

export interface LearnProjectExperienceResult {
  projectId: string | null
  processedLogs: number
  updated: number
  verified: number
  penalized: number
  skipped?: 'invalid-project' | 'unbound-chat' | 'incognito' | 'project-mismatch' | 'error'
  error?: string
}

export interface CommandPractice {
  key: string
  title: string
  content: string
}

/** Сколько успехов и в скольких чатах нужно для подтверждения практики. */
export const PRACTICE_MIN_SUCCESSES = 2
export const PRACTICE_MIN_SESSIONS = 2
/** Вес одного противоречащего провала в score (2 успеха = 4, 1 провал = -2). */
export const PRACTICE_FAILURE_WEIGHT = 2
const PRACTICE_MAX_VERIFIED = 8
const PRACTICE_STORED_CHATS_CAP = 100
const PRACTICE_MAX_TITLE_CHARS = 80
const PRACTICE_MAX_CONTENT_CHARS = 200

/** Порог «достаточно истории» для адаптивного профиля инструментов. */
export const TOOL_PROFILE_MIN_EVENTS = 20
export const TOOL_PROFILE_MIN_CHATS = 2
/** Редко используемый инструмент: не чаще одного вызова (при большой истории — 2%). */
export const TOOL_PROFILE_RARE_MAX_CALLS = 1
export const TOOL_PROFILE_RARE_RATIO = 0.02

/** Служебные встроенные инструменты, которые нельзя откладывать в discovery. */
export const NON_DEFERRABLE_BUILTINS = new Set(['discover_mcp_tools', 'read_mcp_result'])

// ─── Секреты и санитизация ───────────────────────────────────────────────────

const SENSITIVE_KEY = '(?:password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|auth(?:orization)?|cookie|credential|bearer|session)'
const SECRET_PATTERNS: RegExp[] = [
  new RegExp(`(?:^|\\s)${SENSITIVE_KEY}[\\w-]*\\s*[:=]\\s*\\S+`, 'i'),
  new RegExp(`(?:^|\\s)--?(?:password|passwd|pwd|secret|token|api[-_]?key|apikey|access[-_]?key|auth(?:orization)?|cookie|credential)[\\w-]*(?:\\s+|=)\\S+`, 'i'),
  /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[A-Z0-9]{12,}|AIza[A-Za-z0-9_-]{20,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{8,}/i,
  /https?:\/\/[^\s/:@]+:[^\s/@]+@/i,
  /[A-Za-z0-9_]*(?:password|secret|token|api[_-]?key)[A-Za-z0-9_]*\s*=\s*['"]?[^\s'"]+/i,
]

/** Грубая, но консервативная проверка: при подозрении на секрет практику не пишем. */
export function containsSecretLike(value: string): boolean {
  if (!value) return false
  return SECRET_PATTERNS.some(re => re.test(value))
}

function stripControlChars(value: string): string {
  let out = ''
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    out += code < 32 || code === 127 ? ' ' : value[i]
  }
  return out
}

function hasDisallowedControl(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if ((code < 32 && code !== 9) || code === 127) return true
  }
  return false
}

/** Короткий однострочный текст без секретов; пустая строка = текст отклонён. */
export function sanitizePracticeText(value: string, maxChars = PRACTICE_MAX_CONTENT_CHARS): string {
  if (typeof value !== 'string') return ''
  const clean = stripControlChars(value)
    .replace(/\s+/g, ' ')
    .replace(/`/g, '')
    .trim()
  if (!clean || containsSecretLike(clean)) return ''
  const limit = Math.max(1, maxChars)
  if (clean.length <= limit) return clean
  return `${clean.slice(0, Math.max(0, limit - 1)).trimEnd()}…`
}

// ─── Нормализация проверенной команды ────────────────────────────────────────

const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun'])
const NPX_RUNNERS = new Set(['npx', 'pnpx', 'bunx'])
const RUN_WRAPPERS = new Set(['uv', 'poetry', 'pipenv'])
const SHELL_RUNNERS = new Set(['bash', 'sh', 'zsh'])
const SCRIPT_RUNNERS = new Set(['node', 'deno', 'ruby', 'php'])
const SUBCOMMAND_RUNNERS = new Set([
  'cargo', 'go', 'dotnet', 'make', 'gradle', 'gradlew', 'mvn', 'mvnw',
  'flutter', 'swift', 'mix', 'just', 'task', 'composer', 'pip', 'pip3',
])
const DIRECT_RUNNERS = new Set([
  'pytest', 'py.test', 'tsc', 'eslint', 'prettier', 'vitest', 'jest', 'playwright',
  'cypress', 'ruff', 'mypy', 'pyright', 'biome', 'stylelint', 'oxlint', 'rspec', 'rake',
])
const NPX_SUBCOMMANDS = new Set(['run', 'test', 'build', 'dev', 'start', 'check', 'lint', 'exec'])
const SCRIPT_PATH_RE = /\.(?:sh|ps1|cmd|bat|mjs|cjs|js|ts|py|rb|php)$/i

function baseRunner(token: string): string {
  return token.replace(/^.*[\\/]/, '').toLowerCase().replace(/\.(?:exe|cmd|bat|ps1|sh|mjs|cjs|js)$/i, '')
}

function cleanToken(token: string): string {
  const unquoted = token.replace(/^["']|["']$/g, '')
  return unquoted.replace(/\\/g, '/')
}

function isScriptPath(token: string): boolean {
  return /^\.{0,2}[\\/]/.test(token) || SCRIPT_PATH_RE.test(token)
}

function finishCommand(signature: string): CommandPractice | null {
  const normalized = signature.replace(/\s+/g, ' ').trim()
  if (!normalized) return null
  const title = sanitizePracticeText(normalized, PRACTICE_MAX_TITLE_CHARS)
  if (!title) return null
  return {
    key: `command:${title.toLowerCase()}`,
    title,
    content: `Проверенная команда: ${title}`,
  }
}

/**
 * Превращает сырую команду run_command в короткую безопасную сигнатуру.
 * В память попадает только исполняемый раннер и значимая подкоманда/скрипт:
 * аргументы (пути, grep-паттерны, флаги, токены) не сохраняются.
 */
export function normalizeCommandPractice(rawCommand: string): CommandPractice | null {
  if (typeof rawCommand !== 'string') return null
  if (rawCommand.length > 2000 || hasDisallowedControl(rawCommand)) return null
  if (containsSecretLike(rawCommand)) return null

  const trimmed = rawCommand.replace(/[\t ]+/g, ' ').replace(/[;&|<>]/g, ' ').trim()
  if (!trimmed) return null
  const allTokens = (trimmed.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map(cleanToken).filter(Boolean)
  // Безопасные env-префиксы (NODE_ENV=test и т.п.) не мешают раннеру.
  while (allTokens.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(allTokens[0])) allTokens.shift()
  if (allTokens.length === 0) return null

  const first = allTokens[0]
  const runner = baseRunner(first)
  const rest = allTokens.slice(1)
  const nonFlags = rest.filter(t => !t.startsWith('-') && !/^\/[A-Za-z]/.test(t))

  if (PACKAGE_MANAGERS.has(runner)) {
    const action = nonFlags[0]
    if (!action) return finishCommand(runner)
    if (action === 'run' || action === 'run-script') {
      return nonFlags[1] ? finishCommand(`${runner} run ${nonFlags[1]}`) : finishCommand(`${runner} run`)
    }
    return finishCommand(`${runner} ${action}`)
  }

  if (NPX_RUNNERS.has(runner)) {
    const pkg = nonFlags[0]
    if (!pkg) return null
    const next = nonFlags[1]
    return finishCommand(next && NPX_SUBCOMMANDS.has(next) ? `${runner} ${pkg} ${next}` : `${runner} ${pkg}`)
  }

  if (RUN_WRAPPERS.has(runner)) {
    const wrapped = nonFlags.slice(0, 2)
    return finishCommand(wrapped.length > 0 ? `${runner} ${wrapped.join(' ')}` : runner)
  }

  if (runner === 'python' || runner === 'python3' || runner === 'py') {
    const mIndex = allTokens.findIndex(t => t === '-m')
    if (mIndex >= 0 && allTokens[mIndex + 1]) return finishCommand(`${runner} -m ${allTokens[mIndex + 1]}`)
    return nonFlags[0] ? finishCommand(`${runner} ${nonFlags[0]}`) : null
  }

  if (SHELL_RUNNERS.has(runner)) {
    return nonFlags[0] ? finishCommand(`${runner} ${nonFlags[0]}`) : null
  }

  if (runner === 'powershell' || runner === 'pwsh') {
    const fileIndex = allTokens.findIndex(t => /^-(?:file|f)$/i.test(t))
    if (fileIndex >= 0 && allTokens[fileIndex + 1]) return finishCommand(`${runner} -File ${allTokens[fileIndex + 1]}`)
    return null
  }

  if (runner === 'node') {
    if (allTokens.includes('--test')) return finishCommand('node --test')
    return nonFlags[0] ? finishCommand(`node ${nonFlags[0]}`) : null
  }

  if (runner === 'bundle') {
    if (nonFlags[0] === 'exec' && nonFlags[1]) return finishCommand(`bundle exec ${nonFlags[1]}`)
    return nonFlags[0] ? finishCommand(`bundle ${nonFlags[0]}`) : null
  }

  if (runner === 'php' && nonFlags[0] === 'artisan' && nonFlags[1]) {
    return finishCommand(`php artisan ${nonFlags[1]}`)
  }

  if (SUBCOMMAND_RUNNERS.has(runner)) {
    const sub = nonFlags[0]
    const displayRunner = runner === 'mvnw' || runner === 'gradlew' ? first.replace(/\\/g, '/') : runner
    return sub ? finishCommand(`${displayRunner} ${sub}`) : finishCommand(displayRunner)
  }

  if (DIRECT_RUNNERS.has(runner) || SCRIPT_RUNNERS.has(runner)) {
    if (SCRIPT_RUNNERS.has(runner)) {
      return nonFlags[0] ? finishCommand(`${runner} ${nonFlags[0]}`) : null
    }
    return finishCommand(runner)
  }

  // Пользовательский скрипт проекта: ./scripts/test.sh, tools/check.ps1 и т.п.
  if (isScriptPath(first)) return finishCommand(first)

  return null
}

// ─── Схема и работа с БД ────────────────────────────────────────────────────

interface StoredPracticeRow {
  project_id: string
  key: string
  kind: string
  title: string
  content: string
  tool: string | null
  success_count: number
  failure_count: number
  session_count: number
  chat_ids: string
  score: number
  confidence: number
  status: string
  first_seen_at: number
  last_seen_at: number
  last_success_at: number | null
  last_failure_at: number | null
  updated_at: number
}

let ensuredFor: Database.Database | null = null

function ensureSchema(db: Database.Database): void {
  if (ensuredFor === db) return
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_experience (
      project_id      TEXT NOT NULL,
      key             TEXT NOT NULL,
      kind            TEXT NOT NULL,
      title           TEXT NOT NULL,
      content         TEXT NOT NULL,
      tool            TEXT,
      success_count   INTEGER NOT NULL DEFAULT 0,
      failure_count   INTEGER NOT NULL DEFAULT 0,
      session_count   INTEGER NOT NULL DEFAULT 0,
      chat_ids        TEXT NOT NULL DEFAULT '[]',
      score           REAL NOT NULL DEFAULT 0,
      confidence      REAL NOT NULL DEFAULT 0,
      status          TEXT NOT NULL DEFAULT 'candidate',
      first_seen_at   INTEGER NOT NULL,
      last_seen_at    INTEGER NOT NULL,
      last_success_at INTEGER,
      last_failure_at INTEGER,
      updated_at      INTEGER NOT NULL,
      PRIMARY KEY (project_id, key)
    );
    CREATE INDEX IF NOT EXISTS idx_project_experience_status
      ON project_experience(project_id, status, score DESC, last_success_at DESC);

    CREATE TABLE IF NOT EXISTS project_experience_learned_logs (
      log_id     TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      learned_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_project_experience_learned_at
      ON project_experience_learned_logs(learned_at);
  `)
  ensuredFor = db
}

function validProjectId(db: Database.Database, projectId: string | undefined): string | null {
  if (!projectId || typeof projectId !== 'string') return null
  try {
    const row = db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId) as { id: string } | undefined
    return row?.id ?? null
  } catch {
    return null
  }
}

type BindingResult =
  | { ok: true; projectId: string; chatId: string }
  | { ok: false; reason: 'invalid-project' | 'unbound-chat' | 'incognito' | 'project-mismatch' }

/** Привязка к проекту определяется только по строке чата в БД. */
function resolveChatBinding(db: Database.Database, projectId?: string, chatId?: string): BindingResult {
  if (!chatId) return { ok: false, reason: 'unbound-chat' }
  const chat = db.prepare('SELECT * FROM chats WHERE id = ?').get(chatId) as Record<string, unknown> | undefined
  if (!chat) return { ok: false, reason: 'unbound-chat' }
  if (chat.is_incognito === 1 || chat.is_incognito === true) return { ok: false, reason: 'incognito' }
  const chatProject = typeof chat.project_id === 'string' ? chat.project_id : null
  if (!chatProject) return { ok: false, reason: 'unbound-chat' }
  if (projectId && projectId !== chatProject) return { ok: false, reason: 'project-mismatch' }
  const verified = validProjectId(db, chatProject)
  if (!verified) return { ok: false, reason: 'invalid-project' }
  return { ok: true, projectId: verified, chatId }
}

function parseChatIds(raw: unknown): string[] {
  try {
    const parsed = JSON.parse(String(raw ?? '[]'))
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string' && id.length > 0) : []
  } catch {
    return []
  }
}

function rowToPractice(row: StoredPracticeRow): ProjectPractice {
  return {
    projectId: row.project_id,
    key: row.key,
    kind: 'command',
    title: row.title,
    content: row.content,
    tool: row.tool,
    successCount: Number(row.success_count) || 0,
    failureCount: Number(row.failure_count) || 0,
    sessionCount: Number(row.session_count) || 0,
    score: Number(row.score) || 0,
    confidence: Number(row.confidence) || 0,
    status: row.status as ProjectPracticeStatus,
    updatedAt: Number(row.updated_at) || 0,
  }
}

function deriveStatus(success: number, failure: number, sessions: number, score: number): ProjectPracticeStatus {
  const total = success + failure
  const rate = total > 0 ? success / total : 0
  if (failure > 0 && (failure >= success || rate < 0.5)) return 'contradicted'
  if (success >= PRACTICE_MIN_SUCCESSES && sessions >= PRACTICE_MIN_SESSIONS && score >= 1 && rate >= 0.7) return 'verified'
  return 'candidate'
}

function applyEvidence(
  db: Database.Database,
  projectId: string,
  practice: CommandPractice,
  success: boolean,
  chatId: string,
  eventAt: number,
  now: number,
): { status: ProjectPracticeStatus; penalized: boolean } | null {
  const existing = db.prepare('SELECT * FROM project_experience WHERE project_id = ? AND key = ?')
    .get(projectId, practice.key) as StoredPracticeRow | undefined
  if (!existing && !success) return null

  let successCount = Number(existing?.success_count) || 0
  let failureCount = Number(existing?.failure_count) || 0
  let chatIds = parseChatIds(existing?.chat_ids)
  let lastSuccessAt = existing?.last_success_at ?? null
  let lastFailureAt = existing?.last_failure_at ?? null

  if (success) {
    successCount++
    if (!chatIds.includes(chatId)) chatIds.push(chatId)
    if (chatIds.length > PRACTICE_STORED_CHATS_CAP) chatIds = chatIds.slice(-PRACTICE_STORED_CHATS_CAP)
    lastSuccessAt = Math.max(lastSuccessAt ?? 0, eventAt)
  } else {
    failureCount++
    lastFailureAt = Math.max(lastFailureAt ?? 0, eventAt)
  }

  const sessions = chatIds.length
  const score = successCount - PRACTICE_FAILURE_WEIGHT * failureCount
  const total = successCount + failureCount
  const confidence = Math.max(0, Math.min(1, (successCount - 1.5 * failureCount) / Math.max(1, total)))
  const status = deriveStatus(successCount, failureCount, sessions, score)
  const firstSeen = existing ? Number(existing.first_seen_at) : eventAt
  const lastSeen = Math.max(Number(existing?.last_seen_at ?? eventAt), eventAt)
  const title = sanitizePracticeText(existing?.title ?? practice.title, PRACTICE_MAX_TITLE_CHARS) || practice.title
  const content = sanitizePracticeText(existing?.content ?? practice.content, PRACTICE_MAX_CONTENT_CHARS) || practice.content

  db.prepare(`
    INSERT INTO project_experience (
      project_id, key, kind, title, content, tool, success_count, failure_count,
      session_count, chat_ids, score, confidence, status,
      first_seen_at, last_seen_at, last_success_at, last_failure_at, updated_at
    ) VALUES (?, ?, 'command', ?, ?, 'run_command', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(project_id, key) DO UPDATE SET
      title = excluded.title,
      content = excluded.content,
      tool = excluded.tool,
      success_count = excluded.success_count,
      failure_count = excluded.failure_count,
      session_count = excluded.session_count,
      chat_ids = excluded.chat_ids,
      score = excluded.score,
      confidence = excluded.confidence,
      status = excluded.status,
      first_seen_at = excluded.first_seen_at,
      last_seen_at = excluded.last_seen_at,
      last_success_at = excluded.last_success_at,
      last_failure_at = excluded.last_failure_at,
      updated_at = excluded.updated_at
  `).run(
    projectId, practice.key, title, content,
    successCount, failureCount, sessions, JSON.stringify(chatIds),
    score, confidence, status, firstSeen, lastSeen, lastSuccessAt, lastFailureAt, now,
  )

  return { status, penalized: !success }
}

interface RawLogRow {
  id: string
  chat_id: string | null
  type: string | null
  tool: string | null
  args: string | null
  result: string | null
  error: string | null
  created_at: number | null
}

function parseCommandArg(argsRaw: unknown): string | null {
  if (typeof argsRaw !== 'string' || !argsRaw) return null
  try {
    const args = JSON.parse(argsRaw) as { command?: unknown }
    return typeof args?.command === 'string' ? args.command : null
  } catch {
    return null
  }
}

function readUnprocessedLogs(db: Database.Database, chatId: string, limit: number): RawLogRow[] {
  return db.prepare(`
    SELECT l.id, l.chat_id, l.type, l.tool, l.args, l.result, l.error, l.created_at
    FROM agent_logs l
    LEFT JOIN project_experience_learned_logs pl ON pl.log_id = l.id
    WHERE l.chat_id = ? AND pl.log_id IS NULL
    ORDER BY l.created_at ASC, l.id ASC
    LIMIT ?
  `).all(chatId, limit) as RawLogRow[]
}

// ─── Обучение из agent_logs ──────────────────────────────────────────────────

/**
 * Обрабатывает ещё не учтённые agent_logs чата и обновляет практики проекта.
 * Повторный вызов с теми же логами безопасен: каждый log_id учитывается один раз.
 * Никаких LLM-вызовов; привязка проекта проверяется по чату.
 */
export function learnProjectExperienceFromLogs(params: {
  projectId?: string
  chatId?: string
  limit?: number
  now?: number
}): LearnProjectExperienceResult {
  const now = params.now ?? Date.now()
  let processedLogs = 0
  let updated = 0
  let verified = 0
  let penalized = 0
  try {
    const db = getDB()
    ensureSchema(db)
    const binding = resolveChatBinding(db, params.projectId, params.chatId)
    if (!binding.ok) {
      return { projectId: null, processedLogs, updated, verified, penalized, skipped: binding.reason }
    }

    const limit = Math.max(1, Math.min(2000, Math.floor(params.limit ?? 500)))
    const logs = readUnprocessedLogs(db, binding.chatId, limit)
    const markLearned = db.prepare(
      'INSERT OR IGNORE INTO project_experience_learned_logs (log_id, project_id, learned_at) VALUES (?, ?, ?)',
    )
    const pruneLearned = db.prepare('DELETE FROM project_experience_learned_logs WHERE learned_at < ?')

    for (const log of logs) {
      const tool = log.tool
      if (log.type === 'tool_call' && tool === 'run_command') {
        const rawCommand = parseCommandArg(log.args)
        const practice = rawCommand ? normalizeCommandPractice(rawCommand) : null
        if (practice) {
          const success = !(typeof log.error === 'string' && log.error.trim().length > 0)
          const eventAt = Number(log.created_at) || now
          const applied = applyEvidence(db, binding.projectId, practice, success, binding.chatId, eventAt, now)
          if (applied) {
            updated++
            if (applied.status === 'verified' && success) verified++
            if (applied.penalized) penalized++
          }
        }
      }
      if (log.id) {
        markLearned.run(log.id, binding.projectId, now)
        processedLogs++
      }
    }

    // Маркеры старше 30 дней не нужны: agent_logs чистятся через 14 дней.
    pruneLearned.run(now - 30 * 24 * 60 * 60 * 1000)
    return { projectId: binding.projectId, processedLogs, updated, verified, penalized }
  } catch (e) {
    return {
      projectId: params.projectId ?? null,
      processedLogs, updated, verified, penalized,
      skipped: 'error',
      error: (e as Error).message,
    }
  }
}

/** Противоречащее свидетельство практики (например, из внешнего guard'а). */
export function penalizeProjectPractice(
  projectId: string,
  key: string,
  now = Date.now(),
): boolean {
  try {
    if (!projectId || !key) return false
    const db = getDB()
    ensureSchema(db)
    if (!validProjectId(db, projectId)) return false
    const row = db.prepare('SELECT * FROM project_experience WHERE project_id = ? AND key = ?')
      .get(projectId, key) as StoredPracticeRow | undefined
    if (!row) return false
    const successCount = Number(row.success_count) || 0
    const failureCount = (Number(row.failure_count) || 0) + 1
    const sessions = Number(row.session_count) || 0
    const score = successCount - PRACTICE_FAILURE_WEIGHT * failureCount
    const total = successCount + failureCount
    const confidence = Math.max(0, Math.min(1, (successCount - 1.5 * failureCount) / Math.max(1, total)))
    const status = deriveStatus(successCount, failureCount, sessions, score)
    db.prepare(`
      UPDATE project_experience
      SET failure_count = ?, score = ?, confidence = ?, status = ?, last_failure_at = ?, updated_at = ?
      WHERE project_id = ? AND key = ?
    `).run(failureCount, score, confidence, status, now, now, projectId, key)
    return true
  } catch {
    return false
  }
}

// ─── Чтение подтверждённого опыта ───────────────────────────────────────────

/** Только verified-практики проекта (candidate/contradicted не попадают в контекст). */
export function getProjectPractices(projectId: string, limit = PRACTICE_MAX_VERIFIED): ProjectPractice[] {
  try {
    if (!projectId) return []
    const db = getDB()
    ensureSchema(db)
    if (!validProjectId(db, projectId)) return []
    const cap = Math.max(1, Math.min(PRACTICE_MAX_VERIFIED * 2, Math.floor(limit)))
    const rows = db.prepare(`
      SELECT * FROM project_experience
      WHERE project_id = ? AND status = 'verified'
      ORDER BY score DESC, last_success_at DESC, key ASC
      LIMIT ?
    `).all(projectId, cap) as StoredPracticeRow[]
    return rows
      .map(rowToPractice)
      .filter(p => !containsSecretLike(p.content) && !containsSecretLike(p.title))
  } catch {
    return []
  }
}

/**
 * Короткий блок для системного промпта (без заголовка таблицы, если практик нет).
 * Возвращает '' при отсутствии подтверждённых практик или нехватке места.
 */
export function formatProjectExperience(projectId: string, maxChars = 600): string {
  const limit = Math.max(80, Math.min(2000, Math.floor(maxChars)))
  const practices = getProjectPractices(projectId)
  if (practices.length === 0) return ''
  const lines = ['Проверенные практики проекта:']
  let used = lines[0].length
  for (const practice of practices) {
    const line = `- ${practice.content}`
    if (used + 1 + line.length > limit) break
    lines.push(line)
    used += 1 + line.length
  }
  return lines.length > 1 ? lines.join('\n') : ''
}

// ─── Адаптивный профиль инструментов ────────────────────────────────────────

const OPTIONAL_BUILTIN_TOOLS: string[] = (() => {
  const core = new Set<string>(PROTECTED_CORE_TOOLS)
  const names = new Set<string>()
  for (const group of OPTIONAL_TOOL_GROUPS) {
    for (const tool of group.tools) {
      if (!core.has(tool.name) && !NON_DEFERRABLE_BUILTINS.has(tool.name)) names.add(tool.name)
    }
  }
  return [...names].sort()
})()

function chatHasIncognitoColumn(db: Database.Database): boolean {
  try {
    const cols = db.prepare('PRAGMA table_info(chats)').all() as Array<{ name: string }>
    return cols.some(c => c.name === 'is_incognito')
  } catch {
    return false
  }
}

/**
 * Возвращает имена неядровых встроенных инструментов, которые в истории
 * проекта используются редко или не используются вовсе. Пусто, если проекта
 * нет или истории недостаточно (мало вызовов/чатов).
 *
 * Учитываются только не инкогнито-чаты этого проекта. Служебные инструменты
 * discovery (discover_mcp_tools/read_mcp_result) и core-инструменты исключены.
 * Сортировка — по имени, результат стабильный.
 */
export function projectToolProfile(projectId: string): string[] {
  try {
    if (!projectId) return []
    const db = getDB()
    if (!validProjectId(db, projectId)) return []
    const incognitoFilter = chatHasIncognitoColumn(db) ? 'AND COALESCE(c.is_incognito, 0) = 0' : ''
    const totals = db.prepare(`
      SELECT COUNT(*) AS events, COUNT(DISTINCT l.chat_id) AS chats
      FROM agent_logs l
      JOIN chats c ON c.id = l.chat_id
      WHERE c.project_id = ?
        ${incognitoFilter}
        AND l.type = 'tool_call'
        AND l.tool IS NOT NULL AND l.tool <> ''
    `).get(projectId) as { events: number; chats: number } | undefined
    const events = Number(totals?.events) || 0
    const chats = Number(totals?.chats) || 0
    if (events < TOOL_PROFILE_MIN_EVENTS || chats < TOOL_PROFILE_MIN_CHATS) return []

    const usedRows = db.prepare(`
      SELECT l.tool AS tool, COUNT(*) AS calls
      FROM agent_logs l
      JOIN chats c ON c.id = l.chat_id
      WHERE c.project_id = ?
        ${incognitoFilter}
        AND l.type = 'tool_call'
        AND l.tool IS NOT NULL AND l.tool <> ''
      GROUP BY l.tool
    `).all(projectId) as Array<{ tool: string; calls: number }>
    const used = new Map<string, number>()
    for (const row of usedRows) used.set(row.tool, Number(row.calls) || 0)

    const rareMax = Math.max(TOOL_PROFILE_RARE_MAX_CALLS, Math.floor(events * TOOL_PROFILE_RARE_RATIO))
    return OPTIONAL_BUILTIN_TOOLS.filter(name => {
      const calls = used.get(name) ?? 0
      if (calls === 0) return true
      return calls <= rareMax
    })
  } catch {
    return []
  }
}
