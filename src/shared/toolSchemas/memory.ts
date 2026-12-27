// ── Memory tool schemas ──────────────────────────────────────────────────

export const MEMORY_TOOL_SCHEMAS = [
  {
    type: 'function',
    function: {
      name: 'save_memory',
      description: 'Save durable knowledge that must survive this chat: user preferences, project decisions, conventions, lessons and task outcomes. Scope defaults to the current project, otherwise global. An existing entry with the same key is updated instead of duplicated. Use update_working_memory for per-chat progress.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Short heading, 1-5 words, e.g. "Auth architecture". This is what the agent sees automatically later — keep it self-explanatory, under ~120 characters.' },
          content: { type: 'string', description: 'Full details in markdown: what was decided, why, files affected, constraints. Read back on demand by recall_memory.' },
          kind: { type: 'string', enum: ['user_fact', 'project_decision', 'convention', 'conversation', 'agent_outcome'], description: 'user_fact — about the user; project_decision — architectural decision; convention — non-obvious rule, gotcha or trap; conversation — dialog outcome; agent_outcome — lesson from an action outcome.' },
          key: { type: 'string', description: 'Stable dedup key, e.g. "name", "preferred_stack", "auth_approach".' },
          category: { type: 'string', description: '[user_fact] Subcategory: personal/work/preferences/projects/facts.' },
          scope: { type: 'string', enum: ['global', 'project'], description: 'global — across all projects; project — bound to the current project (default when a project exists).' },
          importance: { type: 'number', description: 'Importance 0..1 (default 0.5). Higher ranks earlier and lives longer; 1.0 for critical facts.' },
        },
        required: ['title', 'content', 'kind'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'recall_memory',
      description: 'Look up a prior fact, decision, constraint, unfinished task or episode that is missing from the conversation. mode=search (default) searches memory, chat messages, summaries, agent logs, pinned messages and the project knowledge graph; mode=read returns the FULL text of one entry by id (ids are shown in search results); mode=resume/tasks returns unfinished project tasks to continue work; mode=recent returns the most recent work episodes and tasks. Give a focused query naming the feature, file or error. Not needed for standalone questions, model identity or small talk.',
      parameters: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['search', 'read', 'resume', 'tasks', 'recent'], description: 'search — обычный поиск (default); read — полный текст записи по id; resume/tasks — незавершённые задачи проекта; recent — последние результаты работы.' },
          id: { type: 'string', description: '[mode=read] id записи из результатов поиска (memory item id или message id).' },
          query: { type: 'string', description: 'Natural phrase, question or keywords, e.g. "how we solved the FTS5 migration", "почему падает ESLint". Semantic search understands meaning. Не требуется для mode=resume/tasks/recent.' },
          kind: { type: 'string', enum: ['user_fact', 'project_decision', 'convention', 'conversation', 'agent_outcome'], description: 'Filter by memory type (memory source only).' },
          scope: { type: 'string', enum: ['global', 'project', 'all'], description: 'Memory scope: global, current project, or both (default).' },
          sources: { type: 'array', items: { type: 'string', enum: ['memory', 'messages', 'summaries', 'agent_logs', 'pinned', 'graph'] }, description: 'Sources to search (default: all five memory sources + graph hints). Narrow when you know where the answer lives.' },
          limit: { type: 'number', description: 'Entries returned (default 20, max 30).' },
          crossProject: { type: 'boolean', description: 'Search every project, not only the current one.' },
        },
        required: [],
      },
    },
  },
] as const
