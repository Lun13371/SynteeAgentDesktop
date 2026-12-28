/**
 * §extensions-access — обычный request_access для skills, MCP и плагинов.
 *
 * Настройки политик нет: агент видит в каталоге запись `[skill:ask]` /
 * `[mcp:ask]` / `[plugin:ask]` (расширение выключено в настройках) и просто просит доступ —
 * тем же тулом, что и браузер/генерацию картинок:
 *   1. расширение уже включено (auto/always) — отвечаем без диалога и, для
 *      MCP, подключаем сервер и отдаём его тулы;
 *   2. выключено (ask) — спрашиваем пользователя через AgentConfirmDialog;
 *   3. при согласии — грант на этот чат (grants.ts) и доступ к расширению.
 *
 * Грант живёт до конца чата: постоянное разрешение — это тумблер включения
 * расширения в настройках.
 */
import type { BrowserWindow } from 'electron'
import * as path from 'path'
import { getAllProjects, getChatWorkdirContext, getDB } from '../../core/db'
import { grantExtension, isExtensionGranted } from '../../core/extensions/grants'
import { canLoad, resolvePolicy } from '../../core/extensions/policy'
import { log } from '../../core/logger'
import { getMcpManager } from '../../core/mcp/McpManager'
import { getSkillManager } from '../../core/skills/skillManager'
import type { ExtensionScope, McpToolRuntime } from '../../shared/types'
import { confirmWithUser } from './agentConfirm'

export interface ExtensionAccessTool extends McpToolRuntime {
  /** Нужно ли подтверждение перед КАЖДЫМ вызовом этого тула (per-tool настройка). */
  requiresApproval: boolean
}

export interface ExtensionAccessResult {
  success: boolean
  enabled?: boolean
  capability?: 'skill' | 'mcp' | 'plugin'
  output?: string
  error?: string
  /** MCP/плагин: тулы, которые воркер добавляет в текущий ран. */
  tools?: ExtensionAccessTool[]
}

type ExtensionContext = { projectWorkdir?: string; projectId?: string }

// Лениво: модуль плагинов тянет Electron/utilityProcess и не нужен, когда
// агент запрашивает только скилл или MCP.
function getPluginManagerLazy(): typeof import('../../core/plugins/pluginManager') {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('../../core/plugins/pluginManager')
}

function resolveContext(chatId: string): ExtensionContext {
  const { workdir } = getChatWorkdirContext(chatId)
  const projectId = workdir ? getAllProjects().find(p => path.resolve(p.workdir) === path.resolve(workdir))?.id : undefined
  return { projectWorkdir: workdir, projectId }
}

const fail = (error: string): ExtensionAccessResult => ({ success: false, error })

/**
 * Сколько ждём подключения внутри одного ответа. Холодный старт npx/uvx может
 * занять минуты, а request_access ограничен сверху ~120с — поэтому по таймауту
 * честно говорим «сервер включается», а не показываем ошибку: тумблер уже
 * включён, тулы придут в следующем сообщении.
 */
const CONNECT_SOFT_WAIT_MS = 60_000

type ConnectResult = { connected: boolean; error?: string; pending?: boolean }

async function connectWithSoftTimeout(
  manager: ReturnType<typeof getMcpManager>,
  serverId: string,
  context: ExtensionContext,
): Promise<ConnectResult> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const pending = new Promise<ConnectResult>(resolve => {
      timer = setTimeout(() => resolve({ connected: false, pending: true, error: 'подключение ещё идёт' }), CONNECT_SOFT_WAIT_MS)
      if (typeof timer.unref === 'function') timer.unref()
    })
    return await Promise.race([manager.connectForAccess(serverId, context), pending])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export async function handleExtensionAccessRequest(input: {
  win: BrowserWindow | null
  chatId: string
  kind: 'skill' | 'mcp' | 'plugin'
  id: string
  reason?: string
  signal?: AbortSignal
}): Promise<ExtensionAccessResult> {
  const { win, chatId, kind, id, reason, signal } = input
  if (!chatId) return fail('request_access: нет контекста чата')
  if (!id) return fail(`request_access: укажи id расширения из list_extensions (capability="${kind}")`)
  try {
    if (kind === 'skill') return await requestSkillAccess({ win, chatId, id, reason, signal })
    if (kind === 'plugin') return await requestPluginAccess({ win, chatId, id, reason, signal })
    return await requestMcpAccess({ win, chatId, id, reason, signal })
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    log('[extensions-access] %s failed: %s', kind, message)
    return fail(message)
  }
}

async function requestSkillAccess(input: {
  win: BrowserWindow | null
  chatId: string
  id: string
  reason?: string
  signal?: AbortSignal
}): Promise<ExtensionAccessResult> {
  const { win, chatId, id, reason, signal } = input
  const context = resolveContext(chatId)
  const skills = getSkillManager().getAllWithState(context)
  const byId = skills.find(skill => skill.id === id)
  const skill = byId ?? skills.find(entry => entry.name === id)
  if (!skill) return fail(`Скилл "${id}" не найден. Найди точный id через list_extensions({ query }).`)

  const policy = resolvePolicy({ enabled: !!skill.state?.enabled, always: skill.source === 'builtin' })
  if (canLoad(policy, isExtensionGranted(chatId, 'skill', skill.id))) {
    return {
      success: true, enabled: true, capability: 'skill',
      output: `Доступ к скиллу «${skill.name}» уже есть. Вызови get_skill("${skill.name}") и следуй инструкциям.`,
    }
  }

  const approved = await confirmWithUser(win, {
    toolName: 'request_access',
    args: { capability: 'skill', id: skill.id, name: skill.name, reason: reason ?? '' },
    title: `Включить скилл «${skill.name}»? Сейчас он выключен в настройках.${reason ? ` Причина: ${reason}` : ''}`,
    chatId,
    signal,
  })
  if (!approved) {
    return {
      success: true, enabled: false, capability: 'skill',
      output: `Пользователь отклонил включение скилла «${skill.name}». Не используй его и не запрашивай снова без новой просьбы пользователя.`,
    }
  }
  // Согласие = тот же тумблер, что в настройках: скилл остаётся включённым,
  // а не только «на этот чат» — иначе доступ терялся бы при следующем запуске.
  try { getSkillManager().patchState(skill.id, { enabled: true }, skill.source) } catch { /* грант ниже всё равно откроет доступ в чате */ }
  grantExtension(chatId, 'skill', skill.id)
  return {
    success: true, enabled: true, capability: 'skill',
    output: `Скилл «${skill.name}» включён. Вызови get_skill("${skill.name}") и следуй инструкциям.`,
  }
}

async function requestMcpAccess(input: {
  win: BrowserWindow | null
  chatId: string
  id: string
  reason?: string
  signal?: AbortSignal
}): Promise<ExtensionAccessResult> {
  const { win, chatId, id, reason, signal } = input
  const context = resolveContext(chatId)
  const manager = getMcpManager()
  const findServer = () => {
    const servers = manager.getAllServers(context)
    return servers.find(server => server.id === id)
      ?? servers.find(server => server.name.toLowerCase() === id.toLowerCase())
  }
  const server = findServer()
  if (!server) return fail(`MCP-сервер "${id}" не найден. Найди точный id через list_extensions({ query }).`)

  const policy = resolvePolicy({ enabled: server.enabled, always: server.source === 'global' })
  let granted = canLoad(policy, isExtensionGranted(chatId, 'mcp', server.id))
  if (!granted) {
    granted = await confirmWithUser(win, {
      toolName: 'request_access',
      args: { capability: 'mcp', id: server.id, name: server.name, reason: reason ?? '' },
      title: `Включить MCP-сервер «${server.name}»? Сейчас он выключен в настройках.${reason ? ` Причина: ${reason}` : ''}`,
      chatId,
      signal,
    })
    if (!granted) {
      return {
        success: true, enabled: false, capability: 'mcp',
        output: `Пользователь отклонил включение MCP-сервера «${server.name}». Не используй его и не запрашивай снова без новой просьбы пользователя.`,
      }
    }
    // Согласие = тот же тумблер, что в настройках: сервер остаётся включённым,
    // а не только «на этот чат». Иначе он снова показывался бы выключенным и
    // доступ терялся бы при следующем запуске.
    try { manager.setServerEnabled(server, true) } catch { /* грант ниже всё равно откроет доступ в чате */ }
    grantExtension(chatId, 'mcp', server.id)
  }

  // Подключение по требованию: сервер мог быть выключен в настройках или ещё
  // не подключён. Пользователь уже согласился — подключаем вопреки тумблеру.
  const connection = await connectWithSoftTimeout(manager, server.id, context)
  if (!connection.connected) {
    if (connection.pending) {
      return {
        success: true, enabled: true, capability: 'mcp',
        output: `MCP-сервер «${server.name}» включён и сейчас подключается (первый запуск может занять пару минут). Его тулы появятся в следующем сообщении — продолжи задачу без них или напомни о себе позже.`,
      }
    }
    return fail(`Доступ разрешён, но MCP-сервер «${server.name}» не подключился: ${connection.error ?? 'нет соединения'}`)
  }
  // ВАЖНО: getAllServers() маскирует тулы выключенного сервера (tools: [] при
  // enabled=false) — для UI это правильно, но здесь доступ уже подтверждён.
  // Берём тулы грантовым путём: он читает client.tools напрямую.
  const tools: ExtensionAccessTool[] = manager.getToolsForGrantedServers([server.id], context).map(tool => ({
    ...tool,
    requiresApproval: manager.requiresApproval(server, tool.name),
  }))
  if (!tools.length) {
    return fail(`MCP-сервер «${server.name}» подключён, но не отдал ни одного доступного тула: все его тулы выключены в настройках сервера.`)
  }
  return {
    success: true, enabled: true, capability: 'mcp', tools,
    output: `Доступ к MCP-серверу «${server.name}» разрешён. Добавлено тулов: ${tools.length} — используй их в текущем ране.`,
  }
}

/** Тот же мягкий таймаут, что у MCP: установка npm/pip-зависимостей при первом
 *  старте плагина может занять больше лимита request_access (~120с). */
type PluginManagerApi = ReturnType<typeof import('../../core/plugins/pluginManager').getPluginManager>

async function startPluginWithSoftTimeout(
  manager: PluginManagerApi,
  pluginId: string,
): Promise<{ started: boolean; pending?: boolean; error?: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const pending = new Promise<{ started: boolean; pending?: boolean; error?: string }>(resolve => {
      timer = setTimeout(() => resolve({ started: false, pending: true }), 90_000)
      if (typeof timer.unref === 'function') timer.unref()
    })
    return await Promise.race([
      manager.start(pluginId)
        .then(() => ({ started: true }))
        .catch((e: unknown) => ({ started: false, error: e instanceof Error ? e.message : String(e) })),
      pending,
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function scopeAppliesToProject(scope: ExtensionScope | undefined, projectId?: string): boolean {
  if (!scope || scope.type !== 'projects') return true
  if (!projectId || !scope.projectIds?.length) return false
  return scope.projectIds.includes(projectId)
}

function isIncognitoChat(chatId: string): boolean {
  try {
    const row = getDB().prepare('SELECT is_incognito as incognito FROM chats WHERE id = ?').get(chatId) as { incognito?: number } | undefined
    return !!row?.incognito
  } catch {
    return false
  }
}

async function requestPluginAccess(input: {
  win: BrowserWindow | null
  chatId: string
  id: string
  reason?: string
  signal?: AbortSignal
}): Promise<ExtensionAccessResult> {
  const { win, chatId, id, reason, signal } = input
  if (isIncognitoChat(chatId)) {
    return fail('Плагины недоступны в инкогнито-чате. Открой обычный чат для запуска плагинов.')
  }
  const context = resolveContext(chatId)
  const manager = getPluginManagerLazy().getPluginManager()
  const findPlugin = () => {
    const plugins = manager.getAllWithState(context)
    return plugins.find(entry => entry.id === id)
      ?? plugins.find(entry => entry.manifest.name.toLowerCase() === id.toLowerCase())
  }
  const plugin = findPlugin()
  if (!plugin) return fail(`Плагин "${id}" не найден. Найди точный id через list_extensions({ scope: "plugins", query }).`)
  if (!scopeAppliesToProject(plugin.state?.scope, context.projectId)) {
    return fail(`Плагин «${plugin.manifest.name}» ограничен областью применения (другие проекты) и не может быть включён в этом чате.`)
  }

  const policy = resolvePolicy({ enabled: !!plugin.state?.enabled, always: plugin.source === 'global' })
  let granted = canLoad(policy, isExtensionGranted(chatId, 'plugin', plugin.id))
  if (!granted) {
    const permissions = plugin.manifest.permissions ?? []
    const permissionsText = permissions.length ? ` Запрашиваемые права: ${permissions.join(', ')}.` : ''
    granted = await confirmWithUser(win, {
      toolName: 'request_access',
      args: { capability: 'plugin', id: plugin.id, name: plugin.manifest.name, reason: reason ?? '', permissions },
      title: `Включить плагин «${plugin.manifest.name}»? Сейчас он выключен в настройках.${permissionsText}${reason ? ` Причина: ${reason}` : ''}`,
      chatId,
      signal,
    })
    if (!granted) {
      return {
        success: true, enabled: false, capability: 'plugin',
        output: `Пользователь отклонил включение плагина «${plugin.manifest.name}». Не используй его и не запрашивай снова без новой просьбы пользователя.`,
      }
    }
    // Согласие в диалоге (со списком прав) = и подтверждение прав (consent),
    // и включение того же тумблера, что в настройках.
    try { manager.setConsented(plugin.id, true) } catch { /* enable ниже всё равно проверит */ }
    grantExtension(chatId, 'plugin', plugin.id)
  }

  // Включённый тумблер ≠ запущенный процесс: запускаем при необходимости
  // (grant-обход тумблера внутри startForAccess; обычный путь — setEnabled).
  // Тумблер фиксируем ДО ожидания старта (как у MCP), но процесс запускаем
  // только через start(), а не setEnabled(): при установке npm/pip-зависимостей
  // мы выйдем по мягкому таймауту раньше окончания setEnabled. Параллельные
  // start() одного плагина склеены в PluginManager.starting.
  if (!plugin.state?.enabled) {
    try { await manager.setEnabled(plugin.id, true, context.projectWorkdir, context.projectId) } catch { /* процесс стартуем ниже напрямую */ }
  }
  // setEnabled выше уже запускает процесс; если он вышел с ошибкой — start()
  // ниже повторит и вернёт точную причину.
  const started = await startPluginWithSoftTimeout(manager, plugin.id)
  if (!started.started) {
    if (started.pending) {
      return {
        success: true, enabled: true, capability: 'plugin',
        output: `Плагин «${plugin.manifest.name}» включён и сейчас запускается (первая установка зависимостей может занять пару минут). Его тулы появятся в следующем сообщении — продолжи задачу без них или напомни о себе позже.`,
      }
    }
    return fail(`Доступ разрешён, но плагин «${plugin.manifest.name}» не запустился: ${started.error ?? 'нет ответа процесса'}`)
  }

  const tools: ExtensionAccessTool[] = manager
    .getActiveToolsForChat({ ...context, isIncognito: false })
    .filter(tool => tool.pluginId === plugin.id)
    .map(tool => ({
      serverId: tool.pluginId,
      serverName: plugin.manifest.name,
      name: tool.name,
      shortName: tool.shortName,
      description: tool.description,
      inputSchema: tool.inputSchema,
      // У плагинов обратная политика, чем у MCP: подтверждение только у явно
      // помеченных requiresApproval:true тулы.
      requiresApproval: tool.requiresApproval === true,
    }))
  if (!tools.length) {
    return {
      success: true, enabled: true, capability: 'plugin',
      output: `Плагин «${plugin.manifest.name}» включён и запущен. Он не зарегистрировал AI-тулов (работает через UI/команды/панели) — используй доступные команды или продолжи задачу.`,
    }
  }
  return {
    success: true, enabled: true, capability: 'plugin', tools,
    output: `Плагин «${plugin.manifest.name}» включён и запущен. Добавлено тулов: ${tools.length} — используй их в текущем ране.`,
  }
}
