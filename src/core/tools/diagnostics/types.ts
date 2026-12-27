// ── Универсальные типы для системы диагностики ──

import type { DiagnosticsStatus } from '../../../shared/types/diagnostics'

export type DiagnosticSeverity = 'error' | 'warning'

/**
 * Одна запись о проблеме (ошибка/предупреждение), найденная линтером или
 * type-checker'ом. Единый формат для всех провайдеров (tsc, eslint, ruff,
 * cargo, go vet, dotnet и т.д.).
 */
export interface DiagnosticEntry {
  file: string
  line: number
  col?: number
  severity: DiagnosticSeverity
  message: string
  /** Источник: 'tsc', 'eslint', 'ruff', 'mypy', 'cargo', 'go-vet' и т.д. */
  source: string
  /** Машинный код правила/ошибки (TS2322, MD001, SC2086), если инструмент его отдаёт. */
  code?: string
}

/**
 * Результат запуска одной диагностической команды. Отличает «команда не
 * найдена / timeout» (failed=true) от «найдены ошибки» (failed=false, exit!=0
 * — норма для tsc/eslint/ruff когда есть ошибки).
 */
export interface DiagRunResult {
  stdout: string
  stderr: string
  /** true — команда не запустилась (not installed, timeout, config missing).
   *  false — команда запустилась (возможно с exit!=0 из-за найденных ошибок). */
  failed: boolean
  failureReason: string
  /** Provider-confirmed count before any requested-file filtering. */
  parsedCount?: number
  exitCode?: number | null
  signal?: NodeJS.Signals | null
  timedOut?: boolean
  rawStdout?: string
  rawStderr?: string
}

/**
 * Итог одной проверки (провайдер × корень). Отделяет «нечего проверять» от
 * «проверка не отработала» — раньше оба случая выглядели как COMPLETE.
 */
export type CheckStatus =
  /** Отработала, замечаний нет. */
  | 'clean'
  /** Отработала, замечания есть и распарсены. */
  | 'findings'
  /** Инструмент не установлен / нет конфига — проверка не выполнялась. */
  | 'unavailable'
  /** Команда упала (инфраструктурная ошибка). */
  | 'failed'
  /** Команда не уложилась в таймаут. */
  | 'timeout'
  /** Команда сообщила о проблеме, но разобрать вывод не удалось. */
  | 'unparsed'
  /** Проверка осознанно пропущена (политика режима: read-only). */
  | 'skipped'

export interface ProviderRunResult {
  entries: DiagnosticEntry[]
  /** Если команда не запустилась (not installed, timeout) — причина. */
  failed?: string
  /** Info-сообщение (skipped, fallback used, и т.д.) — не ошибка. */
  note?: string
  /** Файлы, которые провайдер реально провалидировал (абсолютные или относительно dir). */
  checkedFiles?: string[]
  /** Запрошенные файлы, которые провайдер осознанно не проверял. */
  skippedFiles?: Array<{ file: string; reason: string }>
  /** Провайдер не выполнил проверку (нет инструмента/конфига) — не сбой, а отсутствие проверки. */
  unavailable?: boolean
}

/**
 * Интерфейс провайдера диагностики для конкретного стека/языка.
 * Каждый провайдер:
 *  1. detect(dir) — проверяет, применим ли он к проекту (ищет файлы-маркеры)
 *  2. run(dir, files?) — запускает проверку, возвращает DiagnosticEntry[]
 */
export interface DiagnosticProvider {
  /** Имя стека: 'typescript', 'python', 'go', 'rust', ... */
  name: string
  /** Optional input-file capability for safe per-provider routing. */
  extensions?: string[]
  /** Кастомный матчер целей для файлов без расширения (tsconfig.json, Dockerfile). */
  match?: (file: string) => boolean
  /** Провайдер только читает/парсит файлы — безопасен в read-only режимах. */
  static?: boolean
  /** Провайдер запускает сборку/выполнение кода проекта (dotnet build, gradle, load-file). */
  executesProjectCode?: boolean
  /** Провайдер имеет смысл только для явно запрошенных файлов (например tsconfig). */
  explicitOnly?: boolean
  /** Форматный/вспомогательный линтер: его недоступность не делает проверку кода неполной. */
  advisory?: boolean
  /** Проверяет — применим ли провайдер к проекту (ищет файлы-маркеры в корне) */
  detect(dir: string): boolean
  /** Запускает проверку. files? — конкретные файлы (если указаны), иначе весь проект. */
  run(dir: string, files?: string[]): Promise<ProviderRunResult>
}

/** Одна выполненная (или пропущенная) проверка в отчёте. */
export interface DiagnosticCheck {
  label: string
  provider: string
  root: string
  status: CheckStatus
  entries: number
  detail?: string
  executesProjectCode: boolean
}

/** Покрытие запрошенного файла. */
export interface FileCoverage {
  file: string
  checked: boolean
  reason?: string
}

export type { DiagnosticsStatus }
