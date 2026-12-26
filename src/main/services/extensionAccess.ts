/**
 * §extensions-access — обычный request_access для skills и MCP.
 *
 * Настройки политик нет: агент видит в каталоге запись `[skill:ask]` /
 * `[mcp:ask]` (расширение выключено в настройках) и просто просит доступ —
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
import { getAllProjects, getChatWorkdirContext } from '../../core/db'
import { grantExtension, isExtensionGranted } from '../../core/extensions/grants'
import { canLoad, resolvePolicy } from '../../core/extensions/policy'
import { log } from '../../core/logger'
import { getMcpManager } from '../../core/mcp/McpManager'
import { getSkillManager } from '../../core/skills/skillManager'
import type { McpToolRuntime } from '../../shared/types'
import { confirmWithUser } from './agentConfirm'

export interface ExtensionAccessTool extends McpToolRuntime {
  /** Нужно ли подтверждение перед КАЖДЫМ вызовом этого тула (per-tool настройка). */
  requiresApproval: boolean
}

export interface ExtensionAccessResult {
  success: boolean
  enabled?: boolean
  capability?: 'skill' | 'mcp'
  output?: string
  error?: string
  /** MCP: тулы сервера, которые воркер добавляет в текущий ран. */
  tools?: ExtensionAccessTool[]
}

type ExtensionContext = { projectWorkdir?: string; projectId?: string }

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
  kind: 'skill' | 'mcp'
  id: string
  reason?: string
  signal?: AbortSignal
}): Promise<ExtensionAccessResult> {
  const { win, chatId, kind, id, reason, signal } = input
  if (!chatId) return fail('request_access: нет контекста чата')
  if (!id) return fail(`request_access: укажи id расширения из list_extensions (capability="${kind}")`)
  try {
    return kind === 'skill'
      ? await requestSkillAccess({ win, chatId, id, reason, signal })
      : await requestMcpAccess({ win, chatId, id, reason, signal })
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
