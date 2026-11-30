import type { CheckpointMeta, LastTurnChanges, LastTurnFileChange } from '../../../../../shared/types'
import { parseUnifiedDiff, type ParsedFileDiff } from '../../../utils/diffParser'

export function reviewPathKey(path: string): string {
  const clean = path.replace(/^"|"$/g, '').replace(/\\/g, '/').replace(/^(?:[ab]\/|\.\/)/, '')
  return /^(?:[A-Za-z]:\/|\/\/)/.test(clean) ? clean.toLowerCase() : clean
}

export function indexByPath<T>(items: T[], pathOf: (item: T) => string): Map<string, T> {
  return new Map(items.map(item => [reviewPathKey(pathOf(item)), item]))
}

export function getReviewTurns(
  checkpoints: CheckpointMeta[],
  turnStats: Record<string, LastTurnChanges>,
  lastTurn: LastTurnChanges | null | undefined
) {
  return checkpoints.slice().reverse().map(checkpoint => {
    const stats = turnStats[checkpoint.userMessageId]
      ?? (lastTurn?.userMessageId === checkpoint.userMessageId ? lastTurn : undefined)
    // Canonical stats also include files discovered from legacy tool steps.
    const statsByPath = indexByPath(stats?.files ?? [], file => file.path)
    const paths = indexByPath(checkpoint.filePaths, path => path)
    for (const [key, file] of statsByPath) paths.set(key, file.path)
    return { checkpoint, stats, paths: [...paths.values()], statsByPath }
  })
}

export type ReviewTurn = ReturnType<typeof getReviewTurns>[number]

export function getHistoryTurns(turns: ReviewTurn[], onlyChanges: boolean, search: string): ReviewTurn[] {
  const query = search.trim().toLowerCase()
  return turns.filter(({ checkpoint, paths }) => (
    (!onlyChanges || paths.length > 0) && (!query
      || checkpoint.name?.toLowerCase().includes(query)
      || checkpoint.userPromptPreview.toLowerCase().includes(query)
      || paths.some(path => reviewPathKey(path).toLowerCase().includes(query)))
  ))
}

export function fileCountLabel(n: number): string {
  const last = n % 10
  const teens = n % 100 >= 11 && n % 100 <= 14
  return `${n} ${!teens && last === 1 ? 'файл' : !teens && last >= 2 && last <= 4 ? 'файла' : 'файлов'}`
}

export function fileStateLabel(file?: LastTurnFileChange): string | undefined {
  if (file?.created && file.removed) return 'Создан и удалён'
  if (file?.removed) return 'Удалён'
  if (file?.created) return 'Новый'
  return undefined
}

export function selectFocusTurn(turns: ReviewTurn[], userMessageId: string): ReviewTurn | undefined {
  return userMessageId
    ? turns.find(turn => turn.checkpoint.userMessageId === userMessageId)
    : turns.find(turn => turn.paths.length > 0)
}

export async function loadReviewDiffs(chatId: string, cp: CheckpointMeta): Promise<ParsedFileDiff[]> {
  const chat = window.syntee.chat
  const snapshots = await chat.getCheckpointFileDiffs(chatId, cp.userMessageId).catch(() => [])
  const empty = (diff: ParsedFileDiff) => !diff.original && !diff.modified && diff.added === 0 && diff.deleted === 0
  // Older turns only have tool-step patches. Empty snapshots (e.g. a file
  // created and removed in one turn) can also have a meaningful step patch.
  if (cp.assistantMessageId && (!snapshots.length || snapshots.some(empty))) {
    try {
      const messages = await chat.getMessages(chatId)
      const steps = messages.find(message => message.id === cp.assistantMessageId)?.toolSteps ?? []
      const patches = steps.flatMap(step => step.type === 'tool_result' && step.diff ? [step.diff] : [])
      const fallback = parseUnifiedDiff(patches.join('\n\n'))
      if (!snapshots.length) return fallback
      const byPath = indexByPath(fallback, diff => diff.filePath)
      return snapshots.map(diff => empty(diff) ? byPath.get(reviewPathKey(diff.filePath)) ?? diff : diff)
    } catch (error) {
      if (!snapshots.length) throw error
    }
  }
  return snapshots
}
