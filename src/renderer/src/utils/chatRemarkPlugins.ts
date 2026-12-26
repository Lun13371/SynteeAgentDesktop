// ── Единый набор remark-плагинов для markdown-сообщений Syntee ────────────
//
// Раньше каждый экран (MessageBubble, ToolChain, AgentRunView) собирал свой
// массив [remarkGfm, remarkMath, ...] — новые возможности форматирования
// пришлось бы дублировать в каждом. Теперь наборы — общие константы.
//
// remarkGfm подключается с { singleTilde: false }: одиночная `~` не должна
// становиться зачёркиванием — её занимает нижний индекс `H~2~O` (см.
// remarkTextStyles). `~~strike~~` остаётся зачёркиванием.

import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import { remarkFilePaths } from './remarkFilePaths'
import {
  remarkTextStyles,
  remarkColorSwatches,
  remarkHeadingAnchors,
  remarkMediaGallery,
  remarkSourcesList,
} from './remarkEnhancements'

const GFM = [remarkGfm, { singleTilde: false }]

/** Стриминг: только дешёвый GFM-набор (без KaTeX) — как раньше. */
export const CHAT_REMARK_STREAM: readonly unknown[] = [
  GFM, remarkFilePaths, remarkTextStyles, remarkColorSwatches, remarkHeadingAnchors, remarkMediaGallery,
]

/** Финальный рендер без математики (большинство сообщений). */
export const CHAT_REMARK_FULL: readonly unknown[] = [
  ...CHAT_REMARK_STREAM, remarkSourcesList,
]

/** Финальный рендер с математикой (remark-math + rehype-katex). */
export const CHAT_REMARK_MATH: readonly unknown[] = [
  GFM, remarkMath, remarkFilePaths, remarkTextStyles, remarkColorSwatches, remarkHeadingAnchors, remarkMediaGallery,
]

export const CHAT_REMARK_MATH_FULL: readonly unknown[] = [
  ...CHAT_REMARK_MATH, remarkSourcesList,
]
