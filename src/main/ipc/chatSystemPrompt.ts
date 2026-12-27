import * as path from 'path'
import { app } from 'electron'
import type Store from 'electron-store'
import {
  getAllProjects, getWorkingMemory, getChatSummary, getChatModes, getChatBrowserMode,
  getChatGoal, getChatWorkdirContext,
} from '../../core/db'
import { getContextPreferences } from '../../core/db/contextControls'
import type { ContextInspection } from '../../shared/types/contextControls'
import { buildCuratedSummary } from '../../core/memory/MemoryStore'
import { formatProjectTaskBriefing, getLatestActiveProjectTask, isContinuationQuery } from '../../core/memory/projectTasks'
import { getGlobalMemoryEnabled, getMemorySettings } from '../../core/memory/globalMemorySettings'
import { getToolSettings, isToolDisabled } from '../../shared/toolSettings'
import { buildProjectGraph } from '../../core/memory/graphBuilder'
import { getGraphStats } from '../../core/memory/graphStore'
import { compactWorkingMemoryForPrompt } from '../../core/context/structuredMemory'
import { buildSystemPrompt } from '../../core/prompts/buildSystemPrompt'
import type { ProtectedVarPromptInfo } from '../../core/prompts/buildSystemPrompt'
import { getStatus as getProjectMapStatus } from '../../core/projectMap/mapStore'
import { compactStoredProjectScan } from '../../core/projectMap/projectScan'
import { readProjectContextFiles } from '../../core/prompts/projectInstructions'
import { resolveActive } from '../services/protectedVarsStore'
import { getSkillManager } from '../../core/skills/skillManager'
import { collectExtensionCatalog } from './extensionTools'
import { buildContextAutoRecall } from './contextAutoRecall'
import { formatProjectExperience } from '../../core/context/projectExperience'

import { getPluginManager } from '../../core/plugins/pluginManager'
import { perfPhase, perfPhaseAsync } from '../../core/performanceDiagnostics'
import { log } from '../../core/logger'

import { DEFAULT_AGENT_SETTINGS } from '../../shared/types'
import type { AgentSettings } from '../../shared/types'

/**
 * Tools that exist only outside read-only modes (ask/plan). Their prompt
 * sections are dropped there — telling a read-only agent how to call edit_file
 * wastes context and invites calls that must be refused.
 */
const READ_ONLY_TOOLS = ['edit_file', 'write_file', 'run_command', 'manage_dots']

export async function getSystemPrompt(store: Store, chatId?: string, isIncognito?: boolean, oneShotSkill?: { name: string; instructions: string }, inspection?: Pick<ContextInspection, 'sources' | 'files'>, imageModeOverride?: boolean, query?: string): Promise<string> {
    const contextPrefs = getContextPreferences(chatId)
    const memorySettings = getMemorySettings()
    const includeMemory = !isIncognito && contextPrefs.sources.memory && memorySettings.enabled
    const userName = store.get('userName') as string || ''
    let memoryContext = ''
    let workingMemory = ''
    let summary = ''
    let workdir: string | undefined
    let projectContext: string | undefined
    let promptProjectId: string | undefined
    // Retry helper for transient SQLITE_BUSY/SQLITE_LOCKED. Previously all
    // 9 reads below were wrapped in `catch { /* ok */ }` — one transient
    // lock = the agent started with NO working memory, NO summary, NO
    // project instructions, NO MCP, NO skills — silently. The AI "forgot"
    // everything with no signal in the UI or logs. Now we retry transient
    // locks (3× with 50ms backoff) and log any remaining failures so the
    // issue is diagnosable instead of a silent ghost.
    const withRetry = async <T>(label: string, fn: () => Promise<T> | T, fallback: T): Promise<T> => {
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          return await fn()
        } catch (e: any) {
          const code = String(e?.code ?? e?.errno ?? '')
          const isBusy = code === '5' || code === '6' || e?.message?.toLowerCase().includes('database is locked') || e?.message?.toLowerCase().includes('sqlite_busy')
          if (isBusy && attempt < 3) {
            await new Promise(r => setTimeout(r, 50 * attempt))
            continue
          }
          console.warn(`[getSystemPrompt] ${label} failed (attempt ${attempt}): ${e?.message ?? e}`)
          log('[getSystemPrompt] %s failed: %s', label, (e?.message ?? String(e)).slice(0, 200))
          return fallback
        }
      }
      return fallback
    }
    // Sync variant (better-sqlite3 is sync) — same retry logic but for sync fns
    const withRetrySync = <T>(label: string, fn: () => T, fallback: T): T => {
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          return fn()
        } catch (e: any) {
          const code = String(e?.code ?? e?.errno ?? '')
          const isBusy = code === '5' || code === '6' || e?.message?.toLowerCase().includes('database is locked') || e?.message?.toLowerCase().includes('sqlite_busy')
          if (isBusy && attempt < 3) {
            // Не блокируем Electron main process на время retry. Atomics.wait
            // останавливал весь IPC/UI на 50–100мс при каждом SQLITE_BUSY,
            // что особенно заметно на HDD и во время фоновой индексации.
            // Для prompt-контекста безопаснее сразу использовать fallback:
            // следующий send перечитает данные после освобождения SQLite.
            console.warn(`[getSystemPrompt] ${label} busy — using fallback without blocking retry`)
            return fallback
          }
          console.warn(`[getSystemPrompt] ${label} failed (attempt ${attempt}): ${e?.message ?? e}`)
          log('[getSystemPrompt] %s failed: %s', label, (e?.message ?? String(e)).slice(0, 200))
          return fallback
        }
      }
      return fallback
    }
    try {
      if (chatId) {
        const wctx = withRetrySync('getChatWorkdirContext', () => getChatWorkdirContext(chatId), { workdir: undefined as string | undefined, projectContext: undefined as string | undefined })
        workdir = wctx.workdir
        projectContext = compactStoredProjectScan(wctx.projectContext, workdir)
        if (workdir) {
          const normalizedWorkdir = path.resolve(workdir)
          const found = getAllProjects().find(p => path.resolve(p.workdir) === normalizedWorkdir)
          promptProjectId = found?.id
        }
      }
    } catch (e: any) {
      console.warn('[getSystemPrompt] workdir resolution failed:', e?.message ?? e)
      log('[getSystemPrompt] workdir failed: %s', (e?.message ?? String(e)).slice(0, 200))
    }
    // Состояние карты кода. Живой индекс делает сохранённый при создании
    // проекта скан устаревшим: скан фиксирует дерево на момент создания (в
    // старом проекте — один \logs), а карта знает 900+ файлов. Два
    // противоречащих описания проекта в одном промпте — хуже, чем одно.
    const projectMapInfo = withRetrySync('projectMap', () => {
      if (!promptProjectId) return undefined
      const st = getProjectMapStatus(promptProjectId)
      return { state: st.state, files: st.indexedFiles, nodes: st.totalNodes, edges: st.totalEdges }
    }, undefined)
    const mapUsable = !!projectMapInfo && projectMapInfo.nodes > 0
      && projectMapInfo.state !== 'idle' && projectMapInfo.state !== 'error'
    if (mapUsable) projectContext = undefined

    // Curated memory summary: заголовки top-записей под жёстким бюджетом
    // (CURATED_MEMORY_MAX_CHARS). Записи, совпадающие с текущим запросом по
    // техническим токенам, идут первыми.
    memoryContext = includeMemory
      ? withRetrySync('buildCuratedSummary', () => buildCuratedSummary(memorySettings.project ? promptProjectId : undefined, { query }), '')
      : ''
    // Продолжение работы («продолжи/дальше/с того места»): к сводке добавляем
    // полную карточку активной задачи проекта — что сделано, что осталось,
    // следующий шаг, файлы, решения. В новом чате модель продолжает работу
    // без расспросов «а что мы делали».
    if (includeMemory && memorySettings.project && promptProjectId && isContinuationQuery(query)) {
      try {
        const task = getLatestActiveProjectTask(promptProjectId)
        if (task) {
          const card = formatProjectTaskBriefing(task, true)
          memoryContext = `${memoryContext ? memoryContext + '\n\n' : ''}[Продолжение задачи проекта]\n${card}`
        }
        const experience = formatProjectExperience(promptProjectId, 600)
        if (experience) memoryContext = `${memoryContext ? memoryContext + '\n\n' : ''}${experience}`
      } catch { /* таблица задач может быть недоступна — не блокируем промпт */ }
    }
    workingMemory = includeMemory && memorySettings.chat
      ? withRetrySync('workingMemory', () => chatId ? getWorkingMemory(chatId) : '', '')
      : ''
    // Резюме сжатия — часть ИСТОРИИ этого чата, а не долговременной памяти:
    // после /compact full живые сообщения выпадают из контекста, и если
    // привязать резюме к тумблеру памяти, модель осталась бы вообще без
    // прошлого (история исключена, резюме не подгружено). Зависит только от
    // приватности (инкогнито) и от источника «История сообщений».
    summary = !isIncognito && chatId && contextPrefs.sources.history
      ? withRetrySync('chatSummary', () => getChatSummary(chatId), '')
      : ''

    // Live-read project instructions: авто-дискавери AGENTS.md/CLAUDE.md +
    // кастомные .md файлы из настроек проекта. mtime-кэш — повторные вызовы дёшевы.
    let projectInstructions: Awaited<ReturnType<typeof readProjectContextFiles>> = []
    projectInstructions = await withRetry('readProjectContextFiles', () => {
      const found = workdir ? getAllProjects().find(p => p.workdir === workdir) : undefined
      return readProjectContextFiles(workdir, found?.contextFiles, found?.autoDiscoverInstructions, found?.disabledDiscoveryFiles)
    }, [])

    // Active skills for the chat. In incognito — empty (privacy).
    // projectId is pulled via the projects table by workdir.
    let activeSkills: import('../../shared/types').Skill[] = []
    if (!isIncognito) {
      activeSkills = withRetrySync('activeSkills', () => {
        let skillProjectId: string | undefined
        if (workdir) {
          const found = getAllProjects().find(p => p.workdir === workdir)
          skillProjectId = found?.id
        }
        return getSkillManager().getActiveSkillsForChat({
          projectWorkdir: workdir,
          projectId: skillProjectId,
          isIncognito,
        })
      }, [])
    }

    // Active plugins for a brief note in the system prompt.
    // In incognito — empty (privacy).
    let activePlugins: import('../../core/prompts/buildSystemPrompt').PluginPromptInfo[] = []
    if (!isIncognito) {
      activePlugins = withRetrySync('activePlugins', () => {
        let pluginProjectId: string | undefined
        if (workdir) {
          pluginProjectId = getAllProjects().find(p => p.workdir === workdir)?.id
        }
        return getPluginManager().getActivePluginsForChat({
          projectWorkdir: workdir,
          projectId: pluginProjectId,
          isIncognito,
        })
      }, [])
    }

    const promptWorkingMemory = compactWorkingMemoryForPrompt(workingMemory)

    // §extensions-catalog: снимок каталога для динамических рекомендаций.
    // Инкогнито — пусто (приватность); каталог не ломает промпт при ошибках.
    let extensionCatalog: import('../../core/extensions/catalog').CatalogEntry[] = []
    if (!isIncognito) {
      extensionCatalog = withRetrySync('extensionCatalog', () =>
        collectExtensionCatalog({ projectWorkdir: workdir, projectId: promptProjectId }, chatId), [])
    }
    // Резюме больше не склеивается с рабочей памятью: оно уходит в промпт
    // отдельной секцией (compactionSummary) и живёт независимо от тумблера
    // памяти. Иначе при выключенной памяти sources.memory обнулял и его.
    const mergedWorkingMemory = promptWorkingMemory

    // Global system prompt from Settings → AI → Parameters (or /sys command)
    const customSystemPrompt = (store.get('modelParams') as { systemPrompt?: string } | undefined)?.systemPrompt

    // Memory counters for the system prompt — the agent sees how much memory it has.
    // Граф знаний нужен recall_memory (связи подмешиваются в результаты).
    // Счётчики узлов/хабов в промпт больше не идут: это состояние UI, а не
    // вход модели — агент не может использовать «485 nodes, 590 edges».
    if (includeMemory && memorySettings.project && promptProjectId) {
      const graphStats = withRetrySync('graphStats', () => getGraphStats(promptProjectId), undefined)
      // Auto-build graph if empty (first project open)
      if (graphStats && graphStats.nodeCount === 0) {
        try {
          const buildResult = buildProjectGraph(promptProjectId)
          log('[getSystemPrompt] auto-built graph: nodes=%d edges=%d', buildResult.nodes, buildResult.edges)
        } catch (e) {
          log('[getSystemPrompt] auto-build graph failed: %s', (e as Error).message)
        }
      }
    }

    // Absolute path to the global skills folder — for the install reference in the prompt.
    let globalSkillsDir = ''
    try { globalSkillsDir = path.join(app.getPath('userData'), 'skills') } catch { /* app may be unavailable */ }
    // Absolute path to the global plugins folder — same purpose.
    let globalPluginsDir = ''
    try { globalPluginsDir = path.join(app.getPath('userData'), 'plugins') } catch { /* app may be unavailable */ }

    // Context providers плагинов: живой контекст в system prompt.
    // Инкогнито — пропуск (приватность). Таймауты внутри collectContext.
    let pluginContext: Array<{ name: string; content: string }> = []
    if (!isIncognito && chatId) {
      try {
        pluginContext = await getPluginManager().collectContext(chatId)
      } catch { /* плагины не должны ломать промпт */ }
    }

    // Статические секции промпта плагинов (registerPromptSection).
    let pluginSections: Array<{ title: string; content: string }> = []
    if (!isIncognito) {
      try {
        pluginSections = withRetrySync('pluginSections', () =>
          getPluginManager().collectPromptSections({
            projectWorkdir: workdir,
            projectId: promptProjectId,
            isIncognito,
          }), [])
      } catch { /* плагины не должны ломать промпт */ }
    }

    // Защищённые переменные (секреты юзера) — расшифровываются здесь.
    // В промпт идут только ключи-плейсхолдеры (${{KEY}}), реальные значения
    // НЕ попадают в промпт (см. secretsSection.ts). Инкогнито — пропуск.
    let protectedVars: ProtectedVarPromptInfo[] | undefined
    if (!isIncognito) {
      try {
        protectedVars = resolveActive()
      } catch { /* не ломаем промпт из-за секретов */ }
    }

    // browserMode для промпта: тумблер чата из БД (params/browserMode-флаг
    // отправки здесь недоступны — это отдельная функция с chatId-параметром;
    // раньше здесь было !!params.browserMode || getChatBrowserMode(dbChatId) —
    // ReferenceError, валивший КАЖДЫЙ chat:send).
    const promptBrowserMode = chatId ? getChatBrowserMode(chatId) : false
    const promptImageMode = imageModeOverride ?? (chatId ? getChatModes(chatId).imageMode : false)
    // Source controls affect actual builder inputs, not just inspector labels.
    const sources = contextPrefs.sources
    const includedFiles = projectInstructions.filter(file => sources.instructions && sources.projectFiles && !contextPrefs.excludedFiles.includes(file.source))
    if (inspection) {
      inspection.files = projectInstructions.map(file => ({ source: file.source, characters: file.content.length, included: includedFiles.includes(file) }))
      inspection.sources = [
        { key: 'instructions', label: 'Дополнительные инструкции', enabled: sources.instructions, detail: 'Custom system prompt, инструкции проекта и статические секции плагинов. Базовые правила и режимы остаются.', characters: (customSystemPrompt?.length ?? 0) + projectInstructions.reduce((n, f) => n + f.content.length, 0) + pluginSections.reduce((n, f) => n + f.content.length, 0) },
        { key: 'projectFiles', label: 'Контекст проекта и файлы', enabled: sources.projectFiles, detail: 'Скан проекта, файлы инструкций и живой контекст плагинов. Workdir и доступ к файлам остаются.', characters: (projectContext?.length ?? 0) + projectInstructions.reduce((n, f) => n + f.content.length, 0) + pluginContext.reduce((n, f) => n + f.content.length, 0) },
        { key: 'memory', label: 'Память в system prompt', enabled: includeMemory, detail: 'Curated memory (только заголовки под бюджетом), working memory и summary чата. Счётчики памяти и графа в промпт не идут. Явные вызовы recall_memory не блокируются.', characters: memoryContext.length + mergedWorkingMemory.length + (sources.history ? summary.length : 0) },
        { key: 'history', label: 'История сообщений', enabled: sources.history, detail: 'После последнего сжатия. Закреплённые сообщения включаются даже при выключенной истории.', characters: 0 },
        { key: 'tools', label: 'История инструментов', enabled: sources.tools, detail: 'Прошлые tool calls и результаты. Доступность инструментов текущего запуска не меняется.', characters: 0 },
      ]
    }
    // Инструменты, недоступные в ЭТОМ запуске: отключённые пользователем плюс
    // запрещённые режимом. Секции промпта, которым нужен такой инструмент, не
    // добавляются вовсе — read-only чат больше не читает правила про edit_file.
    const toolSettings = getToolSettings(store)
    const unavailableTools = [
      ...toolSettings.disabledTools.filter(name => isToolDisabled(name, toolSettings)),
      ...(chatId && (getChatModes(chatId).planningMode || getChatModes(chatId).askMode) ? READ_ONLY_TOOLS : []),
    ]
    const goal = !isIncognito && chatId ? getChatGoal(chatId) : undefined
    const goalInfo = goal && ['running', 'paused', 'blocked'].includes(goal.status)
      ? {
          objective: goal.objective,
          progress: goal.progress,
          lastReason: goal.lastReason,
          turnsEvaluated: goal.turnsEvaluated,
          steps: goal.steps,
          maxSteps: goal.maxSteps,
          status: goal.status,
        }
      : undefined

    let systemPrompt = perfPhase('chat.system_prompt.build', () => buildSystemPrompt({ userName, memoryContext: sources.memory ? memoryContext : '', projectMap: projectMapInfo, workingMemory: sources.memory ? mergedWorkingMemory : '', compactionSummary: summary, customSystemPrompt: sources.instructions ? customSystemPrompt : undefined, workdir, projectContext: sources.projectFiles ? projectContext : undefined, projectInstructions: includedFiles, activeSkills, activePlugins, oneShotSkill, globalSkillsDir, globalPluginsDir, browserMode: promptBrowserMode, imageMode: promptImageMode, maxParallelSubAgents: (store.get('agentSettings', DEFAULT_AGENT_SETTINGS) as AgentSettings)?.maxParallelSubAgents, pluginContext: sources.projectFiles ? pluginContext : [], pluginSections: sources.instructions ? pluginSections : [], protectedVars, unavailableTools, memoryEnabled: getMemorySettings().enabled, globalMemoryEnabled: getGlobalMemoryEnabled(), goal: goalInfo, query, extensionCatalog }))

    // Автовосстановление прошлых решений: только при явном вопросе о прошлом,
    // только этот чат и с гейтами инкогнито/памяти/источников. Блок добавляется
    // в конец динамического хвоста (после CACHE_BREAK), статичный префикс не
    // меняется. Ошибка/недоступность БД = пустой блок.
    if (!isIncognito && !inspection && chatId && query) {
      const autoRecall = withRetrySync('autoRecall', () => {
        let userDataPath = ''
        try { userDataPath = app.getPath('userData') } catch { return '' }
        return buildContextAutoRecall({
          chatId,
          query,
          userDataPath,
          incognito: !!isIncognito,
          memoryEnabled: memorySettings.enabled,
          sources: { memory: contextPrefs.sources.memory, history: contextPrefs.sources.history, tools: contextPrefs.sources.tools },
          excludeSummary: summary,
        })
      }, '')
      if (autoRecall) systemPrompt = `${systemPrompt}\n\n${autoRecall}`
    }

    // Хук prompt:before-build — последняя точка вмешательства плагинов
    // в system prompt (modify → новый текст).
    if (!isIncognito && !inspection && chatId && contextPrefs.sources.instructions) {
      try {
        systemPrompt = await perfPhaseAsync('chat.system_prompt.plugin_hook', () => getPluginManager().runPromptHook(chatId, systemPrompt))
      } catch { /* ignore */ }
    }

    return systemPrompt

}