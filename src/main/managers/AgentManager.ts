import { app, BrowserWindow, ipcMain } from 'electron'
import { Worker } from 'worker_threads'
import { attachBrowserWorkerBroker, disposeBrowserWorkerBroker } from '../../core/agent/browserWorkerBroker'
import { join, resolve } from 'path'
import type Store from 'electron-store'
import type { ChatMode } from '../../shared/types'
import { getToolSchemas } from '../../core/tools'
import { SubagentRunState, type SubagentIteration } from '../../core/agent/subagentRunState'
import { log } from '../../core/logger'
import { projectMapQuery } from '../../core/tools/projectMap'
import { getFileCacheSnapshot, mergeFileCache } from '../../core/context/fileReadCache'
import { getAccessToken } from '../services/tokenStore'
import { getGatewayAuthToken, forceRefreshGatewayToken } from '../services/gatewayClient'
import { getCodexAccessToken, getCodexAccountId, forceRefreshCodexToken } from '../services/codexAuth'
import { getGatewayModelsCache } from '../../core/tokens/gatewayModelsCache'
import { exportCalibration } from '../../core/tokens/usageTracker'
import { acceptAIUsage } from '../services/usageLedger'
import type { AIRequestUsage } from '../../core/ai/requestUsage'
import {
  createSubagentWorktree,
  mergeWorktreeBack,
  discardWorktree,
  cleanupWorktree,
  hasWorktreeChanges,
  cleanupAbandonedWorktree,
  stripIgnoredHeavyDirs,
  type WorktreeInfo,
} from './WorktreeIsolation'
import { sweepStaleWorktrees } from './WorktreeGC'
import { saveSubagent, loadAllSubagents, loadSubagentOverview, deleteSubagentsByChat, type SubagentRow } from '../../core/db/subagents'
import type { SubagentOverviewItem } from '../../shared/types/subagentOverview'
import { getChatBrowserMode } from '../../core/db/chats'
import { getSubagentRole, buildSubagentSystemPrompt } from '../../shared/subagent-roles'
import { buildSubagentMapGuidance } from '../../shared/codeNavigationGuidance'
import { stripFinalMarkers } from '../../shared/finalAnswer'
import { activeRuns, confirmCallbacks, questionCallbacks } from '../ipc/chatShared'
import { extensionToolReply } from '../ipc/extensionTools'
import { getNotificationManager } from './NotificationManager'
import { searchAllSources, saveMemoryItem, type SaveMemoryInput } from '../../core/memory/MemoryStore'
import { bumpMemoryHit } from '../../core/memory/store/utils'
import { getMemorySettings, getGlobalMemoryEnabled } from '../../core/memory/globalMemorySettings'
import { persistApprovalGrant } from '../services/approvalAllowlist'
import { getAssistantsSettings } from '../assistants/bridge'
import { getBriefingContinuityWithin, noteBriefingChanges } from '../assistants/gitBriefingCache'

export type AgentStatus = 'pending' | 'running' | 'done' | 'error' | 'cancelled'

/**
 * §roles — резолвит эффективную модель+провайдера для суб-агента.
 *
 * Приоритет: role-specific (`subagent:<id>`) > явный/унаследованный opts.model
 * > generic `subagent` > `main`. Пустой modelId в назначении = «не
 * переопределять» (уровень пропускается). Возвращает undefined, если ни один
 * уровень не задаёт модель — тогда AIClient сам упадёт на 'main'.
 */
function resolveSubagentModelAssignment(
  assignments: Array<{ role: string; modelId: string; providerId: string }> | undefined,
  roleId: string,
  explicitModel?: string,
): { modelId: string; providerId: string } | undefined {
  const list = assignments ?? []
  const find = (role: string): { role: string; modelId: string; providerId: string } | undefined =>
    list.find(a => a.role === role)

  const roleSpecific = find(`subagent:${roleId}`)
  const generic = find('subagent')
  const main = find('main')

  // Уровень, задавший модель: role-specific > opts.model > generic > main.
  // Пустой modelId = «не переопределять» (уровень пропускается).
  const chosen = roleSpecific?.modelId
    ? roleSpecific
    : explicitModel
      ? { role: '', modelId: explicitModel, providerId: '' }
      : generic?.modelId
        ? generic
        : main?.modelId
          ? main
          : undefined

  if (!chosen) return undefined

  // Провайдера берём у выбранного уровня; если пуст — наследуем generic/main.
  const providerId = chosen.providerId || generic?.providerId || main?.providerId || ''
  return { modelId: chosen.modelId, providerId }
}

/**
 * Режим изоляции файлов суб-агента.
 * - 'none'     — писать в workdir родителя (shared). Sequential суб-агент видит
 *                WIP родителя; безопасно только при отсутствии параллелизма.
 * - 'worktree' — отдельный git worktree от HEAD родителя; дельта сливается
 *                обратно через `git apply --3way` после завершения.
 * - 'auto'     — 'worktree' для пишущей роли, если в той же папке уже
 *                допущен другой пишущий агент, иначе 'none'.
 */
export type IsolationMode = 'auto' | 'worktree' | 'none'

export interface AgentStep {
  id: string
  /** Тип шага воркера. В record.steps попадают только tool_call/tool_result
   *  (плоское legacy-представление), остальные — в iterations. */
  type: 'tool_call' | 'tool_result' | 'thought' | 'tool_call_pending' | 'tool_result_update' | 'steer' | 'hint' | 'janitor'
  toolName?: string
  toolArgs?: Record<string, unknown>
  content: string
  success?: boolean
  timestamp: number
  imageUrl?: string
  diff?: string
  /** id tool_call из API — для матчинга call↔result (параллельные тулы). */
  callId?: string
  /** Имя MCP-сервера (mcp__server__tool). */
  serverName?: string
  /** true — карточка «модель начала вызывать тул» (аргументы ещё стримятся). */
  pending?: boolean
}

export interface AgentRecord {
  id: string
  parentId: string | null
  chatId: string
  task: string
  status: AgentStatus
  model: string
  mode: ChatMode
  steps: AgentStep[]
  result: string
  summary: string
  createdAt: number
  finishedAt?: number
  error?: string
  /** workdir родительского чата — для merge-back/cleanup worktree. */
  workdir?: string
  /** Резолвнутый режим изоляции ('auto' свернут в 'worktree'|'none' до старта). */
  isolationMode: 'worktree' | 'none'
  /**
   * §изоляция — reason, если запрошенная worktree-изоляция не сработала и
   * суб-агент работал в общей папке проекта (shared). Не персистится:
   * живёт только в текущей сессии (после рестарта воркеры всё равно мертвы).
   * По нему в done/error к summary добавляется предупреждение — раньше
   * fallback был виден только в console.warn main-процесса.
   */
  isolationFallback?: 'not-git' | 'error'
  /** Созданный worktree, если isolationMode === 'worktree' и creation удалось. */
  worktreeInfo?: WorktreeInfo
  /** Роль суб-агента (researcher/deep-researcher/editor/implementer/reviewer).
   *  undefined = старая запись до миграции → fallback на implementer. */
  role?: string
  /**
   * Ход работы суб-агента — те же итерации «рассуждение → тулы», что у
   * сообщения основного чата (Message.iterations). Правая панель рисует их
   * тем же ToolChain (sections) + ThinkingBlock, без своей реализации.
   */
  iterations?: SubagentIteration[]
  /**
   * Текущее (ещё не закоммиченное) рассуждение — стримится live через
   * thinking_token. После коммита итерации уезжает в iterations[i].thinking,
   * а поле обнуляется. Раньше сюда копился thinking ВСЕГО рана — из-за этого
   * размышления разных раундов склеивались в один блок.
   */
  thinking?: string
  /** Время текущего/последнего рассуждения в мс (от thinking_token до done). */
  thinkingMs?: number
  /** true — модель прямо сейчас стримит рассуждение (для live-блока панели). */
  isThinkingLive?: boolean
  /** Текущий (ещё не закоммиченный) текст ответа — стримится live. */
  pendingText?: string
  /** Live-статус агента ("Думаю...", "Анализирую...", "Rate limit — жду 3с..."). */
  statusText?: string
  /** Возможность менять файлы; используется только для auto-изоляции. */
  writesFiles?: boolean
}

export interface SubagentContext {
  systemPrompt?: string
  // История родителя, передаваемая суб-агенту как контекст. Должна включать
  // reasoning_content и thinking_blocks — иначе строгие провайдеры thinking-mode
  // (LiteLLM proxy для GLM/DeepSeek) роняют 400 "reasoning_content in thinking
  // mode must be passed back to the API" на 2-м раунде суб-агента. См.
  // chatContextHelpers.messageToContextMessages — именно оттуда приходят
  // сообщения с этими полями (processedHistory.slice(-12) в chat.ipc.ts:1790).
  history?: Array<{
    role: string
    content: string
    tool_calls?: unknown[]
    tool_call_id?: string
    name?: string
    thinking_blocks?: Array<{ thinking: string; signature: string }>
    reasoning_content?: string
  }>
  workingMemory?: string
  mode?: ChatMode
  workdir?: string
  projectId?: string
  /** Запрошенный режим изоляции (default 'auto'). */
  isolation?: IsolationMode
}

const SUBAGENT_CANCELLED = 'Суб-агент отменен пользователем'
const WRITE_TOOLS = new Set(['edit_file', 'write_file', 'run_command'])

function workdirKey(workdir?: string): string {
  const absolute = resolve(workdir ?? process.cwd())
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

class AgentManager {
  private agents = new Map<string, AgentRecord>()
  private workers = new Map<string, Worker>()
  // Hold global slots through worker startup, termination and worktree merge-back.
  private admitted = new Map<string, AgentRecord>()
  private terminating = new Map<string, Promise<void>>()
  /** Троттлинг записи в БД по record.id. Шаги летят часто (каждый tool_call/
   * tool_result), и без debounce мы бы писали JSON-сериализованные steps в БД
   * на каждое событие. Финальные переходы (done/error/cancelled) пишут сразу
   * через persistNow — таймер при этом сбрасывается.
   */
  private persistTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /**
   * Run-state «хода работы» по record.id (итерации + pending thinking/text).
   * Отдельно от record, чтобы не тащить служебные поля в IPC/БД.
   */
  private runStates = new Map<string, SubagentRunState>()
  /**
   * Троттлинг стрима — ПО АГЕНТУ, а не глобальный. Раньше
   * _lastThinkingBroadcast/_lastTokenBroadcast были одни на весь менеджер:
   * при нескольких параллельных суб-агентах окно 150мс доставалось одному,
   * а остальные «замирали» в UI. Плюс на каждый токен уходил ВЕСЬ record
   * (steps + iterations) — теперь high-frequency события идут отдельным
   * каналом agent:stream с лёгким патчем.
   */
  private streamLastAt = new Map<string, number>()
  private streamTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private static readonly STREAM_THROTTLE_MS = 80
  /**
   * Динамический getter окна для broadcast. Раньше был статический Set
   * `windows`, заполняемый один раз в registerWindow(). Но registerAgentIPC
   * вызывается ДО mainWindow.create() (index.ts:128 vs :168), и в Set попадал
   * null → broadcast('agent:update') уходил в пустой Set → live-карточки
   * суб-агентов не обновлялись во время стриминга (шаги/статус/summary не
   * доходили до renderer). Getter resolution в момент broadcast закрывает
   * этот race и заодно покрывает пересоздание окна (MainWindow обнуляет this.win
   * на closed).
   */
  private windowGetter: (() => BrowserWindow | BrowserWindow[] | null) | null = null
  private store: Store | null = null
  private resolvers = new Map<string, (result: { summary: string; error?: string }) => void>()
  /**
   * Chain-mutex merge-back per workdir: одновременно завершающиеся суб-агенты
   * одного проекта сериализуют `git apply` в общее рабочее дерево родителя,
   * чтобы не соревноваться за index/objects.
   */
  private mergeChain = new Map<string, Promise<unknown>>()

  init(store: Store) {
    this.store = store
    this.loadPersisted()
    // §worktree-gc — фоновой свип stale/осиротевших worktree. Строго после
    // loadPersisted(): он ремонтирует running/pending → cancelled, и всё, что
    // осталось в userData/worktrees, становится keep-нутым или сиротой.
    void sweepStaleWorktrees().catch((e) => {
      console.warn(`[WorktreeGC] sweep failed: ${e?.message ?? e}`)
    })
  }

  /**
   * Загружает все записи суб-агентов из БД в in-memory мапу. Вызывается один
   * раз при init(). running/pending на момент рестарта логически мертвы —
   * воркеры в worker_threads убиты рестартом процесса, продолжить их нельзя.
   * Помечаем 'cancelled' с понятной причиной, чтобы UI не показывал вечный
   * spinner, и персистим это состояние обратно в БД.
   */
  private loadPersisted() {
    let loaded = 0
    let repaired = 0
    for (const row of loadAllSubagents()) {
      const record = this.rowToRecord(row)
      if (record.status === 'running' || record.status === 'pending') {
        record.status = 'cancelled'
        record.error = 'Прервано рестартом приложения'
        if (!record.finishedAt) record.finishedAt = record.createdAt
        saveSubagent(this.recordToRow(record))
        repaired++
        // §изоляция — worktree суб-агента, убитого рестартом, иначе остаётся
        // сиротой (папка в userData/worktrees + ветка syntee-sub/*) навсегда.
        // Есть изменения → сохраняем и дописываем путь в error (правки можно
        // спасти вручную); нет → удаляем.
        if (record.isolationMode === 'worktree' && record.workdir) {
          void cleanupAbandonedWorktree(record.workdir, record.id)
            .then((kept) => {
              if (kept) {
                record.error = `${record.error}. Правки суб-агента сохранены в worktree: ${kept}`
                try { saveSubagent(this.recordToRow(record)) } catch { /* noop */ }
              }
            })
            .catch(() => { /* noop */ })
        }
      }
      this.agents.set(record.id, record)
      loaded++
    }
    if (loaded > 0) {
      console.log(`[AgentManager] loaded ${loaded} persisted subagents (${repaired} repaired to cancelled)`)
    }
  }

  private recordToRow(record: AgentRecord): SubagentRow {
    return {
      id: record.id,
      parentId: record.parentId,
      chatId: record.chatId,
      task: record.task,
      status: record.status,
      model: record.model,
      mode: record.mode,
      steps: record.steps,
      result: record.result,
      summary: record.summary,
      createdAt: record.createdAt,
      finishedAt: record.finishedAt ?? null,
      error: record.error ?? null,
      workdir: record.workdir ?? null,
      isolationMode: record.isolationMode ?? null,
      role: record.role ?? null,
      iterations: record.iterations ?? [],
      thinking: record.thinking ?? null,
      thinkingMs: record.thinkingMs ?? null,
    }
  }

  private rowToRecord(row: SubagentRow): AgentRecord {
    return {
      id: row.id,
      parentId: row.parentId,
      chatId: row.chatId,
      task: row.task,
      status: row.status as AgentStatus,
      model: row.model ?? '',
      mode: (row.mode as ChatMode) ?? 'code',
      steps: row.steps as AgentStep[],
      result: row.result,
      summary: row.summary,
      createdAt: row.createdAt,
      finishedAt: row.finishedAt ?? undefined,
      error: row.error ?? undefined,
      workdir: row.workdir ?? undefined,
      isolationMode: (row.isolationMode as 'worktree' | 'none') ?? 'none',
      role: row.role ?? undefined,
      // Старые записи (до миграции) iterations не имеют — панель тогда
      // падает на плоский steps/thinking (legacy-режим ToolChain).
      iterations: Array.isArray(row.iterations) && row.iterations.length > 0
        ? (row.iterations as SubagentIteration[])
        : undefined,
      thinking: row.thinking ?? undefined,
      thinkingMs: row.thinkingMs ?? undefined,
    }
  }

  /**
   * Run-state суб-агента. Создаётся лениво: часть путей (decisions по цели/
   * списание) может обращаться к нему до первого события.
   */
  private stateOf(record: AgentRecord): SubagentRunState {
    let state = this.runStates.get(record.id)
    if (!state) {
      state = new SubagentRunState()
      this.runStates.set(record.id, state)
    }
    return state
  }

  /** Перенести живое состояние в record (для IPC/БД). Дёшево — по ссылкам. */
  private syncRun(record: AgentRecord, state: SubagentRunState): void {
    record.iterations = state.iterations
    record.thinking = state.thinking || undefined
    record.thinkingMs = state.thinkingMs
    record.isThinkingLive = state.thinkingLive || undefined
    record.pendingText = state.pendingText || undefined
  }

  /**
   * Плоский steps[] — legacy-представление для inline-карточки суб-агента в
   * чате (AgentCard) и счётчиков task-summary. Ход работы для панели живёт
   * отдельно, в iterations (богатый формат: callId/pending/diff/visualAnalysis).
   */
  private pushLegacyStep(record: AgentRecord, step: AgentStep): void {
    if (!Array.isArray(record.steps)) record.steps = []
    record.steps.push({
      id: `${Date.now()}-${Math.random()}`,
      type: step.type === 'tool_result' ? 'tool_result' : 'tool_call',
      toolName: step.toolName,
      toolArgs: step.toolArgs,
      content: step.content,
      success: step.success,
      timestamp: Date.now(),
      imageUrl: step.imageUrl,
      diff: step.diff,
      callId: step.callId,
      serverName: step.serverName,
      pending: step.pending,
    })
  }

  /** Освободить run-state завершённого агента (memory hygiene). */
  private dropRun(record: AgentRecord): void {
    this.runStates.delete(record.id)
    const timer = this.streamTimers.get(record.id)
    if (timer) {
      clearTimeout(timer)
      this.streamTimers.delete(record.id)
    }
    this.streamLastAt.delete(record.id)
  }

  /**
   * Лёгкий стрим-патч (agent:stream): thinking/pendingText/result-хвост.
   * Полный `agent:update` (со ВСЕМИ steps/iterations) шлём только на
   * структурных событиях, чтобы не сериализовать историю на каждый токен.
   * Троттлинг ПО АГЕНТУ + trailing-флеш, чтобы последний токен не терялся.
   */
  private broadcastStream(record: AgentRecord): void {
    if (record.status !== 'running') return
    const now = Date.now()
    const last = this.streamLastAt.get(record.id) ?? 0
    const wait = AgentManager.STREAM_THROTTLE_MS - (now - last)
    if (wait > 0) {
      if (!this.streamTimers.has(record.id)) {
        this.streamTimers.set(record.id, setTimeout(() => {
          this.streamTimers.delete(record.id)
          if (record.status === 'running') this.emitStream(record)
        }, wait))
      }
      return
    }
    this.emitStream(record)
  }

  private emitStream(record: AgentRecord): void {
    this.streamLastAt.set(record.id, Date.now())
    this.broadcast('agent:stream', {
      id: record.id,
      chatId: record.chatId,
      phase: record.isThinkingLive ? 'thinking' : (record.pendingText ? 'answering' : 'waiting'),
      thinking: record.thinking,
      thinkingMs: record.thinkingMs,
      isThinkingLive: record.isThinkingLive === true,
      pendingText: record.pendingText,
    })
  }

  /**
   * Троттлированная запись (debounce ~400мс). Для шагов — её и используем,
   * чтобы не долбить БД на каждый tool_call. Финальные переходы вызывают
   * persistNow напрямую.
   */
  private persist(record: AgentRecord) {
    const existing = this.persistTimers.get(record.id)
    if (existing) clearTimeout(existing)
    const t = setTimeout(() => {
      this.persistTimers.delete(record.id)
      try {
        saveSubagent(this.recordToRow(record))
      } catch (e: any) {
        console.warn(`[AgentManager] persist failed for ${record.id}: ${e.message}`)
      }
    }, 400)
    this.persistTimers.set(record.id, t)
  }

  /**
   * Мгновенная запись в БД (финальные переходы done/error/cancelled). Таймер
   * троттлинга при этом сбрасывается, чтобы «догоняющая» запись не перетёрла
   * финальный статус более ранним snapshot'ом.
   */
  private persistNow(record: AgentRecord) {
    const existing = this.persistTimers.get(record.id)
    if (existing) {
      clearTimeout(existing)
      this.persistTimers.delete(record.id)
    }
    try {
      saveSubagent(this.recordToRow(record))
    } catch (e: any) {
      console.warn(`[AgentManager] persistNow failed for ${record.id}: ${e.message}`)
    }
    // ── LRU eviction: terminated записи (done/error/cancelled) уже в БД —
    // нет нужды держать их в памяти с полным steps-массивом (мегабайты).
    // Оставляем последние 50, остальное UI достанет из БД по IPC.
    if (this.agents.size > 50) {
      const terminated = [...this.agents.entries()]
        .filter(([, r]) => r.status === 'done' || r.status === 'cancelled' || r.status === 'error')
        .sort((a, b) => (a[1].finishedAt ?? 0) - (b[1].finishedAt ?? 0))
      const toEvict = this.agents.size - 40
      for (let i = 0; i < toEvict && i < terminated.length; i++) {
        this.agents.delete(terminated[i][0])
      }
    }
  }

  /**
   * Регистрирует getter окна для broadcast. Принимает getter (а не само окно),
   * потому что registerAgentIPC вызывается ДО mainWindow.create() — на момент
   * регистрации окно ещё null. Resolution происходит в момент broadcast.
   * Также покрывает пересоздание окна: getter всегда возвращает актуальное.
   */
  registerWindowGetter(getter: () => BrowserWindow | BrowserWindow[] | null) {
    this.windowGetter = getter
  }

  onUpdate(listener: (record: AgentRecord) => void): () => void {
    this.updateListeners.add(listener)
    return () => this.updateListeners.delete(listener)
  }

  private updateListeners = new Set<(record: AgentRecord) => void>()

  /**
   * @deprecated использовать registerWindowGetter. Оставлен для обратной
   * совместимости — сразу регистрирует окно как константный getter.
   */
  registerWindow(win: BrowserWindow) {
    this.windowGetter = () => win
  }

  private broadcast(channel: string, payload: unknown) {
    if (channel === 'agent:update' && payload && typeof payload === 'object') for (const listener of this.updateListeners) { try { listener(payload as AgentRecord) } catch { /* UI observers are isolated */ } }
    const target = this.windowGetter?.()
    if (!target) return
    const wins = Array.isArray(target) ? target : [target]
    for (const win of wins) {
      if (!win.isDestroyed()) {
        try { win.webContents.send(channel, payload) } catch { /* renderer was closed */ }
      }
    }
  }

  getAll(): AgentRecord[] {
    return Array.from(this.agents.values()).sort((a, b) => a.createdAt - b.createdAt)
  }

  getOverview(chatId: string): SubagentOverviewItem[] {
    const items = new Map(loadSubagentOverview(chatId).map(item => [item.id, item]))
    for (const { id, chatId: owner, task, status, createdAt, finishedAt, role } of this.agents.values()) {
      if (owner === chatId) items.set(id, { id, task, status, createdAt, finishedAt, role })
    }
    return [...items.values()]
  }

  get(id: string): AgentRecord | undefined {
    return this.agents.get(id)
  }

  getChildren(parentId: string): AgentRecord[] {
    return this.getAll().filter(a => a.parentId === parentId)
  }

  getMaxParallel(): number {
    return (this.store?.get('agentSettings.maxParallelSubAgents', 5) as number) ?? 5
  }

  getRunningCount(parentId?: string): number {
    return this.getAll().filter(a =>
      a.status === 'running' &&
      (parentId == null || a.parentId === parentId)
    ).length
  }

  /** Auto isolation is a preference, not a launch restriction. */
  private resolveIsolation(request: IsolationMode, record: AgentRecord): 'worktree' | 'none' {
    if (request !== 'auto') return request
    if (!record.workdir || !record.writesFiles) return 'none'
    const key = workdirKey(record.workdir)
    return [...this.admitted.values()].some(other => other.writesFiles && workdirKey(other.workdir) === key)
      ? 'worktree'
      : 'none'
  }

  private async prepareWorktree(record: AgentRecord): Promise<void> {
    if (record.isolationMode !== 'worktree') return
    if (!record.workdir) {
      record.isolationMode = 'none'
      record.isolationFallback = 'not-git'
      return
    }
    try {
      const info = await createSubagentWorktree(record.workdir, record.id)
      if (info) {
        record.worktreeInfo = info
      } else {
        record.isolationMode = 'none'
        record.isolationFallback = 'not-git'
      }
    } catch (error) {
      record.isolationMode = 'none'
      record.isolationFallback = 'error'
      console.warn(`[AgentManager] worktree creation failed for ${record.id} (fallback to shared): ${error}`)
    }
  }

  private isCancelled(record: AgentRecord): boolean {
    return record.status === 'cancelled'
  }

  private stopWorker(id: string, worker: Worker): Promise<void> {
    disposeBrowserWorkerBroker(worker)
    this.workers.delete(id)
    const terminating = worker.terminate().then(() => {}, () => {})
    this.terminating.set(id, terminating)
    return terminating
  }

  /**
   * Сериализует merge-back per workdir (chain-mutex). Параллельные завершения
   * суб-агентов одного проекта выстраиваются в цепочку, чтобы `git apply`
   * не соревновался за index родителя.
   */
  private serializedMerge(workdir: string, info: WorktreeInfo): Promise<import('./WorktreeIsolation').MergeResult> {
    const key = workdirKey(workdir)
    const prev = this.mergeChain.get(key) ?? Promise.resolve()
    const result = prev.then(() => mergeWorktreeBack(workdir, info))
    const tail = result.then(() => undefined, () => undefined)
    this.mergeChain.set(key, tail)
    void tail.then(() => {
      if (this.mergeChain.get(key) === tail) this.mergeChain.delete(key)
    })
    return result
  }

  /**
   * §изоляция — note в summary, если worktree-изоляция не сработала и
   * суб-агент работал в общей папке проекта напрямую (в обход undoStack
   * родителя). Раньше об этом знал только console.warn main-процесса.
   */
  private appendIsolationFallbackNote(record: AgentRecord): void {
    const reason = record.isolationFallback === 'not-git'
      ? 'проект не является git-репозиторием'
      : 'не удалось создать worktree'
    record.summary += `\n\n[Внимание: worktree-изоляция не сработала (${reason}) — суб-агент работал в общей рабочей папке проекта напрямую.]`
  }

  /**
   * §rollback-subagent — merge worktree физически меняет родительский workdir
   * из main-процесса, поэтому локальный undoStack основного Agent этого не
   * видит. Добавляем снапшоты в liveSnapshots активного родительского turn'а.
   * При следующем sendDone они попадут в тот же file_snapshots/checkpoint.
   */
  private appendMergedSnapshots(chatId: string, snapshots: Array<{ path: string; contentBefore: string | null }>): void {
    if (snapshots.length === 0) return
    const run = activeRuns.get(chatId)
    if (!run || run.doneSent) return
    for (const snapshot of snapshots) {
      // Agent-side callback may deliver the same snapshot immediately after
      // this main-process append. Avoid duplicate identical events while still
      // preserving two different edits of the same file.
      const duplicate = run.liveSnapshots.some(existing =>
        existing.path === snapshot.path && existing.contentBefore === snapshot.contentBefore,
      )
      if (!duplicate) run.liveSnapshots.push(snapshot)
    }
    run.checkpointDirty = true
  }

  /**
   * §изоляция — финализация worktree при ошибке/краше суб-агента: правки не
   * выбрасываем молча. Есть изменения → сохраняем worktree + note в summary
   * (данные можно спасти вручную); нет изменений → discard. Ошибки самой
   * проверки не блокируют финализацию записи.
   */
  private async finalizeWorktreeOnError(record: AgentRecord): Promise<void> {
    if (!record.worktreeInfo || !record.workdir) return
    try {
      const hasChanges = await hasWorktreeChanges(record.worktreeInfo.worktreePath)
      if (hasChanges) {
        // §worktree-gc — сразу сносим build-артефакты: сохранённый для разбора
        // worktree должен весить мегабайты правок, а не гигабайты target/node_modules.
        await stripIgnoredHeavyDirs(record.worktreeInfo.worktreePath)
        record.summary += `\n\n[Суб-агент завершился с ошибкой, но успел изменить файлы — правки сохранены в worktree: ${record.worktreeInfo.worktreePath}]`
      } else {
        await discardWorktree(record.workdir, record.worktreeInfo)
      }
    } catch { /* noop */ }
  }

  async spawn(opts: {
    id: string
    parentId: string
    chatId: string
    task: string
    model?: string
    mode?: ChatMode
    storeData: Record<string, unknown>
    context?: SubagentContext
    isolation?: IsolationMode  // §изоляция — override режима worktree
    role?: string  // §roles — специализация суб-агента (researcher/editor/...)
    onFileSnapshot?: (snapshots: Array<{ path: string; contentBefore: string | null }>) => void
  }): Promise<{ summary: string; error?: string }> {
    // §roles — роль резолвится ДО модели: role-specific назначение
    // `subagent:<id>` приоритетнее opts.model / generic subagent / main.
    const roleDef = getSubagentRole(opts.role)
    const resolvedAssignment = resolveSubagentModelAssignment(
      opts.storeData.modelAssignments as Array<{ role: string; modelId: string; providerId: string }> | undefined,
      roleDef.id,
      opts.model,
    )
    const model = resolvedAssignment?.modelId || ''

    // §roles — прокидываем резолвленное назначение в storeData суб-агента под
    // ключом 'subagent': именно его читают AIClient (getModel /
    // getProviderInfoForRole) и getModelContextWindow(storeData, 'subagent').
    // Копируем storeData/assignments, чтобы не мутировать родительский прогон.
    const parentAssignments =
      (opts.storeData.modelAssignments as Array<{ role: string; modelId: string; providerId: string }> | undefined) ?? []
    const subStoreData: Record<string, unknown> = {
      ...opts.storeData,
      chatApprovalAllowlist: this.store?.get('chatApprovalAllowlist', {}) ?? opts.storeData.chatApprovalAllowlist,
      modelAssignments: [
        ...parentAssignments.filter(a => a.role !== 'subagent'),
        ...(resolvedAssignment ? [{ role: 'subagent', ...resolvedAssignment }] : []),
      ],
    }

    const isolationRequest = opts.isolation ?? opts.context?.isolation ?? roleDef.defaultIsolation
    const record: AgentRecord = {
      id: opts.id,
      parentId: opts.parentId,
      chatId: opts.chatId,
      task: opts.task,
      status: 'pending',
      model,
      mode: opts.mode ?? opts.context?.mode ?? 'code',
      steps: [],
      result: '',
      summary: '',
      createdAt: Date.now(),
      workdir: opts.context?.workdir,
      isolationMode: 'none',
      role: roleDef.id,
      writesFiles: !roleDef.allowedTools.length || roleDef.allowedTools.some(tool => WRITE_TOOLS.has(tool)),
      iterations: [],
    }

    this.agents.set(record.id, record)
    const maxParallel = Math.max(1, Math.floor(this.getMaxParallel()) || 1)
    if (this.admitted.size >= maxParallel) {
      record.status = 'error'
      record.error = `Достигнут глобальный лимит параллельных суб-агентов (${maxParallel}). Повторите вызов после завершения одного из них.`
      record.finishedAt = Date.now()
      this.persistNow(record)
      this.broadcast('agent:update', record)
      return { summary: '', error: record.error }
    }

    // Resolve isolation and reserve the slot synchronously: sibling spawns see
    // this reservation before starting their own setup, without waiting for it.
    record.isolationMode = this.resolveIsolation(isolationRequest, record)
    this.admitted.set(record.id, record)
    record.statusText = 'Подготовка к запуску'
    try {
      this.persist(record)
      this.broadcast('agent:update', record)
      if (record.isolationMode === 'worktree' && !this.isCancelled(record)) await this.prepareWorktree(record)
      if (this.isCancelled(record)) return { summary: '', error: SUBAGENT_CANCELLED }
      return await this._runWorker(record, subStoreData, opts.context, opts.onFileSnapshot)
    } catch (error) {
      if (this.isCancelled(record)) return { summary: '', error: SUBAGENT_CANCELLED }
      const message = error instanceof Error ? error.message : String(error)
      record.status = 'error'
      record.statusText = undefined
      record.error = message
      record.finishedAt = Date.now()
      const worker = this.workers.get(record.id)
      if (worker) await this.stopWorker(record.id, worker)
      this.resolvers.get(record.id)?.({ summary: '', error: message })
      await this.finalizeWorktreeOnError(record)
      this.persistNow(record)
      this.broadcast('agent:update', record)
      return { summary: record.summary, error: message }
    } finally {
      await this.terminating.get(record.id)
      this.terminating.delete(record.id)
      if (this.isCancelled(record) && record.worktreeInfo && record.workdir) {
        try { await discardWorktree(record.workdir, record.worktreeInfo) } catch { /* noop */ }
      }
      this.admitted.delete(record.id)
    }
  }

  private async _runWorker(
    record: AgentRecord,
    storeData: Record<string, unknown>,
    context?: SubagentContext,
    onFileSnapshot?: (snapshots: Array<{ path: string; contentBefore: string | null }>) => void,
  ): Promise<{ summary: string; error?: string }> {
    // §roles — получаем roleDef из record.role (roleDef из spawn здесь не виден).
    const roleDef = getSubagentRole(record.role)
    const effectiveWorkdir = record.worktreeInfo?.worktreePath ?? context?.workdir
    // §worktree — маппинг projectRoot → worktreePath для авто-перенаправления
    // путей мутирующих тулов суб-агента (см. Agent.worktreeMap).
    const worktreeMap = record.worktreeInfo && record.workdir
      ? { projectRoot: record.workdir, worktreePath: record.worktreeInfo.worktreePath }
      : undefined
    // §worktree — суб-агент должен знать свою реальную рабочую директорию:
    // раньше промпт не содержал пути, модель получала от родителя абсолютные
    // пути проекта и работала с ними (спам approval «вне workdir» + правки
    // мимо worktree). Добавляем явный блок в system prompt.
    const workdirNotice = record.worktreeInfo
      ? `\n\nВАЖНО — твоя рабочая директория (workdir): "${record.worktreeInfo.worktreePath}"\nЭто отдельная git-worktree копия проекта (снапшот HEAD). Все файловые операции (edit_file, write_file, cwd для run_command) выполняй ТОЛЬКО с путями внутри этой директории — используй относительные пути или пути внутри workdir. Пути исходного проекта (${record.workdir}\\...) автоматически перенаправляются в workdir, но лучше сразу указывай верные пути. НЕ пиши в исходную папку проекта — твои изменения смержатся обратно автоматически после завершения.`
      : effectiveWorkdir
        ? `\n\nТвоя рабочая директория (workdir): "${effectiveWorkdir}". Файловые операции и команды выполняй относительно неё (или указывай cwd).`
        : ''

    // Токен для воркера — с авто-refresh (сам воркер рефрешить не может:
    // electron-store/tokenStore в worker_threads недоступны).
    const gatewayToken = await getGatewayAuthToken().catch(() => getAccessToken())
    // ChatGPT-подписка (Codex): воркер не умеет читать codexAuth — кладём снапшот,
    // обновление идёт round-trip'ом 'codex_token_refresh'.
    const codexToken = await getCodexAccessToken().catch(() => null)
    const codexAccountId = getCodexAccountId()
    // Мини-агенты: глобальный снапшот настроек — воркер применяет его ДО
    // первого раунда (иначе глобальный Off не действовал бы до сообщения
    // 'assistants_settings', а для суб-агентов оно не приходит вовсе).
    // Суб-агент сохраняет детерминированный janitor, LLM-роли гасит сам воркер.
    const assistantsSettingsSnapshot = getAssistantsSettings()
    // Briefing continuity (git) — снапшот из main-кеша, воркер git не запускает.
    // Within(...) — с бюджетом ожидания: старт суб-агента не блокируется на git.
    const briefingContinuity = assistantsSettingsSnapshot.enabled && assistantsSettingsSnapshot.briefingEnabled
      ? await getBriefingContinuityWithin(effectiveWorkdir)
      : ''
    if (this.isCancelled(record)) return { summary: '', error: SUBAGENT_CANCELLED }

    return new Promise((resolvePromise) => {
      const workerPath = join(__dirname, 'ai-worker.js')
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined
      const pendingRequests = new Map<string, 'confirm' | 'question'>()
      const clearPendingRequest = (reqId: string, kind: 'confirm' | 'question') => {
        pendingRequests.delete(reqId)
        if (kind === 'confirm') confirmCallbacks.delete(reqId)
        else questionCallbacks.delete(reqId)
        ipcMain.removeAllListeners(`agent:${kind}:response:${reqId}`)
      }
      const sendPrompt = (channel: 'agent:confirm' | 'agent:question', payload: unknown): boolean => {
        try {
          const win = this.windowGetter?.()
          const target = Array.isArray(win) ? win[0] : win
          if (!target || target.isDestroyed()) return false
          const contents = target.webContents
          if (contents.isDestroyed() || contents.isCrashed()) return false
          contents.send(channel, payload)
          return true
        } catch {
          // The renderer can close between the liveness check and send().
          return false
        }
      }
      const resolve = (result: { summary: string; error?: string }) => {
        if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = undefined }
        this.resolvers.delete(record.id)
        const hostWin = this.windowGetter?.()
        const targetWin = Array.isArray(hostWin) ? hostWin[0] : hostWin
        for (const [reqId, kind] of pendingRequests) {
          clearPendingRequest(reqId, kind)
          // Суб-агент завершён/остановлен — его вопрос и диалог подтверждения
          // больше не актуальны, убираем их из глобальных оверлеев.
          if (kind === 'question') {
            try { targetWin?.webContents.send('agent:question:dismiss', reqId) } catch { /* окно закрыто */ }
          } else {
            try { targetWin?.webContents.send('agent:confirm:dismiss', reqId) } catch { /* окно закрыто */ }
          }
        }
        pendingRequests.clear()
        resolvePromise(result)
      }
      this.resolvers.set(record.id, resolve)

      const browserMode = getChatBrowserMode(record.chatId)
      let worker: Worker
      try {
        worker = new Worker(workerPath, {
          workerData: {
            storeData: {
              ...storeData,
              chatApprovalAllowlist: this.store?.get('chatApprovalAllowlist', {}) ?? storeData.chatApprovalAllowlist,
              customToolsEnabled: this.store?.get('customToolsEnabled', false) === true,
              disabledTools: this.store?.get('disabledTools', []) ?? [],
            },
            isSubAgent: true,
            mode: record.mode,
            // Снапшот кэша gateway-моделей — worker не может фетчить сам
            // (gateway:fetchModels только в main), а getModelContextWindow
            // для 'syntee-gateway' берёт contextWindow из этого кэша.
            gatewayModels: getGatewayModelsCache(),
            // Калибровка оценки контекста (usageTracker): воркер не имеет
            // доступа к стору, коэффициенты передаём снапшотом.
            contextCalibration: exportCalibration(),
            catalogCachePath: join(app.getPath('userData'), 'modelsCatalog.json'),
            gatewayToken,
            // ChatGPT-подписка (Codex): токен и account id — снапшотом из main,
            // refresh идёт round-trip'ом 'codex_token_refresh' (см. обработчик ниже).
            codexToken,
            codexAccountId,
            fileCacheSnapshot: getFileCacheSnapshot(record.chatId),
            workdir: effectiveWorkdir,
            // §worktree — маппинг путей projectRoot → worktreePath (Agent.worktreeMap)
            worktreeMap,
            projectId: context?.projectId,
            // Тумблер «Управление браузером» чата — суб-агент наследует.
            browserMode,
            // Мини-агенты: снапшот настроек (детерминированный janitor у
            // суб-агента сохраняется, LLM-роли гасит воркер) + briefing git.
            assistantsSettings: assistantsSettingsSnapshot,
            briefingContinuity,
          },
          env: process.env,
        })
      } catch (e: any) {
        record.status = 'error'
        record.error = e.message
        record.finishedAt = Date.now()
        void this.finalizeWorktreeOnError(record).finally(() => {
          this.persistNow(record)
          this.broadcast('agent:update', record)
          resolve({ summary: record.summary, error: e.message })
        })
        return
      }

      this.workers.set(record.id, worker)
      attachBrowserWorkerBroker(worker, async (payload, signal) => {
        const { browserManager } = await import('./BrowserManager')
        if (signal.aborted || record.status !== 'running') return { success: false, error: 'Browser run stopped.' }
        return browserManager.execute(record.chatId, { ...payload, action: String(payload.action ?? '') } as Parameters<typeof browserManager.execute>[1], signal)
      })
      record.status = 'running'
      record.statusText = undefined
      // A parent turn must not wait forever for a delegated job. This is an
      // outer safety net; individual tools and the worker still have their
      // own timeouts. Keep it long enough for genuine implementation tasks.
      timeoutTimer = setTimeout(() => {
        if (record.status !== 'running') return
        record.status = 'error'
        record.error = 'Суб-агент превысил общий лимит времени (60 минут)'
        record.finishedAt = Date.now()
        void this.stopWorker(record.id, worker).then(async () => {
          record.summary = buildSubagentSummary(record.result.trim(), undefined)
          if (record.worktreeInfo && record.workdir) await this.finalizeWorktreeOnError(record)
        }).finally(() => {
          this.persistNow(record)
          this.broadcast('agent:update', record)
          resolve({ summary: record.summary, error: record.error })
        })
      }, 60 * 60 * 1000)
      this.persist(record)
      this.broadcast('agent:update', record)

      const agentSettings: Record<string, unknown> = {
        approvalMode: 'auto', toolOutputMode: 'normal', enableThinking: false,
        ...((storeData.agentSettings as Record<string, unknown> | undefined) ?? {}),
      }
      // §roles — keep sub-agent runs bounded. The previous hard-coded 1024
      // made a delegation potentially run for a very long time. Respect an
      // explicit setting, otherwise use a practical default for one-shot work.
      const configuredMaxSteps = Number(agentSettings.subagentMaxSteps)
      agentSettings.maxSteps = Number.isFinite(configuredMaxSteps) && configuredMaxSteps > 0
        ? Math.min(1024, Math.floor(configuredMaxSteps))
        : 256
      // Apply the role allowlist, then exclude tools that require a foreground
      // chat worker even for the unrestricted implementer. Subagent runs have
      // no working-memory or todo update handler; advertising those tools would
      // report success without updating the intended state.
      const foregroundOnlyTools = new Set([
        'spawn_agent', 'get_agent_status', 'manage_dots', 'manage_chats', 'get_main_chat_messages',
        'update_working_memory', 'update_todo',
      ])
      const fullSchemas = getToolSchemas({
        mode: record.mode,
        browserMode,
        customToolsEnabled: this.store?.get('customToolsEnabled', false) === true,
        disabledTools: (this.store?.get('disabledTools', []) ?? []) as string[],
      })
      const effectiveToolSchemas = (roleDef.allowedTools.length > 0
        ? fullSchemas.filter(s => {
            const name = (s as { function: { name: string } }).function.name
            // Unknown external tools cannot safely bypass a read-only role.
            return roleDef.allowedTools.includes(name)
          })
        : fullSchemas
      ).filter(s => !foregroundOnlyTools.has(s.function.name)
        && (s.function.name !== 'project_map' || !!context?.projectId))
      // §roles — subagentRole для Agent.run() options (defense-in-depth в Agent.ts)
      const subagentRole = record.role

      // §roles — fallback systemPrompt (когда context?.systemPrompt не передан,
      // т.е. chat.ipc.ts не сформировал промпт). Same builder as the primary path.
      const fallbackSystemPrompt = buildSubagentSystemPrompt({ role: roleDef, task: record.task })
      // §worktree — добавляем блок с реальной workdir суб-агента (worktree или
      // workdir проекта) к промпту из контекста или fallback.
      const mapGuidance = buildSubagentMapGuidance({
        hasProject: !!context?.projectId,
        hasMapTool: effectiveToolSchemas.some(s => s.function.name === 'project_map'),
        isolatedWorktree: !!record.worktreeInfo,
      })
      const effectiveSystemPrompt = (context?.systemPrompt ?? fallbackSystemPrompt) + workdirNotice + mapGuidance

      worker.postMessage({
        chatId: `subagent:${record.id}`,
        msgId: record.id,
        content: record.task,
        history: context?.history ?? [],
        systemPrompt: effectiveSystemPrompt,
        enableTools: true,
        incognito: false,
        agentSettings,
        storeData,
        workingMemory: context?.workingMemory ?? '',
        toolSchemas: effectiveToolSchemas,
        subagentRole,
        // §roles — резолвленная модель/провайдер суб-агента: используется
        // воркером для учёта стоимости сессии (recordSessionCost).
        modelId: record.model || undefined,
        providerId: (storeData.modelAssignments as Array<{ role: string; providerId: string }> | undefined)
          ?.find(a => a.role === 'subagent')?.providerId || undefined,
      })

      worker.on('message', (msg: Record<string, unknown>) => {
        // Usage already incurred belongs to the parent chat, even if cancelled.
        if (msg.type === 'request_usage') {
          acceptAIUsage({ ...(msg.event as AIRequestUsage), chatId: record.chatId })
          return
        }
        if (record.status !== 'running') return
        switch (msg.type) {
          case 'list_extensions':
          case 'get_skill':
            worker.postMessage(extensionToolReply(record.chatId, msg))
            break

          // Worker поймал 401 от gateway и просит свежий JWT (сам рефрешить
          // не может — electron-store в worker недоступен). Отвечаем токеном
          // (или null, если refresh-токен тоже мёртв).
          case 'gateway_token_refresh': {
            const replyId = msg.replyId as string
            forceRefreshGatewayToken()
              .then((token) => worker.postMessage({ replyId, token }))
              .catch(() => worker.postMessage({ replyId, token: null }))
            break
          }
          // Суб-агент поймал 401 от бэкенда ChatGPT — просит свежий Codex-токен.
          case 'codex_token_refresh': {
            const replyId = msg.replyId as string
            forceRefreshCodexToken()
              .then((token) => worker.postMessage({ replyId, token }))
              .catch(() => worker.postMessage({ replyId, token: null }))
            break
          }
          case 'file_snapshot': {
            // Worktree paths are disposable copies. Parent-side snapshots are
            // captured immediately before git apply; never store those paths.
            if (record.worktreeInfo) break
            const snapshot = msg.snapshot as { path?: unknown; contentBefore?: unknown } | undefined
            if (snapshot && typeof snapshot.path === 'string') {
              const normalized = {
                path: snapshot.path,
                contentBefore: typeof snapshot.contentBefore === 'string' ? snapshot.contentBefore : null,
              }
              onFileSnapshot?.([normalized])
              if (!onFileSnapshot) this.appendMergedSnapshots(record.chatId, [normalized])
              // Briefing-continuity кеш: суб-агент правит файлы — следующее
              // «git status» для этой workdir должно пересчитаться (git сам
              // о правке не знает, пока файл не попал в его индекс).
              noteBriefingChanges(effectiveWorkdir, [normalized.path])
            }
            break
          }
          case 'step': {
            const step = msg.step as AgentStep & { imageUrl?: string }
            const state = this.stateOf(record)
            switch (step.type) {
              case 'tool_call_pending': {
                // Ранняя карточка тула: аргументы ещё стримятся. Живёт только
                // в памяти (не персистим) — настоящий tool_call заменит её
                // in-place по pendingCallId.
                state.onToolCallPending(step)
                this.syncRun(record, state)
                this.broadcast('agent:update', record)
                break
              }
              case 'tool_call': {
                state.onToolCall(step)
                this.pushLegacyStep(record, step)
                this.syncRun(record, state)
                this.persist(record)
                this.broadcast('agent:update', record)
                break
              }
              case 'tool_result': {
                state.onToolResult(step)
                this.pushLegacyStep(record, step)
                this.syncRun(record, state)
                this.persist(record)
                this.broadcast('agent:update', record)
                break
              }
              case 'tool_result_update': {
                // Native analyze_image: обновление уже показанного результата.
                state.onToolResultUpdate(step)
                this.syncRun(record, state)
                this.persist(record)
                this.broadcast('agent:update', record)
                break
              }
              case 'steer':
              case 'hint':
              case 'janitor': {
                state.onAuxStep(step)
                this.syncRun(record, state)
                this.persist(record)
                this.broadcast('agent:update', record)
                break
              }
              case 'thought': {
                // Legacy/fallback: reasoning пришёл без стриминга. Кладём в
                // текущий pending-thinking итерации — в плоский steps больше
                // не пишем (иначе он двоится с thinking_token).
                state.onThinkingToken(step.content)
                state.onThinkingDone(0)
                this.syncRun(record, state)
                this.persist(record)
                this.broadcast('agent:update', record)
                break
              }
              default:
                break
            }
            break
          }
          case 'thinking_token': {
            // Reasoning стримится в ТЕКУЩЕЕ рассуждение итерации. Полный
            // record на каждый токен не шлём — лёгкий agent:stream патч
            // (иначе на каждый токен сериализовались все steps/iterations).
            const state = this.stateOf(record)
            state.onThinkingToken(typeof msg.token === 'string' ? msg.token : '')
            this.syncRun(record, state)
            this.broadcastStream(record)
            break
          }
          case 'thinking_done': {
            const state = this.stateOf(record)
            state.onThinkingDone(msg.thinkingMs as number)
            this.syncRun(record, state)
            this.broadcast('agent:update', record)
            break
          }
          case 'agent_status': {
            // Live-статус агента ("Думаю...", "Rate limit — жду 3с...")
            record.statusText = msg.text as string
            this.broadcast('agent:update', record)
            break
          }
          case 'token': {
            const token = typeof msg.token === 'string' ? msg.token : ''
            record.result += token
            const state = this.stateOf(record)
            state.onText(token)
            this.syncRun(record, state)
            this.broadcastStream(record)
            break
          }
          case 'done': {
            if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = undefined }
            // Персистим round-robin индекс ключей провайдера, обновлённый суб-агентом
            if (msg.updatedProviders && this.store) {
              this.store.set('providers', msg.updatedProviders)
            }
            // Мержим обновлённый кэш файлов в кэш родительского чата
            if (msg.fileCacheUpdates) {
              mergeFileCache(record.chatId, msg.fileCacheUpdates as Record<string, unknown> as never)
            }
            // Итерации воркера — авторитетный источник хода работы (там же
            // хвостовые рассуждения и финальный текст).
            const state = this.stateOf(record)
            state.applyWorkerIterations(msg.collectedIters)
            state.settle()
            this.syncRun(record, state)
            if (typeof msg.fullText === 'string' && msg.fullText) record.result = msg.fullText
            // Полный текст reasoning прогона (для legacy-режима панели и БД):
            // после финиша live-блока уже нет, а record.thinking до этого
            // содержал только текущий раунд.
            if (!record.iterations?.length && typeof msg.thinkingText === 'string' && msg.thinkingText) {
              record.thinking = msg.thinkingText
              record.thinkingMs = typeof msg.thinkingMs === 'number' ? msg.thinkingMs : record.thinkingMs
            }
            // Cancelled/timed-out workers are filtered at the message boundary.
            record.status = 'done'
            record.finishedAt = Date.now()
            record.pendingText = undefined
            record.isThinkingLive = undefined
            record.summary = buildSubagentSummary(record.result.trim(), msg.agentSummary)
            // §изоляция — предупредить, что суб-агент работал в общей папке
            // проекта (worktree не создался), а не в изолированной копии.
            if (record.isolationFallback) this.appendIsolationFallbackNote(record)
            const terminated = this.stopWorker(record.id, worker)
            this.resolvers.delete(record.id)
            this.dropRun(record)
            // §изоляция — merge-back worktree в родительский workdir (сериализованно
            // per workdir). Отменённый суб-агент уже discard'нут cancel() — не трогаем.
            if (record.worktreeInfo && record.workdir) {
              ;(async () => {
                try {
                  await terminated
                  const mergeResult = await this.serializedMerge(record.workdir!, record.worktreeInfo!)
                  onFileSnapshot?.(mergeResult.fileSnapshots)
                  if (!onFileSnapshot) this.appendMergedSnapshots(record.chatId, mergeResult.fileSnapshots)
                  if (mergeResult.conflict) {
                    record.summary += `\n\n[Внимание: конфликт слияния worktree с WIP родителя. Конфликтные файлы возвращены к версии родителя; изменения суб-агента полностью сохранены в worktree: ${record.worktreeInfo!.worktreePath}. Часть неконфликтных правок могла примениться — проверь git status.]`
                  } else if (!mergeResult.ok) {
                    record.summary += `\n\n[Ошибка слияния worktree: ${mergeResult.error}.${mergeResult.worktreeKept ? ` Worktree сохранён: ${record.worktreeInfo!.worktreePath}` : ' Изменения суб-агента НЕ применены.'}]`
                  }
                  if (!mergeResult.worktreeKept) {
                    try { await cleanupWorktree(record.workdir!, record.worktreeInfo!) } catch { /* noop */ }
                  } else {
                    // §worktree-gc — keep-нутый worktree (конфликт/ошибка merge):
                    // build-артефакты данным не являются — сносим сразу, чтобы
                    // «сохранён для разбора» не весил гигабайты до GC-свипа.
                    void stripIgnoredHeavyDirs(record.worktreeInfo!.worktreePath).catch(() => {})
                  }
                 } catch (e: any) {
                   record.summary += `\n\n[Необработанная ошибка merge worktree: ${e.message}. Worktree сохранён: ${record.worktreeInfo!.worktreePath}]`
                   void stripIgnoredHeavyDirs(record.worktreeInfo!.worktreePath).catch(() => {})
                 }
                this.persistNow(record)
                this.broadcast('agent:update', record)
resolve({ summary: record.summary })
              })()
            } else {
              this.persistNow(record)
              this.broadcast('agent:update', record)
              resolve({ summary: record.summary })
            }
             break
           }
             case 'error': {
              if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = undefined }
              // Персистим round-robin если суб-агент успел его обновить перед ошибкой
             if (msg.updatedProviders && this.store) {
               this.store.set('providers', msg.updatedProviders)
             }
             if (msg.fileCacheUpdates) {
               mergeFileCache(record.chatId, msg.fileCacheUpdates as Record<string, unknown> as never)
             }
             record.status = 'error'
            record.error = msg.error as string
            record.finishedAt = Date.now()
            // Ход работы, накопленный до ошибки, сохраняем как есть — панель
            // покажет, на чём именно агент остановился (незавершённые тулы
            // останутся pending-карточками, как в чате при Стоп/обрыве).
            {
              const state = this.runStates.get(record.id)
              if (state) {
                state.flushPending()
                state.settle()
                this.syncRun(record, state)
              }
            }
            record.isThinkingLive = undefined
            // Если суб-агент успел накопить текст/шаги до ошибки — отдаём это
            // родителю как частичный summary вместо пустой строки, иначе
            // родительский агент теряет весь прогресс суб-агента.
            record.summary = buildSubagentSummary(record.result.trim(), msg.agentSummary)
            if (record.isolationFallback) this.appendIsolationFallbackNote(record)
            const terminated = this.stopWorker(record.id, worker)
            this.resolvers.delete(record.id)
            this.dropRun(record)
             // §изоляция — при ошибке суб-агент мог успеть сделать полезные
             // правки (ошибка API на последнем шаге, rate limit и т.п.).
             // Раньше worktree безусловно discard'ился — правки молча
             // терялись. Теперь: есть изменения → сохраняем worktree + note;
             // нет → discard.
             if (record.worktreeInfo && record.workdir) {
               ;(async () => {
                 await terminated
                 await this.finalizeWorktreeOnError(record)
                 this.persistNow(record)
                 this.broadcast('agent:update', record)
resolve({ summary: record.summary, error: record.error })
              })()
            } else {
              this.persistNow(record)
              this.broadcast('agent:update', record)
resolve({ summary: record.summary, error: record.error })
            }
             break
           }

          // Like recall, saves must be serviced in main and always receive a reply.
          case 'save_memory': {
            const replyId = msg.replyId as string
            ;(async () => {
              try {
                if (!getMemorySettings().enabled) {
                  worker.postMessage({ type: 'save_memory_reply', replyId, success: false, error: 'Память выключена.' })
                  return
                }
                const item = await saveMemoryItem({
                  title: msg.title as string,
                  content: msg.content as string,
                  kind: msg.kind as SaveMemoryInput['kind'],
                  scope: msg.scope as SaveMemoryInput['scope'],
                  key: msg.key as string | undefined,
                  category: msg.category as string | undefined,
                  importance: msg.importance as number | undefined,
                  projectId: msg.projectId as string | undefined,
                  chatId: msg.chatId as string | undefined,
                  source: 'agent_tool',
                })
                worker.postMessage({ type: 'save_memory_reply', replyId, success: true, id: item.id })
              } catch (e) {
                worker.postMessage({ type: 'save_memory_reply', replyId, success: false, error: e instanceof Error ? e.message : String(e) })
              }
            })()
            break
          }

          // Recall runs in main: the worker thread has no initialized DB/settings
          // store. Always answer the request, including disabled/search failure.
          case 'recall_memory': {
            const replyId = msg.replyId as string
            ;(async () => {
              try {
                const scope = msg.scope as 'global' | 'project' | 'all' | undefined
                if (!getMemorySettings().enabled) {
                  worker.postMessage({ type: 'recall_memory_reply', replyId, success: false, results: [], error: 'Память выключена.' })
                  return
                }
                if (!getGlobalMemoryEnabled() && scope === 'global') {
                  worker.postMessage({ type: 'recall_memory_reply', replyId, success: false, results: [], error: 'Глобальная память выключена.' })
                  return
                }
                const results = await searchAllSources({
                  query: msg.query as string,
                  kind: msg.kind as never,
                  scope,
                  projectId: msg.projectId as string | undefined,
                  limit: msg.limit as number | undefined,
                  sources: msg.sources as never,
                  crossProject: msg.crossProject as boolean | undefined,
                })
                try {
                  const ids = results.filter(r => r.source === 'memory' && r.item?.id).map(r => r.item!.id)
                  if (ids.length) bumpMemoryHit(ids)
                } catch (e) { console.warn('[AgentManager] recall feedback failed:', e) }
                worker.postMessage({ type: 'recall_memory_reply', replyId, success: true, results: results.map(r => ({
                  source: r.source, title: r.item?.title ?? null, content: r.content, score: r.score,
                  kind: r.item?.kind, scope: r.item?.scope, key: r.item?.key ?? null,
                  chatId: r.chatId, chatTitle: r.chatTitle, messageId: r.messageId, role: r.role, date: r.date,
                })) })
              } catch (e) {
                worker.postMessage({ type: 'recall_memory_reply', replyId, success: false, results: [], error: e instanceof Error ? e.message : String(e) })
              }
            })()
            break
          }

          // project_map runs in main: the worker thread has no initialized DB
          // (pattern recall_memory). Логика тула — projectMapQuery целиком:
          // mapStore/mapSemantic/sidecar живут в main-процессе.
          case 'project_map': {
            const replyId = msg.replyId as string
            const rpcStarted = Date.now()
            log('[project_map] rpc: action=%s project=%s', msg.action, String(msg.projectId ?? '').slice(0, 8))
            ;(async () => {
              try {
                const result = await projectMapQuery(
                  {
                    action: msg.action as
                      | 'search' | 'semantic' | 'callers' | 'callees' | 'file' | 'overview'
                      | 'god' | 'communities' | 'path' | 'explain' | 'affected',
                    query: msg.query as string | undefined,
                    to: msg.to as string | undefined,
                    path: msg.path as string | undefined,
                    nodeId: msg.nodeId as string | undefined,
                    limit: msg.limit as number | undefined,
                    depth: msg.depth as number | undefined,
                    relations: msg.relations as Array<'calls' | 'references' | 'imports'> | undefined,
                    budget: msg.budget as number | undefined,
                  },
                  (msg.projectId as string | undefined) ?? undefined,
                )
                log('[project_map] rpc done in %dms (success=%s)', Date.now() - rpcStarted, result.success)
                worker.postMessage({ type: 'project_map_reply', replyId, ...result })
              } catch (e) {
                log('[project_map] rpc FAILED in %dms: %s', Date.now() - rpcStarted, e instanceof Error ? e.message : String(e))
                worker.postMessage({ type: 'project_map_reply', replyId, success: false, output: '', error: e instanceof Error ? e.message : String(e) })
              }
            })()
            break
          }

          // ── confirm: суб-агент запрашивает разрешение на dangerous-тул ──
          // Зеркало chat.ipc.ts:1981-2015. Без этого case worker Promise
          // висит вечно → суб-агент зависает на await onConfirm.
          case 'confirm': {
            const { reqId, toolName, args } = msg as { reqId: string; toolName: string; args: Record<string, unknown>; dangerLevel?: string; dangerReason?: string; previewDiff?: string }
            pendingRequests.set(reqId, 'confirm')
            confirmCallbacks.set(reqId, (approved: boolean, always?: string, toolWide?: boolean) => {
              clearPendingRequest(reqId, 'confirm')
              if (record.status !== 'running') return
              const grant = this.store ? persistApprovalGrant(this.store, { toolName, args, chatId: record.chatId, approved, always, toolWide, role: 'subagent' }) : undefined
              worker.postMessage({ type: 'confirm_reply', replyId: `confirm-reply-${reqId}`, approved, always: grant?.scope, match: grant?.match })
            })
            ipcMain.once(`agent:confirm:response:${reqId}`, (_, approved: boolean, always?: string, toolWide?: boolean) => {
              confirmCallbacks.get(reqId)?.(approved, always, toolWide)
            })
            if (!sendPrompt('agent:confirm', {
              reqId, toolName, args,
              dangerLevel: msg.dangerLevel,
              dangerReason: msg.dangerReason,
              previewDiff: msg.previewDiff,
            })) {
              clearPendingRequest(reqId, 'confirm')
              worker.postMessage({ type: 'confirm_reply', replyId: `confirm-reply-${reqId}`, approved: false })
              break
            }
            {
              const nm = getNotificationManager()
              const dangerLevel = (msg as { dangerLevel?: string }).dangerLevel
              const toolLabel = toolName === 'run_command' ? 'Команда' : toolName === 'write_file' ? 'Запись файла' : toolName === 'edit_file' ? 'Правка файла' : toolName
              nm?.push({
                type: 'permission',
                title: `Суб-агент: запрос разрешения — ${toolLabel}`,
                body: (msg as { dangerReason?: string }).dangerReason || `Суб-агент хочет выполнить ${toolName}`,
                priority: dangerLevel === 'high' ? 'urgent' : 'warning',
                actions: [
                  { id: 'approve', label: 'Разрешить' },
                  { id: 'deny', label: 'Отклонить' },
                ],
                reqId,
                chatId: record.chatId,
              })
            }
            break
          }

          // ── question: суб-агент вызывает ask_user ──
          // Зеркало chat.ipc.ts:2018-2050.
          case 'question': {
            const reqId = msg.reqId as string
            const questions = msg.questions as import('../../shared/types').QuestionSpec[]
            pendingRequests.set(reqId, 'question')
            questionCallbacks.set(reqId, (answers: import('../../shared/types').QuestionAnswer[]) => {
              clearPendingRequest(reqId, 'question')
              if (record.status !== 'running') return
              worker.postMessage({ type: 'question_reply', replyId: `question-reply-${reqId}`, answers })
            })
            ipcMain.once(`agent:question:response:${reqId}`, (_e, answers: import('../../shared/types').QuestionAnswer[]) => {
              questionCallbacks.get(reqId)?.(answers)
            })
            if (!sendPrompt('agent:question', { reqId, questions, chatId: record.chatId, msgId: msg.msgId })) {
              clearPendingRequest(reqId, 'question')
              worker.postMessage({
                type: 'question_reply', replyId: `question-reply-${reqId}`,
                error: 'ask_user is unavailable: no live chat window could receive the question.',
              })
              break
            }
            {
              const nm = getNotificationManager()
              const firstQ = questions[0]
              if (firstQ) {
                nm?.push({
                  type: 'ask_user',
                  title: firstQ.header || 'Вопрос от суб-агента',
                  body: firstQ.question,
                  priority: 'warning',
                  actions: [{ id: 'open', label: 'Открыть' }],
                  reqId,
                  chatId: record.chatId,
                })
              }
            }
            break
          }

          // ── render_page: суб-агент просит отрендерить SPA-страницу ──
          // Зеркало chat.ipc.ts:2281-2327. BrowserWindow доступен только в main.
          case 'render_page': {
            const replyId = msg.replyId as string
            const renderUrl = msg.url as string
            const waitSelector = msg.waitSelector as string | undefined
            const renderTimeoutMs = (msg.timeoutMs as number | undefined) ?? 25000
            const renderMsgId = msg.msgId as string
            const renderChatId = record.chatId
            ;(async () => {
              try {
                {
                  const win = this.windowGetter?.()
                  const target = Array.isArray(win) ? win[0] : win
                  target?.webContents.send('agent:tool_progress', {
                    msgId: renderMsgId, chatId: renderChatId,
                    toolName: 'fetch_page', stage: 'rendering',
                    detail: `Rendering: ${renderUrl}`,
                    ts: Date.now(),
                  })
                }
                const { renderSpaPage } = await import('../tools/spaRenderer')
                const result = await renderSpaPage(renderUrl, { waitSelector, timeoutMs: renderTimeoutMs })
                {
                  const win = this.windowGetter?.()
                  const target = Array.isArray(win) ? win[0] : win
                  target?.webContents.send('agent:tool_progress', {
                    msgId: renderMsgId, chatId: renderChatId,
                    toolName: 'fetch_page', stage: 'done',
                    ts: Date.now(),
                  })
                }
                worker.postMessage({
                  type: 'render_page_reply',
                  replyId,
                  html: result.html,
                  title: result.title,
                  text: result.text,
                  apiEndpoints: result.apiEndpoints,
                  error: result.error,
                })
              } catch (e: unknown) {
                const errMsg = e instanceof Error ? e.message : String(e)
                {
                  const win = this.windowGetter?.()
                  const target = Array.isArray(win) ? win[0] : win
                  target?.webContents.send('agent:tool_progress', {
                    msgId: renderMsgId, chatId: renderChatId,
                    toolName: 'fetch_page', stage: 'error',
                    ts: Date.now(),
                  })
                }
                worker.postMessage({
                  type: 'render_page_reply',
                  replyId,
                  html: '',
                  error: errMsg,
                })
              }
            })()
            break
          }

          // ── browser_op: суб-агент вызывает browser-тулы (зеркало
          // chat.ipc.ts). Гейтинг browserMode чата — в BrowserManager. ──
          case 'browser_op':
          case 'browser_op_cancel':
            // Handled by the same scoped broker as ordinary chat workers.
            break
          default:
            if (typeof msg.replyId === 'string') {
              const error = `Subagent worker request has no handler: ${String(msg.type)}`
              log('[AgentManager] %s', error)
              worker.postMessage({ type: 'worker_rpc_error', replyId: msg.replyId, success: false, error })
            }
        }
      })

      worker.on('error', (e) => {
        if (record.status !== 'running') return
        if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = undefined }
        {
          const state = this.runStates.get(record.id)
          if (state) {
            state.flushPending()
            state.settle()
            this.syncRun(record, state)
          }
          record.isThinkingLive = undefined
          this.dropRun(record)
        }
        record.summary = buildSubagentSummary(record.result.trim(), undefined)
        record.status = 'error'
        record.error = e.message
        record.finishedAt = Date.now()
        const terminated = this.stopWorker(record.id, worker)
        // §изоляция — при crash worker'а правки не выбрасываем молча:
        // есть изменения → сохраняем worktree + note в summary.
        if (record.worktreeInfo && record.workdir) {
          ;(async () => {
            await terminated
            await this.finalizeWorktreeOnError(record)
            this.persistNow(record)
            this.broadcast('agent:update', record)
            resolve({ summary: record.summary, error: e.message })
          })()
        } else {
          this.persistNow(record)
          this.broadcast('agent:update', record)
resolve({ summary: '', error: e.message })
          }
        })

      worker.on('exit', (code) => {
        if (record.status === 'running') {
          if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = undefined }
          {
            const state = this.runStates.get(record.id)
            if (state) {
              state.flushPending()
              state.settle()
              this.syncRun(record, state)
            }
            record.isThinkingLive = undefined
            this.dropRun(record)
          }
          record.status = code === 0 ? 'done' : 'error'
          record.error = code !== 0 ? `Worker завершился с кодом ${code}` : undefined
          record.finishedAt = Date.now()
          this.workers.delete(record.id)
          // §изоляция — при неожиданном exit правки не выбрасываем молча:
          // есть изменения → сохраняем worktree + note в summary.
          if (record.worktreeInfo && record.workdir) {
            ;(async () => {
              await this.finalizeWorktreeOnError(record)
              this.persistNow(record)
              this.broadcast('agent:update', record)
              resolve({ summary: record.summary || '', error: record.error })
            })()
          } else {
            this.persistNow(record)
            this.broadcast('agent:update', record)
            resolve({ summary: record.summary || '', error: record.error })
          }
        }
      })
    })
  }

  cancel(id: string) {
    const record = this.agents.get(id)
    if (record && (record.status === 'pending' || record.status === 'running')) {
      record.status = 'cancelled'
      record.statusText = undefined
      record.finishedAt = Date.now()
      record.isThinkingLive = undefined
      const state = this.runStates.get(id)
      if (state) {
        state.flushPending()
        state.settle()
        this.syncRun(record, state)
      }
      this.dropRun(record)
      const worker = this.workers.get(id)
      if (worker) {
        try { worker.postMessage({ type: 'abort_run' }) } catch { /* worker already stopped */ }
        this.stopWorker(id, worker)
      }
      this.persistNow(record)
      this.broadcast('agent:update', record)
      // During setup the spawn itself sees cancellation and discards the worktree.
      this.resolvers.get(id)?.({ summary: '', error: SUBAGENT_CANCELLED })
    }
    for (const child of this.getChildren(id)) {
      this.cancel(child.id)
    }
  }

  /**
   * Останавливает все живые агенты чата, НЕ удаляя записи: они остаются в
   * истории со статусом 'cancelled' и фиксированным временем.
   *
   * Зачем отдельно от terminate() воркера чата: суб-агенты крутятся в
   * собственных worker_threads AgentManager'а, поэтому убийство воркера
   * родительского рана их не останавливает — они догорали в фоне после
   * «Стоп» и попадали в список завершённых как успешно выполненные.
   */
  cancelRunningInChat(chatId: string): number {
    let cancelled = 0
    for (const [id, record] of [...this.agents]) {
      if (record.chatId !== chatId) continue
      if (record.status !== 'running' && record.status !== 'pending') continue
      this.cancel(id)
      cancelled++
    }
    return cancelled
  }

  /** Останавливает всех живых агентов, включая тех, кто ещё запускается. */
  cancelAll(): number {
    let cancelled = 0
    for (const [id, record] of [...this.agents]) {
      if (record.status !== 'running' && record.status !== 'pending') continue
      this.cancel(id)
      cancelled++
    }
    return cancelled
  }

  clearChat(chatId: string) {
    Array.from(this.agents.entries()).forEach(([id, record]) => {
      if (record.chatId === chatId) {
        this.cancel(id)
        this.agents.delete(id)
      }
    })
    // FK ON DELETE CASCADE обычно срабатывает при удалении чата, но clearChat
    // может вызываться без удаления чата — подчищаем явно.
    try { deleteSubagentsByChat(chatId) } catch { /* noop */ }
    this.broadcast('agent:overviewCleared', { chatId })
  }
}

/**
 * Строит расширенный summary суб-агента: финальный текст (до 30000 симв.) +
 * структурированный хвост (изменённые файлы, diff-и, команды), общий кап ~50000 симв.
 * Результат суб-агента НЕ должен обрезаться — родительский агент получает полные
 * данные для синтеза. Кап 50000 — защитный потолок от аномально раздутого вывода.
 */
function buildSubagentSummary(text: string, details?: unknown): string {
  // Служебные теги <final_answer> суб-агенту тоже ставит промпт — родителю
  // они не нужны, это шум в tool-результате.
  const clean = stripFinalMarkers(text)
  const textPart = clean.length > 30000 ? clean.slice(0, 30000) + '...' : clean

  if (!details || typeof details !== 'object') return textPart

  const d = details as {
    modifiedFiles?: string[]
    diffs?: Array<{ file: string; summary: string }>
    commandsRun?: Array<{ command: string; exitCode?: string; success: boolean }>
    filesRead?: string[]
  }

  const parts: string[] = [textPart]

  if (d.modifiedFiles && d.modifiedFiles.length > 0) {
    parts.push(`\n[Modified files]\n${d.modifiedFiles.map(f => `- ${f}`).join('\n')}`)
  }
  if (d.diffs && d.diffs.length > 0) {
    const diffLines = d.diffs.map(e => `- ${e.file}: ${e.summary}`)
    parts.push(`\n[Diffs]\n${diffLines.join('\n')}`)
  }
  if (d.commandsRun && d.commandsRun.length > 0) {
    const cmdLines = d.commandsRun.map(c => `- ${c.command} → exit ${c.exitCode ?? '?'} (${c.success ? 'ok' : 'error'})`)
    parts.push(`\n[Commands]\n${cmdLines.join('\n')}`)
  }
  if (d.filesRead && d.filesRead.length > 0) {
    parts.push(`\n[Files read]\n${d.filesRead.map(f => `- ${f}`).join('\n')}`)
  }

  const result = parts.join('\n')
  return result.length > 50000 ? result.slice(0, 50000) + '\n...' : result
}

export const agentManager = new AgentManager()
