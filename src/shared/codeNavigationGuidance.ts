// Keep the main agent and sub-agents on the same code-navigation policy.
//
// §project-map — модель должна реально ходить в карту, а не только знать о ней.
// Прежняя формулировка («start with project_map when exposed and the index is
// usable») не переключала поведение: условие «when usable» модель трактовала
// как «не обязательно», и она уходила в search_code/read_file. Поэтому здесь
// остаются КОНКРЕТНЫЕ ситуации-триггеры, а объяснения «почему карта полезна»
// убраны: они занимали больше половины блока и не меняли поведение.
// Текст статичный (кэш промпта не рвётся), поэтому менять его нужно осознанно.
export const PROJECT_MAP_GUIDANCE = [
  '## Project map (code graph) — first move for code questions',
  '',
  'Make one project_map call the FIRST step for almost any code question instead of guessing keywords:',
  '- Where is X handled — action=semantic with a plain description.',
  '- Which symbol implements X — action=search; hits carry inclusive line ranges, read exactly that range.',
  '- What a directory does — action=subsystem.',
  '- Who calls X / what X calls / how A and B connect — action=callers, action=callees, action=path.',
  '- What breaks if I change this — action=affected BEFORE editing, on a symbol or a whole file.',
  '- Unfamiliar file — action=explain gives signature, callers, imports and the exact read range.',
  '- Architecture — action=overview, god, communities.',
  '',
  'Then verify in the source: open the lines it pointed to. A range is an index coordinate — if that symbol is not there, the file changed after indexing; find it again with search_code. Edges marked ~ or ? are heuristic; a missing node or unparsed file means “not in the index”, never “not in the project”.',
  'Skip the map only when the target is already known: exact text, a file name, or a file already read. If the index is unavailable, fall back to search_code / find_files / read_file.',
].join('\n')

export function buildSubagentMapGuidance(options: { hasProject: boolean; hasMapTool: boolean; isolatedWorktree: boolean }): string {
  if (!options.hasProject || !options.hasMapTool) return ''
  const worktreeNote = options.isolatedWorktree
    ? '\nThe index is for the parent project, not this isolated worktree. Treat graph results as hints; verify paths and current code in your worktree using relative paths.'
    : ''
  return `\n\n## Code navigation\n\n${PROJECT_MAP_GUIDANCE}${worktreeNote}`
}
