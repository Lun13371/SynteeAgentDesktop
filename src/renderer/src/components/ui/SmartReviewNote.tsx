import { useEffect, useState } from 'react'
import { contextBudget, smartCheckpoint } from '../../../../core/context/contextGovernor'
import type { SmartStatus } from '../../../../shared/compactPreview'
import { readCompactPrefs } from '../../utils/compactThresholds'

const actions: Record<SmartStatus['action'], string> = {
  keep: 'Контекст сохранён', clean: 'Очищены инструменты', partial: 'Сжата часть истории',
  full: 'История сжата', waiting: 'Проверка', error: 'Ошибка сжатия',
}
const reasons: Record<string, string> = {
  'stale-review': 'История изменилась, проверим снова', summary: 'Оценка и подготовка резюме',
  'current-task': 'Идёт работа над одной задачей', 'active-files': 'Файлы ещё нужны текущей задаче',
  'pending-work': 'Сохранены требования или незавершённый план', 'protected-result': 'Есть защищённые данные или диагностика',
  'completed-history': 'Свежий обмен сохранён', 'cache-rewarm': 'Повторный прогрев кэша дороже экономии',
  'pricing-unknown': 'Неизвестны тарифы', 'janitor-disabled': 'Очистка инструментов выключена',
  'nothing-to-clean': 'Нет устаревших результатов', 'nothing-to-compact': 'Нет старой истории для резюме',
  'insufficient-history': 'Недостаточно завершённых обменов', 'fresh-single-task': 'Преобладает текущая задача',
  'summary-low-quality': 'Резюме не прошло проверку качества', 'summary-failed': 'Не удалось создать резюме',
  'summary-empty': 'Получено пустое резюме', 'summary-implausible': 'Резюме слишком длинное',
  'below-threshold': 'Контекст уже ниже порога', 'costs-exceed-benefit': 'Расходы превышают выгоду',
  cancelled: 'Сжатие отменено', failed: 'Повторите вручную или после следующего ответа',
}
const fmt = (n: number) => n.toLocaleString('ru-RU')

export default function SmartReviewNote({ chatId, tokens, limit, settings }: {
  chatId?: string | null; tokens: number; limit: number; settings: unknown
}) {
  const [last, setLast] = useState<{ id: string; value: SmartStatus }>()
  const prefs = readCompactPrefs(settings)
  const enabled = prefs.smartAutoCompact && !prefs.contextShadow
  useEffect(() => {
    const api = window.syntee?.chat
    if (!enabled || !chatId || !api?.smartReview) return
    let live = true
    const receive = (id: string, value?: SmartStatus) => {
      if (!live || id !== chatId || !value) return
      setLast(prev => prev?.id === id && prev.value.at > value.at ? prev : { id, value })
    }
    const off = api.onSmartReview(receive)
    void api.smartReview(chatId).then(value => receive(chatId, value)).catch(e => console.warn('Smart review unavailable', e))
    return () => { live = false; off() }
  }, [enabled, chatId])
  const status = last && last.id === chatId ? last.value : undefined
  const budget = contextBudget(limit, prefs)
  if (!enabled || !limit || (!status && tokens < budget.auto)) return null
  const { next } = smartCheckpoint(tokens, budget)
  const reason = status && (reasons[status.reason] ?? (status.action === 'keep' ? 'Недостаточная экономия' : ''))
  return (
    <div style={{ fontSize: 12, lineHeight: 1.5, marginTop: 6, fontVariantNumeric: 'tabular-nums' }}>
      <strong>Smart · {status ? actions[status.action] : 'Порог проверки достигнут'}</strong>
      {status && <div>{[reason, status.tokens ? `Проверка: ${fmt(status.tokens)} токенов` : '',
        status.risk ? `Риск потери: ${status.risk === 'high' ? 'высокий' : 'низкий'}` : '',
        status.saved ? `Освобождено: ${fmt(status.saved)}` : status.potential ? `Оценка экономии: ≈${fmt(status.potential)}` : '',
      ].filter(Boolean).join(' · ')}</div>}
      <div>{next ? `Следующий порог: ${fmt(next)} (ещё ${fmt(next - tokens)})` : 'Достигнут аварийный предел'}</div>
    </div>
  )
}
