import type { ChatMessage } from './contextManager'

/** A conservative, local estimate. Never infer that a tool result is obsolete
 * from its size. Keep whole exchanges: the DB can only move one boundary. */
export interface SmartReview {
  keepFrom: number
  latest: number
  risk: 'low' | 'high'
  reason: 'current-task' | 'active-files' | 'pending-work' | 'protected-result' | 'completed-history'
}

const openPlan = /(?:^|\n)\s*(?:[-*]\s*)?\[(?: |~|pending|in_progress)\]|"status"\s*:\s*"(?:pending|in_progress)"/i
const constraint = /(?:^|\s)(?:не (?:трогай|меняй|удаляй|делай|используй|запускай)|нельзя|запрещено|обязательно|только |do not|don't |never |must |only )/i
const continuation = /^(?:продолж|дальше|сделай|да(?:$|[ ,.!])|исправь|ещё|еще|далее|continue|go ahead|yes|do it|fix it|next)/i

function pathsOf(message: ChatMessage): string[] {
  const paths: string[] = []
  for (const call of message.tool_calls ?? []) {
    try {
      const args = JSON.parse(call.function.arguments)
      for (const p of [args?.path, args?.file_path, ...(Array.isArray(args?.paths) ? args.paths : [])]) {
        if (typeof p === 'string' && p.length > 2) paths.push(p.replace(/\\/g, '/').toLowerCase())
      }
    } catch { /* Partial tool arguments are not evidence of a shared file. */ }
  }
  return paths
}

export function reviewSmartHistory(messages: ChatMessage[], plan = '', taskIndex?: number): SmartReview {
  const starts: number[] = []
  for (let i = 0; i <= (taskIndex ?? messages.length - 1); i++) {
    const m = messages[i]
    if (i !== taskIndex && (m.content?.startsWith('<session_context>') || m.content?.startsWith('[CURRENT TASK PLAN]'))) continue
    if (m.role === 'user' && (!m.sourceRole || m.sourceRole === 'user')
      && (!m.messageId || m.messageId !== messages[i - 1]?.messageId)) starts.push(i)
  }
  // Treat any leading system messages as part of the first exchange.
  if (taskIndex === 0) return { keepFrom: 0, latest: 0, reason: 'current-task', risk: 'high' }
  starts[0] = 0
  const latest = starts[starts.length - 1]
  let keepFrom = latest
  let reason: SmartReview['reason'] = latest ? 'completed-history' : 'current-task'
  const query = messages[latest]?.content?.trim() ?? ''
  const latestPlan = messages.slice(latest).filter(m => m.role === 'user' && m.content?.startsWith('[CURRENT TASK PLAN]')).at(-1)?.content
  const pending = plan || latestPlan || ''
  const followUps = messages.slice(latest + 1).filter(m => m.role === 'user').map(m => m.content).join('\n')
  const focus = [query, pending, followUps].join('\n').toLowerCase().replace(/\\/g, '/')
  const livePaths = new Set(messages.slice(latest).flatMap(pathsOf))
  // Walk backwards so linked exchanges can extend the working set transitively.
  for (let k = starts.length - 2; k >= 0; k--) {
    const group = messages.slice(starts[k], starts[k + 1])
    // DB history puts the final answer on the first assistant tool batch,
    // not necessarily after the last result. Check pairing explicitly.
    const results = new Set(group.filter(m => m.role === 'tool').map(m => m.tool_call_id))
    const complete = group.some(m => m.role === 'assistant' && m.content?.trim())
      && group.every(m => !m.tool_calls?.some(call => !results.has(call.id)))
    const paths = group.flatMap(pathsOf)
    let protect: SmartReview['reason'] | undefined
    if (group.some(m => m.contextPinned || m.synthesizedContent || (m.janitorProtected
      && (starts[k + 1] === latest || /error|failed|exception|ошибк/i.test(m.content))))) protect = 'protected-result'
    else if (!complete
      || group.some(m => m.role === 'user' && (constraint.test(m.content) || openPlan.test(m.content)))
      || group.some(m => m.role === 'assistant' && openPlan.test(m.content))
      || (starts[k + 1] === latest && (openPlan.test(pending)
        || (query.length < 120 && continuation.test(query))))) protect = 'pending-work'
    else if (paths.some(p => livePaths.has(p) || focus.includes(p))) protect = 'active-files'
    if (!protect) continue
    reason = protect
    keepFrom = starts[k]
    for (const p of paths) livePaths.add(p)
  }
  return { latest, keepFrom, reason, risk: keepFrom === 0 || keepFrom < latest ? 'high' : 'low' }
}

/** A scan-only view. Never persist these transient pins into the chat. */
export function protectSmartTools(messages: ChatMessage[], review: SmartReview): ChatMessage[] {
  return messages.map((m, i) => i >= review.keepFrom && m.role === 'tool' && !m.janitorProtected
    ? { ...m, smartKeepExact: true } : m)
}
