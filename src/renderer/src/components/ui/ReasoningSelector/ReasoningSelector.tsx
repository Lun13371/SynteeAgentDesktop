import { useState, useRef, useEffect, useMemo, useId } from 'react'
import { createPortal } from 'react-dom'
import { motion, AnimatePresence } from 'framer-motion'
import {
  configFromSpecs,
  configFromGatewayLevels,
  reasoningOptionLabel,
  type ModelReasoningConfig,
} from '../../../../../shared/reasoningModels'
import type { ModelMeta } from '../../../../../shared/types'
import { useGatewayModelsStore } from '../../../store/gatewayModels.store'
import { whileTapSm, whileTapListItem, springHover } from '../../../utils/motionPresets'
import { chatColumnRight } from '../../../utils/popupAnchor'
import './ReasoningSelector.css'

interface ReasoningSelectorProps {
  modelId: string
  value: string
  onChange: (value: string) => void
  /**
   * Подменять ли value памятью модели из localStorage при смене modelId.
   * В чате (per-chat reasoning) должен быть false: уровень принадлежит чату,
   * а modelId меняется и при простом переключении между чатами — иначе
   * память модели затирала сохранённый уровень чата и писалась в его БД.
   */
  rememberByModel?: boolean
  /**
   * Сбрасывать ли невалидное для шкалы модели значение на дефолт через onChange.
   * В чате передаётся false, пока уровень текущего чата не загружен из БД:
   * иначе уровень прошлого чата, не входящий в шкалу новой модели, перезаписал
   * бы сохранённый уровень нового чата дефолтом.
   */
  validateValue?: boolean
}

const PANEL_WIDTH = 268

// ── Индикатор глубины мышления ──────────────────────────────────────────────
// Единый для бейджа и панели: 5 полосок, заполнено ровно столько, сколько
// «глубины» у выбранного режима (off → 0 … high → 4, xhigh → 5, max → 5).
// Цвет растёт по шкале: off → серый, low → голубой, medium → сиреневый,
// high → розовый, xhigh → тёплый градиент (оранжевый → розовый),
// max/ultra → переливающийся градиент (бирюза → сиреневый → розовый).
// Так верхние ступени визуально отличаются, а не выглядят одинаково.

const BAR_HEIGHTS = [4, 6.5, 9, 11.5, 13.5]

type EffortLevel = 'off' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/** Сколько полосок заполнено: 0 — мышление выключено, 5 — максимум. */
function effortSteps(config: ModelReasoningConfig, value: string): number {
  if (!value || value === 'off' || value === 'none') return 0
  switch (config.paramType) {
    case 'always_on': return 5
    case 'toggle': return 4
    case 'thinking_budget': {
      const n = parseInt(value)
      if (Number.isNaN(n)) return 2
      if (n <= 1024) return 1
      if (n <= 4096) return 2
      if (n <= 10000) return 3
      if (n <= 24000) return 4
      return 5
    }
    default:
      if (value === 'minimal') return 1
      if (value === 'low') return 2
      if (value === 'medium') return 3
      if (value === 'high') return 4
      return 5
  }
}

/** Цветовая ступень индикатора и подписей. */
function effortLevel(config: ModelReasoningConfig, value: string): EffortLevel {
  const steps = effortSteps(config, value)
  if (steps <= 0) return 'off'
  if (steps <= 2) return 'low'
  if (steps === 3) return 'medium'
  if (steps === 4) return 'high'
  // Верхняя ступень: max/ultra и большой бюджет — «переливающийся» уровень,
  // xhigh и средний бюджет — тёплый градиент.
  if (value === 'max' || value === 'ultra') return 'max'
  if (/^\d+$/.test(value)) return parseInt(value) >= 32000 ? 'max' : 'xhigh'
  return 'xhigh'
}

function ReasonBars({
  steps,
  level,
  size = 14,
}: {
  steps: number
  level: EffortLevel
  size?: number
}) {
  // Свой id градиента на каждый индикатор: у бейджа и строк панели разные svg.
  const gradId = `rsb${useId().replace(/[^a-zA-Z0-9]/g, '')}`
  const gradient = level === 'xhigh' || level === 'max'
  const onFill = gradient ? `url(#${gradId})` : undefined
  return (
    <svg
      className={`rs-bars rs-bars--${level}`}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      {gradient && (
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="1" y2="0">
            {level === 'xhigh' ? (
              <>
                <stop offset="0" stopColor="#fb923c" />
                <stop offset="1" stopColor="#f472b6" />
              </>
            ) : (
              <>
                <stop offset="0" className="rs-grad-stop rs-grad-stop--1" stopColor="#22d3ee" />
                <stop offset="0.5" className="rs-grad-stop rs-grad-stop--2" stopColor="#a78bfa" />
                <stop offset="1" className="rs-grad-stop rs-grad-stop--3" stopColor="#f472b6" />
              </>
            )}
          </linearGradient>
        </defs>
      )}
      {BAR_HEIGHTS.map((h, i) => {
        const on = i < steps
        return (
          <rect
            key={i}
            x={0.5 + i * 3.2}
            y={14 - h}
            width={2.2}
            height={h}
            rx={1.1}
            className={`rs-bar${on ? ' rs-bar--on' : ''}`}
            style={on && onFill ? { fill: onFill } : undefined}
          />
        )
      })}
    </svg>
  )
}

/** Человекочитаемое описание уровня под его названием. */
function optionDesc(config: ModelReasoningConfig, value: string): string {
  switch (config.paramType) {
    case 'thinking_budget':
      return value ? `${value} токенов на размышления` : 'Мышление выключено'
    case 'toggle':
      return value ? 'Мышление включено' : 'Мышление выключено'
    default: // reasoning_effort
      if (!value || value === 'off') return 'Мышление выключено'
      if (value === 'minimal') return 'Минимум размышлений'
      if (value === 'low') return 'Быстро — короткие размышления'
      if (value === 'medium') return 'Баланс скорости и глубины'
      if (value === 'high') return 'Максимальная глубина'
      if (value === 'xhigh' || value === 'max') return 'Предельная глубина'
      return `Уровень: ${value}`
  }
}

// ── Память уровня мышления по модели ────────────────────────────────────────
// У каждой модели своя шкала (low/medium/high, 1k..64k, toggle): запоминаем
// выбор per-model, чтобы при возврате к модели восстановить именно её уровень.
// Хранится локально в renderer — это UI-предпочтение, не состояние чата.

const MEMORY_KEY = 'syntee.reasoningByModel'

function readReasoningMemory(): Record<string, string> {
  try {
    const raw = localStorage.getItem(MEMORY_KEY)
    const parsed = raw ? JSON.parse(raw) : null
    return parsed && typeof parsed === 'object' ? parsed as Record<string, string> : {}
  } catch {
    return {}
  }
}

function rememberReasoning(modelId: string, value: string) {
  if (!modelId) return
  try {
    const memory = readReasoningMemory()
    memory[modelId] = value
    localStorage.setItem(MEMORY_KEY, JSON.stringify(memory))
  } catch {
    // localStorage недоступен — память просто не сохраняется
  }
}

export default function ReasoningSelector({ modelId, value, onChange, rememberByModel = true, validateValue = true }: ReasoningSelectorProps) {
  const [open, setOpen] = useState(false)
  const [panelPos, setPanelPos] = useState({ bottom: 0, left: 0 })
  const btnRef = useRef<HTMLButtonElement>(null)

  // ── Конфиг мышления — каскад из 2 источников ─────────────────────────────
  // 1) Syntee-Gateway: модель известна gateway → он authoritative. Уровни из
  //    /v1/models (reasoning.supported, admin-конфиг группы). Если админ не
  //    настроил reasoning — селектор не показываем (gateway молча дропнет
  //    параметр, показывать чужие уровни было бы враньём).
  // 2) Каталог models.dev: reasoning_options — реальные контролы API каждой
  //    модели (effort-уровни / toggle / budget_tokens). Стейтшейл-кэш без
  //    спек, но с capability 'reasoning' → always_on-бейдж.
  // Ничего не подошло → null: селектор вообще не рендерится.
  const gwModel = useGatewayModelsStore(s => s.models.find(m => m.id === modelId))
  const needCatalog = !gwModel

  // Каталог моделей (для фоллбека) — ленивый IPC-запрос только когда
  // модель не принадлежит gateway.
  const [catalogMeta, setCatalogMeta] = useState<ModelMeta | null>(null)
  useEffect(() => {
    if (!needCatalog) return
    let cancelled = false
    // Сброс от предыдущей модели: пока летит новый запрос, не показываем
    // спеку старой (при сбое IPC она бы осталась навсегда).
    setCatalogMeta(null)
    ;(window.syntee.models.getAll() as Promise<ModelMeta[]>)
      .then(all => {
        if (cancelled) return
        setCatalogMeta(all.find(m => m.id === modelId) ?? null)
      })
      .catch(() => {})
    return () => { cancelled = true }
  }, [needCatalog, modelId])

  const config: ModelReasoningConfig | null = useMemo(() => {
    if (gwModel) {
      const gwReasoning = gwModel.reasoning
      return gwReasoning?.supported
        ? configFromGatewayLevels(gwReasoning.levels)
        : null
    }
    const specs = catalogMeta?.reasoningOptions
      ?? (catalogMeta?.capabilities?.includes('reasoning') ? [] : undefined)
    return configFromSpecs(specs)
  }, [gwModel, catalogMeta])

  // Валидация при смене модели: сохранённое значение может не существовать
  // в опциях новой модели (например 'high' у модели с уровнями low/medium) —
  // сбрасываем на дефолт, иначе UI показывает одно, а в API уходит другое
  // (раньше это приводило к 400 "Invalid reasoning_effort" на gateway).
  useEffect(() => {
    if (!validateValue || !config || config.paramType === 'always_on') return
    const eff = value || config.default
    if (!config.options.some(o => o.value === eff)) onChange(config.default || '')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config, validateValue, value])

  // Восстановление уровня при смене модели: запоминаем выбор уходящей модели и
  // применяем запомненный у новой (если он поддерживается её шкалой). На первом
  // маунте не трогаем value — источник истины там состояние чата.
  // При rememberByModel=false (селектор чата) не применяемся вообще: смена
  // modelId здесь может быть просто переходом в другой чат с другой моделью.
  const prevModelRef = useRef(modelId)
  useEffect(() => {
    const prev = prevModelRef.current
    if (prev === modelId) return
    if (!rememberByModel) { prevModelRef.current = modelId; return }
    prevModelRef.current = modelId
    if (prev) rememberReasoning(prev, value)
    if (!config || config.paramType === 'always_on') return
    const remembered = readReasoningMemory()[modelId]
    if (!remembered) return
    if (!config.options.some(o => o.value === remembered)) return
    if (remembered === (value || config.default)) return
    onChange(remembered)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modelId, config, rememberByModel])

  useEffect(() => {
    if (!open) return
    const handler = (e: MouseEvent) => {
      if (btnRef.current?.contains(e.target as Node)) return
      const panel = document.getElementById('rs-panel')
      if (!panel?.contains(e.target as Node)) setOpen(false)
    }
    const keyHandler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', handler)
    document.addEventListener('keydown', keyHandler)
    return () => {
      document.removeEventListener('mousedown', handler)
      document.removeEventListener('keydown', keyHandler)
    }
  }, [open])

  if (!config) return null

  if (config.paramType === 'always_on') {
    return (
      <span className="rs-badge" title={config.hint}>
        <span className="rs-badge-bars">
          <ReasonBars steps={5} level="high" size={13} />
        </span>
        Thinking
      </span>
    )
  }

  const effectiveValue = value || config.default
  const current = config.options.find(o => o.value === effectiveValue) ?? config.options[0]
  // Цветовая градация и заполнение индикатора по интенсивности мышления
  const level = effortLevel(config, current.value)
  const steps = effortSteps(config, current.value)

  // Двухпозиционный toggle (мышление вкл/выкл): меню из двух строк не нужно —
  // один клик по бейджу переключает режим.
  const isTwoState = config.paramType === 'toggle' && config.options.length === 2
  const toggleValue = isTwoState
    ? (current.value ? '' : (config.options.find(o => o.value)?.value ?? 'on'))
    : ''

  const commit = (next: string) => {
    rememberReasoning(modelId, next)
    onChange(next)
    setOpen(false)
  }

  const openPanel = () => {
    if (!btnRef.current) return
    const rect = btnRef.current.getBoundingClientRect()
    const bottom = window.innerHeight - rect.top + 6
    let left = rect.left
    // не выезжаем за правый край колонки чата (а не окна — колонка
    // центрирована, справа от неё пустота)
    const colRight = chatColumnRight(btnRef.current)
    if (left + PANEL_WIDTH > colRight) {
      left = colRight - PANEL_WIDTH
    }
    if (left < 8) left = 8
    setPanelPos({ bottom, left })
    setOpen(v => !v)
  }

  return (
    <>
      <motion.button
        ref={btnRef}
        className={`rs-btn${open ? ' rs-btn--active' : ''}`}
        onClick={isTwoState ? () => commit(toggleValue) : openPanel}
        title={isTwoState ? (current.value ? 'Мышление включено — клик выключит' : 'Мышление выключено — клик включит') : config.hint}
        aria-label={`Уровень мышления: ${reasoningOptionLabel(current.value)}`}
        whileTap={whileTapSm}
        transition={springHover}
      >
        <span className={`rs-btn-bars rs-btn-bars--${level}`}>
          <ReasonBars steps={steps} level={level} size={14} />
        </span>
        <span className="rs-btn-val">{reasoningOptionLabel(current.value)}</span>
        {!isTwoState && (
          <svg className="rs-btn-chevron" viewBox="0 0 10 6" fill="none">
            <path d="M1 1l4 4 4-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
          </svg>
        )}
      </motion.button>

      {/* Дропдаун — AnimatePresence даёт анимацию и открытия, и закрытия
          (раньше был обычный conditional render без exit-transition). */}
      {!isTwoState && createPortal(
        <AnimatePresence>
          {open && (
            <motion.div
              id="rs-panel"
              className="rs-panel"
              style={{ bottom: panelPos.bottom, left: panelPos.left, width: PANEL_WIDTH }}
              initial={{ opacity: 0, y: 6, scale: 0.97 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 6, scale: 0.97 }}
              transition={{ type: 'spring', stiffness: 420, damping: 32 }}
            >
              <div className="rs-panel-head">
                <span className="rs-panel-title">Глубина мышления</span>
              </div>
              {/* Вертикальный список режимов: индикатор + название + пояснение. */}
              <div className="rs-list">
                {config.options.map(opt => {
                  const active = opt.value === current.value
                  const optLevel = effortLevel(config, opt.value)
                  return (
                    <motion.button
                      key={opt.value || 'off'}
                      className={`rs-row rs-row--${optLevel}${active ? ' rs-row--active' : ''}`}
                      onClick={() => commit(opt.value)}
                      whileTap={whileTapListItem}
                      transition={springHover}
                    >
                      <span className="rs-row-bars">
                        <ReasonBars steps={effortSteps(config, opt.value)} level={optLevel} size={15} />
                      </span>
                      <span className="rs-row-text">
                        <span className="rs-row-label">{reasoningOptionLabel(opt.value)}</span>
                        <span className="rs-row-desc">{optionDesc(config, opt.value)}</span>
                      </span>
                      {active && (
                        <svg className="rs-row-check" width="12" height="12" viewBox="0 0 12 12" fill="none">
                          <path d="M2 6l3 3 5-5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/>
                        </svg>
                      )}
                    </motion.button>
                  )
                })}
              </div>
            </motion.div>
          )}
        </AnimatePresence>,
        document.body
      )}
    </>
  )
}
