/**
 * IPC-слой голосового ввода.
 *
 * Тонкая обёртка над VoiceEngine: только маршрутизация каналов, подписка
 * окон на события и хранение живых сессий. Вся логика — в src/core/voice.
 *
 * Каналы (renderer → main, invoke):
 *   voice:transcribe          (pcm, opts?)            → TranscribeResult
 *   voice:models:list         ()                      → VoiceModelInfo[]
 *   voice:models:download     (modelId)               → { ok, error? }
 *   voice:models:remove       (modelId)               → { ok, error? }
 *   voice:stream:start        ()                      → { sessionId }
 *   voice:stream:stop         (sessionId)             → { text }
 *   voice:stream:cancel       (sessionId)             → { ok }
 *   voice:tts                 (text)                  → base64 mp3
 *   voice:sendQuery           (text)                  → void
 *
 * Каналы (renderer → main, send):
 *   voice:stream:chunk        (sessionId, pcm)
 *
 * События (main → renderer):
 *   voice:progress            VoiceProgressEvent
 *   voice:stream:event        { sessionId, ...VoiceStreamEvent }
 */
import { ipcMain, BrowserWindow, app } from 'electron'
import { join } from 'path'
import type Store from 'electron-store'
import { AIClient } from '../../core/ai/AIClient'
import { VoiceEngine } from '../../core/voice/VoiceEngine'
import { isVoiceModelId } from '../../core/voice/modelCatalog'
import { isVadInstalled, type VoiceModelPaths } from '../../core/voice/modelManager'
import type { VoiceProgressEvent, VoiceStreamEvent } from '../../shared/voice'
import type { VoiceStreamSession } from '../../core/voice/VoiceStreamSession'

interface ActiveStream {
  session: VoiceStreamSession
  sender: Electron.WebContents
  /** Снимает подписку на закрытие окна (иначе — утечка слушателя). */
  detach: () => void
}

let engine: VoiceEngine | null = null
const streams = new Map<string, ActiveStream>()
let streamSeq = 0

function modelPaths(): VoiceModelPaths {
  const userData = app.getPath('userData')
  return {
    modelsRoot: join(userData, 'models', 'voice'),
    transformersCache: process.env.TRANSFORMERS_CACHE || join(userData, 'transformers-cache'),
  }
}

function broadcast(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed() || win.webContents.isDestroyed()) continue
    win.webContents.send(channel, payload)
  }
}

function getEngine(store: Store): VoiceEngine {
  if (!engine) {
    engine = new VoiceEngine({
      readSettings: () => ((store.store ?? {}) as Record<string, unknown>),
      paths: modelPaths(),
      workerDir: __dirname,
      onProgress: (e: VoiceProgressEvent) => broadcast('voice:progress', e),
    })
  }
  return engine
}

/**
 * Распознать аудио (16 кГц mono Float32) вне сессии — используется
 * плагинами (`speech.stt`) и любым другим кодом main-процесса.
 */
export async function transcribeAudio(store: Store, pcm: Float32Array): Promise<string> {
  const result = await getEngine(store).transcribe(pcm)
  return result.text
}

/** true, если готова модель VAD (нужна для сегментного live-режима). */
export async function isVoiceVadReady(): Promise<boolean> {
  return isVadInstalled(modelPaths())
}

export function registerVoiceIPC(
  store: Store,
  getMainWin: () => BrowserWindow | null,
): void {
  // Текст → речь через OpenAI TTS endpoint
  ipcMain.handle('voice:tts', async (_, text: string) => {
    const client = new AIClient(store)
    const audioBase64 = await client.textToSpeech(text)
    return audioBase64 // base64 mp3
  })

  // Отправить голосовой запрос в чат (после STT в renderer)
  ipcMain.handle('voice:sendQuery', async (_, text: string) => {
    const mainWin = getMainWin()
    if (!mainWin) return
    mainWin.webContents.send('voice:query', { text })
  })

  // ── Разовая транскрипция (PCM 16 кГц mono) ─────────────────────────────
  ipcMain.handle('voice:transcribe', async (_, audio: Float32Array, opts?: { silent?: boolean }) => {
    return getEngine(store).transcribe(audio, opts)
  })

  // ── Менеджер моделей ───────────────────────────────────────────────────
  ipcMain.handle('voice:models:list', async () => {
    return getEngine(store).listModels()
  })

  ipcMain.handle('voice:models:download', async (event, modelId: string) => {
    if (!isVoiceModelId(modelId)) return { ok: false, error: `Неизвестная модель: ${modelId}` }
    try {
      await getEngine(store).downloadModel(modelId)
      return { ok: true }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      event.sender.send('voice:progress', { stage: 'error', modelId, message } satisfies VoiceProgressEvent)
      return { ok: false, error: message }
    }
  })

  ipcMain.handle('voice:models:remove', async (_, modelId: string) => {
    if (!isVoiceModelId(modelId)) return { ok: false, error: `Неизвестная модель: ${modelId}` }
    try {
      await getEngine(store).removeModel(modelId)
      return { ok: true }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  })

  // ── Живые сессии ───────────────────────────────────────────────────────
  ipcMain.handle('voice:stream:start', async (event) => {
    const sessionId = `vs${++streamSeq}`
    const sender = event.sender
    let session: VoiceStreamSession
    try {
      session = await getEngine(store).createStream((e: VoiceStreamEvent) => {
        if (sender.isDestroyed()) return
        sender.send('voice:stream:event', { sessionId, ...e })
      })
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      // Ошибку старта получает только окно, которое нажало микрофон.
      sender.send('voice:progress', { stage: 'error', message } satisfies VoiceProgressEvent)
      throw e
    }
    // Окно закрыли посреди записи — сессия не должна висеть в памяти.
    const onDestroyed = (): void => {
      const rec = streams.get(sessionId)
      if (!rec) return
      streams.delete(sessionId)
      rec.session.cancel()
    }
    sender.once('destroyed', onDestroyed)
    streams.set(sessionId, {
      session,
      sender,
      detach: () => { sender.removeListener('destroyed', onDestroyed) },
    })
    return { sessionId }
  })

  ipcMain.on('voice:stream:chunk', (event, sessionId: string, pcm: Float32Array) => {
    const rec = streams.get(sessionId)
    if (!rec || rec.sender.id !== event.sender.id) return
    rec.session.push(pcm)
  })

  ipcMain.handle('voice:stream:stop', async (_, sessionId: string) => {
    const rec = streams.get(sessionId)
    if (!rec) return { text: '' }
    streams.delete(sessionId)
    rec.detach()
    try {
      const text = await rec.session.stop()
      return { text }
    } catch (e) {
      return { text: '', error: e instanceof Error ? e.message : String(e) }
    }
  })

  ipcMain.handle('voice:stream:cancel', async (_, sessionId: string) => {
    const rec = streams.get(sessionId)
    if (!rec) return { ok: true }
    streams.delete(sessionId)
    rec.detach()
    rec.session.cancel()
    return { ok: true }
  })
}

// Cleanup при quit (воркеры не должны держать процесс живым).
app.on('before-quit', () => {
  for (const [, rec] of streams) rec.session.cancel()
  streams.clear()
  if (engine) {
    void engine.dispose()
    engine = null
  }
})
