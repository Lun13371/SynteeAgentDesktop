import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { SlashCommand, SlashCommandCategory } from '../../../../../shared/slashCommands'
import {
  commandCategory,
  describeCommandSource,
  getCommandArguments,
} from '../../../../../shared/slashCommands'
import { INVOCATION_LABELS } from '../../../../../shared/skillInvocation'
import AppIcon from '../AppIcon/AppIcon'
import './SlashMenu.css'

interface SlashMenuProps {
  commands: SlashCommand[]
  selectedIndex: number
  anchorRef: React.RefObject<HTMLElement>
  onSelect: (cmd: SlashCommand) => void
  onClose?: () => void
  /** Введённый запрос без '/' (то, что юзер успел напечатать) — подсветка
   *  совпадающего префикса в имени команды. '' / undefined — без подсветки. */
  query?: string
  /** Счётчики категорий по текущему запросу (для вкладок). */
  counts?: Partial<Record<SlashCommandCategory | 'all', number>>
  category?: SlashCommandCategory | 'all'
  onCategoryChange?: (category: SlashCommandCategory | 'all') => void
  /** Показывать карточку подробностей выбранной команды. */
  showDetail?: boolean
}

const CATEGORY_LABELS: Array<{ key: SlashCommandCategory | 'all'; label: string }> = [
  { key: 'all', label: 'Все' },
  { key: 'system', label: 'Системные' },
  { key: 'skills', label: 'Скиллы' },
  { key: 'commands', label: 'Команды' },
  { key: 'plugins', label: 'Плагины' },
]

const CATEGORY_ICONS: Record<SlashCommandCategory, string> = {
  system: 'command',
  skills: 'puzzle',
  commands: 'fileText',
  plugins: 'layers',
}

/** Имя команды с подсветкой совпавшей с запросом части. */
function CommandLabel({ label, query }: { label: string; query?: string }) {
  const q = (query ?? '').toLowerCase()
  const idx = q ? label.toLowerCase().indexOf(q) : -1
  if (idx < 0 || !q) return <>{label}</>
  return (
    <>
      <span className="slash-menu-label-dim">{label.slice(0, idx)}</span>
      <span className="slash-menu-label-match">{label.slice(idx, idx + q.length)}</span>
      {label.slice(idx + q.length)}
    </>
  )
}

/** Группа строки меню: системные, скиллы по пакетам, команды по источникам, плагины. */
function groupOf(cmd: SlashCommand): { key: string; label: string } {
  const category = commandCategory(cmd)
  if (category === 'system') return { key: 'system', label: 'Системные' }
  if (category === 'plugins') {
    return { key: `plugin:${cmd.plugin?.pluginId ?? cmd.name}`, label: `Плагины · ${cmd.plugin?.name ?? 'плагин'}` }
  }
  const scopeLabel = cmd.source === 'project' ? 'проект' : cmd.source === 'user' ? 'глобальные' : 'Syntee'
  if (category === 'skills') {
    return {
      key: `skill:${cmd.packageName ?? cmd.source}`,
      label: `Скиллы · ${cmd.packageName ?? scopeLabel}`,
    }
  }
  return {
    key: `command:${cmd.packageName ?? cmd.source}`,
    label: `Команды · ${cmd.packageName ?? scopeLabel}`,
  }
}

function DetailCard({ cmd }: { cmd: SlashCommand }) {
  const category = commandCategory(cmd)
  const args = cmd.arguments ?? []
  const typeLabel = category === 'system' ? 'Системная команда'
    : category === 'plugins' ? 'Команда плагина'
    : category === 'skills' ? 'Скилл' : 'Команда'
  const source = describeCommandSource(cmd)
  const scope = cmd.source === 'project' ? 'Проект' : cmd.source === 'user' ? 'Глобально' : 'Syntee'
  const usageArgs = getCommandArguments(cmd)
  const openFile = () => {
    if (!cmd.filePath) return
    void window.syntee?.shell?.showItemInFolder?.(cmd.filePath)
  }
  return (
    <aside className="slash-menu-detail" aria-label="Подробности команды">
      <div className="slash-detail-head">
        <span className="slash-detail-label">{cmd.label}</span>
        <span className={`slash-detail-type slash-detail-type--${category}`}>{typeLabel}</span>
      </div>
      <p className="slash-detail-desc">{cmd.description || 'Без описания'}</p>

      <div className="slash-detail-section">
        <span className="slash-detail-title">Использование</span>
        <code className="slash-detail-usage">
          {cmd.label}
          {usageArgs.map((arg, i) => (
            <span key={i} className={arg.required ? 'slash-detail-arg--req' : undefined}> {arg.name}</span>
          ))}
        </code>
        {cmd.placeholder && <p className="slash-detail-hint">{cmd.placeholder}</p>}
      </div>

      <div className="slash-detail-section">
        <span className="slash-detail-title">Источник</span>
        <p className="slash-detail-value">
          {source === scope ? source : `${source} · ${scope}`}
          {cmd.packageName && source !== cmd.packageName ? ` · пакет ${cmd.packageName}` : ''}
        </p>
        {cmd.formatLabel && <p className="slash-detail-meta">{cmd.formatLabel}{cmd.version ? ` · v${cmd.version}` : ''}</p>}
        {cmd.applyHint && <p className="slash-detail-meta">Применяется: {cmd.applyHint}</p>}
      </div>

      {cmd.invocation && (
        <div className="slash-detail-section">
          <span className="slash-detail-title">Вызов</span>
          <p className="slash-detail-value">{INVOCATION_LABELS[cmd.invocation]}</p>
        </div>
      )}

      {args.length > 0 && (
        <div className="slash-detail-section">
          <span className="slash-detail-title">Аргументы</span>
          <ul className="slash-detail-args">
            {args.map(arg => (
              <li key={arg.name}>
                <span className={arg.required ? 'slash-detail-arg--req' : undefined}>{arg.name}</span>
                {arg.required ? ' *' : ''}
                {arg.description ? ` — ${arg.description}` : ''}
                {arg.choices?.length ? ` (${arg.choices.join(', ')})` : ''}
              </li>
            ))}
          </ul>
        </div>
      )}

      {cmd.allowedTools?.length ? (
        <div className="slash-detail-section">
          <span className="slash-detail-title">Инструменты</span>
          <div className="slash-detail-tools">
            {cmd.allowedTools.slice(0, 8).map(tool => <span key={tool} className="slash-detail-tool">{tool}</span>)}
            {cmd.allowedTools.length > 8 && <span className="slash-detail-meta">+{cmd.allowedTools.length - 8}</span>}
          </div>
        </div>
      ) : null}

      {cmd.filePath && (
        <div className="slash-detail-footer">
          <span className="slash-detail-path" title={cmd.filePath}>{cmd.filePath}</span>
          <button className="slash-detail-open" onClick={openFile} title="Показать файл в папке">
            <AppIcon name="folder" size="xs" /> Файл
          </button>
        </div>
      )}
    </aside>
  )
}

/** Минимальная ширина окна, при которой рядом со списком помещается карточка. */
const MIN_DETAIL_VIEWPORT = 640
const DETAIL_MIN_WIDTH = 660
const COMPACT_MIN_WIDTH = 360

export default function SlashMenu({
  commands,
  selectedIndex,
  anchorRef,
  onSelect,
  query,
  counts,
  category = 'all',
  onCategoryChange,
  showDetail = true,
}: SlashMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null)
  // Ширина окна: карточка подробностей развёрнута по умолчанию и прячется
  // только тогда, когда места для неё реально нет (узкое окно).
  const [viewportWidth, setViewportWidth] = useState(() => (typeof window === 'undefined' ? 1280 : window.innerWidth))
  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  const detailFits = viewportWidth >= MIN_DETAIL_VIEWPORT
  const detailVisible = showDetail && detailFits

  // Пересчитываем позицию после каждого рендера
  useEffect(() => {
    const anchor = anchorRef.current
    const menu = menuRef.current
    if (!anchor || !menu) return

    const rect = anchor.getBoundingClientRect()
    menu.style.visibility = 'hidden'
    menu.style.left = '0px'
    menu.style.top = '0px'
    const desired = Math.max(rect.width, detailVisible ? DETAIL_MIN_WIDTH : COMPACT_MIN_WIDTH)
    const width = Math.min(desired, window.innerWidth - 16)
    menu.style.width = width + 'px'
    menu.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)) + 'px'

    requestAnimationFrame(() => {
      const height = Math.min(menu.offsetHeight, window.innerHeight - 16)
      const top = Math.max(8, rect.top - height - 6)
      menu.style.top = top + 'px'
      menu.style.visibility = 'visible'
    })
  })

  // Скроллим к выбранному
  useEffect(() => {
    const item = menuRef.current?.querySelectorAll('.slash-menu-item')[selectedIndex] as HTMLElement | undefined
    item?.scrollIntoView({ block: 'nearest' })
  }, [selectedIndex])

  // Меню живёт только пока активен слеш-запрос: counts приходит из ChatInput
  // вместе со списком команд (undefined — ввод уже не команда, меню закрыто).
  // Раньше при выбранной категории пустое меню «Ничего не найдено» оставалось
  // висеть, даже когда текст переставал быть командой.
  if (commands.length === 0 && !counts) return null
  const selected = commands[Math.min(selectedIndex, commands.length - 1)]
  // Группы считаем заранее (чистый проход, без мутаций внутри JSX-колбэков):
  // заголовок показывается перед первой командой группы.
  const rows: Array<{ cmd: SlashCommand; index: number; showGroup: boolean; group: { key: string; label: string } }> = []
  let lastGroupKey = ''
  for (let i = 0; i < commands.length; i++) {
    const cmd = commands[i]
    const group = groupOf(cmd)
    rows.push({ cmd, index: i, showGroup: group.key !== lastGroupKey, group })
    lastGroupKey = group.key
  }

  return createPortal(
    <div className="slash-menu" ref={menuRef}>
      <div className="slash-menu-head">
        <span className="slash-menu-head-title">Команды</span>
        <span className="slash-menu-head-count">{commands.length}</span>
        <span className="slash-menu-head-keys">
          {!detailFits
            ? '↑↓ выбор · Enter вставить · Esc'
            : detailVisible
              ? '↑↓ выбор · Enter вставить · → скрыть · Esc'
              : '↑↓ выбор · Enter вставить · → подробнее · Esc'}
        </span>
      </div>

      {counts && (
        <div className="slash-menu-tabs" role="tablist" aria-label="Категории команд">
          {CATEGORY_LABELS.map(item => {
            const count = counts[item.key] ?? 0
            return (
              <button
                key={item.key}
                role="tab"
                aria-selected={category === item.key}
                className={`slash-menu-tab${category === item.key ? ' slash-menu-tab--active' : ''}`}
                onMouseDown={e => { e.preventDefault(); onCategoryChange?.(item.key) }}
                title={count === 0 ? `${item.label}: пусто` : undefined}
              >
                {item.label}
                <span className="slash-menu-tab-count">{count}</span>
              </button>
            )
          })}
        </div>
      )}

      <div className="slash-menu-body">
        <div className="slash-menu-list">
          {commands.length === 0 && (
            <div className="slash-menu-empty">Ничего не найдено в этой категории</div>
          )}
          {rows.map(({ cmd, index: i, showGroup, group }) => {
            const args = getCommandArguments(cmd)
            const cat = commandCategory(cmd)
            return (
              <div key={cmd.name} className="slash-menu-group-wrap">
                {showGroup && <div className="slash-menu-group">{group.label}</div>}
                <button
                  className={`slash-menu-item ${i === selectedIndex ? 'slash-menu-item--active' : ''}`}
                  onMouseDown={e => { e.preventDefault(); onSelect(cmd) }}
                  title={cmd.description}
                >
                  <span className={`slash-menu-icon slash-menu-icon--${cat}`}>
                    <AppIcon name={(cmd.icon || CATEGORY_ICONS[cat]) as Parameters<typeof AppIcon>[0]['name']} size="sm" />
                  </span>
                  <span className="slash-menu-main">
                    <span className="slash-menu-title">
                      <span className="slash-menu-label">
                        <CommandLabel label={cmd.label} query={query} />
                      </span>
                      {args.map((arg, ai) => (
                        <span
                          key={ai}
                          className={`slash-menu-arg${arg.required ? ' slash-menu-arg--req' : ''}`}
                          title={arg.description || arg.name}
                        >
                          {arg.name}
                        </span>
                      ))}
                      <span
                        className={`slash-menu-source slash-menu-source--${cmd.plugin ? 'builtin' : cmd.source ?? 'builtin'}`}
                        title={`Источник: ${describeCommandSource(cmd)}`}
                      >
                        {describeCommandSource(cmd)}
                      </span>
                    </span>
                    <span className="slash-menu-desc">{cmd.description}</span>
                  </span>
                </button>
              </div>
            )
          })}
        </div>
        {detailVisible && selected && <DetailCard cmd={selected} />}
      </div>
    </div>,
    document.body
  )
}
