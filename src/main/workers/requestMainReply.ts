import { randomUUID } from 'node:crypto'

type Message = Record<string, unknown>
type Send = (message: Message) => void

/** A bounded worker RPC; late replies are ignored after abort or timeout. */
export function requestMainReply(
  message: Message & { type: string },
  replies: Map<string, Send>,
  send: Send,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<Message> {
  const replyId = randomUUID()
  const cancelled = () => new Error(`${message.type}: request cancelled`)
  if (signal.aborted) return Promise.reject(cancelled())
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      replies.delete(replyId)
    }
    const fail = (error: unknown) => { cleanup(); reject(error) }
    const abort = () => fail(cancelled())
    const timer = setTimeout(() => fail(new Error(`${message.type}: no reply from main after ${timeoutMs / 1000}s`)), timeoutMs)
    signal.addEventListener('abort', abort, { once: true })
    replies.set(replyId, reply => {
      cleanup()
      if (typeof reply.error === 'string') reject(new Error(reply.error))
      else resolve(reply)
    })
    try { send({ ...message, replyId }) } catch (error) { fail(error) }
  })
}
