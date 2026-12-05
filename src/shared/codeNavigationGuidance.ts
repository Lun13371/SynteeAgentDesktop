// Keep the main agent and sub-agents on the same code-navigation policy.
//
// §project-map — модель должна реально ходить в карту, а не только знать о ней.
// Прежняя формулировка («start with project_map when exposed and the index is
// usable») не переключала поведение: условие «when usable» модель трактовала
// как «не обязательно», и она уходила в search_code/read_file. Здесь вместо
// общего правила — КОНКРЕТНЫЕ ситуации-триггеры, в которых карта отвечает
// дешевле любого поиска. Текст статичный (кэш промпта не рвётся), поэтому
// менять его нужно осознанно.
export const PROJECT_MAP_GUIDANCE = [
  '## Project map (code graph) — first move for code questions',
  '',
  'The map already indexes every file, symbol and call/import edge of this project. One targeted call answers a structure question without opening a single file, so make it the FIRST step for almost any code question instead of guessing keywords.',
  '',
  'Call project_map when the task sounds like any of these:',
  '- "Where is X handled / where does X live?" — you know the behaviour, not the name: action=semantic with a plain description ("where tool approval is decided", "where chat history gets compacted").',
  '- "Which file or symbol implements X?" — you have a name or part of it: action=search; then action=file for that file\'s symbols and imports.',
  '- "Who calls X / what does X call / how do A and B connect?" — action=callers, action=callees, action=path.',
  '- "What breaks if I change this?" — run action=affected BEFORE editing, on the symbol or on the whole file path.',
  '- You are about to read an unfamiliar file — action=explain gives signature, doc, callers, imports and subsystem in a fraction of the file size; then read only the lines it pointed to.',
  '- The task is architectural ("what are the subsystems, the hubs, the entry points?") — action=overview, god, communities.',
  '- You are about to grep for a concept — semantic usually resolves it in one call where keyword search needs several guesses.',
  '',
  'Then verify in the source: open the concrete lines the map pointed to. Edges marked ~ or ? are heuristic and a missing node is not proof of absence — for exact text use search_code, for full content use read_file.',
  'Skip the map only when the target is already known: exact string search, a file name, or a file you read earlier in this chat.',
].join('\n')

export function buildSubagentMapGuidance(options: { hasProject: boolean; hasMapTool: boolean; isolatedWorktree: boolean }): string {
  if (!options.hasProject || !options.hasMapTool) return ''
  const worktreeNote = options.isolatedWorktree
    ? '\nThe index is for the parent project, not this isolated worktree. Treat graph results as hints; verify paths and current code in your worktree using relative paths.'
    : ''
  return `\n\n## Code navigation\n\n${PROJECT_MAP_GUIDANCE}${worktreeNote}`
}
