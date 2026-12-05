import type { NormalizedToolCall } from './types'

/** Dispatch adjacent delegations directly, without the general tool scheduler.
 * Keep barriers around other tools: they may depend on the children's changes.
 */
export async function runWithSubagentBatches(
  calls: readonly NormalizedToolCall[],
  runTools: (calls: NormalizedToolCall[]) => Promise<void>,
  spawn: (call: NormalizedToolCall) => Promise<void>,
): Promise<void> {
  const isSpawn = (call: NormalizedToolCall) => call.fn.name === 'spawn_agent' && !call.parseError
  for (let start = 0; start < calls.length;) {
    const spawning = isSpawn(calls[start])
    let end = start + 1
    while (end < calls.length && isSpawn(calls[end]) === spawning) end++
    const batch = calls.slice(start, end)
    if (spawning) {
      const results = await Promise.allSettled(batch.map(async call => spawn(call)))
      const failure = results.find(result => result.status === 'rejected')
      if (failure?.status === 'rejected') throw failure.reason
    } else {
      await runTools(batch)
    }
    start = end
  }
}
