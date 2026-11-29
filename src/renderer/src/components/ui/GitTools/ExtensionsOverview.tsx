import { useId, useState } from 'react'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import { ChevronDown, Loader2, Puzzle, Server, Sparkles } from 'lucide-react'
import type { ExtensionScope, McpConnectionStatus } from '@shared/types'
import { useExtensionsStore } from '../../../store/extensions.store'
import { useToast } from '../Toast/Toast'
import './SubagentOverview.css'
import './ExtensionsOverview.css'

const ICONS = { plugin: Puzzle, skill: Sparkles, mcp: Server }
const GROUP_ORDER = ['plugin', 'skill', 'mcp'] as const
const COPY = {
  ru: {
    title: 'Расширения', off: 'Откл.', disable: 'Отключить', failed: 'Не удалось отключить',
    groups: { plugin: 'Плагины', skill: 'Скиллы', mcp: 'MCP' },
    connected: 'Подключён', connecting: 'Подключение…', disconnected: 'Не подключён', error: 'Ошибка подключения',
  },
  en: {
    title: 'Extensions', off: 'Off', disable: 'Disable', failed: 'Could not disable',
    groups: { plugin: 'Plugins', skill: 'Skills', mcp: 'MCP' },
    connected: 'Connected', connecting: 'Connecting…', disconnected: 'Disconnected', error: 'Connection error',
  },
}

interface ExtensionRow {
  id: string
  name: string
  status?: McpConnectionStatus
  disable: () => Promise<void>
}

async function disablePlugin(id: string): Promise<void> {
  const result = await window.syntee.plugins.setState({ pluginId: id, enabled: false })
  if (!result?.ok) throw new Error(result?.error)
  useExtensionsStore.setState(s => ({
    plugins: s.plugins.map(p => p.id === id ? { ...p, state: { ...p.state, enabled: false } } : p),
  }))
}

async function disableMcp(id: string, projectId?: string): Promise<void> {
  const result = await window.syntee.mcp.setServerState({ serverId: id, projectId, enabled: false })
  if (!result?.ok) throw new Error(result?.error)
  useExtensionsStore.setState(s => ({
    mcpServers: s.mcpServers.map(server => server.id === id ? { ...server, enabled: false, tools: [] } : server),
  }))
}

export default function ExtensionsOverview({ projectId, workdir, lang }: {
  projectId?: string
  workdir?: string
  lang: 'ru' | 'en'
}) {
  const plugins = useExtensionsStore(s => s.plugins)
  const skills = useExtensionsStore(s => s.skills)
  const mcpServers = useExtensionsStore(s => s.mcpServers)
  const setSkillState = useExtensionsStore(s => s.setSkillState)
  const [expanded, setExpanded] = useState(false)
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set())
  const bodyId = useId()
  const reducedMotion = useReducedMotion()
  const transition = { duration: reducedMotion ? 0 : 0.22, ease: [0.22, 1, 0.36, 1] as const }
  const collapse = {
    initial: { height: 0, opacity: 0 },
    animate: { height: 'auto', opacity: 1 },
    exit: { height: 0, opacity: 0 },
    transition,
  }
  const text = COPY[lang]
  const inScope = (scope: ExtensionScope) => scope.type === 'global' ||
    (projectId !== undefined && scope.projectIds?.includes(projectId))
  // SkillManager uses an encoded workdir for chats outside a registered project.
  const skillProjectId = projectId ?? (workdir && encodeURIComponent(workdir.toLowerCase()))

  const rowsByKind: Record<(typeof GROUP_ORDER)[number], ExtensionRow[]> = {
    plugin: plugins.filter(p => p.state.enabled && inScope(p.state.scope) &&
      (p.source !== 'project' || (projectId && p.projectId === projectId))).map(p => ({
      id: p.id, name: p.manifest.name, disable: () => disablePlugin(p.id),
    })),
    skill: skills.filter(s => s.state.enabled && inScope(s.state.scope) &&
      (s.source !== 'project' || (skillProjectId && s.projectId === skillProjectId))).map(s => ({
      id: s.id, name: s.name,
      disable: () => setSkillState(s.id, { ...s.state, enabled: false }, s.source),
    })),
    mcp: mcpServers.filter(s => s.enabled && inScope(s.scope) &&
      (s.source !== 'project' || (projectId && s.projectId === projectId))).map(s => ({
      id: s.id, name: s.name, status: s.status,
      disable: () => disableMcp(s.id, s.projectId),
    })),
  }
  const groups = GROUP_ORDER.map(kind => ({
    kind,
    title: text.groups[kind],
    Icon: ICONS[kind],
    rows: rowsByKind[kind].sort((a, b) => a.name.localeCompare(b.name, lang, { numeric: true, sensitivity: 'base' })),
  }))
  const visibleGroups = groups.filter(group => group.rows.length > 0)

  const disable = async (row: ExtensionRow, key: string): Promise<void> => {
    if (pending.has(key)) return
    setPending(prev => new Set(prev).add(key))
    try {
      await row.disable()
    } catch (error) {
      const detail = error instanceof Error && error.message ? ` — ${error.message}` : ''
      useToast.getState().add(`${text.failed} «${row.name}»${detail}`, 'error')
    } finally {
      setPending(prev => {
        const next = new Set(prev)
        next.delete(key)
        return next
      })
    }
  }

  return (
    <AnimatePresence initial={false}>
      {visibleGroups.length > 0 && (
        <motion.div key="extensions" className="overview-agents-collapse overview-extensions" {...collapse}>
          <section className="overview-agents">
            <button
              type="button"
              className="overview-agents-toggle"
              aria-expanded={expanded}
              aria-controls={expanded ? bodyId : undefined}
              onClick={() => setExpanded(value => !value)}
            >
              <span className="overview-agents-title">{text.title}</span>
              <span className="overview-extension-counts">
                <AnimatePresence initial={false}>
                  {visibleGroups.map(({ kind, title, Icon, rows }) => (
                    <motion.span
                      key={kind}
                      className="overview-extension-count-slot"
                      initial={{ width: 0, opacity: 0 }}
                      animate={{ width: 'auto', opacity: 1 }}
                      exit={{ width: 0, opacity: 0 }}
                      transition={transition}
                    >
                      <span className="overview-extension-count" title={`${title}: ${rows.length}`}>
                        <Icon size={11} aria-hidden="true" />
                        <span className="overview-extension-count-label">{title}: </span>
                        {rows.length}
                      </span>
                    </motion.span>
                  ))}
                </AnimatePresence>
              </span>
              <ChevronDown size={12} className="overview-agents-chevron" aria-hidden="true" />
            </button>

            <AnimatePresence initial={false}>
              {expanded && (
                <motion.div id={bodyId} className="overview-agents-collapse" {...collapse}>
                  <div className="overview-agents-scroll">
                    <AnimatePresence initial={false}>
                      {visibleGroups.map(({ kind, title, Icon, rows }) => (
                        <motion.div key={kind} className="overview-agents-collapse overview-extension-group" {...collapse}>
                          <div id={`${bodyId}-${kind}`} className="overview-extension-group-title">
                            <span className={`overview-extension-icon overview-extension-icon--${kind}`}>
                              <Icon size={12} aria-hidden="true" />
                            </span>
                            {title}
                          </div>
                          <ul className="overview-agents-list" aria-labelledby={`${bodyId}-${kind}`}>
                            <AnimatePresence initial={false}>
                              {rows.map(row => {
                                const key = `${kind}:${row.id}`
                                const busy = pending.has(key)
                                const label = `${text.disable} «${row.name}»`
                                return (
                                  <motion.li key={row.id} className="overview-agents-collapse" {...collapse}>
                                    <div className="overview-agent overview-extension">
                                      <span className="overview-agent-task" title={row.name}>{row.name}</span>
                                      {row.status && (
                                        <span className={`overview-extension-status overview-extension-status--${row.status}`}
                                          title={text[row.status]} role="img" aria-label={text[row.status]} />
                                      )}
                                      <button type="button" className="overview-extension-off" disabled={busy} aria-busy={busy}
                                        aria-label={label} title={label} onClick={() => void disable(row, key)}>
                                        {busy ? <Loader2 size={12} className="overview-extension-loader" aria-hidden="true" /> : text.off}
                                      </button>
                                    </div>
                                  </motion.li>
                                )
                              })}
                            </AnimatePresence>
                          </ul>
                        </motion.div>
                      ))}
                    </AnimatePresence>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </section>
        </motion.div>
      )}
    </AnimatePresence>
  )
}
