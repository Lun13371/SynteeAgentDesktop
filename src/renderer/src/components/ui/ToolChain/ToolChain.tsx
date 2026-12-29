import { useState, useEffect, useRef, memo, useMemo, useCallback } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import AppIcon from '../AppIcon/AppIcon'
import ToolResultRenderer, { CodeSurface } from './ToolResultRenderer'
import FileChip from './FileChip'
import { synthesizeDiffFromArgs, countDiffLines, asArgsObject } from '../../../utils/synthesizeDiff'
import { ParsedContent, createMdComponents } from '../MessageBubble/markdownRenderer'
import { CHAT_REMARK_MATH, CHAT_REMARK_STREAM } from '../../../utils/chatRemarkPlugins'
import rehypeKatex from 'rehype-katex'
import { containsMathMarkers } from '@shared/mathNormalize'
import ThinkingBlock from '../ThinkingBlock/ThinkingBlock'
import type { ToolOutputMode, SteerAttachmentMeta, Attachment } from '../../../../../shared/types'
import { getSubagentRole } from '../../../../../shared/subagent-roles'
import { useChatRemeasure } from '../MessageBubble/remeasure'
import { removePendingSteer } from '../../../hooks/chatRunRuntime'
import { useSmartScroll } from '../../../hooks/useSmartScroll'
import { stripAttachTokens } from '../../../../../shared/attachmentMarkdown'
import { copyToClipboard } from '../../../utils/clipboard'
import renderInlineAttachments from '../InlineAttachmentRenderer/InlineAttachmentRenderer'

import { isFinalAnswerToolName } from '../../../../../shared/finalAnswer'
import {
  describeActivity,
  summarizeGroup,
  resultHint,
  firstErrorLine,
  isExplorationKind,
  plural,
  type ActivityDescriptor,
  type GroupSummary,
} from './describeTool'
import './ToolChain.css'

export interface ToolStep {
  id: string
  /** 'steer' — реплика пользователя, внедрённая в контекст активного рана
   *  (long-press на кнопке отправки). Рендерится отдельной карточкой ленты. */
  type: 'tool_call' | 'tool_result' | 'steer' | 'hint' | 'janitor'
  toolName?: string
  toolArgs?: Record<string, unknown>
  content: string
  success?: boolean
  timestamp: number
  imageUrl?: string
  /** Абсолютные пути сохранённых растров (native analyze_image) — для превью. */
  imagePaths?: string[]
  diff?: string  // unified diff для edit_file
  callId?: string  // id tool_call из API — для матчинга call↔result при параллельных тулах
  /** Имя MCP-сервера для MCP-тулов (mcp__server__tool). */
  serverName?: string
  // true — модель только начала вызывать этот тул, аргументы ещё не собраны
  // (см. tool_call_pending в Agent.ts). Карточка показывает "готовится" без
  // аргументов, заменяется на обычный tool_call in-place когда придёт полный.
  pending?: boolean
  // Native analyze_image lifecycle (основная модель получает пиксели напрямую).
  // 'pending' — пиксели уже отданы модели, визуальный ответ ещё идёт; позже
  // приходит tool_result_update с 'responded' (+findings) или 'failed'.
  // Персистентный 'pending' (Стоп/ошибка) = незавершённый анализ.
  visualAnalysis?: {
    status: 'pending' | 'responded' | 'failed'
    findings?: string
  }
  codeMode?: {
    code: string
    trace?: Array<{ id?: string; name: string; args: unknown; result: string; status: 'success' | 'failure' | 'running'; diff?: string }>
  }
  /** §steer: id реплики (ключ оптимистичной карточки) и признак применения. */
  steerId?: string
  steerApplied?: boolean
  /** §steer — вложения реплики (чипы/миниатюры в карточке). */
  attachments?: SteerAttachmentMeta[]
  hintSource?: import('../../../../../shared/assistants').HintSource
  hintId?: string
  janitorKind?: string
  janitorTokensSaved?: number
  janitorArchiveId?: string
  janitorActions?: Array<{ kind: string; description: string; tokensSaved: number; archiveId?: string }>
}

// Группируем шаги: каждая итерация = один вызов тула + его результат
interface Iteration {
  id: string
  call: ToolStep
  result?: ToolStep
}

function buildIterations(steps: ToolStep[]): Iteration[] {
  // publish_result удалён из тулсета — старые сообщения ещё содержат эти шаги.
  // Скрываем их, чтобы в ленте не оставалось карточки несуществующего тула.
  steps = steps.filter(s => s.toolName !== 'publish_result')
  // §final-answer — в старых сообщениях остались «вызовы» тула final_answer
  // (модель спутала служебный тег с функцией). В ленте им делать нечего.
  steps = steps.filter(s => !isFinalAnswerToolName(s.toolName))
  const iters: Iteration[] = []
  const calls = steps.filter(s => s.type === 'tool_call')
  const results = steps.filter(s => s.type === 'tool_result')

  // Сначала матчим строго по callId — это единственный надёжный ключ при
  // параллельных тулах (Promise.all в Agent.ts создаёт несколько
  // tool_call одновременно с одним toolName). Раньше дальше шёл жадный
  // фолбэк «первый незаматченный result», который мог присвоить чужой
  // результат не тому вызову → реальный вызов оставался без result →
  // спиннер «Выполняется…» крутился бесконечно (running=true пока
  // !iter.result). Теперь фолбэк только по toolName среди resultless
  // вызовов, и orphan-результаты рендерятся как собственные итерации.
  const matchedResultIds = new Set<string>()
  for (const call of calls) {
    let result: ToolStep | undefined
    if (call.callId) {
      result = results.find(r => r.callId === call.callId)
    }
    if (!result) {
      // Fallback: первый незаматченный result с тем же toolName (без
      // чужого callId или с callId, которому уже нашли свою пару).
      result = results.find(r =>
        r.toolName === call.toolName &&
        !matchedResultIds.has(r.id) &&
        (!r.callId || r.callId === call.callId)
      )
    }
    if (result) {
      matchedResultIds.add(result.id)
    }
    iters.push({ id: call.id, call, result })
  }

  // Orphan-результаты (_error, _limit, _loop_guard, _verification) не имеют
  // парного tool_call — раньше дропались или примагничивались к чужой
  // итерации через жадный фолбэк. Теперь рендерим как собственные
  // синтетические итерации, чтобы пользователь видел причину остановки.
  for (const result of results) {
    if (matchedResultIds.has(result.id)) continue
    // Синтетический call с тем же toolName — итерация выглядит как обычный
    // тул, но без аргументов (call.content = toolName).
    const synthCall: ToolStep = {
      id: `${result.id}-synth`,
      type: 'tool_call',
      toolName: result.toolName,
      toolArgs: undefined,
      content: result.toolName ?? 'tool',
      success: undefined,
      timestamp: result.timestamp,
      callId: result.callId,
    }
    iters.push({ id: synthCall.id, call: synthCall, result })
  }

  return iters
}

/** true, если в steps есть tool_call без парного результата. Параллельные
 *  тулы (Promise.all в Agent.ts) завершаются по очереди: первый tool_result
 *  встаёт последним шагом, пока остальные вызовы ещё выполняются. Используется
 *  MessageBubble для isRunning тулчейна — «последний шаг = результат» больше
 *  не означает «раунд завершён». Матчинг как в buildIterations: callId,
 *  fallback toolName с потреблением результата (matched-Set). */
export function hasUnfinishedCalls(steps: ToolStep[]): boolean {
  const calls = steps.filter(s => s.type === 'tool_call')
  if (calls.length === 0) return false
  const results = steps.filter(s => s.type === 'tool_result')
  const matched = new Set<string>()
  for (const c of calls) {
    const r = results.find(x =>
      !matched.has(x.id) &&
      ((c.callId && x.callId === c.callId) ||
        (x.toolName === c.toolName && (!x.callId || x.callId === c.callId)))
    )
    if (!r || r.visualAnalysis?.status === 'pending') return true
    matched.add(r.id)
  }
  return false
}

// ── Единая лента хода работы ─────────────────────────────────────────
// В одном сообщении несколько итераций (текст → тулы → текст → тулы). Раньше
// на каждую итерацию рисовался свой ToolChain — в чате появлялась стопка
// «Выполнено за 356мс · 1 действие» / «… 21мс · 1 действие». Теперь сообщение
// отдаёт СЕКЦИИ (итерации) в один ToolChain: одна шапка «Выполнено за 22с ·
// 3 действия» и одна раскрывающаяся лента, где рассуждение и тулы идут
// подряд, как в референсе (Think → тулы → Think).
export interface ToolChainSection {
  thinking?: string
  thinkingMs?: number
  /** Текст, который модель написала перед этими тулами (обычный текст, не
   *  рассуждение). Живёт внутри ленты — сворачивается вместе с ходом работы. */
  text?: string
  steps: ToolStep[]
}

// Схлопываем длинные цепочки однотипных тулов (6 read_file подряд) в
// одну раскрывающуюся группу. Только в финальном состоянии (!isRunning),
// чтобы во время live-прогона не дезориентировать внезапным коллапсом.
// spawn_agent не группируем: у него внутри ленты живёт собственная карточка
// саб-агента — в группе она бы исчезла вместе с телом шага.
const NO_GROUP_TOOLS = new Set(['spawn_agent', 'ask_user', 'update_todo'])

type ChainEntry =
  | { kind: 'text'; key: string; text: string; si: number; stage?: boolean }
  | { kind: 'single'; key: string; iter: Iteration; si: number; stage?: boolean }
  | { kind: 'group'; key: string; group: GroupSummary; iters: Iteration[]; si: number; stage?: boolean }
  /** Рассуждение раунда — на своём месте в ленте, одной раскрываемой строкой
   *  «Размышление · 2.3с». Свёрнутое, оно не шумит (в отличие от старого
   *  ThinkingBlock), но остаётся там, где модель действительно думала, а не
   *  собирается всё в один блок в конце работы. */
  | { kind: 'thinking'; key: string; items: Array<{ text: string; ms?: number }>; ms: number; si?: number; stage?: boolean }
  | { kind: 'steer'; key: string; step: ToolStep; si: number; stage?: boolean }
  | { kind: 'assistant'; key: string; step: ToolStep; si: number; stage?: boolean }

/**
 * §steer — шаги итерации в ХРОНОЛОГИЧЕСКОМ порядке: обычные тулы группируются
 * в Iteration (call+result), а карточки внедрённых реплик остаются отдельными
 * записями. Без этого steer-шаг (у него нет пары call/result) просто выпадал
 * бы из ленты: buildIterations фильтрует только tool_call/tool_result.
 *
 * ВАЖНО: buildIterations зовётся ОДИН раз на всю секцию, а не на куски между
 * steer/hint/janitor. Реплика пользователя, вставленная пока тул выполнялся,
 * попадает между tool_call и tool_result — при нарезке на сегменты вызов
 * сверху оставался «пустышкой» со спиннером, а результат снизу рисовался
 * второй (синтетической) карточкой с выводом. Карточка итерации стоит по
 * якорю исходного вызова (или orphan-результата), реплика — на своём месте.
 */
export function buildSectionItems(
  steps: ToolStep[],
): Array<{ kind: 'iter'; iter: Iteration } | { kind: 'steer'; step: ToolStep } | { kind: 'assistant'; step: ToolStep }> {
  type Item =
    | { kind: 'iter'; iter: Iteration }
    | { kind: 'steer'; step: ToolStep }
    | { kind: 'assistant'; step: ToolStep }

  const stepIds = new Set(steps.map(s => s.id))
  const iterByAnchorId = new Map<string, Iteration>()
  for (const iter of buildIterations(steps)) {
    // Обычная итерация — по id вызова; синтетический call для orphan-результата
    // в steps отсутствует (id = `${result.id}-synth`) — якорим по id результата.
    const anchorId = stepIds.has(iter.call.id) ? iter.call.id : (iter.result?.id ?? iter.call.id)
    iterByAnchorId.set(anchorId, iter)
  }

  const out: Item[] = []
  const emitted = new Set<string>()
  for (const step of steps) {
    if (step.type === 'steer') {
      out.push({ kind: 'steer', step })
    } else if (step.type === 'hint' || step.type === 'janitor') {
      out.push({ kind: 'assistant', step })
    } else {
      const iter = iterByAnchorId.get(step.id)
      if (iter && !emitted.has(iter.id)) {
        emitted.add(iter.id)
        out.push({ kind: 'iter', iter })
      }
    }
  }
  // Подстраховка: ни одна итерация не должна потеряться из-за якоря.
  for (const iter of iterByAnchorId.values()) {
    if (!emitted.has(iter.id)) {
      emitted.add(iter.id)
      out.push({ kind: 'iter', iter })
    }
  }
  return out
}

function buildChain(
  sectionIters: Iteration[][],
  sections: Array<{ thinking?: string; thinkingMs?: number; text?: string; steps?: ToolStep[] }>,
): ChainEntry[] {
  const flat: ChainEntry[] = []

  sectionIters.forEach((iters, si) => {
    const sec = sections[si] ?? {}
    // Рассуждение раунда стоит НА СВОЁМ месте — перед его текстом и тулами.
    // Одна свёрнутая строка «Размышление · 2.3с»: не шумит, но и не пропадает
    // и не съезжает в общий блок в конце работы.
    //
    // Пустые рассуждения не показываем: провайдер шлёт thinking-блок и на
    // раунды, где модель не думала — в базе это один пробел/перевод строки
    // с thinkingMs 20–60мс. Такие «фантомные» строки после каждого действия
    // только засоряли ленту.
    const thinkingText = sec.thinking?.trim()
    if (thinkingText) {
      flat.push({
        kind: 'thinking',
        key: `th-${si}`,
        items: [{ text: thinkingText, ms: sec.thinkingMs }],
        ms: sec.thinkingMs ?? 0,
        si,
      })
    }
    if (sec.text) flat.push({ kind: 'text', key: `tx-${si}`, text: sec.text, si })
    // §steer: идём по raw-steps секции, чтобы карточка реплики встала на своё
    // место в ленте. Для секций без steer результат идентичен iters.
    const items = sec.steps ? buildSectionItems(sec.steps) : iters.map(iter => ({ kind: 'iter' as const, iter }))
    for (const item of items) {
      if (item.kind === 'steer') flat.push({ kind: 'steer', key: `steer-${item.step.id}`, step: item.step, si })
      else if (item.kind === 'assistant') flat.push({ kind: 'assistant', key: `asst-${item.step.id}`, step: item.step, si })
      else {
        // execute_code остаётся СВОЕЙ строкой — «Выполняю скрипт → Выполнил
        // скрипт · 3 вызова: read_file ×2, search_code». Внутренние вызовы в
        // ленту не разворачиваются: раньше, пока трейс был не завершён, строка
        // скрипта висела как есть, а сразу после результата пропадала и на её
        // месте высыпались строки вложенных тулов. Состав скрипта виден в
        // раскрытой карточке (CodeModeDetails → TraceCard).
        flat.push({ kind: 'single', key: item.iter.id, iter: item.iter, si })
      }
    }
  })

  // Группировка работает и в живом прогоне: повторяющиеся действия (серии
  // чтений/поисков, пачки правок) схлопываются в те же блоки, что и в истории,
  // а не идут подряд отдельными строками. Раньше при liveMode лента шла
  // «плоско» и 5 подряд «Прочитал ChatPage.tsx» так и оставались пятью
  // строками до самого конца прогона.
  //
  // Незавершённое действие (ещё нет результата) в группу не попадает —
  // это единственная строка, по которой видно, что агент делает прямо сейчас.
  const out: ChainEntry[] = []
  // Вид каждого действия считается один раз на всю ленту.
  const kinds = flat.map(e => (e.kind === 'single'
    ? describeActivity(e.iter.call.toolName, e.iter.call.toolArgs).kind
    : null))
  let i = 0
  while (i < flat.length) {
    const entry = flat[i]
    if (entry.kind !== 'single' || !kinds[i]) { out.push(entry); i++; continue }
    const kind = kinds[i] as ReturnType<typeof describeActivity>['kind']
    const runningNow = !entry.iter.result
    const name = entry.iter.call.toolName
    const explore = isExplorationKind(kind)
    // Правки и создание группируются ПО СМЫСЛУ: «Изменил 3 файла +108 −7».
    // Раньше требовалось точное совпадение имени тула, и edit_file рядом с
    // write_file уже не собирались в одну строку.
    const kindGroup = kind === 'edit' || kind === 'create'
    const noGroup = !name || NO_GROUP_TOOLS.has(name) || runningNow
    let j = i + 1
    if (!noGroup) {
      // Текст модели и карточки реплик разрывают серию: их внутри группы
      // не спрятать. Рассуждения серию больше не рвут — они вынесены.
      while (j < flat.length && flat[j].kind === 'single') {
        const nextKind = kinds[j]
        if (!nextKind) break
        const nextIter = (flat[j] as { kind: 'single'; iter: Iteration }).iter
        if (!nextIter.result) break
        if (explore) {
          if (!isExplorationKind(nextKind)) break
        } else if (kindGroup) {
          if (nextKind !== kind) break
        } else {
          if (nextIter.call.toolName !== name) break
        }
        j++
      }
    }
    const runLength = j - i
    // Серия из двух действий — уже серия: «Изучил 2 файла», «Изменил 2 файла».
    // Раньше порог был 3 (и 4 для прочих), поэтому две подряд «Прочитал …»
    // так и оставались двумя строками. Для команд порог 3: у них своя строка
    // с текстом команды, и склеивать две разные команды в одну — потеря.
    const minGroup = explore || kindGroup ? 2 : 3
    if (!noGroup && runLength >= minGroup) {
      const slice = flat.slice(i, j) as Array<{ kind: 'single'; iter: Iteration; si: number }>
      out.push({
        kind: 'group',
        key: `group-${entry.iter.id}`,
        group: summarizeGroup(slice.map(s => ({
          toolName: s.iter.call.toolName,
          failed: s.iter.result?.success === false,
        }))),
        iters: slice.map(s => s.iter),
        si: entry.si,
      })
    } else {
      for (let k = i; k < j; k++) out.push(flat[k])
    }
    i = j
  }

  // Ритм: новый смысловой этап (другой вид действия / группа / текст) получает
  // чуть больше воздуха, чем соседние строки одного этапа. Без этого лента
  // выглядит однородной массой, где всё одинаково важно.
  let prevSig = ''
  for (const e of out) {
    const sig = e.kind === 'single'
      ? describeActivity(e.iter.call.toolName, e.iter.call.toolArgs).kind
      : e.kind
    // Этапный отступ получают все строки, включая рассуждения: иначе
    // «Размышление» прилипало к предыдущему тулу вплотную, а следующий
    // тул отъезжал на 8px — и спейсинг выглядел рваным.
    if (prevSig && sig !== prevSig) e.stage = true
    prevSig = sig
  }

  return out
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}мс`
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}с`
  return `${Math.floor(ms / 60000)}м ${Math.round((ms % 60000) / 1000)}с`
}

// Время для итоговой фразы «Выполнено за 22с»: длинные прогоны — целые
// секунды (десятая доля там не несёт смысла и удлиняет строку).
function formatDoneDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}мс`
  if (ms < 10000) return `${(ms / 1000).toFixed(1)}с`
  if (ms < 60000) return `${Math.round(ms / 1000)}с`
  return `${Math.floor(ms / 60000)}м ${Math.round((ms % 60000) / 1000)}с`
}

function truncate(s: string, n = 80) {
  return s.length > n ? s.slice(0, n) + '…' : s
}

/**
 * §steer — карточка реплики пользователя, внедрённой в контекст РАБОТАЮЩЕГО
 * агента (удержание кнопки отправки или Enter). Два состояния:
 *   • applied=false — «ждёт границы раунда»: агент ещё не дошёл до точки
 *     вставки (идёт долгий тул/стрим). Пульсируем + крестик «передумал»:
 *     пока реплика не вставлена в messages, её можно снять целиком.
 *   • applied=true — «внедрено в контекст», реплика стала частью messages;
 *     откат здесь невозможен (только откатом сообщения), крестика нет.
 * Карточка не является тулом и не попадает в счётчик «N действий».
 * Кнопка «копировать» доступна в обоих состояниях — в буфер уходит чистый
 * текст реплики ([[attach:id]]-токены вычищаются), как если бы пользователь
 * набрал его без чипов.
 */
const SteerCard = memo(function SteerCard({ step, chatId }: { step: ToolStep; chatId?: string }) {
  const applied = step.steerApplied !== false
  const steerId = step.steerId
  const canCancel = !applied && !!chatId && !!steerId
  const [copied, setCopied] = useState(false)
  const handleCancel = useCallback(() => {
    if (!chatId || !steerId) return
    // Сначала убираем карточку локально (мгновенный отклик), затем говорим
    // main снять реплику из очереди Agent'а — иначе она всё равно внедрится.
    removePendingSteer(chatId, steerId)
    void window.syntee.chat.steerCancel(chatId, steerId)
  }, [chatId, steerId])
  const handleCopy = useCallback(() => {
    const text = stripAttachTokens(step.content).trim() || step.content.trim()
    if (!text) return
    void copyToClipboard(text).then(ok => {
      if (!ok) return
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    })
  }, [step.content])
  // Мета вложений — чипы/миниатюры на местах [[attach:id]]-токенов, как в
  // user-сообщении. renderInlineAttachments читает только id/kind/name/path,
  // поэтому SteerAttachmentMeta структурно достаточен.
  const steeredAtts = (step.attachments?.length ? step.attachments : undefined) as Attachment[] | undefined
  return (
    <motion.div
      className={`tc2-steer${applied ? ' tc2-steer--applied' : ' tc2-steer--pending'}`}
      initial={{ opacity: 0, y: -3 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ type: 'spring', stiffness: 460, damping: 32 }}
    >
      <div className="tc2-steer-body">
        <div className="tc2-steer-head">
          <span className={`tc2-steer-icon${applied ? '' : ' tc2-steer-icon--pending'}`} aria-hidden="true">
            <AppIcon name="zap" size="xs" />
          </span>
          <span className="tc2-steer-label">Вы — во время работы</span>
          <span className={`tc2-steer-state${applied ? ' tc2-steer-state--applied' : ''}`}>
            {applied ? 'внедрено в контекст' : 'ждёт границы раунда'}
          </span>
          <button
            className={`tc2-steer-copy${canCancel ? '' : ' tc2-steer-copy--end'}`}
            onClick={handleCopy}
            title="Скопировать текст реплики"
            aria-label="Скопировать текст реплики"
          >
            <AppIcon name={copied ? 'check' : 'copy'} size="xs" />
          </button>
          {canCancel && (
            <button
              className="tc2-steer-cancel"
              onClick={handleCancel}
              title="Отменить: реплика не попадёт в контекст агента"
              aria-label="Отменить внедрение реплики"
            >
              <AppIcon name="x" size="xs" />
            </button>
          )}
        </div>
        <div className="tc2-steer-text">
          {steeredAtts
            ? renderInlineAttachments(step.content, steeredAtts)
            // Меты нет, а токены есть (старые данные / гонка restore) —
            // показываем чистый текст, без служебных [[attach:id]].
            : step.content.includes('[[attach:') ? stripAttachTokens(step.content) : step.content}
        </div>
      </div>
    </motion.div>
  )
}, (prev, next) => prev.step === next.step && prev.chatId === next.chatId)

const ASSISTANT_SOURCE_META: Record<string, { label: string; color: string; icon: string }> = {
  memory: { label: 'Watcher · память', color: '#818cf8', icon: 'sparkles' },
  skill: { label: 'Watcher · скилл', color: '#818cf8', icon: 'sparkles' },
  capability: { label: 'Watcher · возможность', color: '#818cf8', icon: 'sparkles' },
  constitution: { label: 'Конституция · ограничения', color: '#f472b6', icon: 'shield' },
  briefing: { label: 'Briefing · состояние проекта', color: '#38bdf8', icon: 'brain' },
  navigator: { label: 'Navigator · курс на цель', color: '#a78bfa', icon: 'compass' },
  archivist: { label: 'Archivist · память', color: '#34d399', icon: 'archive' },
}

const AssistantCard = memo(function AssistantCard({ step, isRunning }: {
  step: ToolStep
  isRunning: boolean
}) {
  const [open, setOpen] = useState(false)
  const [working, setWorking] = useState(false)
  const isHint = step.type === 'hint'
  const meta = ASSISTANT_SOURCE_META[step.hintSource ?? 'memory'] ?? ASSISTANT_SOURCE_META.memory
  const color = isHint ? meta.color : '#4ade80'
  const icon = isHint ? meta.icon : 'filter'

  useEffect(() => {
    if (!isRunning) return
    setWorking(true)
    const t = setTimeout(() => setWorking(false), 700)
    return () => clearTimeout(t)
  }, [isRunning, step.id])

  const title = isHint ? meta.label : 'Janitor · оптимизация контекста'
  const preview = isHint
    ? step.content.slice(0, 80)
    : `${step.janitorActions?.length ?? 1} действ.${step.janitorTokensSaved ? ` · −${step.janitorTokensSaved} tok` : ''}`

  return (
    <div className="tc2-iter" data-tc-step={step.id}>
      <div
        className={`tc2-rail${working ? ' tc2-rail--run' : ''}`}
        style={{ '--row-color': color } as React.CSSProperties}
      >
        <AppIcon name={icon as 'zap'} size="xs" />
      </div>
      <div className="tc2-iter-body">
        <button className={`tc2-iter-header ${open ? 'tc2-iter-header--open' : ''}`} onClick={() => setOpen(v => !v)}>
          <span className="tc2-iter-verb" style={{ color }}>{title}</span>
          <span className="tc2-iter-preview">{working ? 'анализирую…' : preview}</span>
          {!isHint && step.janitorTokensSaved ? <span className="tc2-assistant-badge">−{step.janitorTokensSaved} tok</span> : null}
          <AppIcon name={open ? 'chevronUp' : 'chevronDown'} size="xs" />
        </button>
        {open && (
          <div className="tc2-assistant-body">
            {isHint ? (
              <p className="tc2-assistant-text">{step.content}</p>
            ) : (
              <ul className="tc2-assistant-actions">
                {(step.janitorActions ?? [{ kind: step.janitorKind ?? '', description: step.content, tokensSaved: step.janitorTokensSaved ?? 0 }]).map((a, i) => (
                  <li key={i}>
                    <span className="tc2-assistant-action-desc">{a.description}</span>
                    {a.tokensSaved ? <span className="tc2-assistant-badge">−{a.tokensSaved}</span> : null}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    </div>
  )
})

function codeTraceArgs(value: unknown): string {
  let parsed = value
  if (typeof parsed === 'string') {
    const rawText = parsed
    try { parsed = JSON.parse(rawText) } catch { return rawText.slice(0, 400) }
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return Object.entries(parsed as Record<string, unknown>)
      .map(([key, val]) => {
        let text: string
        try { text = typeof val === 'string' ? val : JSON.stringify(val) ?? String(val) }
        catch { text = String(val) }
        return `${key}: ${text}`
      })
      .join(' · ')
      .slice(0, 500)
  }
  try { return JSON.stringify(parsed) ?? String(parsed) } catch { return String(parsed) }
}

function codeTraceSummary(trace: NonNullable<ToolStep['codeMode']>['trace']): string {
  if (!trace?.length) return 'Внутренние вызовы не записаны'
  const counts = new Map<string, number>()
  for (const entry of trace) counts.set(entry.name, (counts.get(entry.name) ?? 0) + 1)
  const tools = [...counts].map(([name, count]) => count > 1 ? `${name} ×${count}` : name)
  const failed = trace.filter(entry => entry.status === 'failure').length
  return `${trace.length} вызов${trace.length === 1 ? '' : trace.length < 5 ? 'а' : 'ов'}: ${tools.join(', ')}${failed ? ` · ошибок: ${failed}` : ''}`
}

// ── Внутренние вызовы execute_code ───────────────────────────────────────
// Раньше это был отдельный «журнал»: фиолетовая полоса слева, сырой mono-текст,
// собственные карточки — карточка скрипта выглядела чужеродно рядом с обычными
// тулами. Теперь внутренние вызовы — те же строки, что у тулов (иконка, название,
// превью аргумента/файла, ✓/✗), а их вывод рендерится тем же ToolResultRenderer.

interface TraceEntry {
  id?: string
  name: string
  args: unknown
  result: string
  /** 'running' — вызов ещё выполняется (живой трейс execute_code). */
  status: 'success' | 'failure' | 'running'
  /** unified diff правки — в ленте он и есть вывод edit_file/write_file. */
  diff?: string
}

/** Аргументы вложенного вызова как объект (в трейсе они приходят JSON-строкой). */
function traceArgsObject(args: unknown): Record<string, unknown> {
  return asArgsObject(args)
}

/** Путь файла из аргументов вложенного вызова — чтобы рисовать плашку файла. */
function traceFilePath(args: unknown): string {
  const a = traceArgsObject(args)
  const single = a.path ?? a.file_path ?? a.filePath
  if (typeof single === 'string' && single) return single
  const list = Array.isArray(a.paths) ? a.paths : []
  return (list.find(x => typeof x === 'string') as string | undefined) ?? ''
}

// Строка вложенного вызова — span'ы, чтобы её можно было положить внутрь
// кнопки-заголовка карточки (в button блочные div'ы невалидны).
const TraceRow = memo(function TraceRow({ entry }: { entry: TraceEntry }) {
  const argsObj = traceArgsObject(entry.args)
  const descriptor = describeActivity(entry.name, argsObj)
  const path = traceFilePath(entry.args)
  const argsText = codeTraceArgs(entry.args) || 'без аргументов'
  // Счётчики правки — как в шапке обычной карточки edit_file. Если в трейсе
  // diff нет (старые записи), он собирается из аргументов вызова.
  const diff = entry.diff ?? synthesizeDiffFromArgs(entry.name, argsObj)
  const stat = diff ? countDiffLines(diff) : null
  // У этих тулов path — всегда каталог; для search_code решает сам путь
  // (папка без расширения / файл с расширением).
  const pathIsDir = entry.name === 'list_directory' || entry.name === 'find_files'
  const status = entry.status === 'success' ? '✓' : entry.status === 'running' ? '●' : '✗'
  const verb = entry.status === 'running' ? descriptor.present : descriptor.verb
  return (
    <span className={`tc2-trace-row${entry.status === 'failure' ? ' tc2-trace-row--fail' : ''}${entry.status === 'running' ? ' tc2-trace-row--run' : ''}`}>
      <span className="tc2-trace-icon" style={{ color: descriptor.color }}>
        <AppIcon name={descriptor.icon as 'zap'} size="xs" />
      </span>
      <span key={verb} className="tc2-trace-label">{verb}</span>
      <span className="tc2-trace-preview" title={argsText}>
        {path
          ? <FileChip path={path} showDir={false} isDir={pathIsDir || undefined} added={stat ? stat.adds : undefined} deleted={stat ? stat.dels : undefined} />
          : descriptor.text || argsText}
      </span>
      <span className={`tc2-trace-status${entry.status === 'running' ? ' tc2-trace-status--run' : ''}`}>{status}</span>
    </span>
  )
}, (prev, next) => prev.entry === next.entry)

/** Вложенный вызов в раскрытом виде — обычная тул-карточка: заголовок
 *  раскрывает вывод, как у тулов ленты (закрыто по умолчанию). */
const TraceCard = memo(function TraceCard({ entry, mode }: {
  entry: TraceEntry
  mode: ToolOutputMode
}) {
  const [open, setOpen] = useState(false)
  // Настоящий diff из трейса, а для старых записей — собранный из аргументов.
  const diff = entry.diff ?? synthesizeDiffFromArgs(entry.name, traceArgsObject(entry.args))
  const hasBody = Boolean(diff || entry.result?.trim())
  return (
    <div className={`tc2-trace-card${entry.status === 'failure' ? ' tc2-trace-card--fail' : ''}${open ? ' tc2-trace-card--open' : ''}`}>
      <button
        type="button"
        className="tc2-trace-card-head"
        onClick={() => { if (hasBody) setOpen(value => !value) }}
        aria-expanded={open}
      >
        <TraceRow entry={entry} />
        {hasBody && <AppIcon name={open ? 'chevronUp' : 'chevronDown'} size="xs" />}
      </button>
      <AnimatePresence initial={false}>
        {open && hasBody && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{
              height: { duration: 0.24, ease: [0.22, 1, 0.36, 1] },
              opacity: { duration: 0.16, ease: 'easeOut' },
            }}
            style={{ overflow: 'hidden' }}
          >
            <div className="tc2-trace-body">
              {diff ? (
                <DiffBlock
                  diff={diff}
                  path={traceFilePath(entry.args)}
                  isFail={entry.status === 'failure'}
                />
              ) : (
                <ToolResultRenderer
                  call={{ toolName: entry.name, toolArgs: traceArgsObject(entry.args) }}
                  result={{ content: entry.result, success: entry.status === 'success' }}
                  mode={mode}
                />
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}, (prev, next) => prev.entry === next.entry && prev.mode === next.mode)

function CodeModeSummary({ trace, onExpand }: {
  trace: NonNullable<ToolStep['codeMode']>['trace']
  onExpand?: () => void
}) {
  if (!trace?.length) return null
  // Пока скрипт выполняется — показываем ПОСЛЕДНИЕ вызовы (видно, что идёт
  // прямо сейчас); в завершённом виде — первые, как раньше.
  const running = trace.some(entry => entry.status === 'running')
  const shown = running ? trace.slice(-3) : trace.slice(0, 3)
  const rest = trace.length - shown.length
  return (
    <div className="tc2-trace-list">
      {shown.map((entry, index) => (
        <TraceRow key={`${entry.name}-${index}`} entry={entry} />
      ))}
      {rest > 0 && (
        <button type="button" className="tc2-trace-more" onClick={onExpand}>
          <span>ещё {rest} вызовов — раскрыть</span>
          <AppIcon name="chevronDown" size="xs" />
        </button>
      )}
    </div>
  )
}

function CodeModeDetails({ details, mode }: {
  details: NonNullable<ToolStep['codeMode']>
  mode: ToolOutputMode
}) {
  const trace = details.trace ?? []
  return (
    <div className="tc2-trace">
      {trace.length > 0 ? (
        <div className="tc2-trace-cards">
          {trace.map((entry, index) => (
            <TraceCard key={`${entry.name}-${index}`} entry={entry} mode={mode} />
          ))}
        </div>
      ) : (
        <div className="tc2-trace-empty">Внутренние вызовы не записаны</div>
      )}

      {/* Сам скрипт — та же «поверхность» кода, что у read_file/diff. */}
      <CodeSurface
        code={details.code}
        lang="typescript"
        title="Скрипт TypeScript"
        initialLines={mode === 'detailed' ? 500 : 60}
      />
    </div>
  )
}

// ANSI-стрипинг для renderer (нельзя импортировать из _shared.ts — там Node-зависимости).
// Та же логика что stripAnsi в core/tools/_shared.ts.
function stripAnsiRenderer(text: string): string {
  if (!text) return text
  return text
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b[^[\]]/g, '')
    .replace(/[\b]/g, '')
}

// ── Live-вывод команды пока она выполняется ──────────────────────────
// Подписывается на pty:data для sessionId, стримит plain-text (ANSI стрипнут,
// маркер __SYNTEE_DONE вырезан) в <pre> с авто-скроллом. rAF-throttle чтобы
// не ре-рендерить на каждый чанк. Buffer capped 50KB (хвост) — иначе длинный
// вывод (npm install) раздул бы DOM.
const LiveCommandOutput = memo(function LiveCommandOutput({ sessionId, command, chatId, callId }: {
  sessionId?: string
  command: string
  /** §stop-tool — нужны для остановки именно этого вызова из карточки. */
  chatId?: string
  callId?: string
}) {
  const [output, setOutput] = useState('')
  const [stopping, setStopping] = useState(false)
  const bufRef = useRef('')
  const rafRef = useRef<number | null>(null)
  const pendingRef = useRef(false)
  const preRef = useRef<HTMLPreElement>(null)

  // Автоскролл вывода — через общий Smart Scroll (пресет terminal): следует за
  // хвостом, пока пользователь не отлистнул вверх; кнопка возврата тут не
  // нужна. Раньше эффект при каждом обновлении вывода делал синхронный
  // scrollTop = scrollHeight, что форсило layout 50KB-<pre> на каждый — джанк.
  const { notifyLayout } = useSmartScroll({ preset: 'terminal', scrollRef: preRef })

  useEffect(() => {
    if (!sessionId) return
    bufRef.current = ''
    setOutput('')
    const off = window.syntee.on('pty:data', (sid: unknown, data: unknown) => {
      if (sid !== sessionId) return
      const chunk = typeof data === 'string' ? data : ''
      if (!chunk) return
      // ANSI + маркер-огрызки
      const clean = stripAnsiRenderer(chunk)
        .replace(/__SYNTEE_DONE_[a-f0-9]+:\d+\s*$/m, '')
      bufRef.current += clean
      // Cap 50KB — оставляем хвост (самое свежее)
      if (bufRef.current.length > 50000) {
        bufRef.current = bufRef.current.slice(-50000)
      }
      if (!pendingRef.current) {
        pendingRef.current = true
        rafRef.current = requestAnimationFrame(() => {
          pendingRef.current = false
          setOutput(bufRef.current)
        })
      }
    })
    return () => {
      off()
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current)
    }
  }, [sessionId])

  // Вывод обновился — сообщаем движку, что контент изменился (у <pre> нет
  // внутреннего узла, за которым можно было бы наблюдать ResizeObserver).
  useEffect(() => {
    notifyLayout()
  }, [output, notifyLayout])

  // Одна и та же карточка, что и у завершённой команды: команда сверху,
  // потоковый вывод ниже — без отдельного блока «Вывод».
  return (
    <div className="trr-term">
      <div className="trr-term-cmd">
        <span className="trr-term-prompt">$</span>
        <code className="trr-term-cmd-text">{command || '(команда не записана)'}</code>
        {command && <CopyCommandButton value={command} />}
        {callId && chatId && (
          <StopCommandButton
            stopping={stopping}
            onStop={() => {
              if (stopping) return
              setStopping(true)
              // Возврат в исходное состояние — на случай если main не ответил
              // (воркер уже умер): кнопка не должна залипнуть навсегда.
              window.setTimeout(() => setStopping(false), 8000)
              void window.syntee.chat.cancelTool(chatId, callId)
            }}
          />
        )}
      </div>
      <pre ref={preRef} className="trr-term-out">{output || 'ожидание вывода…'}</pre>
    </div>
  )
}, (prev, next) => prev.sessionId === next.sessionId && prev.command === next.command &&
  prev.chatId === next.chatId && prev.callId === next.callId)

/**
 * §stop-tool — компактная кнопка остановки команды.
 *
 * Живёт рядом с «Копировать» только пока команда выполняется: после
 * результата карточка рендерится другим компонентом, и кнопки там нет.
 * Квадратик, а не текст: шапка карточки узкая, подпись «Остановить» ломала
 * строку команды. Смысл раскрывает title.
 */
const StopCommandButton = memo(function StopCommandButton({ stopping, onStop }: {
  stopping: boolean
  onStop: () => void
}) {
  return (
    <button
      type="button"
      className={`trr-stop-btn${stopping ? ' trr-stop-btn--pending' : ''}`}
      title={stopping ? 'Останавливаю команду…' : 'Остановить команду'}
      aria-label="Остановить команду"
      disabled={stopping}
      onClick={onStop}
    >
      <span className="trr-stop-btn-glyph" aria-hidden="true" />
    </button>
  )
}, (prev, next) => prev.stopping === next.stopping)

/** Копирование команды прямо из живой карточки (без импорта рендера результата). */
const CopyCommandButton = memo(function CopyCommandButton({ value }: { value: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <button
      type="button"
      className="trr-copy-btn"
      title="Копировать команду"
      onClick={() => {
        void copyToClipboard(value).then(ok => {
          if (!ok) return
          setCopied(true)
          window.setTimeout(() => setCopied(false), 1500)
        })
      }}
    >
      {copied ? '✓' : 'Копировать'}
    </button>
  )
}, (prev, next) => prev.value === next.value)

// Цветной diff блок. memo + чанкование: большие diff'ы (тысячи строк) раньше
// монтировали div на КАЖДУЮ строку при раскрытии итерации → фриз. Теперь
// первые DIFF_CHUNK строк + кнопка «Показать ещё».
const DIFF_CHUNK = 500
const DiffBlock = memo(function DiffBlock({ diff, path, isFail }: {
  diff: string
  path?: string
  isFail?: boolean
}) {
  const [extra, setExtra] = useState(0)
  const visible = DIFF_CHUNK + extra
  const lines = diff.split('\n').filter((_, i, arr) => {
    // Убираем пустую последнюю строку
    return !(i === arr.length - 1 && arr[i] === '')
  })
  const shown = lines.slice(0, visible)
  // Счётчики как в шапке карточки правки: +добавлено / −удалено.
  // countDiffLines — ЕДИНЫЙ парсер (shared/fileChanges.ts): тот же, что у
  // бейджа над инпутом, «Сессии» и чипов сообщения — одна логика, не копия.
  const { adds: added, dels: removed } = countDiffLines(diff)
  return (
    <div className={`tc2-diff${isFail ? ' tc2-diff--fail' : ''}`}>
      <div className="tc2-diff-head">
        {/* Синтетический diff без пути (write_file целиком) — без лишней плашки файла. */}
        {path ? <FileChip path={path} added={added} deleted={removed} /> : <span className="tc2-diff-title">изменения</span>}
      </div>
      <div className="tc2-diff-pre">
        {shown.map((line, i) => {
          let cls = 'tc2-diff-line'
          if (line.startsWith('+++') || line.startsWith('---')) cls += ' tc2-diff-meta'
          else if (line.startsWith('+')) cls += ' tc2-diff-add'
          else if (line.startsWith('-')) cls += ' tc2-diff-del'
          else if (line.startsWith('@@')) cls += ' tc2-diff-hunk'
          else cls += ' tc2-diff-ctx'
          return <div key={i} className={cls}>{line || '\u00a0'}</div>
        })}
        {lines.length > visible && (
          <button className="tc2-show-more" onClick={() => setExtra(e => e + DIFF_CHUNK)}>
            Показать ещё {Math.min(DIFF_CHUNK, lines.length - visible)} из {lines.length} строк
          </button>
        )}
      </div>
    </div>
  )
}, (prev, next) => prev.diff === next.diff && prev.path === next.path && prev.isFail === next.isFail)

/** Системная настройка «меньше движения» — читаем один раз на анимацию. */
function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/**
 * Печатная машинка для короткого текста: при смене значения текст набирается
 * посимвольно. rAF-цикл сам завершается по времени и отменяется на unmount —
 * ни таймеров, ни накопления узлов. На первом рендере (mount) текст уже полный:
 * анимацию появления делает сама строка (tc2-row-in).
 */
function useTypewriter(text: string, enabled: boolean): string {
  // В состоянии лежит и «для какого текста» набрана строка: пока новый текст
  // ещё не начал печататься, показываем пустоту, а не прошлый глагол.
  const [state, setState] = useState<{ forText: string; value: string }>({ forText: text, value: text })
  const mountedRef = useRef(false)
  useEffect(() => {
    if (!mountedRef.current) {
      mountedRef.current = true
      setState({ forText: text, value: text })
      return
    }
    const chars = Array.from(text)
    if (!enabled || prefersReducedMotion() || chars.length < 2) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setState({ forText: text, value: text })
      return
    }
    const dur = Math.min(460, 160 + chars.length * 24)
    const started = performance.now()
    let raf = 0
    setState({ forText: text, value: '' })
    const tick = (now: number) => {
      const p = Math.min(1, (now - started) / dur)
      setState({ forText: text, value: chars.slice(0, Math.ceil(p * chars.length)).join('') })
      if (p < 1) raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => { if (raf) cancelAnimationFrame(raf) }
  }, [text, enabled])
  if (!enabled) return text
  return state.forText === text ? state.value : ''
}

/**
 * Глагол строки: при смене «Выполняю» → «Выполнил» новый текст набирается
 * посимвольно, а старое значение гаснет поверх него (кроссфейд), поэтому
 * строка не прыгает ни по ширине, ни по высоте. Таймеров нет: старый узел
 * снимается по onAnimationEnd.
 */
const VerbSwap = memo(function VerbSwap({ text, className, animate }: {
  text: string
  className?: string
  /** Живой прогон: анимация допустима. В истории текст статичен. */
  animate?: boolean
}) {
  const [prev, setPrev] = useState<string | null>(null)
  const [shown, setShown] = useState(text)
  if (text !== shown) {
    setPrev(shown)
    setShown(text)
  }
  if (!animate && prev !== null) setPrev(null)
  const typed = useTypewriter(text, !!animate)
  return (
    <span className={className ? `tc2-verb-swap ${className}` : 'tc2-verb-swap'}>
      {prev !== null && animate && (
        <span className="tc2-verb-old" aria-hidden="true" onAnimationEnd={() => setPrev(null)}>
          {prev}
        </span>
      )}
      <span key={text} className="tc2-verb-cur">{typed}</span>
    </span>
  )
})

// Один блок итерации
const IterationBlock = memo(function IterationBlock({
  iter, isRunning, mode, liveSessionId, chatId, workdir, stage, animate,
}: {
  iter: Iteration
  isRunning: boolean
  mode: ToolOutputMode
  /** Начало нового смыслового этапа — чуть больше воздуха сверху. */
  stage?: boolean
  /** Живой прогон: глагол перепечатывается при смене, в истории — статичен. */
  animate?: boolean
  liveSessionId?: string
  /** §stop-tool — chatId для остановки выполняющегося run_command. */
  chatId?: string
  /** Рабочая директория чата — резолв относительных путей медиа в карточках. */
  workdir?: string
  // Тулы закрыты по умолчанию; раскрытие — только по клику.
}) {
  const remeasure = useChatRemeasure()
  // Описание действия по-человечески: «Изменил auth.ts» вместо «Редактировать»
  // и сырых аргументов. meta — совместимый псевдоним (icon/color/label).
  const descriptor: ActivityDescriptor = useMemo(
    () => describeActivity(iter.call.toolName, iter.call.toolArgs),
    [iter.call.toolName, iter.call.toolArgs],
  )
  const meta = descriptor
  const failed = iter.result?.success === false
  // run_command: код завершения в шапке — сразу видно, почему карточка помечена
  // ошибкой, без раскрытия вывода ([exit: N] пишет сам run_command).
  const exitCodeBadge = failed && iter.call.toolName === 'run_command'
    ? (iter.result?.content ?? '').match(/\[exit: (-?\d+)\]/)?.[1]
    : undefined
  // pending — модель ещё генерирует аргументы этого вызова (см. Agent.ts
  // tool_call_pending). Отличаем от "running" (тул реально исполняется в
  // Node), чтобы показать корректный текст, но визуально это тот же
  // "идёт работа, не зависло" индикатор.
  const pending = !!iter.call.pending
  // Раньше проверяли isLast — но при параллельных тулах (Promise.all в Agent.ts)
  // одновременно создаётся несколько итераций без результата, и спиннер/бейдж
  // показывался только у последней. Теперь "выполняется" — у любого тула без
  // результата, пока идёт живой стрим, независимо от позиции.
  const running = isRunning && !iter.result && !pending

  // Native analyze_image lifecycle: результат тула (handoff пикселей) уже есть,
  // но визуальный ответ основной модели ещё идёт / пришёл / не удался.
  const vaStatus = iter.result?.visualAnalysis?.status
  const vaFindings = iter.result?.visualAnalysis?.findings
  const vaPending = vaStatus === 'pending'
  const vaFailed = vaStatus === 'failed'
  // «Модель анализирует» — только при живом стриме; зависит от isRunning, а НЕ
  // от isLast (параллельные тулы). Персистентный pending (Стоп/ошибка) = прерван.
  const analyzing = vaPending && isRunning
  const analysisInterrupted = vaPending && !isRunning
  // Незавершённый/неудачный визуальный анализ — вместо зелёной галочки.
  const vaUnresolved = vaPending || vaFailed

  // ── Раскрытие тела: закрыто по умолчанию ─────────────────────────────
  // Карточки остаются компактными; содержимое открывается только по клику.
  const [open, setOpen] = useState(false)
  const userToggledRef = useRef(false)
  const toggleOpen = useCallback(() => {
    userToggledRef.current = true
    setOpen(value => !value)
  }, [])

  // run_command: пока команда выполняется, её текст должен быть виден целиком,
  // а вывод — доезжать в той же карточке. Раскрываем сами; закрываем обратно,
  // только если пользователь карточку не трогал.
  const autoOpenedRef = useRef(false)
  useEffect(() => {
    if (iter.call.toolName !== 'run_command') return
    if (running && !userToggledRef.current) {
      autoOpenedRef.current = true
      setOpen(true)
    } else if (!running && autoOpenedRef.current && !userToggledRef.current) {
      autoOpenedRef.current = false
      setOpen(false)
    }
  }, [running, iter.call.toolName])

  // НЕТ авто-раскрытия при сбое: в больших чатах failed-итерации при скролле
  // монтировали полные тела (подсветка/diff) → фризы. Ошибка видна по бейджу
  // «ошибка» в заголовке — раскрытие по клику. (Во время live-прогона тело
  // и так уже раскрыто эффектом выше, так что ошибку видно сразу.)

  const statusColor = (failed || vaFailed) ? '#f87171' : meta.color

  // Высота анимируется до auto: фиксированный maxHeight обрезал длинные
  // результаты, а переключение режима heavy во время стрима могло оставить
  // тело с промежуточной высотой. Внутренний contain изолирует тяжёлый paint.

  // Preview в свёрнутом заголовке: для run_command берём именно args.command
  // (первое значение args может быть другим ключом), title показывает полный
  // текст — раньше команду было не видно нигде: preview обрезан 80 символами,
  // а в раскрытом теле аргументы показывались только в detailed-режиме.
  // Счётчики правки прямо в свёрнутой карточке: видно, что изменилось и
  // насколько, без раскрытия diff.
  const diffStats = useMemo(() => {
    const d = iter.result?.diff
    if (!d) return null
    // Единый парсер (shared/fileChanges.ts) — как у бейджа, «Сессии» и чипов.
    const { adds, dels } = countDiffLines(d)
    return { added: adds, removed: dels }
  }, [iter.result?.diff])

  // Файловые тулы показывают не сырой путь, а плашку файла ([JS] auth.ts);
  // для остальных действий — человекочитаемая цель (команда, запрос, URL).
  // descriptor уже нормализовал аргументы: [object Object] в строку не попадает.
  const isFileTool = !!descriptor.file
  const extraFiles = descriptor.more ?? 0

  // Живой трейс execute_code лежит на шаге ВЫЗОВА (результата ещё нет),
  // финальный — на шаге результата. Берём то, что есть, иначе во время
  // выполнения скрипта карточка не показывала вложенные тулы вообще.
  const codeMode = iter.result?.codeMode ?? iter.call.codeMode

  const targetText = iter.call.toolName === 'execute_code'
    ? (codeMode
      ? codeTraceSummary(codeMode.trace)
      : running ? 'выполняется…' : '')
    : descriptor.text ?? ''

  // Короткая подпись результата и первая строка ошибки — прямо в строке:
  // видно, что получилось («24 совпадения») и почему упало, без раскрытия.
  const hint = useMemo(
    () => resultHint(iter.call.toolName, iter.result?.content, iter.result?.success),
    [iter.call.toolName, iter.result?.content, iter.result?.success],
  )
  const errLine = failed ? firstErrorLine(iter.result?.content) : ''

  // Глагол по состоянию: пока инструмент работает — «Выполняю команду»,
  // после результата — «Выполнил команду». Это и есть ответ на вопрос
  // «а он сейчас точно что-то делает?» без спиннера и лишних бейджей.
  const verbText = (running || pending || analyzing) ? descriptor.present : descriptor.verb

  // Длительность строки: считается один раз, показывается только от 2 с.
  const durMs = iter.result && iter.call.timestamp && iter.result.timestamp
    ? iter.result.timestamp - iter.call.timestamp
    : null

  return (
    <div
      className={`tc2-iter${failed ? ' tc2-iter--fail' : ''}${(running || pending || analyzing) ? ' tc2-iter--run' : ''}${stage ? ' tc2-iter--stage' : ''}`}
      data-tc-step={iter.id}
    >
      {/* Одна иконка действия слева. Никаких кружков, галочек и «гирлянды»:
          состояние читается по цвету иконки и по строке статуса. */}
      <div
        className={`tc2-rail${(running || pending || analyzing) ? ' tc2-rail--run' : ''}${failed || vaFailed ? ' tc2-rail--fail' : ''}`}
        style={{ '--row-color': statusColor } as React.CSSProperties}
        aria-hidden="true"
      >
        <AppIcon name={vaUnresolved ? 'eye' : (meta.icon as 'zap')} size="xs" />
      </div>

      <div className="tc2-iter-body">
        <button
          className={`tc2-iter-header ${open ? 'tc2-iter-header--open' : ''} ${failed ? 'tc2-iter-header--fail' : ''} ${(running || pending || analyzing) ? 'tc2-iter-header--running' : ''}`}
          onClick={toggleOpen}
          title={durMs != null ? `${descriptor.label} · ${formatDuration(durMs)}` : descriptor.label}
        >
          <VerbSwap className="tc2-iter-verb" text={verbText} animate={animate} />

          {descriptor.service && <span className="tc2-iter-service">{descriptor.service}</span>}

          {iter.call.toolName === 'spawn_agent' && typeof iter.call.toolArgs?.role === 'string' && (
            <span
              className="tc2-iter-role-badge"
              style={{ color: getSubagentRole(iter.call.toolArgs.role as string).color }}
            >
              {getSubagentRole(iter.call.toolArgs.role as string).nameEn}
            </span>
          )}

          {isFileTool ? (
            <>
              <FileChip
                path={descriptor.file as string}
                added={diffStats?.added}
                deleted={diffStats?.removed}
                showDir={false}
                isDir={descriptor.fileIsDir || undefined}
              />
              {extraFiles > 0 && <span className="tc2-iter-files-more">+{extraFiles}</span>}
            </>
          ) : targetText && (
            <span
              className={`tc2-iter-preview${descriptor.textMono ? ' tc2-iter-preview--mono' : ''}`}
              title={targetText}
            >
              {truncate(targetText)}
            </span>
          )}

          {/* Счётчики живут ВНУТРИ плашки файла (FileChip). Отдельный блок
              нужен только когда плашки нет: у правки без пути в аргументах. */}
          {diffStats && (diffStats.added > 0 || diffStats.removed > 0) && !isFileTool && (
            <span className="tc2-iter-diffstat" title="Строк добавлено / удалено">
              {diffStats.added > 0 && <span className="tc2-diff-stat-add">+{diffStats.added}</span>}
              {diffStats.removed > 0 && <span className="tc2-diff-stat-del">−{diffStats.removed}</span>}
            </span>
          )}

          <span className="tc2-iter-spacer" />

          {/* Итог выполнения одной короткой подписью — без зелёных галочек. */}
          {!running && !pending && hint && (
            <span className="tc2-iter-hint">{hint}</span>
          )}

          {/* Миллисекунды — шум: показываем время только у заметных операций
              (от 2 с). Мелкие длительности остаются в подписи (title). */}
          {durMs != null && durMs >= 2000 && (
            <span className="tc2-iter-duration">{formatDuration(durMs)}</span>
          )}

          {pending && <span className="tc2-iter-state">готовится</span>}
          {failed && (
            <span className="tc2-iter-state tc2-iter-state--fail">
              {exitCodeBadge ? `exit ${exitCodeBadge}` : 'ошибка'}
            </span>
          )}
          {analyzing && <span className="tc2-iter-state tc2-iter-state--run">анализирует</span>}
          {analysisInterrupted && <span className="tc2-iter-state tc2-iter-state--fail">анализ прерван</span>}
          {vaFailed && <span className="tc2-iter-state tc2-iter-state--fail">анализ не удался</span>}
          {vaStatus === 'responded' && <span className="tc2-iter-hint">ответ получен</span>}

          <AppIcon name={open ? 'chevronUp' : 'chevronDown'} size="xs" />
        </button>

        {/* Ошибку видно сразу, без раскрытия: одна строка с причиной. */}
        {failed && !open && errLine && (
          <div className="tc2-err-line" title={errLine}>{errLine}</div>
        )}

        {iter.call.toolName === 'execute_code' && codeMode && !open && mode !== 'compact' && (
          <CodeModeSummary trace={codeMode.trace} onExpand={toggleOpen} />
        )}

        <AnimatePresence initial={false}>
          {open && (
            <motion.div
              className="tc2-iter-details"
              initial={{ height: 0, opacity: 0, y: -3 }}
              animate={{ height: 'auto', opacity: 1, y: 0 }}
              exit={{ height: 0, opacity: 0, y: -2 }}
              transition={{
                height: { duration: 0.26, ease: [0.22, 1, 0.36, 1] },
                opacity: { duration: 0.18, ease: 'easeOut' },
                y: { duration: 0.2, ease: 'easeOut' },
              }}
              style={{ overflow: 'hidden' }}
              onAnimationComplete={() => remeasure?.()}
            >


              {/* Компактный режим: текстовый вывод тулов скрыт, но медиа
                  (сгенерированная картинка, исходник analyze_video/audio/image)
                  всё равно показываем при раскрытии карточки. */}
              {iter.result && mode === 'compact' && (
                iter.result.imageUrl || iter.result.imagePaths?.length
                || iter.call.toolName === 'generate_image' || iter.call.toolName === 'analyze_image'
                || iter.call.toolName === 'analyze_video' || iter.call.toolName === 'analyze_audio'
              ) && (
                <div className="tc2-section tc2-section--media">
                  <ToolResultRenderer call={iter.call} result={iter.result} mode="normal" workdir={workdir} hideText />
                </div>
              )}

              {/* Пока скрипт выполняется, результата ещё нет — вложенные
                  вызовы показываем из живого трейса шага-вызова. */}
              {!iter.result && codeMode && mode !== 'compact' && (
                <CodeModeDetails details={codeMode} mode={mode} />
              )}

              {iter.result && mode !== 'compact' && (() => {
                if (iter.result.codeMode) {
                  return <CodeModeDetails details={iter.result.codeMode} mode={mode} />
                }
                // ask_user — рендер вопросов и ответов пользователя
                if (iter.call.toolName === 'ask_user' && iter.call.toolArgs?.questions) {
                  const questions = iter.call.toolArgs.questions as Array<{
                    id?: string
                    question: string
                    header?: string
                    type?: string
                    options?: Array<{ label: string; value: string }>
                  }>
                  // Парсим ответы из результата (JSON в конце content)
                  let answers: Array<{
                    id: string
                    values?: string[]
                    text?: string
                    value?: boolean
                  }> = []
                  if (iter.result.success && iter.result.content) {
                    const jsonMatch = iter.result.content.match(/JSON:\s*(\[[\s\S]*\])/)
                    if (jsonMatch) {
                      try { answers = JSON.parse(jsonMatch[1]) } catch { /* skip */ }
                    }
                  }
                  const total = questions.length
                  const resolveType = (q: { type?: string; options?: unknown[] }) =>
                    q.type || (q.options && q.options.length > 0 ? 'choice' : 'text')
                  return (
                    <div className="tc2-section">
                      <div className="tc2-section-title" style={{ color: 'var(--accent, #e8e8ec)' }}>
                        {total > 1 ? `${total} вопроса пользователю` : 'Вопрос пользователю'}
                      </div>
                      <div className="tc2-ask-user">
                        {questions.map((q, qi) => {
                          const ans = answers.find(a => a.id === q.id) || answers[qi]
                          const qType = resolveType(q)
                          return (
                            <div key={qi} className="tc2-ask-q">
                              <div className="tc2-ask-q-num">
                                <AppIcon
                                  name={qType === 'yesno' ? 'check' : 'helpCircle'}
                                  size="xs"
                                />
                              </div>
                              <div className="tc2-ask-q-content">
                                {q.header && <div className="tc2-ask-q-label">{q.header}</div>}
                                <div className="tc2-ask-q-text">{q.question}</div>
                                {q.options && q.options.length > 0 && (
                                  <div className="tc2-ask-q-opts">
                                    {q.options.map(o => {
                                      const isSel = ans?.values?.includes(o.value)
                                      return (
                                        <span
                                          key={o.value}
                                          className={`tc2-ask-q-opt${isSel ? ' tc2-ask-q-opt--selected' : ''}`}
                                        >
                                          {isSel && <span className="tc2-ask-q-opt-check">✓</span>}
                                          {o.label}
                                        </span>
                                      )
                                    })}
                                  </div>
                                )}
                                {/* Ответ пользователя — цветовое выделение, collapse если длинный */}
                                {qType === 'yesno' && ans?.value !== undefined && (
                                  <div className={`tc2-ask-q-answer tc2-ask-q-answer--${ans.value ? 'yes' : 'no'}`}>
                                    <AppIcon name={ans.value ? 'check' : 'x'} size="xs" />
                                    {ans.value ? 'Да' : 'Нет'}
                                  </div>
                                )}
                                {ans?.text && (
                                  <div className={`tc2-ask-q-custom${ans.text.length > 200 ? ' tc2-ask-q-custom--collapsible' : ''}`}>
                                    {ans.text}
                                  </div>
                                )}
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  )
                }
                // Медиа-инструменты (generate_image / analyze_*) и любой результат
                // с imageUrl/imagePaths рендерит ToolResultRenderer: внутри
                // раскрытой карточки показывается само медиа (клик → просмотрщик
                // правой панели) и текстовый результат.
                // diff — единая карточка правки: шапка с путём и +N/−M, тело diff
                if (iter.result.diff) {
                  const isFail = iter.result.success === false
                  const path = String(iter.call.toolArgs?.path ?? iter.call.toolArgs?.file_path ?? '')
                  return <DiffBlock diff={iter.result.diff} path={path} isFail={isFail} />
                }
                // умный рендер через ToolResultRenderer
                return (
                  <ToolResultRenderer
                    call={iter.call}
                    result={iter.result}
                    mode={mode}
                    workdir={workdir}
                  />
                )
              })()}

              {/* Native analyze_image: визуальный анализ — отдельно от исходного
                  содержимого-хендоффа (его НЕ перезаписываем). */}
              {iter.result && mode !== 'compact' && analyzing && (
                <div className="tc2-section tc2-section--running">
                  <span className="tc2-spinner" />
                  <span className="tc2-running-text">Модель анализирует изображение…</span>
                </div>
              )}

              {iter.result && mode !== 'compact' && analysisInterrupted && (
                <div className="tc2-section">
                  <div className="tc2-section-title" style={{ color: '#fbbf24' }}>Анализ прерван</div>
                  <div className="tc2-running-text">
                    Визуальный анализ не завершён — прогон остановлен или прерван.
                  </div>
                </div>
              )}

              {iter.result && mode !== 'compact' && vaFailed && (
                <div className="tc2-section">
                  <div className="tc2-section-title" style={{ color: '#f87171' }}>Анализ не удался</div>
                  <div className="tc2-running-text">
                    {vaFindings || 'Визуальный анализ не дал результата. Изображение загружено, но ответ модели не получен.'}
                  </div>
                </div>
              )}

              {iter.result && mode !== 'compact' && vaStatus === 'responded' && vaFindings && (
                <div className="tc2-section">
                  <div className="tc2-section-title" style={{ color: '#60a5fa' }}>Ответ модели после получения изображения</div>
                  <div style={{ whiteSpace: 'pre-wrap', fontSize: 12, lineHeight: 1.5, color: 'var(--text-secondary)' }}>
                    {vaFindings}
                  </div>
                </div>
              )}

              {pending && (
                <div className="tc2-section tc2-section--running">
                  <span className="tc2-spinner" />
                  <span className="tc2-running-text">Готовится вызов…</span>
                </div>
              )}

              {running && (
                <>
                  {/* run_command: команда + потоковый вывод в одной карточке —
                      ровно та же вёрстка, что придёт вместе с результатом. */}
                  {iter.call.toolName === 'run_command' ? (
                    <LiveCommandOutput
                      sessionId={liveSessionId}
                      command={String(iter.call.toolArgs?.command ?? '')}
                      chatId={chatId}
                      callId={iter.call.callId}
                    />
                  ) : (
                    <div className="tc2-section tc2-section--running">
                      <span className="tc2-spinner" />
                      <span className="tc2-running-text">Выполняется…</span>
                    </div>
                  )}
                </>
              )}
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  )
}, (prev, next) => prev.iter === next.iter && 
  prev.isRunning === next.isRunning && prev.mode === next.mode &&
  prev.liveSessionId === next.liveSessionId &&
  prev.chatId === next.chatId && prev.workdir === next.workdir)

// Тик таймера обновляет только цифры, не цепочку и не подпись действия.
const LiveTimer = memo(function LiveTimer({ startTime }: { startTime?: number }) {
  const [mountedAt] = useState(Date.now)
  const [now, setNow] = useState(mountedAt)
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [])

  const liveElapsed = Math.max(0, now - (startTime ?? mountedAt))
  const elapsedStr = liveElapsed >= 60000
    ? `${Math.floor(liveElapsed / 60000)}м ${Math.round((liveElapsed % 60000) / 1000)}с`
    : liveElapsed >= 1000
      ? `${(liveElapsed / 1000).toFixed(0)}с`
      : `${liveElapsed}мс`

  return <span className="tc2-elapsed tc2-elapsed--live">{elapsedStr}</span>
})

// ── Рассуждение раунда строкой ленты ──────────────────────────────────
// Свёрнутая строка «Размышление · 2.3с» стоит там, где модель думала —
// перед своими тулами. Разворачивается в текст. Один блок на раунд, а не
// общая свалка всех рассуждений в конце работы.
const ThinkingSummary = memo(function ThinkingSummary({ items, ms, stage }: {
  items: Array<{ text: string; ms?: number }>
  ms: number
  stage?: boolean
}) {
  const [open, setOpen] = useState(false)
  const remeasure = useChatRemeasure()
  return (
    <div className={`tc2-iter tc2-iter--think${stage ? ' tc2-iter--stage' : ''}`}>
      <div className="tc2-rail" style={{ '--row-color': '#a78bfa' } as React.CSSProperties} aria-hidden="true">
        <AppIcon name="sparkles" size="xs" />
      </div>
      <div className="tc2-iter-body">
        <button
          className={`tc2-iter-header${open ? ' tc2-iter-header--open' : ''}`}
          onClick={() => setOpen(v => !v)}
          title="Рассуждения агента"
        >
          <span className="tc2-iter-verb">{items.length > 1 ? 'Размышления' : 'Размышление'}</span>
          {ms > 0 && <span className="tc2-iter-hint">{formatDoneDuration(ms)}</span>}
          <span className="tc2-iter-spacer" />
          <AppIcon name={open ? 'chevronUp' : 'chevronDown'} size="xs" />
        </button>
        <AnimatePresence initial={false}>
          {open && (
            <motion.div
              className="tc2-think-list"
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: 'auto', opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={{
                height: { duration: 0.26, ease: [0.22, 1, 0.36, 1] },
                opacity: { duration: 0.16, ease: 'easeOut' },
              }}
              style={{ overflow: 'hidden' }}
              onAnimationComplete={() => remeasure?.()}
            >
              {items.map((item, i) => (
                <div key={i} className="tc2-think-item">
                  {item.ms ? <span className="tc2-think-ms">{formatDoneDuration(item.ms)}</span> : null}
                  <div className="tc2-think-text">{item.text}</div>
                </div>
              ))}
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  )
})

// ── Группа связанных действий ───────────────────────────────────────
// Схлопывает серию исследовательских действий («6 файлов · 2 поиска») или
// длинную серию одинаковых вызовов в одну раскрывающуюся строку. Работает
// и в живом прогоне: незавершённый шаг в группу не попадает (см. buildChain).
const GroupBlock = memo(function GroupBlock({
  group, mode, workdir, stage,
}: {
  group: { type: 'group'; summary: GroupSummary; iters: Iteration[] }
  mode: ToolOutputMode
  workdir?: string
  /** Начало нового смыслового этапа — чуть больше воздуха сверху. */
  stage?: boolean
}) {
  const [open, setOpen] = useState(false)
  const remeasure = useChatRemeasure()
  const { summary, iters } = group
  // Считаем именно упавшие вызовы: ошибка одного действия не делает красной
  // всю серию — красным остаётся только он сам (в раскрытом составе).
  const failedCount = Math.max(
    iters.filter(i => i.result?.success === false).length,
    summary.failed ? 1 : 0,
  )
  const hasFailed = failedCount > 0
  const totalDur = iters.reduce((sum, i) => {
    if (i.result && i.call.timestamp && i.result.timestamp)
      return sum + (i.result.timestamp - i.call.timestamp)
    return sum
  }, 0)
  // Итог правок по всей группе: «Изменил 3 файла +108 −7» — одна цифра вместо
  // счётчиков на каждой строке (они остаются в раскрытом списке).
  const diffTotals = useMemo(() => {
    let adds = 0
    let dels = 0
    for (const i of iters) {
      if (!i.result?.diff) continue
      const c = countDiffLines(i.result.diff)
      adds += c.adds
      dels += c.dels
    }
    return adds || dels ? { adds, dels } : null
  }, [iters])

  return (
    <div className={`tc2-iter tc2-iter--group${stage ? ' tc2-iter--stage' : ''}`}>
      <div
        className="tc2-rail"
        style={{ '--row-color': summary.color } as React.CSSProperties}
        aria-hidden="true"
      >
        <AppIcon name={summary.icon as 'zap'} size="xs" />
      </div>
      <div className="tc2-iter-body">
        <button
          className={`tc2-iter-header tc2-group-header ${open ? 'tc2-iter-header--open' : ''} ${hasFailed ? 'tc2-iter-header--fail' : ''}`}
          onClick={() => setOpen(o => !o)}
          title={`${summary.verb} ${summary.text}`}
        >
          <span className="tc2-iter-verb">{summary.verb}</span>
          <span className="tc2-iter-preview">{summary.text}</span>
          {diffTotals && (
            <span className="tc2-iter-diffstat" title="Строк добавлено / удалено">
              {diffTotals.adds > 0 && <span className="tc2-diff-stat-add">+{diffTotals.adds}</span>}
              {diffTotals.dels > 0 && <span className="tc2-diff-stat-del">−{diffTotals.dels}</span>}
            </span>
          )}
          <span className="tc2-iter-spacer" />
          {hasFailed && (
            <span className="tc2-iter-state tc2-iter-state--fail">
              {failedCount} {plural(failedCount, 'ошибка', 'ошибки', 'ошибок')}
            </span>
          )}
          {totalDur >= 2000 && <span className="tc2-iter-duration">{formatDuration(totalDur)}</span>}
          <span className="tc2-group-count">{iters.length}</span>
          <AppIcon name={open ? 'chevronUp' : 'chevronDown'} size="xs" />
        </button>
        <AnimatePresence initial={false}>
          {open && (
            <motion.div
              className="tc2-group-iters"
              initial={{ height: 0, opacity: 0, y: -3 }}
              animate={{ height: 'auto', opacity: 1, y: 0 }}
              exit={{ height: 0, opacity: 0, y: -2 }}
              transition={{
                // Сворачивание/раскрытие состава — умеренно плавное: 0.28с
                // читалось как щелчок.
                height: { duration: 0.38, ease: [0.22, 1, 0.36, 1] },
                opacity: { duration: 0.24, ease: 'easeOut' },
                y: { duration: 0.24, ease: 'easeOut' },
              }}
              style={{ overflow: 'hidden' }}
              onAnimationComplete={() => remeasure?.()}
            >
              {iters.map((iter) => (
                <IterationBlock
                  key={iter.id}
                  iter={iter}
                  isRunning={false}
                  mode={mode}
                  workdir={workdir}
                />
              ))}
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  )
})


// ── Строка ленты как элемент списка с exit-переходом ──────────────────
// Единственный случай, когда строка исчезает из ленты, — серия отдельных
// действий складывается в одну строку-группу. Без exit-перехода строки
// пропадали за один кадр, и на их месте мгновенно появлялась группа:
// выглядело как телепорт. Теперь строки гаснут по высоте, а группа встаёт на
// их место. initial={false} у AnimatePresence: появление НОВЫХ строк
// по-прежнему рисует CSS (tc2-row-in), JS в него не вмешивается.
const ChainRow = memo(function ChainRow({ children }: { children: React.ReactNode }) {
  return (
    <motion.div
      animate={{ height: 'auto', opacity: 1 }}
      exit={{ height: 0, opacity: 0 }}
      transition={{
        // Сворачивание — ease-in-out, а не резкий easeOut: последний
        // «съедает» почти всю высоту за первые 100мс, и складывание
        // читается как рывок.
        height: { duration: 0.32, ease: [0.4, 0, 0.2, 1] },
        opacity: { duration: 0.22, ease: 'easeOut' },
      }}
      style={{ overflow: 'hidden' }}
    >
      {children}
    </motion.div>
  )
})

const ToolChain = memo(function ToolChain({ steps, sections, mode, isRunning, busy, label, elapsed, summary, toolProgress, thinkingText, thinkingMs, liveThinking, chatId, workdir, renderIterExtra }: {
  steps?: ToolStep[]
  /** Полная лента сообщения: итерации с их рассуждениями. Приоритетнее steps. */
  sections?: ToolChainSection[]
  mode: ToolOutputMode
  isRunning: boolean
  /** §steer — chatId сообщения: нужен для крестика отмены pending-реплики. */
  chatId?: string
  /** Рабочая директория чата — чтобы пути в тексте хода работы были
   *  кликабельными, как в обычном сообщении. */
  workdir?: string
  /** Прогон ещё идёт, но тулы сейчас не выполняются (агент пишет ответ).
   *  Пока busy — блок не сворачивается сам: пользователь видит ход работы
   *  до самого конца, а не «мигание» на финальном тексте. */
  busy?: boolean
  label?: string
  elapsed?: number   // ms — время выполнения для финального блока
  summary?: boolean  // если true — компактный финальный блок
  toolProgress?: Record<string, { stage: string; detail?: string; sessionId?: string; filesProcessed?: number; filesTotal?: number; filesFound?: Array<{ path: string; score: number; why: string }>; ts: number }>
  /** Рассуждение итерации (для одиночной цепочки без sections). */
  thinkingText?: string
  thinkingMs?: number
  /** Текущее стримящееся рассуждение — последней строкой ленты (isLive).
   *  text — готовый текст (не из Zustand-стора чата): так рассуждение
   *  стримят карточки, у которых нет live-буфера основного чата
   *  (например, правая панель суб-агентов). */
  liveThinking?: { isLive: boolean; ms?: number; storeChatId?: string; text?: string }
  /** Дополнительный контент под конкретной итерацией (внутри ленты):
   *  карточка саб-агента и т.п. Раньше такие блоки
   *  рендерились снаружи, рядом с плашкой, и разрывали «ход работы».
   *  iter — именно эта итерация (call+result): решение, рисовать ли блок,
   *  принимается по её шагу, иначе карточка дублировалась бы под каждым
   *  шагом секции. isLastSection — последняя ли секция сообщения
   *  (для live-прогресса долгих тулов). */
  renderIterExtra?: (iter: { call: ToolStep; result?: ToolStep }, isLastSection: boolean) => React.ReactNode
}) {
  // sections — единая лента сообщения (одна шапка на все итерации).
  // steps — legacy/одиночная цепочка (карточка агента, сообщение без iterations).
  const allSections = useMemo<ToolChainSection[]>(
    () => sections ?? [{ thinking: thinkingText, thinkingMs, steps: steps ?? [] }],
    [sections, thinkingText, thinkingMs, steps],
  )
  const sectionIters = useMemo(() => allSections.map(s => buildIterations(s.steps)), [allSections])
  const iters = useMemo(() => sectionIters.flat(), [sectionIters])
  const allSteps = useMemo(() => allSections.flatMap(s => s.steps), [allSections])
  // sessionId для live-вывода run_command (из tool_progress). Передаётся ТОЛЬКО
  // в IterationBlock — не в store, чтобы pty:data-стрим не триггерил ре-рендер.
  const runCmdSessionId = toolProgress?.['run_command']?.sessionId
  const runCmdActive = toolProgress?.['run_command']?.stage === 'start'
  const liveMode = isRunning || !!busy
  const autoOpen = isRunning || (liveMode && iters.length > 0)
  const itersRef = useRef<HTMLDivElement>(null)
  const innerRef = useRef<HTMLDivElement>(null)

  // ── Раскрытие ленты: во время работы открыта, после — сводка ────────
  // Пока прогон идёт, ход работы виден целиком. Когда прогон закончился,
  // лента сама сворачивается в одну строку «Работал 48 с · 16 действий» —
  // в чате остаётся чистый ответ, а детали доступны по клику.
  // Ручной выбор пользователя (раскрыл/свернул сам) живёт в user и
  // сбрасывается при смене состояния прогона: новый прогон снова открыт.
  const [collapseState, setCollapseState] = useState<{ auto: boolean; user: boolean | null }>({
    auto: autoOpen,
    user: null,
  })
  if (collapseState.auto !== autoOpen) {
    setCollapseState({ auto: autoOpen, user: null })
  }
  const collapsed = collapseState.user ?? !autoOpen
  const toggleCollapsed = () => {
    setCollapseState(s => ({ ...s, user: !(s.user ?? !autoOpen) }))
  }

  // ── Текст модели в ленте рендерится тем же markdown-пайплайном, что ответ ──
  // Наборы плагинов совпадают с MessageBubble: маршрут по наличию математики
  // (KaTeX дорог — включаем только если реально есть формулы).
  const textHasMath = useMemo(
    () => sections?.some(s => !!s.text && containsMathMarkers(s.text)) ?? false,
    [sections],
  )
  const textRemarkPlugins = useMemo(
    () => (textHasMath ? CHAT_REMARK_MATH : CHAT_REMARK_STREAM),
    [textHasMath],
  )
  const textRehypePlugins = useMemo(
    () => (textHasMath ? [[rehypeKatex, { errorColor: 'var(--danger, #e5484d)' }]] : []),
    [textHasMath],
  )
  const textMdComponents = useMemo(() => createMdComponents({ workdir }), [workdir])

  // ── Автоскролл живого окна — общий Smart Scroll ──────────────────────────
  // Раньше здесь была своя реализация (~150 строк: ResizeObserver + ручной
  // «прилип/отлип» + scrollTop = scrollHeight рывками). Теперь единый движок:
  //   • follow  — идёт прогон, окно раскрыто: плавный догон низа по времени;
  //   • reading — пользователь отлистнул вверх: позицию держит якорь чтения
  //     по data-tc-step (сжатие карточки над читаемым не уносит текст);
  //   • кнопка «к последним» — производная от фактической геометрии и
  //     состояния, показывается только в живом окне и только когда реально
  //     далеко от низа; в follow её не бывает.
  const { pinToBottom } = useSmartScroll({
    preset: 'toolchain',
    scrollRef: itersRef,
    contentRef: innerRef,
    followGate: () => liveMode && !collapsed,
    buttonEnabled: liveMode && !collapsed,
  })
  // ── Мемоизированные агрегаты — раньше 4× filter/some на каждом рендере ──
  // ToolChain ре-рендерится при каждом токен-флеше (50мс) во время стриминга.
  // 4× filter/some по iters + 1× filter по steps = O(n) на каждый рендер.
  // Теперь один проход в useMemo — ре-вычисление только при смене iters/steps.
  const { totalDone, hasFailed, failedCount, autoElapsed } = useMemo(() => {
    let done = 0, failed = 0, hasFail = false
    for (const it of iters) {
      if (it.result && it.result.visualAnalysis?.status !== 'pending') done++
      if (it.result?.success === false || it.result?.visualAnalysis?.status === 'failed') { failed++; hasFail = true }
    }
    // elapsed из timestamps
    let firstTs = 0, lastTs = 0
    for (const s of allSteps) {
      if (s.timestamp) {
        if (!firstTs) firstTs = s.timestamp
        lastTs = s.timestamp
      }
    }
    const elapsed = (firstTs && lastTs && firstTs !== lastTs) ? lastTs - firstTs : undefined
    return { totalDone: done, hasFailed: hasFail, failedCount: failed, autoElapsed: elapsed }
  }, [iters, allSteps])

  // НЕТ авто-раскрытия цепочки при сбое: в больших чатах failed-цепочки
  // авто-раскрывались при скролле и монтировали все тела с подсветкой →
  // фризы. Заголовок показывает «⚠ M ошибок из N» — раскрытие по клику.

  // elapsed: переданный извне имеет приоритет, иначе — autoElapsed из useMemo
  const elapsedMs = elapsed ?? autoElapsed

  const elapsedStr = elapsedMs != null
    ? elapsedMs >= 60000
      ? `${Math.floor(elapsedMs / 60000)}м ${Math.round((elapsedMs % 60000) / 1000)}с`
      : elapsedMs >= 1000
        ? `${(elapsedMs / 1000).toFixed(1)}с`
        : `${elapsedMs}мс`
    : null

  // ── Все useMemo ДО early return (Rules of Hooks) ──
  // Раньше early return `if (iters.length === 0 && !isRunning) return null`
  // стоял ДО 4 useMemo → нарушение Rules of Hooks → React может бросить
  // исключение при смене iters.length с 0 на >0. Теперь все хуки до return.

  // Текущее действие для живой шапки — последний iter без результата.
  const currentRunningIter = useMemo(() => {
    if (!isRunning) return null
    for (let i = iters.length - 1; i >= 0; i--) {
      if (!iters[i].result) return iters[i]
    }
    return null
  }, [iters, isRunning])

  // ── «Сейчас делает» в шапке ──────────────────────────────────────────
  // Берём выполняющийся шаг, а если такого нет (тул завершился, следующий ещё
  // не начался / агент пишет ответ) — последний шаг ленты. Раньше в этот
  // момент шапка падала на «Агент работает» / пустоту, и казалось, что показ
  // действия «пропадает с задержкой». Название и аргумент меняются одним
  // блоком по ID вызова, таймер тикает только пока шаг реален.
  const headerIter = currentRunningIter ?? (iters.length > 0 ? iters[iters.length - 1] : null)
  // Действие «прямо сейчас» — тем же человеческим языком, что и строки ленты
  // («Изменил auth.ts»), а не имя функции с сырым аргументом.
  const headerAction = useMemo(
    () => (headerIter ? describeActivity(headerIter.call.toolName, headerIter.call.toolArgs) : null),
    [headerIter],
  )

  // Время старта для тикающего таймера (стабильное — timestamp первого шага).
  const runStartTime = allSteps[0]?.timestamp

  // ── Единая лента сообщения: Think → текст → тулы → Think → … ──
  // Структура больше не зависит от liveMode: группировка серий работает и
  // во время прогона, и в истории. Зависимость только от данных — ключи
  // записей не «мигают» вместе с isRunning (он между «тул завершился» и
  // «следующий начался» успевает стать false).
  const chain = useMemo(
    () => buildChain(sectionIters, allSections),
    [sectionIters, allSections],
  )
  // ── Активная группа ──
  // Серия, которая растёт прямо сейчас: за ней в ленте ничего нет, кроме ещё
  // выполняющегося действия (оно попадёт в группу, когда завершится). Пока
  // серия активна, она показывается своими строками (см. rows ниже); как
  // только серия закончилась — строки складываются в одну строку-группу.
  // В истории активных групп нет.
  const activeGroupKey = useMemo(() => {
    if (!liveMode) return null
    for (let i = chain.length - 1; i >= 0; i--) {
      const e = chain[i]
      if (e.kind === 'group') return e.key
      if (e.kind === 'single' && !e.iter.result) continue
      return null
    }
    return null
  }, [chain, liveMode])

  // Сводка шапки: сколько действий реально показано строками ленты — цифра
  // должна совпадать с тем, что видно глазу.
  const actionCount = useMemo(() => {
    let n = 0
    for (const e of chain) {
      if (e.kind === 'single') n++
      else if (e.kind === 'group') n += e.iters.length
    }
    return n
  }, [chain])

  // Появление новых строк анимирует CSS (.tc2--running .tc2-iter-header),
  // а не JS: анимация привязана к монтированию элемента в DOM, поэтому не
  // зависит от того, «видел» ли компонент шаг раньше, и не может молча
  // пропуститься после перемонтирования чата или виртуализатора.

  // (автоскролл живого окна перенесён в общий Smart Scroll — вызов
  // useSmartScroll выше: одна машина состояний на все области прокрутки.)

  // Открыл окно заново — сразу прилипаем к хвосту. Эффект висит только на
  // РАСКРЫТИИ окна (collapsed false): isRunning дёргается на каждом туле, и
  // сброс на его смене утаскивал читающего внутри тулчейна вниз посреди
  // работы агента.
  const wasCollapsedRef = useRef(collapsed)
  useEffect(() => {
    const opened = wasCollapsedRef.current && !collapsed
    wasCollapsedRef.current = collapsed
    if (!opened) return
    pinToBottom(true)
  }, [collapsed, pinToBottom])

  // Map id→index больше не нужен (defaultOpen убран) — isLast считается
  // по позиции в видимой ленте.

  // Лента нужна и без тулов: чистый reasoning/текст перед первым вызовом.
  const hasThinking = !!thinkingText || !!allSections.some(s => s.thinking) ||
    (!!liveThinking && (liveThinking.isLive || liveThinking.ms !== undefined))
  // §steer — карточка внедрённой реплики тоже повод показать окно: прогон без
  // единого тула (модель отвечала текстом) иначе схлопнулся бы в null и
  // сообщение пользователя «исчезло» бы из ленты.
  const hasSteers = allSections.some(s => s.steps.some(st => st.type === 'steer'))

  if (iters.length === 0 && !isRunning && !hasThinking && !hasSteers) return null

  if (mode === 'compact') {
    return (
      <div className="tc2 tc2--compact">
        <div className="tc2-compact-row" ref={innerRef}>
          {isRunning && <span className="tc2-spinner" />}
          {iters.map(({ id, call }, i) => {
            const action = describeActivity(call.toolName, call.toolArgs)
            return (
              <span key={id} data-tc-step={id} className="tc2-compact-chip">
                <AppIcon name={action.icon as 'zap'} size="xs" />
                {i < iters.length - 1 && <span className="tc2-compact-arrow">›</span>}
              </span>
            )
          })}
          {isRunning && <span className="tc2-compact-dots">···</span>}
        </div>
    </div>
  )
  }

  // ── Строки ленты ─────────────────────────────────────────────────────
  // Активная группа (серия ещё растёт) показывается НЕ группой, а своими
  // строками: пока агент продолжает серию, видно каждое действие. Как только
  // серия закончилась, эти строки складываются в одну строку-группу — и это
  // делает exit-переход ChainRow (высота → 0), а не мгновенная замена.
  // Ключи строк — id итераций, поэтому пока серия растёт, DOM-узлы остаются
  // теми же: анимации появления не перезапускаются.
  const rows: React.ReactNode[] = []
  for (const entry of chain) {
    // Рассуждение — строкой ленты (Think внутри окна хода работы).
    if (entry.kind === 'thinking') {
      rows.push(<ThinkingSummary key={entry.key} items={entry.items} ms={entry.ms} stage={entry.stage} />)
      continue
    }
    // Обычный текст модели перед тулами — тоже внутри ленты, чтобы при
    // сворачивании хода работы он уходил вместе с ним, а не оставался висеть
    // в сообщении. Рендерим тем же markdown-пайплайном, что и обычный ответ
    // (ParsedContent из markdownRenderer): одинаковое форматирование,
    // шрифт и цвет.
    if (entry.kind === 'text') {
      rows.push(
        <div key={entry.key} className={`tc2-note${entry.stage ? ' tc2-note--stage' : ''}`}>
          <div className="tc2-note-text message-content selectable">
            <ParsedContent
              text={entry.text}
              allowPlanCard={false}
              remarkPlugins={textRemarkPlugins}
              rehypePlugins={textRehypePlugins}
              mdComponents={textMdComponents}
              workdir={workdir}
            />
          </div>
        </div>,
      )
      continue
    }
    // §steer — реплика пользователя, внедрённая по ходу рана.
    if (entry.kind === 'steer') {
      rows.push(<SteerCard key={entry.key} step={entry.step} chatId={chatId} />)
      continue
    }
    if (entry.kind === 'assistant') {
      rows.push(<AssistantCard key={entry.key} step={entry.step} isRunning={!!isRunning} />)
      continue
    }
    if (entry.kind === 'group') {
      if (entry.key === activeGroupKey) {
        // Серия ещё растёт — её действия идут обычными строками ленты.
        entry.iters.forEach((iter, i) => {
          rows.push(
            <ChainRow key={iter.id}>
              <IterationBlock
                iter={iter}
                isRunning={!!isRunning}
                mode={mode}
                stage={i === 0 ? entry.stage : undefined}
                animate={liveMode}
                chatId={chatId}
                workdir={workdir}
              />
            </ChainRow>,
          )
        })
        continue
      }
      rows.push(
        <ChainRow key={entry.key}>
          {/* Стабильный ключ по id первой итерации группы: индексный ключ
              ремонтировал GroupBlock при сдвиге окна видимых итераций →
              раскрытая группа схлопывалась. */}
          <GroupBlock
            group={{ type: 'group', summary: entry.group, iters: entry.iters }}
            mode={mode}
            workdir={workdir}
            stage={entry.stage}
          />
        </ChainRow>,
      )
      continue
    }
    const iter = entry.iter
    // Тул-карточки по умолчанию закрыты.
    // Дополнительный контент под шагом (карточка саб-агента) — ВНУТРИ ленты,
    // сразу под своей итерацией. Передаём САМУ итерацию: иначе карточка
    // рисовалась бы под каждым шагом секции.
    const extra = renderIterExtra
      ? renderIterExtra(iter, entry.si === allSections.length - 1)
      : null
    rows.push(
      <ChainRow key={iter.id}>
        <IterationBlock
          iter={iter}
          isRunning={!!isRunning}
          mode={mode}
          stage={entry.stage}
          animate={liveMode}
          liveSessionId={runCmdActive && iter.call.toolName === 'run_command' && !iter.result ? runCmdSessionId : undefined}
          chatId={chatId}
          workdir={workdir}
        />
        {extra && <div className="tc2-iter-extra">{extra}</div>}
      </ChainRow>,
    )
  }

  return (
    <div className={`tc2${summary ? ' tc2--summary' : ''}${liveMode ? ' tc2--running' : ''}${collapsed ? ' tc2--collapsed' : ''}`}>
      {/* Шапка — не карточка, а строка чата: тонкая, без рамки и фона.
          Во время работы она называет ТЕКУЩЕЕ действие, после — итог
          («Работал 48 с · 16 действий»), а лента раскрывается по клику. */}
      <div
        className="tc2-header"
        onClick={toggleCollapsed}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            toggleCollapsed()
          }
        }}
      >
        <span className="tc2-collapse-btn">
          <AppIcon name={collapsed ? 'chevronRight' : 'chevronDown'} size="xs" />
        </span>

        <div className="tc2-header-summary">
          {label
            ? <span className="tc2-header-title tc2-header-title--label">{label}</span>
            : liveMode
              ? <>
                  <span className="tc2-spinner" />
                  {headerAction && headerIter ? (
                    <span key={headerIter.id} className="tc2-live-action">
                      <span className="tc2-live-verb">{headerAction.present}</span>
                      {headerAction.file && (
                        <FileChip path={headerAction.file} showDir={false} isDir={headerAction.fileIsDir || undefined} />
                      )}
                      {!headerAction.file && headerAction.text && (
                        <span className="tc2-live-target" title={headerAction.text}>
                          {truncate(headerAction.text, 46)}
                        </span>
                      )}
                    </span>
                  ) : <span className="tc2-live-verb">Думаю…</span>}
                  <LiveTimer startTime={runStartTime} />
                </>
              : (() => {
                  // Итог одной фразой: «Работал 48 с · 16 действий».
                  const n = actionCount || totalDone
                  return (
                    <span className="tc2-header-title tc2-header-title--done">
                      {elapsedMs != null ? `Работал ${formatDoneDuration(elapsedMs)}` : 'Работа'}
                      <span className="tc2-header-dot"> · </span>
                      <span className="tc2-header-count">
                        {n} {plural(n, 'действие', 'действия', 'действий')}
                      </span>
                      {hasFailed && (
                        <>
                          <span className="tc2-header-dot"> · </span>
                          <span className="tc2-header-count tc2-header-count--fail">
                            {failedCount} {plural(failedCount, 'ошибка', 'ошибки', 'ошибок')}
                          </span>
                        </>
                      )}
                    </span>
                  )
                })()
          }
          {/* Часы-бейдж нужны только для блоков с внешним label (там нет
              фразы «Работал …» в заголовке). */}
          {label && elapsedStr && !liveMode && (
            <span className="tc2-elapsed-badge">
              <AppIcon name="clock" size="xs" />
              {elapsedStr}
            </span>
          )}
        </div>
      </div>



      <div className={`tc2-iters-wrap${collapsed ? '' : ' tc2-iters-wrap--open'}`}>
        <div className="tc2-iters" ref={itersRef}>
          {/* Внутренний контейнер — цель ResizeObserver для умного автоскролла:
              расти может что угодно внутри (вывод команды, reasoning, diff),
              отклик нужен на РЕАЛЬНЫЙ рост содержимого, а не на re-render. */}
          <div className="tc2-iters-inner" ref={innerRef}>
            <AnimatePresence initial={false}>{rows}</AnimatePresence>

            {/* Пульс — ждём следующего тула. При наличии live-thinking не нужен:
                строку «Думаю…» заменяет сам блок рассуждения ниже. */}
            {isRunning && iters.length > 0 && iters[iters.length - 1].result && !liveThinking && (
              <div className="tc2-think-row">
                <span className="tc2-spinner" />
                <span className="tc2-thinking-label">Думаю…</span>
              </div>
            )}

            {/* Старт — нет тулов ещё */}
            {isRunning && iters.length === 0 && !liveThinking && (
              <div className="tc2-think-row">
                <span className="tc2-spinner" />
                <span className="tc2-thinking-label">Анализирую задачу…</span>
              </div>
            )}

            {/* Текущее стримящееся рассуждение — последней строкой ленты, чтобы
                «ход работы» читался одной лентой (Think → тулы → Think).
                ThinkingBlock сам подписан на store по storeChatId — токены
                ре-рендерят только его, не всю цепочку. */}
            {/* Живой блок рассуждения: появление и уход — по высоте, а не
                мгновенным unmount. Когда прогон заканчивается, провайдер
                перестаёт передавать liveThinking — раньше блок пропадал одним
                кадром, теперь плавно схлопывается. */}
            <AnimatePresence initial={false}>
              {liveThinking && (liveThinking.isLive || liveThinking.ms !== undefined) && (
                <motion.div
                  key="live-thinking"
                  className="tc2-thinking-embed tc2-thinking-embed--live"
                  initial={{ height: 0, opacity: 0 }}
                  animate={{ height: 'auto', opacity: 1 }}
                  exit={{ height: 0, opacity: 0 }}
                  transition={{
                    height: { duration: 0.36, ease: [0.22, 1, 0.36, 1] },
                    opacity: { duration: 0.26, ease: 'easeOut' },
                  }}
                  style={{ overflow: 'hidden' }}
                >
                  <ThinkingBlock
                    thinkingMs={liveThinking.ms}
                    isLive={liveThinking.isLive}
                    storeChatId={liveThinking.storeChatId}
                    liveText={liveThinking.text}
                  />
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        </div>
      </div>
    </div>
  )
}, (prev, next) => prev.steps === next.steps && prev.sections === next.sections && prev.mode === next.mode &&
  prev.isRunning === next.isRunning && prev.busy === next.busy && prev.label === next.label &&
  prev.elapsed === next.elapsed && prev.summary === next.summary &&
  prev.toolProgress === next.toolProgress &&
  prev.thinkingText === next.thinkingText && prev.thinkingMs === next.thinkingMs &&
  prev.liveThinking === next.liveThinking && prev.chatId === next.chatId &&
  prev.renderIterExtra === next.renderIterExtra)

export default ToolChain
