import { useState, useEffect } from 'react'
import { useSettingsStore } from '../../../store/settings.store'
import { DEFAULT_CONTEXT_SETTINGS, type ContextSettings } from '../../../../../core/context/contextManager'
import Toggle from '../../ui/Toggle/Toggle'
import ResetButton from '../../ui/ResetButton/ResetButton'
import SegmentedControl from '../../ui/SegmentedControl/SegmentedControl'
import { SectionTitle, Group, Field } from '../SettingsPrimitives'
import { CONTEXT_PROFILE_LABELS, DEFAULT_CONTEXT_PROFILE, isContextProfile, type ContextProfile } from '../../../utils/compactThresholds'
import './ContextSettingsTab.css'

// ── Умное сжатие контекста ───────────────────────────────────────────
// Ключи объявлены в ContextSettings (contextManager.ts). Локальная копия
// типа + дефолтов: таб остаётся типобезопасным и не падает, даже если
// общая модель настроек ещё не содержит поля (значения совпадают с
// DEFAULT_CONTEXT_SETTINGS).
interface CompactOptimization {
  smartAutoCompact: boolean
  compactReminders: boolean
  showCompactResult: boolean
  compactRelevance: boolean
  /** 0 = адаптивно (от окна модели) */
  compactRecommendTokens: number
  /** 0 = адаптивно (от окна модели) */
  compactAutoTokens: number
  contextProfile: ContextProfile
  contextShadow: boolean
}

const PROFILE_DEFAULTS = {
  contextProfile: DEFAULT_CONTEXT_PROFILE,
  contextShadow: false,
} as const

const PROFILE_HINTS: Record<ContextProfile, string> = {
  economy: 'Раньше готовит и сжимает историю, держит меньший рабочий бюджет — меньше расходов и лишних токенов в запросе.',
  balanced: 'Оптимальный баланс места для текущей задачи и расходов. Сжатие идёт само, без постоянных вопросов. По умолчанию.',
  maximum: 'Дольше сохраняет историю дословно и откладывает сжатие — для больших задач, ценой большего числа токенов.',
}

const OPT_DEFAULTS: Omit<CompactOptimization, 'contextProfile' | 'contextShadow'> = {
  smartAutoCompact: true,
  // Включение напоминаний — осознанный opt-in, а не поведение по умолчанию.
  compactReminders: false,
  showCompactResult: true,
  compactRelevance: true,
  compactRecommendTokens: 0,
  compactAutoTokens: 0,
}

// Ручные пороги, когда адаптивные выключены (окно 200k → 60% / 90%).
const MANUAL_THRESHOLD_DEFAULTS = { compactRecommendTokens: 120_000, compactAutoTokens: 180_000 }

type CompactMode = 'manual' | 'recommendations' | 'automatic'

const MODE_LABEL: Record<CompactMode, string> = {
  manual: 'Вручную',
  recommendations: 'Подсказки',
  automatic: 'Авто',
}

const MODE_HINT: Record<CompactMode, string> = {
  manual: 'Ни подсказок, ни авто-сжатия: историю сжимает только команда /compact.',
  recommendations: 'Сжатие только вручную (/compact), но агент заранее предупредит, что контекст пора чистить.',
  automatic: 'Агент сам сжимает историю при заполнении контекста. Ручное /compact доступно всегда; напоминания в чате — только если явно включить их ниже.',
}

const fmtTokens = (n: number) => n >= 1000 ? `${Math.round(n / 1000)}k` : String(n)

export default function ContextSettingsTab() {
  const { get, set } = useSettingsStore()
  const saved = get<Partial<ContextSettings>>('contextSettings', {})
  const s: ContextSettings & CompactOptimization = {
    ...DEFAULT_CONTEXT_SETTINGS,
    ...PROFILE_DEFAULTS,
    ...OPT_DEFAULTS,
    ...saved,
  }
  if (!isContextProfile(s.contextProfile)) s.contextProfile = DEFAULT_CONTEXT_PROFILE
  if (typeof s.contextShadow !== 'boolean') s.contextShadow = PROFILE_DEFAULTS.contextShadow

  const upd = (patch: Partial<ContextSettings & CompactOptimization>) => {
    set('contextSettings', { ...s, ...patch })
  }

  // Режим выводится из двух независимых флагов: авто-сжатие главнее,
  // напоминания включаются отдельно (в т.ч. при включённом авто).
  const mode: CompactMode = s.smartAutoCompact
    ? 'automatic'
    : s.compactReminders ? 'recommendations' : 'manual'

  const setMode = (m: string) => {
    if (m === 'automatic') {
      // Переход в авто не должен утаскивать напоминания из режима «Подсказки»:
      // в автоматическом режиме они только по отдельному явному opt-in.
      if (mode !== 'automatic') upd({ smartAutoCompact: true, compactReminders: false })
    } else if (m === 'recommendations') upd({ smartAutoCompact: false, compactReminders: true })
    else upd({ smartAutoCompact: false, compactReminders: false })
  }

  const adaptiveThresholds = s.compactRecommendTokens === 0 && s.compactAutoTokens === 0
  const setAdaptive = (on: boolean) => upd(
    on
      ? { compactRecommendTokens: 0, compactAutoTokens: 0 }
      : { ...MANUAL_THRESHOLD_DEFAULTS },
  )

  // Агентные настройки — через agent.getSettings/setSettings
  const [agentS, setAgentS] = useState<{
    readFileCache: boolean
  }>({
    readFileCache: true,
  })

  useEffect(() => {
    window.syntee.agent.getSettings().then((r: Record<string, unknown>) => {
      setAgentS({
        readFileCache: r.readFileCache !== false,
      })
    }).catch(() => {})
  }, [])

  const setAgentSetting = (key: string, value: unknown) => {
    setAgentS(prev => ({ ...prev, [key]: value }))
    window.syntee.agent.setSettings({ [key]: value }).catch(() => {})
  }

  return (
    <div className="ctx-tab">

      <SectionTitle description="Обрезка тулов, сжатие истории и подсчёт контекста">
        Контекст
      </SectionTitle>

      {/* ── MCP discovery ── */}
      <Group
        id="ctx-mcp-discovery"
        icon="puzzle"
        title="MCP по запросу"
        right={
          <>
            <Toggle value={s.deferredMcpTools} onChange={v => upd({ deferredMcpTools: v })} />
            <ResetButton current={s.deferredMcpTools} defaultValue={DEFAULT_CONTEXT_SETTINGS.deferredMcpTools} onReset={() => upd({ deferredMcpTools: DEFAULT_CONTEXT_SETTINGS.deferredMcpTools })} />
          </>
        }
      >
        <p className="settings-card-intro">
          Для больших каталогов агент загружает только нужные схемы. Выключи, если модель должна видеть все MCP-инструменты сразу.
        </p>
      </Group>

      {/* ── Tool truncation ── */}
      <Group
        id="ctx-truncation"
        icon="filter"
        title="Обрезка тулов"
        right={
          <>
            <Toggle value={s.toolTruncEnabled} onChange={v => upd({ toolTruncEnabled: v })} />
            <ResetButton current={s.toolTruncEnabled} defaultValue={DEFAULT_CONTEXT_SETTINGS.toolTruncEnabled} onReset={() => upd({ toolTruncEnabled: DEFAULT_CONTEXT_SETTINGS.toolTruncEnabled })} />
          </>
        }
      >
        <p className="settings-card-intro">
          Большие ответы тулов (read_file, run_command, search_code и др.) обрезаются до указанного лимита.
          Показывается начало и конец, середина сжимается.
        </p>
        <div className={`ctx-fields${!s.toolTruncEnabled ? ' ctx-field--disabled' : ''}`}>
          <div className="ctx-field" data-field-id="ctx-toolMaxChars">
            <label>Макс. символов на тул-результат</label>
            <div className="ctx-slider-row">
              <input type="range" min={500} max={16000} step={500}
                value={s.toolMaxChars}
                disabled={!s.toolTruncEnabled}
                onChange={e => upd({ toolMaxChars: +e.target.value })}
              />
              <span className="ctx-slider-val">{s.toolMaxChars.toLocaleString()}</span>
              <ResetButton current={s.toolMaxChars} defaultValue={DEFAULT_CONTEXT_SETTINGS.toolMaxChars} onReset={() => upd({ toolMaxChars: DEFAULT_CONTEXT_SETTINGS.toolMaxChars })} />
            </div>
            <span className="ctx-hint">Рекомендуется 3000–6000. По умолчанию: 6000</span>
          </div>
        </div>
      </Group>

      {/* ── Профиль автоконтекста ── */}
      <Group
        id="ctx-profile"
        icon="gauge"
        title="Профиль автоконтекста"
        note={CONTEXT_PROFILE_LABELS[s.contextProfile]}
        right={
          <ResetButton
            current={[s.contextProfile, s.contextShadow]}
            defaultValue={[PROFILE_DEFAULTS.contextProfile, PROFILE_DEFAULTS.contextShadow]}
            onReset={() => upd({ ...PROFILE_DEFAULTS })}
          />
        }
      >
        <p className="settings-card-intro">
          Профиль задаёт размер рабочего бюджета, с которого агент начинает готовить и сжимать контекст.
          Кольцо и панель контекста показывают активный профиль и его бюджет.
        </p>
        <div className="ctx-fields">
          <div className="ctx-field" data-field-id="ctx-contextProfile">
            <label>Режим</label>
            <div className="ctx-profile-segmented">
              <SegmentedControl
                layoutKey="ctx-context-profile"
                value={s.contextProfile}
                onChange={v => upd({ contextProfile: isContextProfile(v) ? v : DEFAULT_CONTEXT_PROFILE })}
                options={[
                  { value: 'economy', label: CONTEXT_PROFILE_LABELS.economy },
                  { value: 'balanced', label: CONTEXT_PROFILE_LABELS.balanced },
                  { value: 'maximum', label: CONTEXT_PROFILE_LABELS.maximum },
                ]}
              />
            </div>
            <span className="ctx-hint ctx-hint--inline">{PROFILE_HINTS[s.contextProfile]}</span>
          </div>
        </div>
        <Field
          id="ctx-contextShadow"
          label="Расширенный теневой расчёт (прежние пороги)"
          description="Оставляет прежние пороги сжатия и прежний хвост — режим сравнения и отката к поведению до профилей. Помогает сверить экономию до перехода на выбранный профиль."
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <Toggle value={s.contextShadow} onChange={v => upd({ contextShadow: v })} />
            <ResetButton current={s.contextShadow} defaultValue={PROFILE_DEFAULTS.contextShadow} onReset={() => upd({ contextShadow: PROFILE_DEFAULTS.contextShadow })} />
          </div>
        </Field>
      </Group>

      {/* ── Умное сжатие контекста ── */}
      <Group
        id="ctx-optimization"
        icon="sparkles"
        title="Умное сжатие контекста"
        note={MODE_LABEL[mode]}
        right={
          <ResetButton
            current={[s.smartAutoCompact, s.compactReminders, s.showCompactResult, s.compactRelevance, s.compactRecommendTokens, s.compactAutoTokens]}
            defaultValue={[OPT_DEFAULTS.smartAutoCompact, OPT_DEFAULTS.compactReminders, OPT_DEFAULTS.showCompactResult, OPT_DEFAULTS.compactRelevance, OPT_DEFAULTS.compactRecommendTokens, OPT_DEFAULTS.compactAutoTokens]}
            onReset={() => upd({ ...OPT_DEFAULTS })}
          />
        }
      >
        <p className="settings-card-intro">
          Большое окно модели (500k–1M) не значит «можно всё хранить»: старые версии файлов,
          уже исправленные ошибки и логи сборок только мешают модели и стоят денег.
          Агент сам следит за заполнением контекста: подготавливает сжатие и сворачивает
          старую историю в резюме — в рамках выбранного профиля и без постоянных вопросов.
        </p>
        <p className="settings-card-intro ctx-intro-warn">
          Сжатие — это отдельный платный вызов модели, а детали в резюме теряются: точные фрагменты кода,
          номера строк и вывод команд не сохраняются — остаются факты и решения.
        </p>

        <div className="ctx-fields">
          <div className="ctx-field" data-field-id="ctx-compactMode">
            <label>Режим</label>
            <SegmentedControl
              layoutKey="ctx-compact-mode"
              value={mode}
              onChange={setMode}
              options={[
                { value: 'manual', label: 'Вручную' },
                { value: 'recommendations', label: 'Подсказки' },
                { value: 'automatic', label: 'Авто' },
              ]}
            />
            <span className="ctx-hint">{MODE_HINT[mode]}</span>
          </div>
        </div>

        <Field
          id="ctx-compactReminders"
          label="Напоминать о сжатии"
          description="По умолчанию выключено: при работающем автосжатии карточка в чате не появляется. Включи, только если хочешь видеть напоминания явно. Ручное сжатие (/compact и кнопка в кольце) доступно всегда."
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <Toggle value={s.compactReminders} onChange={v => upd({ compactReminders: v })} />
            <ResetButton current={s.compactReminders} defaultValue={OPT_DEFAULTS.compactReminders} onReset={() => upd({ compactReminders: OPT_DEFAULTS.compactReminders })} />
          </div>
        </Field>

        <Field
          id="ctx-compactThresholds"
          label="Пороги сжатия"
          block
          description="Адаптивно — считается от окна активной модели и выбранного профиля. Базово (сбалансированный профиль): рекомендация на 50% (не позже 220k), лёгкая очистка инструментов без AI — на 70% (не позже 200k), полное сжатие с резюме — на 75% окна, но не ниже прежних min(80%, 500k): на 1M это 750k. Профиль может сдвигать адаптивные ступени. Ручной порог «Авто-сжатие» задаёт именно полное сжатие; лёгкая чистка идёт раньше автоматически."
        >
          <div className="ctx-threshold">
            <div className="ctx-threshold-head">
              <span>Адаптивные пороги</span>
              <Toggle value={adaptiveThresholds} onChange={setAdaptive} />
            </div>
            {adaptiveThresholds ? (
              <span className="ctx-hint ctx-hint--inline">
                По умолчанию. Автосжатие двухступенчатое: сначала на 70% (не позже 200k) чистятся
                повторные и устаревшие результаты инструментов — без вызова AI; полное сжатие с
                резюме включается только на 75% окна. На окне 1M это 200k и 750k. Выбранный
                профиль может сдвинуть эти ступени и рабочий бюджет.
              </span>
            ) : (
              <>
                <div className="ctx-field" data-field-id="ctx-compactRecommendTokens">
                  <label>Рекомендация при</label>
                  <div className="ctx-slider-row">
                    <input type="range" min={20_000} max={900_000} step={10_000}
                      value={s.compactRecommendTokens || MANUAL_THRESHOLD_DEFAULTS.compactRecommendTokens}
                      onChange={e => upd({ compactRecommendTokens: +e.target.value })}
                    />
                    <span className="ctx-slider-val">{fmtTokens(s.compactRecommendTokens || MANUAL_THRESHOLD_DEFAULTS.compactRecommendTokens)}</span>
                    <ResetButton current={s.compactRecommendTokens} defaultValue={MANUAL_THRESHOLD_DEFAULTS.compactRecommendTokens} onReset={() => upd({ compactRecommendTokens: MANUAL_THRESHOLD_DEFAULTS.compactRecommendTokens })} />
                  </div>
                  <span className="ctx-hint ctx-hint--inline">Выше — раньше подсказка, ниже — реже шум.</span>
                </div>
                <div className="ctx-field" data-field-id="ctx-compactAutoTokens">
                  <label>Авто-сжатие при</label>
                  <div className="ctx-slider-row">
                    <input type="range" min={20_000} max={900_000} step={10_000}
                      value={s.compactAutoTokens || MANUAL_THRESHOLD_DEFAULTS.compactAutoTokens}
                      onChange={e => upd({ compactAutoTokens: +e.target.value })}
                    />
                    <span className="ctx-slider-val">{fmtTokens(s.compactAutoTokens || MANUAL_THRESHOLD_DEFAULTS.compactAutoTokens)}</span>
                    <ResetButton current={s.compactAutoTokens} defaultValue={MANUAL_THRESHOLD_DEFAULTS.compactAutoTokens} onReset={() => upd({ compactAutoTokens: MANUAL_THRESHOLD_DEFAULTS.compactAutoTokens })} />
                  </div>
                  <span className="ctx-hint ctx-hint--inline">Порог полного сжатия (AI-резюме). Лёгкая очистка инструментов срабатывает раньше — на 70% окна (не позже 200k).</span>
                </div>
              </>
            )}
          </div>
        </Field>

        <Field
          id="ctx-showCompactResult"
          label="Показывать результат сжатия"
          description="Разделитель и резюме в чате — видно, что именно ушло в сжатие. Выключи, если не нужен визуальный шум."
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <Toggle value={s.showCompactResult} onChange={v => upd({ showCompactResult: v })} />
            <ResetButton current={s.showCompactResult} defaultValue={OPT_DEFAULTS.showCompactResult} onReset={() => upd({ showCompactResult: OPT_DEFAULTS.showCompactResult })} />
          </div>
        </Field>

        <Field
          id="ctx-compactRelevance"
          label="Учитывать релевантность"
          description="При сжатии приоритет сообщениям, связанным с текущей задачей: нерелевантное уходит в резюме первым."
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <Toggle value={s.compactRelevance} onChange={v => upd({ compactRelevance: v })} />
            <ResetButton current={s.compactRelevance} defaultValue={OPT_DEFAULTS.compactRelevance} onReset={() => upd({ compactRelevance: OPT_DEFAULTS.compactRelevance })} />
          </div>
        </Field>
      </Group>

      {/* ── Rolling window ── */}
      <Group
        id="ctx-rolling"
        icon="history"
        title="Сжатие истории"
        note="rolling window"
        right={
          <>
            <Toggle value={s.rollingEnabled} onChange={v => upd({ rollingEnabled: v })} />
            <ResetButton current={s.rollingEnabled} defaultValue={DEFAULT_CONTEXT_SETTINGS.rollingEnabled} onReset={() => upd({ rollingEnabled: DEFAULT_CONTEXT_SETTINGS.rollingEnabled })} />
          </>
        }
      >
        <p className="settings-card-intro">
          Когда история чата заполняет контекст выше порога — старые сообщения сжимаются в резюме.
          Это последний рубеж защиты от переполнения окна модели: срабатывает независимо от режима
          «Умного сжатия контекста». Лимит токенов берётся автоматически от активной модели провайдера.
        </p>
        <div className={`ctx-fields${!s.rollingEnabled ? ' ctx-field--disabled' : ''}`}>
          <div className="ctx-field" data-field-id="ctx-rollingTriggerPct">
            <label>Триггер сжатия (%)</label>
            <div className="ctx-slider-row">
              <input type="range" min={50} max={95} step={5}
                value={s.rollingTriggerPct}
                disabled={!s.rollingEnabled}
                onChange={e => upd({ rollingTriggerPct: +e.target.value })}
              />
              <span className="ctx-slider-val">{s.rollingTriggerPct}%</span>
              <ResetButton current={s.rollingTriggerPct} defaultValue={DEFAULT_CONTEXT_SETTINGS.rollingTriggerPct} onReset={() => upd({ rollingTriggerPct: DEFAULT_CONTEXT_SETTINGS.rollingTriggerPct })} />
            </div>
            <span className="ctx-hint">При заполнении на этот % — запустится сжатие. По умолчанию: 85%</span>
          </div>
        </div>
      </Group>

      {/* ── Token counter ── */}
      <Group
        id="ctx-token-counter"
        icon="calculator"
        title="Счётчик токенов"
        right={
          <>
            <Toggle value={s.tokenCounterEnabled} onChange={v => upd({ tokenCounterEnabled: v })} />
            <ResetButton current={s.tokenCounterEnabled} defaultValue={DEFAULT_CONTEXT_SETTINGS.tokenCounterEnabled} onReset={() => upd({ tokenCounterEnabled: DEFAULT_CONTEXT_SETTINGS.tokenCounterEnabled })} />
          </>
        }
      >
        <p className="settings-card-intro">
          Управляет подсчётом и отображением использования контекста в кольце у поля ввода.
          Кольцо всегда видимо: жёлтый — предупреждение (60–85%), красный — критично (&gt;85%).
          В подсказке и панели показываются активный профиль, его рабочий бюджет, фактическое
          использование кэша и доступные данные оптимизации, когда они есть в телеметрии.
          Приоритет — реальные данные от провайдера, fallback — оценка tiktoken.
        </p>
      </Group>

      {/* ── Рабочая память ── */}
      <Group id="ctx-working-memory" icon="clipboard" title="Рабочая память агента">
        <p className="settings-card-intro">
          Агент автоматически запоминает что делал в этом чате — изменённые файлы, принятые решения,
          текущее состояние проекта. Память сохраняется между сообщениями и включается в system prompt.
          Агент сам обновляет её через инструмент <code>update_working_memory</code> в конце сессии.
        </p>
        <div className="ctx-fields">
          <span className="ctx-hint">💡 Подсказка: напиши агенту «запомни что ты сделал» — он обновит рабочую память вручную.</span>
        </div>
      </Group>

      {/* ── Diff журнал + File Map ── */}
      <Group id="ctx-edits" icon="filePen" title="Контекст правок">
        <p className="settings-card-intro">
          Diff журнал и карта файлов — агент помнит что менял и что читал между запросами.
        </p>
        <Field id="ctx-diffJournal" label="Diff журнал правок" description="Сохранять изменённые строки при edit_file/write_file">
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <Toggle value={s.diffJournalEnabled} onChange={v => upd({ diffJournalEnabled: v })} />
            <ResetButton current={s.diffJournalEnabled} defaultValue={DEFAULT_CONTEXT_SETTINGS.diffJournalEnabled} onReset={() => upd({ diffJournalEnabled: DEFAULT_CONTEXT_SETTINGS.diffJournalEnabled })} />
          </div>
        </Field>
        <Field id="ctx-fileMap" label="File Map" description="Карта файлов с содержимым — AI знает что уже читал">
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <Toggle value={s.fileMapEnabled} onChange={v => upd({ fileMapEnabled: v })} />
            <ResetButton current={s.fileMapEnabled} defaultValue={DEFAULT_CONTEXT_SETTINGS.fileMapEnabled} onReset={() => upd({ fileMapEnabled: DEFAULT_CONTEXT_SETTINGS.fileMapEnabled })} />
          </div>
        </Field>
        <Field id="ctx-readFileCache" label="Кэш файлов внутри запроса" description="Не читать один файл повторно в рамках одного запроса. Кэш переживает несколько сообщений чата и инвалидируется при изменении файла на диске.">
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <Toggle
              value={agentS.readFileCache as boolean ?? true}
              onChange={v => setAgentSetting('readFileCache', v)}
            />
            <ResetButton current={agentS.readFileCache} defaultValue={true} onReset={() => setAgentSetting('readFileCache', true)} />
          </div>
        </Field>
      </Group>

    </div>
  )
}
