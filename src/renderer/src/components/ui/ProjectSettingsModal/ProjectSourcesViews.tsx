/**
 * Вкладки «источников проекта» в настройках проекта: MCP, скиллы, команды,
 * плагины, доверие и «Доступно проекту» (глобальные источники).
 *
 * Все переключатели источников применяются СРАЗУ (через существующие каналы
 * расширений), потому что состоянием владеют McpManager / SkillManager /
 * CommandManager / PluginManager — второго состояния настройки не создают.
 * Политика доверия сохраняется кнопкой «Сохранить» вместе с остальными полями.
 */

import { useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import AppIcon from '../AppIcon/AppIcon'
import { pluralRu as pluralize } from '../../../../../shared/plural'
import type {
  ProjectCommandEntry,
  ProjectGlobalEntry,
  ProjectMcpServerEntry,
  ProjectMcpToolEntry,
  ProjectPluginEntry,
  ProjectSkillEntry,
  ProjectSourceRoot,
  ProjectSourcesSnapshot,
  ProjectSourcesTrust,
} from '../../../../../shared/types/projectSources'

export type SourcesTabId = 'mcp' | 'skills' | 'commands' | 'plugins' | 'trust' | 'globals'

export interface SourcesViewProps {
  snapshot: ProjectSourcesSnapshot | null
  loading: boolean
  projectId: string
  projectName: string
  trust: ProjectSourcesTrust
  onTrustChange: (patch: Partial<ProjectSourcesTrust>) => void
  onRefresh: () => void
  /** Ключ элемента, по которому сейчас идёт запрос (блокирует повторные клики). */
  busyKey: string | null
  error: string | null
  onToggleMcpServer: (server: ProjectMcpServerEntry, enabled: boolean) => void
  onToggleMcpTool: (server: ProjectMcpServerEntry, tool: ProjectMcpToolEntry, patch: { enabled?: boolean; requireApproval?: boolean }) => void
  onToggleSkill: (skill: ProjectSkillEntry, enabled: boolean) => void
  onToggleCommand: (cmd: ProjectCommandEntry, enabled: boolean) => void
  onTogglePlugin: (plugin: ProjectPluginEntry, enabled: boolean) => void
  onOpenPath: (absPath: string) => void
}

const MCP_STATUS_LABEL: Record<string, string> = {
  connected: 'подключён',
  connecting: 'подключение…',
  error: 'ошибка',
  disconnected: 'не подключён',
}

function Toggle({ on, busy, title, onClick }: { on: boolean; busy?: boolean; title: string; onClick: () => void }) {
  return (
    <button
      type="button"
      className={`psm-toggle psm-toggle--sm ${on ? 'psm-toggle--on' : ''}`}
      onClick={onClick}
      disabled={busy}
      title={title}
      aria-pressed={on}
      aria-label={title}
    >
      <span className="psm-toggle-knob" />
    </button>
  )
}

function SourceRootRow({ root, onOpenPath }: { root: ProjectSourceRoot; onOpenPath: (absPath: string) => void }) {
  return (
    <div className="psm-source-root">
      <AppIcon name="folder" size="xs" tone={root.exists ? 'accent' : 'muted'} />
      <span className="psm-source-root-path" title={root.absPath}>{root.relPath}</span>
      {root.exists ? (
        <button type="button" className="psm-source-root-open" onClick={() => onOpenPath(root.absPath)} title="Показать в проводнике">
          <AppIcon name="externalLink" size="xs" />
        </button>
      ) : (
        <span className="psm-source-root-missing">не найдено</span>
      )}
    </div>
  )
}

function SourcesHeader({
  title, hint, count, loading, onRefresh, children,
}: {
  title: string
  hint: string
  count?: string
  loading: boolean
  onRefresh: () => void
  children?: React.ReactNode
}) {
  return (
    <div className="psm-tab-head">
      <div className="psm-tab-head-text">
        <div className="psm-tab-title">
          {title}
          {count && <span className="psm-tab-count">{count}</span>}
        </div>
        <div className="psm-tab-hint">{hint}</div>
      </div>
      <div className="psm-tab-head-actions">
        {children}
        <button type="button" className="psm-btn psm-btn--ghost psm-refresh" onClick={onRefresh} disabled={loading} title="Перечитать источники из папки проекта">
          <AppIcon name="refreshCw" size="xs" animation={loading ? 'spin' : 'none'} />
          Обновить
        </button>
      </div>
    </div>
  )
}

function EmptyState({ text }: { text: string }) {
  return <div className="psm-src-empty">{text}</div>
}

function ErrorBanner({ error }: { error: string | null }) {
  if (!error) return null
  return (
    <div className="psm-src-error">
      <AppIcon name="alertTriangle" size="xs" tone="danger" />
      <span>{error}</span>
    </div>
  )
}

// ── MCP ────────────────────────────────────────────────────────────────────

export function McpSourcesView(props: SourcesViewProps) {
  const { snapshot, loading, onRefresh, busyKey, onToggleMcpServer, onToggleMcpTool, onOpenPath, error } = props
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const servers = snapshot?.mcp.servers ?? []
  const enabledCount = servers.filter(s => s.enabled).length

  const toggleExpanded = (id: string) => {
    setExpanded(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  return (
    <div className="psm-tab">
      <SourcesHeader
        title="MCP-серверы проекта"
        hint="Серверы из .mcp.json. Выключение не удаляет запись из файла — сервер просто не подключается."
        count={servers.length ? `${enabledCount} из ${servers.length}` : undefined}
        loading={loading}
        onRefresh={onRefresh}
      />
      <ErrorBanner error={error} />
      {snapshot && <SourceRootRow root={snapshot.mcp.root} onOpenPath={onOpenPath} />}
      {!loading && servers.length === 0 && (
        <EmptyState text="В папке проекта нет .mcp.json — проектных MCP-серверов не найдено" />
      )}
      <div className="psm-src-list">
        {servers.map(server => {
          const isOpen = expanded.has(server.id)
          const serverBusy = busyKey === `mcp:${server.id}`
          return (
            <div key={server.id} className="psm-src-card">
              <div className="psm-src-row">
                <button
                  type="button"
                  className="psm-src-expand"
                  onClick={() => toggleExpanded(server.id)}
                  disabled={server.toolCount === 0}
                  title={server.toolCount === 0 ? 'Инструменты ещё не загружены (сервер не подключён)' : 'Показать инструменты'}
                >
                  <AppIcon name={isOpen ? 'chevronDown' : 'chevronRight'} size="xs" />
                </button>
                <span className={`psm-src-dot psm-src-dot--${server.status}`} title={MCP_STATUS_LABEL[server.status] ?? server.status} />
                <div className="psm-src-main">
                  <div className="psm-src-name">{server.name}</div>
                  <div className="psm-src-meta" title={server.detail}>
                    {server.transport} · {server.toolCount} {pluralize(server.toolCount, 'инструмент', 'инструмента', 'инструментов')}
                    {server.error ? ` · ${server.error}` : ''}
                  </div>
                </div>
                <Toggle
                  on={server.enabled}
                  busy={serverBusy}
                  title={server.enabled ? 'Отключить сервер для этого проекта' : 'Включить сервер'}
                  onClick={() => onToggleMcpServer(server, !server.enabled)}
                />
              </div>
              <AnimatePresence initial={false}>
                {isOpen && server.tools.length > 0 && (
                  <motion.div
                    className="psm-src-tools"
                    initial={{ height: 0, opacity: 0 }}
                    animate={{ height: 'auto', opacity: 1 }}
                    exit={{ height: 0, opacity: 0 }}
                    transition={{ duration: 0.15 }}
                  >
                    {server.tools.map(tool => {
                      const toolBusy = busyKey === `mcptool:${server.id}:${tool.fullName}`
                      return (
                        <div key={tool.fullName} className="psm-src-tool-row">
                          <AppIcon name="wrench" size="xs" tone={tool.enabled ? 'accent' : 'muted'} />
                          <span className="psm-src-tool-name" title={tool.fullName}>{tool.shortName}</span>
                          <button
                            type="button"
                            className={`psm-src-approval ${tool.requireApproval ? 'psm-src-approval--on' : ''}`}
                            disabled={toolBusy}
                            onClick={() => onToggleMcpTool(server, tool, { requireApproval: !tool.requireApproval })}
                            title={tool.requireApproval ? 'Подтверждение вызова включено — нажмите, чтобы отключить' : 'Без подтверждения — нажмите, чтобы требовать подтверждение'}
                          >
                            <AppIcon name={tool.requireApproval ? 'lock' : 'shieldAlert'} size="xs" />
                            {tool.requireApproval ? 'подтверждение' : 'без подтверждения'}
                          </button>
                          <Toggle
                            on={tool.enabled}
                            busy={toolBusy}
                            title={tool.enabled ? 'Отключить инструмент' : 'Включить инструмент'}
                            onClick={() => onToggleMcpTool(server, tool, { enabled: !tool.enabled })}
                          />
                        </div>
                      )
                    })}
                  </motion.div>
                )}
              </AnimatePresence>
              {isOpen && server.tools.length === 0 && (
                <div className="psm-src-tools psm-src-tools--empty">Инструменты появятся после подключения сервера</div>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

// ── Скиллы ─────────────────────────────────────────────────────────────────

export function SkillsSourcesView(props: SourcesViewProps) {
  const { snapshot, loading, onRefresh, busyKey, onToggleSkill, onOpenPath, error } = props
  const items = snapshot?.skills.items ?? []
  const enabledCount = items.filter(i => i.enabled).length

  return (
    <div className="psm-tab">
      <SourcesHeader
        title="Скиллы проекта"
        hint="Markdown-инструкции из .syntee/skills/. Включённые скиллы попадают в системный промпт и в меню «/»."
        count={items.length ? `${enabledCount} из ${items.length}` : undefined}
        loading={loading}
        onRefresh={onRefresh}
      />
      <ErrorBanner error={error} />
      {snapshot && <SourceRootRow root={snapshot.skills.root} onOpenPath={onOpenPath} />}
      {!loading && items.length === 0 && <EmptyState text="В проекте нет скиллов (.syntee/skills/)" />}
      <div className="psm-src-list">
        {items.map(skill => (
          <div key={skill.id} className="psm-src-card">
            <div className="psm-src-row">
              <AppIcon name="sparkles" size="xs" tone={skill.enabled ? 'accent' : 'muted'} />
              <div className="psm-src-main">
                <div className="psm-src-name">
                  {skill.name}
                  {skill.packageName && <span className="psm-src-badge">{skill.packageName}</span>}
                </div>
                <div className="psm-src-meta" title={skill.description}>{skill.description || skill.relPath}</div>
              </div>
              <Toggle
                on={skill.enabled}
                busy={busyKey === `skill:${skill.id}`}
                title={skill.enabled ? 'Отключить скилл' : 'Включить скилл'}
                onClick={() => onToggleSkill(skill, !skill.enabled)}
              />
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

// ── Команды ────────────────────────────────────────────────────────────────

export function CommandsSourcesView(props: SourcesViewProps) {
  const { snapshot, loading, onRefresh, busyKey, onToggleCommand, onOpenPath, error } = props
  const items = snapshot?.commands.items ?? []
  const enabledCount = items.filter(i => i.enabled).length

  return (
    <div className="psm-tab">
      <SourcesHeader
        title="Команды проекта"
        hint="Slash-команды из .syntee/commands/ и commands/ внутри пакетов скиллов. Выключенная команда исчезает из меню «/»."
        count={items.length ? `${enabledCount} из ${items.length}` : undefined}
        loading={loading}
        onRefresh={onRefresh}
      />
      <ErrorBanner error={error} />
      {snapshot && <SourceRootRow root={snapshot.commands.root} onOpenPath={onOpenPath} />}
      {!loading && items.length === 0 && <EmptyState text="В проекте нет команд (.syntee/commands/)" />}
      <div className="psm-src-list">
        {items.map(cmd => (
          <div key={cmd.name} className="psm-src-card">
            <div className="psm-src-row">
              <AppIcon name="command" size="xs" tone={cmd.enabled ? 'accent' : 'muted'} />
              <div className="psm-src-main">
                <div className="psm-src-name">
                  /{cmd.name}
                  {cmd.origin === 'skill-package' && <span className="psm-src-badge">пакет скиллов</span>}
                </div>
                <div className="psm-src-meta" title={cmd.description}>{cmd.description}</div>
              </div>
              <Toggle
                on={cmd.enabled}
                busy={busyKey === `cmd:${cmd.name}`}
                title={cmd.enabled ? 'Отключить команду' : 'Включить команду'}
                onClick={() => onToggleCommand(cmd, !cmd.enabled)}
              />
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

// ── Плагины ────────────────────────────────────────────────────────────────

const PLUGIN_STATUS_LABEL: Record<string, string> = {
  running: 'запущен', starting: 'запускается…', stopped: 'остановлен', error: 'ошибка',
}

export function PluginsSourcesView(props: SourcesViewProps) {
  const { snapshot, loading, onRefresh, busyKey, onTogglePlugin, onOpenPath, error } = props
  const items = snapshot?.plugins.items ?? []
  const enabledCount = items.filter(i => i.enabled).length

  return (
    <div className="psm-tab">
      <SourcesHeader
        title="Плагины проекта"
        hint="Расширения из .syntee/plugins/. Запускаются в отдельном процессе; плагин с правами требует подтверждения в меню расширений."
        count={items.length ? `${enabledCount} из ${items.length}` : undefined}
        loading={loading}
        onRefresh={onRefresh}
      />
      <ErrorBanner error={error} />
      {snapshot && <SourceRootRow root={snapshot.plugins.root} onOpenPath={onOpenPath} />}
      {!loading && items.length === 0 && <EmptyState text="В проекте нет плагинов (.syntee/plugins/)" />}
      <div className="psm-src-list">
        {items.map(plugin => (
          <div key={plugin.id} className="psm-src-card">
            <div className="psm-src-row">
              <AppIcon name="puzzle" size="xs" tone={plugin.enabled ? 'accent' : 'muted'} />
              <div className="psm-src-main">
                <div className="psm-src-name">
                  {plugin.name}
                  {plugin.version && <span className="psm-src-badge">v{plugin.version}</span>}
                  {plugin.requiresConsent && <span className="psm-src-badge psm-src-badge--warn">нужно подтверждение прав</span>}
                </div>
                <div className="psm-src-meta" title={plugin.description || plugin.error}>
                  {plugin.description || 'без описания'} · {PLUGIN_STATUS_LABEL[plugin.status] ?? plugin.status}
                  {plugin.error ? ` · ${plugin.error}` : ''}
                </div>
              </div>
              <Toggle
                on={plugin.enabled}
                busy={busyKey === `plugin:${plugin.id}`}
                title={plugin.enabled ? 'Остановить плагин' : 'Запустить плагин'}
                onClick={() => onTogglePlugin(plugin, !plugin.enabled)}
              />
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

// ── Доверие ────────────────────────────────────────────────────────────────

const TRUST_ROWS: Array<{ key: keyof ProjectSourcesTrust; label: string; hint: string }> = [
  { key: 'mcp', label: 'MCP-серверы', hint: 'Новые записи в .mcp.json подключаются сразу' },
  { key: 'skills', label: 'Скиллы', hint: 'Новые скиллы в .syntee/skills/ включаются сразу' },
  { key: 'commands', label: 'Команды', hint: 'Новые команды в .syntee/commands/ появляются в меню «/»' },
  { key: 'plugins', label: 'Плагины', hint: 'Новые плагины запускаются сразу (кроме требующих подтверждения прав)' },
  { key: 'notify', label: 'Уведомлять о новых источниках', hint: 'Показывать уведомление, когда в проекте появились новые источники' },
]

export function TrustSourcesView(props: SourcesViewProps) {
  const { trust, onTrustChange, projectName } = props
  return (
    <div className="psm-tab">
      <div className="psm-tab-head">
        <div className="psm-tab-head-text">
          <div className="psm-tab-title">Доверие к проекту</div>
          <div className="psm-tab-hint">
            Что делать с НОВЫМИ источниками, которые появляются в папке проекта «{projectName}» после открытия.
            Уже известные источники политика не меняет — их состояние настраивается в соответствующих вкладках.
          </div>
        </div>
      </div>
      <div className="psm-trust-list">
        {TRUST_ROWS.map(row => (
          <div key={row.key} className="psm-toggle-row">
            <div className="psm-toggle-info">
              <span className="psm-toggle-label">{row.label}</span>
              <span className="psm-toggle-hint">{row.hint}</span>
            </div>
            <Toggle
              on={trust[row.key]}
              title={trust[row.key] ? 'Включено — нажмите, чтобы выключить' : 'Выключено — нажмите, чтобы включить'}
              onClick={() => onTrustChange({ [row.key]: !trust[row.key] } as Partial<ProjectSourcesTrust>)}
            />
          </div>
        ))}
      </div>
      <div className="psm-trust-note">
        <AppIcon name="info" size="xs" />
        <span>При выключенном доверии новый источник регистрируется выключенным — включить его можно на вкладке категории.</span>
      </div>
    </div>
  )
}

// ── Доступно проекту (глобальные источники) ────────────────────────────────

function GlobalGroup({ icon, title, items }: { icon: 'server' | 'sparkles' | 'puzzle'; title: string; items: ProjectGlobalEntry[] }) {
  return (
    <div className="psm-global-group">
      <div className="psm-global-group-title">
        <AppIcon name={icon} size="xs" tone="muted" />
        {title}
        <span className="psm-tab-count">{items.length}</span>
      </div>
      {items.length === 0 && <EmptyState text="Нет глобальных источников" />}
      <div className="psm-src-list">
        {items.map(item => (
          <div key={item.id} className="psm-src-card">
            <div className="psm-src-row">
              <span className={`psm-src-dot ${item.enabled ? 'psm-src-dot--connected' : 'psm-src-dot--disconnected'}`} />
              <div className="psm-src-main">
                <div className="psm-src-name">{item.name}</div>
                <div className="psm-src-meta">{item.detail}</div>
              </div>
              <span className={`psm-src-state ${item.enabled ? 'psm-src-state--on' : ''}`}>{item.enabled ? 'включён' : 'выключен'}</span>
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

export function GlobalsSourcesView(props: SourcesViewProps) {
  const { snapshot, loading, onRefresh } = props
  const globals = snapshot?.globals ?? { mcp: [], skills: [], plugins: [] }
  return (
    <div className="psm-tab">
      <SourcesHeader
        title="Доступно проекту"
        hint="Глобальные MCP-серверы, скиллы и плагины, которые могут использоваться в этом проекте. Управление ими — в общем меню расширений (общее для всех проектов)."
        loading={loading}
        onRefresh={onRefresh}
      />
      <GlobalGroup icon="server" title="Глобальные MCP" items={globals.mcp} />
      <GlobalGroup icon="sparkles" title="Глобальные скиллы" items={globals.skills} />
      <GlobalGroup icon="puzzle" title="Глобальные плагины" items={globals.plugins} />
    </div>
  )
}

/** Единая точка рендера вкладок источников. */
export function SourcesViewTab({ tab, ...props }: SourcesViewProps & { tab: SourcesTabId }) {
  switch (tab) {
    case 'mcp': return <McpSourcesView {...props} />
    case 'skills': return <SkillsSourcesView {...props} />
    case 'commands': return <CommandsSourcesView {...props} />
    case 'plugins': return <PluginsSourcesView {...props} />
    case 'trust': return <TrustSourcesView {...props} />
    case 'globals': return <GlobalsSourcesView {...props} />
  }
}
