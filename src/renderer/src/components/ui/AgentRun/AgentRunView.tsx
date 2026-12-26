import { useMemo, memo } from 'react'
import ToolChain, { hasUnfinishedCalls, type ToolStep } from '../ToolChain/ToolChain'
import ThinkingBlock from '../ThinkingBlock/ThinkingBlock'
import { ParsedContent, createMdComponents } from '../MessageBubble/markdownRenderer'
import { CHAT_REMARK_MATH, CHAT_REMARK_STREAM } from '../../../utils/chatRemarkPlugins'
import rehypeKatex from 'rehype-katex'
import { containsMathMarkers } from '@shared/mathNormalize'
import { stripFinalMarkers, stripFinalMarkersStreaming } from '@shared/finalAnswer'
import { openFilePath } from '../../../utils/openFilePath'
import './AgentRunView.css'
import type { ToolOutputMode } from '../../../../../shared/types'

/**
 * Ход работы агента (саб-агента) — РОВНО те же элементы, что у сообщения
 * основного чата:
 *   • ToolChain в sections-режиме (одна лента и одна шапка на весь прогон,
 *     Think → текст → тулы → Think …), с pending-карточками, diff, выводом
 *     команд, вложенным трейсом execute_code;
 *   • ThinkingBlock (тот же компонент: live-шиммер, таймер, сворачивание);
 *   • ParsedContent (тот же markdown-пайплайн: KaTeX, кликабельные пути,
 *     план-карточки, admonitions), что и у ответа в чате.
 *
 * Своей вёрстки у панели больше нет: она просто передаёт сюда итерации
 * прогона — так же, как MessageBubble передаёт message.iterations.
 */

/** Итерация хода работы — формат из SubagentRunState / Message.iterations. */
export interface RunIteration {
  textBefore?: string
  thinking?: string
  thinkingMs?: number
  steps: ToolStep[]
}

export interface AgentRunViewProps {
  /** Итерации прогона (live или из БД). */
  iterations?: RunIteration[]
  /** Legacy-запись без iterations: плоский список шагов. */
  legacySteps?: ToolStep[]
  /** Текущее стримящееся рассуждение. */
  liveThinking?: { text?: string; isLive: boolean; ms?: number }
  /** Legacy-запись без iterations: единственный блок рассуждения прогона. */
  legacyThinking?: string
  legacyThinkingMs?: number
  /** Текущий стримящийся текст ответа (после последнего тула). */
  pendingText?: string
  /** Итог прогона — fallback-ответ для legacy-записей. */
  result?: string
  /** Агент ещё работает (pending/running). */
  live: boolean
  /** Агент реально исполняет/думает (для шапки «Агент работает»). */
  chainRunning: boolean
  workdir?: string
  toolOutputMode: ToolOutputMode
}

// Те же наборы плагинов, что у сообщения чата (utils/chatRemarkPlugins) —
// агентская лента получает стили текста, свотчи, якоря и галерею.
const REMARK_BASE = CHAT_REMARK_STREAM
const REMARK_MATH = CHAT_REMARK_MATH
const REHYPE_MATH = [[rehypeKatex, { errorColor: 'var(--danger, #e5484d)' }]] as const
const NO_REHYPE: readonly unknown[] = []

const AgentRunView = memo(function AgentRunView({
  iterations,
  legacySteps,
  liveThinking,
  legacyThinking,
  legacyThinkingMs,
  pendingText,
  result,
  live,
  chainRunning,
  workdir,
  toolOutputMode,
}: AgentRunViewProps) {
  const iters = useMemo<RunIteration[]>(() => iterations ?? [], [iterations])
  const hasIters = iters.length > 0

  // ── Секции ленты: итерации с тулами (как chainSections в MessageBubble) ──
  const sections = useMemo(
    () => iters
      .filter(it => it.steps.length > 0)
      .map(it => ({
        thinking: it.thinking,
        thinkingMs: it.thinkingMs,
        // <final_answer>-маркеры — служебные: в панели их не показываем
        // (как stripFinalMarkersStreaming у заметок в основном чате).
        text: it.textBefore ? stripFinalMarkers(it.textBefore) : it.textBefore,
        steps: it.steps,
      })),
    [iters],
  )
  const chainStepCount = useMemo(
    () => sections.reduce((n, s) => n + s.steps.length, 0),
    [sections],
  )

  // ── Хвост: финальный ответ и его рассуждение ────────────────────────────
  // Итерация без тулов — это итог (в чате её текст остаётся в сообщении,
  // а в ленту она не уходит, иначе ответ схлопнулся бы вместе с ходом работ).
  const tail = useMemo(() => {
    if (!hasIters) return { thinking: undefined as string | undefined, thinkingMs: undefined as number | undefined, text: '' }
    for (let i = iters.length - 1; i >= 0; i--) {
      const it = iters[i]
      if (it.steps.length === 0) {
        return {
          thinking: it.thinking,
          thinkingMs: it.thinkingMs,
          text: it.textBefore ? stripFinalMarkersStreaming(it.textBefore) : '',
        }
      }
    }
    return { thinking: undefined, thinkingMs: undefined, text: '' }
  }, [hasIters, iters])

  // Ответ: стримящийся pendingText → хвостовая итерация → legacy result.
  // Для записей с итерациями result не используем: в нём ВЕСЬ текст прогона,
  // включая уже показанные в ленте заметки перед тулами.
  const answerText = pendingText?.trim()
    ? stripFinalMarkersStreaming(pendingText)
    : tail.text || (hasIters ? '' : stripFinalMarkers(result ?? ''))

  // ── Live-рассуждение уходит внутрь ленты, только если у последней
  // итерации есть тулы (иначе рендерится отдельным блоком — без дубля),
  // ровно как liveThinkingInChain в MessageBubble.
  const lastIterHasSteps = hasIters && (iters[iters.length - 1]?.steps.length ?? 0) > 0
  const liveThinkingInChain = liveThinking && lastIterHasSteps ? liveThinking : undefined
  const showChain = (hasIters && (chainStepCount > 0 || !!liveThinkingInChain))
    || (!hasIters && (legacySteps?.length ?? 0) > 0)

  const answerHasMath = useMemo(() => containsMathMarkers(answerText), [answerText])
  const remarkPlugins = answerHasMath ? REMARK_MATH : REMARK_BASE
  const rehypePlugins = answerHasMath ? REHYPE_MATH : NO_REHYPE
  const mdComponents = useMemo(
    () => createMdComponents({ workdir, onOpenFile: (fp: string) => { void openFilePath(fp, workdir) } }),
    [workdir],
  )

  return (
    <div className="agent-run">
      {/* Ход работы — ОДНА лента на весь прогон (как в сообщении чата). */}
      {showChain && (
        <ToolChain
          {...(hasIters
            ? { sections }
            : { steps: legacySteps ?? [] })}
          workdir={workdir}
          mode={toolOutputMode}
          isRunning={chainRunning}
          busy={live}
          liveThinking={liveThinkingInChain}
        />
      )}

      {/* Рассуждение без тулов (старт прогона / чистый reasoning-ответ). */}
      {liveThinking && !liveThinkingInChain && (
        <ThinkingBlock
          text={tail.thinking}
          liveText={liveThinking.text}
          thinkingMs={tail.thinkingMs ?? liveThinking.ms}
          isLive={liveThinking.isLive}
        />
      )}

      {/* Рассуждение финальной итерации (оно не попало в ленту). */}
      {!liveThinking && tail.thinking && (
        <ThinkingBlock text={tail.thinking} thinkingMs={tail.thinkingMs} />
      )}

      {/* Legacy-запись без итераций: рассуждение прогона целиком. */}
      {!hasIters && !liveThinking && legacyThinking && (
        <ThinkingBlock text={legacyThinking} thinkingMs={legacyThinkingMs} />
      )}

      {/* Итог прогона — тем же markdown-пайплайном, что в чате. */}
      {answerText && (
        <div className="agent-run__answer message-content selectable">
          <ParsedContent
            text={answerText}
            allowPlanCard={false}
            remarkPlugins={remarkPlugins as never}
            rehypePlugins={rehypePlugins as never}
            mdComponents={mdComponents}
            workdir={workdir}
            isStreaming={live}
          />
        </div>
      )}
    </div>
  )
}, (prev, next) =>
  prev.iterations === next.iterations &&
  prev.legacySteps === next.legacySteps &&
  prev.liveThinking?.text === next.liveThinking?.text &&
  prev.liveThinking?.isLive === next.liveThinking?.isLive &&
  prev.liveThinking?.ms === next.liveThinking?.ms &&
  prev.pendingText === next.pendingText &&
  prev.result === next.result &&
  prev.legacyThinking === next.legacyThinking &&
  prev.legacyThinkingMs === next.legacyThinkingMs &&
  prev.live === next.live &&
  prev.chainRunning === next.chainRunning &&
  prev.workdir === next.workdir &&
  prev.toolOutputMode === next.toolOutputMode)

/** Есть ли в прогоне незавершённые действия (для шапки «Агент работает»). */
export function runHasUnfinishedWork(iters: RunIteration[] | undefined): boolean {
  if (!iters?.length) return false
  return hasUnfinishedCalls(iters.flatMap(it => it.steps))
    || iters.some(it => it.steps.some(s => s.visualAnalysis?.status === 'pending'))
}

export default AgentRunView
