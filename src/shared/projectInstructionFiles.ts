/**
 * Стандартные файлы инструкций проекта, которые Syntee ищет в корне workdir
 * (авто-дискавери). Единый источник правды: используется и загрузчиком
 * инструкций (core/prompts/projectInstructions.ts), и настройками проекта
 * (вкладка «Контекст» / «Источники»).
 *
 * Порядок = приоритет в системном промпте (первый найденный выше).
 */
export const PROJECT_INSTRUCTION_FILES: readonly string[] = [
  // SynteeHelper (свой — высший приоритет)
  '.syntee/instructions.md',
  // Универсальные / мульти-агентные
  'AGENTS.md',
  // Инструмент-специфичные
  'CLAUDE.md',
  'GEMINI.md',
  '.cursorrules',
  '.cursor/rules.md',
  '.windsurfrules',
  '.clinerules',
  '.github/copilot-instructions.md',
  'copilot-instructions.md',
] as const

/** Файл похож на markdown-инструкцию (не только .md — rule-файлы без расширения). */
export function isMdLikeInstructionFile(name: string): boolean {
  return (
    name.endsWith('.md') ||
    name === '.cursorrules' ||
    name === '.windsurfrules' ||
    name === '.clinerules'
  )
}
