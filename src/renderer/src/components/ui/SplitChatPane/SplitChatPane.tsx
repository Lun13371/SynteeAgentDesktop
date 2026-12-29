import { memo, useEffect, useLayoutEffect, useRef, useState, useCallback, useMemo } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { useVirtualizer } from '@tanstack/react-virtual'
import { v4 as uuid } from 'uuid'
import type { Message, Attachment, ToolOutputMode, ReplyTarget } from '../../../../../shared/types'
import type { SlashCommand } from '../../../../../shared/slashCommands'
import { initChatSend, hydrateFromMain, enqueuePendingUserMsg } from '../../../hooks/useChatRunSubscription'
import { useChatAutoscroll } from '../../../hooks/useChatAutoscroll'
import { useMessageJump } from '../../../hooks/useMessageJump'
import { useBackgroundLoadFullChat } from '../../../hooks/useBackgroundLoadFullChat'
import { useContextCounter } from '../../../hooks/useContextCounter'
import { useChatEditor } from '../../../hooks/useChatEditor'
import MessageBubble from '../MessageBubble/MessageBubble'
import { ChatRemeasureContext } from '../MessageBubble/remeasure'
import ChatInput from '../ChatInput/ChatInput'
import ChatMinimap from '../ChatMinimap/ChatMinimap'
import AppIcon from '../AppIcon/AppIcon'
import Logo from '../Logo/Logo'
import { useChatStore, EMPTY_LIVE, selectIsLargeChat } from '../../../store/chat.store'
import { computeLiveChanges } from '../../../utils/changes'
import { playDoneSound } from '../../../utils/sounds'
import { parseSlashCommandWithCustom, resolveCommandPrompt, hydrateCommands } from '../../../../../shared/slashCommands'
// Общие классы чата (chat-main/chat-messages/chat-skeleton/chat-empty-state/
// chat-scroll-down-btn/chat-older-spin). ChatPage keep-alive и тоже импортирует
// этот CSS — Vite дедуплицирует, двойной загрузки нет.
import '../../../pages/Chat/ChatPage.css'
import './SplitChatPane.css'

const itemStyle: React.CSSProperties = {
  position: 'absolute',
  top: 0,
  left: 0,
  width: '100%',
}

// Module-level empty константы для узких live-селекторов
const EMPTY_STEPS = EMPTY_LIVE.steps
const EMPTY_ITERS = EMPTY_LIVE.iters
const EMPTY_TODO = EMPTY_LIVE.todo
const EMPTY_TOOL_PROGRESS = EMPTY_LIVE.toolProgress
const EMPTY_SPAWNED_AGENTS = EMPTY_LIVE.spawnedAgents

interface VirtualMessageItemProps {
  msg: Message
  vItemStart: number
  vItemIndex: number
  measureRef: (node: Element | null) => void
  toolOutputMode: ToolOutputMode
  onPin: (id: string) => void
  onCopy: (content: string) => void
  onReply: (message: Message) => void
  onRewind: (userMessageId: string) => void
  liveThinking?: { text: string; isLive: boolean; ms?: number }
  isStreaming: boolean
  isWaiting: boolean
  rateLimitSec?: number
  shouldAnimate: boolean
  editorAvailable?: boolean
  /** Подсветка сообщения после перехода из навигатора (миникарта). */
  flash?: boolean
}

const VirtualMessageItem = memo(function VirtualMessageItem({
  msg, vItemStart, vItemIndex, measureRef, toolOutputMode,
  onPin, onCopy, onReply, onRewind, liveThinking,
  isStreaming, isWaiting, rateLimitSec, shouldAnimate, editorAvailable, flash,
}: VirtualMessageItemProps) {
  return (
    <div
      data-index={vItemIndex}
      data-msg-id={msg.id}
      ref={measureRef}
      className={flash ? 'chat-msg-flash' : undefined}
      style={{ ...itemStyle, transform: `translateY(${vItemStart}px)` }}
    >
      <MessageBubble
        message={msg}
        toolOutputMode={toolOutputMode}
        onPin={onPin}
        onCopy={onCopy}
        onReply={onReply}
        onRewind={onRewind}
        liveThinking={liveThinking}
        isStreaming={isStreaming}
        isWaiting={isWaiting}
        rateLimitSec={rateLimitSec}
        shouldAnimate={shouldAnimate}
        editorAvailable={editorAvailable}
      />
    </div>
  )
}, (prev, next) =>
  prev.msg === next.msg &&
  prev.vItemStart === next.vItemStart &&
  prev.vItemIndex === next.vItemIndex &&
  prev.toolOutputMode === next.toolOutputMode &&
  prev.onPin === next.onPin &&
  prev.onCopy === next.onCopy &&
  prev.onReply === next.onReply &&
  prev.onRewind === next.onRewind &&
  prev.liveThinking === next.liveThinking &&
  prev.isStreaming === next.isStreaming &&
  prev.isWaiting === next.isWaiting &&
  prev.rateLimitSec === next.rateLimitSec &&
  prev.shouldAnimate === next.shouldAnimate &&
  prev.editorAvailable === next.editorAvailable &&
  prev.flash === next.flash
)

// ── SplitChatPane — второй параллельный чат (сплит-панель) ──────────────────
// Полноценный чат рядом с основным: виртуализированная лента, reverse-infinite
// scroll, live-пузырь стриминга, autoscroll, свой ChatInput (draft/моды/reply/
// attachments/customCommands/модель/stop). Сообщения читаются из LRU-кеша
// messagesByChat[chatId] (не из messages — это окно ТЕКУЩЕГО чата), live-статус
// из liveByChat[chatId] (per-chat). Отправка — через тот же chat:send IPC с
// chatId = сплит-чат; main не знает про сплит, для него это обычный чат.
function SplitChatPane({ chatId, onClose }: { chatId: string; onClose: () => void }) {
  // ── Сообщения из LRU-кеша (не из messages — то окно текущего чата) ──
  // Селектор возвращает запись messagesByChat[chatId]; ref меняется только при
  // setMessagesWindow/prependOlderMessages/addMessage ДЛЯ ЭТОГО chatId. Чужой
  // чат стримит → ref стабилен → без ре-рендера сплита.
  const cacheEntry = useChatStore(s => s.messagesByChat[chatId])
  const messages = useMemo(() => cacheEntry?.messages ?? [], [cacheEntry])
  const hasOlderMessages = cacheEntry?.hasOlder ?? false
  // ── Узкие live-селекторы (как в ChatPage) ──────────────────────────
  // setLiveState делает { ...prev, ...partial } — при text-флаше (50мс)
  // меняется только text → Object.is по неизменным полям → без ре-рендера.
  const liveIsTyping = useChatStore(s => s.liveByChat[chatId]?.isTyping) ?? false
  const liveIsAgentRunning = useChatStore(s => s.liveByChat[chatId]?.isAgentRunning) ?? false
  const liveIsThinkingLive = useChatStore(s => s.liveByChat[chatId]?.isThinkingLive) ?? false
  const liveThinkingMs = useChatStore(s => s.liveByChat[chatId]?.thinkingMs)
  const liveSteps = useChatStore(s => s.liveByChat[chatId]?.steps) ?? EMPTY_STEPS
  const liveIters = useChatStore(s => s.liveByChat[chatId]?.iters) ?? EMPTY_ITERS
  const liveTodo = useChatStore(s => s.liveByChat[chatId]?.todo) ?? EMPTY_TODO
  const liveMsgId = useChatStore(s => s.liveByChat[chatId]?.msgId) ?? null
  const liveToolProgress = useChatStore(s => s.liveByChat[chatId]?.toolProgress) ?? EMPTY_TOOL_PROGRESS
  const liveSpawnedAgents = useChatStore(s => s.liveByChat[chatId]?.spawnedAgents) ?? EMPTY_SPAWNED_AGENTS
  const liveRateLimitSec = useChatStore(s => s.liveByChat[chatId]?.rateLimitSec) ?? 0
  const liveAgentStatus = useChatStore(s => s.liveByChat[chatId]?.agentStatus) ?? null
  const liveRetry = useChatStore(s => s.liveByChat[chatId]?.retry)
  const liveLastError = useChatStore(s => s.liveByChat[chatId]?.lastError)
  const runStatus = useChatStore(s => s.runStatusByChat[chatId])
  const runStatusBusy = runStatus?.status === 'queued'
    || runStatus?.status === 'running'
    || runStatus?.status === 'compacting'
  const hasLiveText = useChatStore(s => !!(s.liveByChat[chatId]?.text))
  const lastTurnChanges = useChatStore(s => s.lastTurnChangesByChat[chatId]) ?? null
  const liveChanges = useMemo(() => computeLiveChanges(liveSteps), [liveSteps])
  const badgeChanges = lastTurnChanges ?? (liveIsAgentRunning ? liveChanges : null)
  const badgeLive = liveIsAgentRunning && !!liveChanges && !lastTurnChanges
  const chats = useChatStore(s => s.chats)
  const setMessagesWindow = useChatStore(s => s.setMessagesWindow)

  // ── Редактор чата (inline-правка) — общий хук с ChatPage ──
  const {
    editorMode: splitEditorMode,
    draftsCount: splitEditorDraftsCount,
    editsCount: splitEditorEditsCount,
    hiddenCount: splitEditorHiddenCount,
    deletedCount: splitEditorDeletedCount,
    applying: splitEditorApplying,
    apply: splitEditorApply,
    discard: splitEditorDiscard,
  } = useChatEditor(chatId)
  const prependOlderMessages = useChatStore(s => s.prependOlderMessages)
  const addMessage = useChatStore(s => s.addMessage)
  const clearLiveState = useChatStore(s => s.clearLiveState)
  const chat = useMemo(() => chats.find(c => c.id === chatId), [chats, chatId])
  const isIncognito = !!chat?.isIncognito
  const currentWorkdir = chat?.workdir
  const activeMode = useChatStore(s => s.activeMode)
  const isTyping = liveIsTyping
  const isAgentRunning = liveIsAgentRunning

  const [toolOutputMode] = useState<ToolOutputMode>('normal')
  // isLoadingOlder — ЛОКАЛЬНЫЙ (не стор!), чтобы в split-режиме не контамини-
  // ровать спиннер ChatPage (две панели грузятся независимо). Связка ref+state:
  // ref — свежий read для bg-хука/скролл-триггера (без stale-closure), state —
  // для ререндера спиннера. Раньше state не сбрасывался на успехе → повторные
  // скролл-загрузки блокировались; теперь setIsLoadingOlder единообразно
  // сбрасывает через finally в loadOlderMessages и в bg-хуковом finally.
  const [isLoadingOlder, setIsLoadingOlderState] = useState(false)
  const isLoadingOlderRef = useRef(false)
  const setIsLoadingOlder = useCallback((v: boolean) => {
    isLoadingOlderRef.current = v
    setIsLoadingOlderState(v)
  }, [])
  const isLargeChat = useChatStore(s => selectIsLargeChat(s.chats, chatId))
  const [showSkeleton, setShowSkeleton] = useState(false)
  const isInitialScrollRef = useRef(true)
  const skeletonTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const animatedMsgIdsRef = useRef(new Set<string>())

  const [draft, setDraft] = useState('')
  const [inputHistory, setInputHistory] = useState<string[]>([])
  const [planningMode, setPlanningMode] = useState(false)
  const [imageMode, setImageMode] = useState(false)
  const [askMode, setAskMode] = useState(false)
  const [draftAttachments, setDraftAttachments] = useState<Attachment[]>([])
  const draftAttachmentsRef = useRef<Attachment[]>([])
  const planningModeRef = useRef(false)
  const imageModeRef = useRef(false)
  const askModeRef = useRef(false)
  useEffect(() => { draftAttachmentsRef.current = draftAttachments }, [draftAttachments])
  useEffect(() => { planningModeRef.current = planningMode }, [planningMode])
  useEffect(() => { imageModeRef.current = imageMode }, [imageMode])
  useEffect(() => { askModeRef.current = askMode }, [askMode])
  useEffect(() => window.syntee.chat.onImageModeChanged(info => {
    if (info.chatId === chatId) {
      setImageMode(info.enabled)
      imageModeRef.current = info.enabled
    }
  }), [chatId])

  const [replyTo, setReplyTo] = useState<Message[]>([])
  const [mainModelId, setMainModelId] = useState('claude-sonnet-4-6')
  const [mainModelProviderId, setMainModelProviderId] = useState('anthropic')
  const [reasoningValue, setReasoningValue] = useState('')
  const [reasoningLoaded, setReasoningLoaded] = useState(false)
  const reasoningLoadedRef = useRef(false)
  const markReasoningLoaded = useCallback((ready: boolean) => {
    reasoningLoadedRef.current = ready
    setReasoningLoaded(ready)
  }, [])
  const globalReasoningRef = useRef('')
  // Pick-guard (см. ChatPage.lastUserPickRef): поздний restore не затирает
  // свежий ручной выбор пользователя.
  const lastUserPickRef = useRef<{ chatId: string; ts: number } | null>(null)
  const [showContextRing] = useState(true)
  const [customCommands, setCustomCommands] = useState<SlashCommand[]>([])

  const scrollContainerRef = useRef<HTMLDivElement>(null)
  // Контент ленты (высота virtualizer.getTotalSize()) — Smart Scroll следит
  // за его ростом/сжатием через ResizeObserver.
  const chatContentRef = useRef<HTMLDivElement>(null)
  const chatInputWrapRef = useRef<HTMLDivElement>(null)

  // ── Глобальный дефолт reasoning (дефолт для чатов без своего значения) ──
  useEffect(() => {
    let cancelled = false
    window.syntee.settings.get('reasoningValue').then((reason) => {
      if (cancelled || typeof reason !== 'string') return
      globalReasoningRef.current = reason
    }).catch(() => {})
    return () => { cancelled = true }
  }, [])

  // Скиллы/плагины изменились — перечитываем команды (включая /-команды скиллов).
  useEffect(() => {
    const reload = () => {
      window.syntee.commands.list({ projectWorkdir: currentWorkdir })
        .then((cmds: unknown) => setCustomCommands(hydrateCommands(cmds as SlashCommand[])))
        .catch(() => {})
    }
    const offSkills = window.syntee.on('skills:updated', reload)
    const offPlugins = window.syntee.on('plugins:changed', reload)
    return () => { offSkills?.(); offPlugins?.() }
  }, [currentWorkdir])

  // Загрузка кастомных команд и modes/draft для этого chatId
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const cmds = await window.syntee.commands.list({ projectWorkdir: currentWorkdir }) as SlashCommand[]
        // IPC не переносит функцию systemPrompt — восстанавливаем из шаблона.
        if (!cancelled) setCustomCommands(hydrateCommands(cmds))
      } catch { /* ok */ }
      if (!chat || isIncognito) {
        setDraft('')
        setPlanningMode(false)
        setImageMode(false)
        setAskMode(false)
        setDraftAttachments([])
        markReasoningLoaded(true)
        return
      }
      try {
        // Сбрасываем режимы синхронно — чтобы UI не показывал вспышку
        // режимов предыдущего чата пока async-load не завершится.
        setPlanningMode(false); setImageMode(false); setAskMode(false)
        // Модель + reasoning — ОТДЕЛЬНАЯ цепочка (как в ChatPage): падение
        // modes/draft-загрузки не должно блокировать их восстановление.
        // PICK-GUARD: поздний restore не затирает свежий ручной выбор.
        markReasoningLoaded(false)
        setReasoningValue(globalReasoningRef.current)
        const targetChatId = chatId
        const restoreStartedAt = Date.now()
        Promise.all([
          window.syntee.chat.getModel(targetChatId).catch(() => null),
          window.syntee.chat.getReasoning(targetChatId).catch(() => null),
          window.syntee.settings.get('reasoningValue').catch(() => ''),
        ]).then(([m, r, reason]) => {
          if (cancelled) return
          if (typeof reason === 'string') globalReasoningRef.current = reason
          const pick = lastUserPickRef.current
          if (pick && pick.chatId === targetChatId && pick.ts >= restoreStartedAt) {
            markReasoningLoaded(true)
            return
          }
          if (m) {
            setMainModelId(m.modelId)
            setMainModelProviderId(m.modelProvider)
          } else {
            window.syntee.settings.get('modelAssignments').then((assignments) => {
              if (cancelled || !Array.isArray(assignments)) return
              const main = (assignments as Array<{ role: string; modelId: string; providerId?: string }>).find(a => a.role === 'main')
              if (main) {
                setMainModelId(main.modelId)
                setMainModelProviderId(main.providerId ?? 'anthropic')
              }
            }).catch(() => {})
          }
          // Per-chat уровень или глобальный дефолт — всегда свежее значение,
          // иначе оставался уровень предыдущего чата.
          setReasoningValue(typeof r === 'string' ? r : globalReasoningRef.current)
          markReasoningLoaded(true)
        }).catch(() => {})
        const [modes, draftText, history, attachments] = await Promise.all([
          window.syntee.chat.getModes(chatId).catch(() => null),
          window.syntee.chat.getDraft(chatId).catch(() => null),
          window.syntee.chat.getInputHistory(chatId).catch(() => null),
          window.syntee.draft.getAttachments(chatId).catch(() => null),
        ])
        if (cancelled) return
        if (modes) {
          setPlanningMode(!!modes.planningMode)
          setImageMode(!!modes.imageMode)
          setAskMode(!!modes.askMode)
        }
        setDraft(typeof draftText === 'string' ? draftText : '')
        setDraftAttachments(Array.isArray(attachments) ? attachments as Attachment[] : [])
        setInputHistory(Array.isArray(history) ? history.reverse() : [])
      } catch { /* ok */ }
    })()
    return () => { cancelled = true }
  }, [chatId, currentWorkdir, isIncognito, chat, markReasoningLoaded])

  // ── Загрузка сообщений (первая страница) + гидрация live ──
  useEffect(() => {
    let cancelled = false
    isInitialScrollRef.current = true
    animatedMsgIdsRef.current = new Set()
    ;(async () => {
      // Если уже в кеше — не дёргаем IPC, кеш актуален.
      const cached = useChatStore.getState().messagesByChat[chatId]
      if (cached) {
        setShowSkeleton(false)
        return
      }
      skeletonTimerRef.current = setTimeout(() => { if (!cancelled) setShowSkeleton(true) }, 120)
      await hydrateFromMain(chatId)
      try {
        const res = await window.syntee.chat.getMessagesPage(chatId, 50)
        if (cancelled) return
        setMessagesWindow(chatId, res.messages, res.hasMore)
        if (skeletonTimerRef.current) clearTimeout(skeletonTimerRef.current)
        setShowSkeleton(false)
      } catch {
        if (skeletonTimerRef.current) clearTimeout(skeletonTimerRef.current)
        setShowSkeleton(false)
      }
    })()
    return () => {
      cancelled = true
      if (skeletonTimerRef.current) clearTimeout(skeletonTimerRef.current)
    }
  }, [chatId, setMessagesWindow])

  // ── Autoscroll — общий движок «прилип/отлип» (useChatAutoscroll, как в
  // основном чате). Прилип → rAF-loop плавно догоняет любой рост; колесо/
  // touch/скроллбар вверх → мгновенный отлип; ручной доезд до низа → прилип.

  // Reverse-infinite scroll
  const prependingRef = useRef<{ oldScrollHeight: number; oldScrollTop: number } | null>(null)
  const loadOlderMessages = useCallback(async () => {
    const st = useChatStore.getState()
    if (st.messagesByChat[chatId]?.hasOlder === false || isLoadingOlderRef.current) return
    const entry = st.messagesByChat[chatId]
    const oldest = entry?.messages[0]
    if (!oldest) return
    const el = scrollContainerRef.current
    if (el) prependingRef.current = { oldScrollHeight: el.scrollHeight, oldScrollTop: el.scrollTop }
    setIsLoadingOlder(true)
    try {
      const res = await window.syntee.chat.getMessagesPage(chatId, 50, oldest.createdAt, oldest.id)
      prependOlderMessages(chatId, res.messages, res.hasMore)
    } catch {
      // Ошибка — молча. Слот освободит finally.
    } finally {
      // Явный сброс: раньше на успехе state НЕ сбрасывался (prependOlderMessages
      // правит только стор-флаг, не локальный) → повторные скролл-загрузки
      // блокировались навсегда. Теперь единообразно через finally.
      setIsLoadingOlder(false)
    }
  }, [chatId, prependOlderMessages, setIsLoadingOlder])
  const loadOlderRef = useRef(loadOlderMessages)
  loadOlderRef.current = loadOlderMessages

  const {
    showScrollDownBtn,
    pin: pinAutoscroll,
    beginJump: beginScrollJump,
    endJump: endScrollJump,
    isJumping: isScrollJumping,
    syncScrollState,
    handleScroll,
    handleWheel,
    handleMouseDown,
    handleTouchStart,
    handleTouchMove,
  } = useChatAutoscroll({
    scrollContainerRef,
    contentRef: chatContentRef,
    isStreaming: isTyping,
    onScrollExtra: () => {
      const el = scrollContainerRef.current
      if (!el) return
      if (el.scrollTop < 200 && hasOlderMessages && !isLoadingOlderRef.current) loadOlderRef.current()
    },
  })

  useLayoutEffect(() => {
    const snap = prependingRef.current
    if (!snap) return
    const el = scrollContainerRef.current
    prependingRef.current = null
    if (!el) return
    const delta = el.scrollHeight - snap.oldScrollHeight
    if (delta > 0) {
      el.scrollTop = snap.oldScrollTop + delta
      // Внешняя запись scrollTop — синхронизируем refs движка автоскролла.
      syncScrollState()
    }
  }, [messages.length, syncScrollState])

  // ── Тихая фоновая догрузка всей истории (для чатов ≤ LARGE_CHAT_THRESHOLD)
  // Переиспользует prependingRef для скролл-компенсации. Большие чаты —
  // reverse-infinite scroll со спиннером. Дедуп со скролл-триггером через
  // ЛОКАЛЬНЫЙ флаг (независимость от ChatPage в split-режиме).
  useBackgroundLoadFullChat({
    chatId,
    isLargeChat,
    prependingRef,
    scrollContainerRef,
    isBusy: () => isLoadingOlderRef.current,
    setBusy: setIsLoadingOlder,
  })

  // Мгновенный скролл вниз по клику на floating-кнопку + закрепление.
  // instant=true — прыжок без анимации даже во время стрима + «липкий низ».
  const handleScrollDownClick = () => pinAutoscroll(true)

  // Первый скролл при открытии чата — мгновенно к низу + прилип. Дальнейшее
  // следование за ростом контента делает rAF-loop движка автоскролла.
  useEffect(() => {
    if (messages.length === 0) return
    if (isInitialScrollRef.current) {
      requestAnimationFrame(() => { pinAutoscroll(true); isInitialScrollRef.current = false })
    }
  }, [messages.length, isTyping, pinAutoscroll])

  // Отступ под ChatInput
  useEffect(() => {
    const holder = chatInputWrapRef.current
    const container = holder?.parentElement
    const wrap = holder?.firstElementChild as HTMLElement | null
    if (!wrap || !container) return
    const apply = () => container.style.setProperty('--chat-input-h', `${wrap.offsetHeight}px`)
    apply()
    const ro = new ResizeObserver(apply)
    ro.observe(wrap)
    return () => ro.disconnect()
  }, [])

  // Звук завершения — только по явному terminal run-status. isTyping может
  // сбрасываться при гидрации/смене live-буфера и не является сигналом done.
  const prevRunSoundStatusRef = useRef<{ chatId: string; status?: string }>({ chatId })
  useEffect(() => {
    const previous = prevRunSoundStatusRef.current
    if (previous.chatId !== chatId) {
      prevRunSoundStatusRef.current = { chatId, status: runStatus?.status }
      return
    }
    const status = runStatus?.status
    const terminal = status === 'done' || status === 'error' || status === 'cancelled'
    const wasActive = previous.status === 'running' || previous.status === 'compacting'
    if (terminal && wasActive && status === 'done') playDoneSound()
    prevRunSoundStatusRef.current = { chatId, status }
  }, [runStatus?.status, chatId])

  // ── Контекст-счётчик ──
  const contextInfo = useContextCounter({
    chatId,
    currentInput: draft,
    modelId: mainModelId,
    incognito: isIncognito,
    enabled: showContextRing && !isIncognito,
    messageCount: messages.length,
    isRunning: isTyping,
  })

  // Индивидуальные персисты — каждый пишет только свой режим, не затрагивая
  // остальные. Устраняет кросс-контаминацию через stale ref'ы.
  const persistPlanningMode = useCallback((v: boolean) => {
    if (!chatId || isIncognito) return
    window.syntee.chat.setPlanningMode(chatId, v).catch(() => {})
  }, [chatId, isIncognito])
  const persistImageMode = useCallback((v: boolean) => {
    if (!chatId || isIncognito) return
    window.syntee.chat.setImageMode(chatId, v).catch(() => {})
  }, [chatId, isIncognito])
  const persistAskMode = useCallback((v: boolean) => {
    if (!chatId || isIncognito) return
    window.syntee.chat.setAskMode(chatId, v).catch(() => {})
  }, [chatId, isIncognito])

  const draftSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const handleDraftChange = useCallback((text: string) => {
    setDraft(text)
    if (!chatId || isIncognito) return
    if (draftSaveTimerRef.current) clearTimeout(draftSaveTimerRef.current)
    draftSaveTimerRef.current = setTimeout(() => {
      window.syntee.chat.setDraft(chatId, text).catch(() => {})
    }, 300)
  }, [chatId, isIncognito])

  const attTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const handleAttachmentsChange = useCallback((atts: Attachment[]) => {
    setDraftAttachments(atts)
    if (!chatId || isIncognito) return
    if (attTimerRef.current) clearTimeout(attTimerRef.current)
    attTimerRef.current = setTimeout(() => {
      window.syntee.draft.setAttachments(chatId, atts).catch(() => {})
    }, 300)
  }, [chatId, isIncognito])

  const handleReasoningChange = useCallback((value: string) => {
    setReasoningValue(value)
    markReasoningLoaded(true)
    globalReasoningRef.current = value
    // Per-chat reasoning (см. ChatPage.handleReasoningChange): пишем в чат,
    // глобальная настройка — дефолт для новых чатов.
    if (!isIncognito) {
      lastUserPickRef.current = { chatId, ts: Date.now() }
      window.syntee.chat.setReasoning(chatId, value).catch(() => {})
    }
    window.syntee.settings.set('reasoningValue', value).catch(() => {})
  }, [chatId, isIncognito, markReasoningLoaded])

  const handleMainModelChange = useCallback(async (modelId: string, providerId: string) => {
    setMainModelId(modelId)
    setMainModelProviderId(providerId)
    // Per-chat модель сплит-чата (см. ChatPage.handleMainModelChange).
    if (!isIncognito) {
      lastUserPickRef.current = { chatId, ts: Date.now() }
      window.syntee.chat.setModel(chatId, modelId, providerId).catch((e: unknown) => {
        console.error('[SplitChatPane] chat:setModel', e)
      })
    }
  }, [chatId, isIncognito])

  const handleStop = useCallback(() => {
    clearLiveState(chatId)
    window.syntee.chat.stop(chatId)
  }, [chatId, clearLiveState])

  const handlePin = useCallback(() => {}, [])
  const handleCopy = useCallback(() => {}, [])
  const handleReply = useCallback((message: Message) => {
    setReplyTo(prev => prev.some(m => m.id === message.id) ? prev : [...prev, message])
  }, [])
  const handleCancelReply = useCallback((id: string) => {
    setReplyTo(prev => prev.filter(m => m.id !== id))
  }, [])

  const handleRewind = useCallback(async (userMessageId: string) => {
    const result = await window.syntee.chat.rewindTo(chatId, userMessageId) as { messages?: Message[]; error?: string }
    if (result.error) return
    if (result.messages) setMessagesWindow(chatId, result.messages, false)
  }, [chatId, setMessagesWindow])

  const compactSessionStats = useMemo(() => {
    let count = 0, totalTokensSaved = 0
    for (const m of messages) {
      if (m.slashCommand?.name === 'compact' && m.compactStats) {
        count++
        totalTokensSaved += m.compactStats.tokensSaved
      }
    }
    return { count, totalTokensSaved }
  }, [messages])

  const hasLiveContent = hasLiveText || liveIsThinkingLive || liveSteps.length > 0 ||
    liveIters.length > 0 || Object.keys(liveToolProgress).length > 0
  const showLiveBubble = (hasLiveContent || isTyping) && !!liveMsgId

  const displayMessages = useMemo(() => {
    let result = messages
    if (showLiveBubble) {
      result = [...result, {
        id: 'split-live-streaming-bubble',
        chatId,
        role: 'assistant' as const,
        content: '',
        createdAt: Date.now(),
        isPinned: 0,
        toolSteps: liveSteps.length > 0 ? liveSteps as Message['toolSteps'] : undefined,
        liveIters: liveIters,
        liveTextAfter: undefined,
        liveTodo: liveTodo,
        agentStatus: liveAgentStatus,
        toolProgress: liveToolProgress,
        spawnedAgents: liveSpawnedAgents,
        livePlanningMode: planningMode,
        rateLimitSec: liveRateLimitSec > 0 ? liveRateLimitSec : undefined,
        retry: liveRetry,
        lastError: liveLastError,
      } as Message & Record<string, unknown>]
    }
    return result
  }, [messages, showLiveBubble, chatId, liveSteps, liveIters, liveTodo, liveToolProgress, liveSpawnedAgents, liveRateLimitSec, liveAgentStatus, liveRetry, liveLastError, planningMode])

  const getItemKey = useCallback(
    (index: number) => displayMessages[index]?.id ?? index,
    [displayMessages],
  )

  // ── Module-level кэш высот рядов (переживает remount виртуализатора) ──
  // См. подробное описание в ChatPage.tsx — идентичная логика для сплит-панели.
  const rowHeightsRef = useRef<Map<string, number>>(new Map())

  const estimateSize = useCallback(
    (index: number) => {
      const id = displayMessages[index]?.id
      if (id) {
        const cached = rowHeightsRef.current.get(id)
        if (cached) return cached
      }
      return 120
    },
    [displayMessages],
  )

  // Сброс кэша при смене chatId сплит-панели.
  useEffect(() => {
    rowHeightsRef.current.clear()
  }, [chatId])

  const virtualizer = useVirtualizer({
    count: displayMessages.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize,
    getItemKey,
    overscan: 5,
    useAnimationFrameWithResizeObserver: true,
  })

  // Обёртка над virtualizer.measureElement (после virtualizer, т.к. зависит от него)
  const measureRef = useCallback((el: Element | null) => {
    if (el) {
      const id = el.getAttribute('data-msg-id')
      if (id) {
        const h = (el as HTMLElement).getBoundingClientRect().height
        if (h > 0) rowHeightsRef.current.set(id, h)
      }
    }
    return virtualizer.measureElement(el)
  }, [virtualizer])

  const requestRemeasure = useCallback(() => {
    const el = scrollContainerRef.current
    if (!el) return
    const rows = el.querySelectorAll('[data-index]')
    if (rows.length === 0) return
    rows.forEach((node) => {
      const idx = Number((node as HTMLElement).getAttribute('data-index'))
      if (!Number.isFinite(idx)) return
      virtualizer.resizeItem(idx, Math.ceil(node.getBoundingClientRect().height))
    })
  }, [virtualizer])

  // ── Переход к сообщению из навигатора (та же механика, что в ChatPage) ────
  const {
    jumpToIndex: jumpToMessageIndex,
    flashId: jumpFlashId,
    returnTarget: jumpReturnTarget,
    returnToPrevious: jumpReturnToPrevious,
  } = useMessageJump({
    virtualizer,
    scrollContainerRef,
    messages: displayMessages,
    beginJump: beginScrollJump,
    endJump: endScrollJump,
    isJumping: isScrollJumping,
    chatId,
  })

  // ── Отправка ──
  const handleSend = useCallback(async (text: string) => {
    const raw = text.trim()
    if (!raw) return
    const slash = parseSlashCommandWithCustom(raw, customCommands)
    // При отправке — принудительный прилип к низу (как в основном чате).
    pinAutoscroll()

    if (slash?.command.name === 'clear') {
      setMessagesWindow(chatId, [], false)
      return
    }
    if (slash?.command.name === 'sys') {
      if (!slash.args) return
      await window.syntee.models.setParams({ systemPrompt: slash.args })
      return
    }

    const displayContent = raw
    let aiContent: string = raw
    let oneShotSkill: { name: string; instructions: string; baseDir?: string } | undefined
    let oneShotAllowedTools: string[] | undefined
    let oneShotMode: 'ask' | 'plan' | 'code' | undefined

    if (slash) {
      const sysPrompt = resolveCommandPrompt(slash.command, slash.args)
      if (sysPrompt) aiContent = sysPrompt
      if (slash.command.custom) {
        if (slash.command.mode) oneShotMode = slash.command.mode
        if (slash.command.allowedTools?.length) oneShotAllowedTools = slash.command.allowedTools
      }
      // Точный id (команды скиллов), иначе уникальное имя — как в ChatPage.
      const skillTarget = slash.command.skillId ?? slash.command.skill
      if (skillTarget) {
        try {
          const skills = await window.syntee.skills.getAll({ projectId: chat?.projectId }) as Array<{ id?: string; name: string; instructions: string; baseDir?: string }>
          const byId = skills.find(s => s.id === skillTarget)
          const byName = byId ? [] : skills.filter(s => s.name === skillTarget)
          const found = byId ?? (byName.length === 1 ? byName[0] : undefined)
          if (found) oneShotSkill = { name: found.name, instructions: found.instructions, baseDir: found.baseDir }
        } catch { /* ok */ }
      }
    }

    // ── Реплай-цитаты ── метаданные в main (цитата строится там), вложения
    // исходных сообщений сливаются в отправку с source:'reply' (см. ChatPage).
    const replyMeta: ReplyTarget[] | undefined = replyTo.length > 0
      ? replyTo.map(r => ({
          id: r.id,
          // сужение role: у Message есть 'system', у реплай-цели — нет
          role: r.role === 'user' ? 'user' as const : 'assistant' as const,
          content: r.content,
          attachmentsCount: r.attachments?.filter(a => (a.kind === 'file' || a.kind === 'image' || a.kind === 'audio' || a.kind === 'video') && a.path).length || undefined,
        }))
      : undefined
    const replyAttachments: Attachment[] = []
    for (const r of replyTo) {
      for (const a of r.attachments ?? []) {
        if ((a.kind === 'file' || a.kind === 'image' || a.kind === 'audio' || a.kind === 'video') && a.path) {
          replyAttachments.push({ ...a, id: uuid(), source: 'reply' })
        }
      }
    }
    const mergedAttachments = [...draftAttachmentsRef.current, ...replyAttachments]

    const userMsg: Message = {
      id: uuid(), chatId, role: 'user',
      content: displayContent, createdAt: Date.now(), isPinned: 0,
      slashCommand: slash ? { name: slash.command.name, args: slash.args } : undefined,
      attachments: mergedAttachments.length > 0 ? mergedAttachments : undefined,
      replyTo: replyMeta,
    }
    setReplyTo([])
    const attachmentsToSend = mergedAttachments
    if (!isIncognito) {
      setDraftAttachments([])
      draftAttachmentsRef.current = []
      window.syntee.draft.clearAttachments(chatId).catch(() => {})
    }
    setDraft('')

    const result = await window.syntee.chat.send({
      chatId,
      content: aiContent,
      displayContent: displayContent !== aiContent ? displayContent : undefined,
      slashCommand: slash ? { name: slash.command.name, args: slash.args } : undefined,
      userMsgId: userMsg.id,
      planningMode,
      askMode: askMode || slash?.command.name === 'ask',
      imageMode,
      mode: activeMode,
      oneShotSkill, oneShotAllowedTools, oneShotMode,
      // Уровень мышления из UI на момент клика (source of truth, см. ChatPage).
      // Пока per-chat значение не загружено — undefined, main возьмёт его из БД.
      reasoningValue: reasoningLoadedRef.current ? (reasoningValue || undefined) : undefined,
      attachments: attachmentsToSend.length > 0 ? attachmentsToSend : undefined,
      // Реплай-цитаты — main строит из них цитату для AI и персистит в БД.
      replyTo: replyMeta,
    }) as { queued?: boolean; assistantMsgId?: string }

    if (result.queued && result.assistantMsgId) {
      enqueuePendingUserMsg(result.assistantMsgId, userMsg)
    } else {
      addMessage(userMsg)
      initChatSend(chatId)
      // Мгновенный прыжок; низ дожимает окно «липкого низа» движка.
      pinAutoscroll(true)
    }
  }, [chatId, customCommands, replyTo, isIncognito, planningMode, askMode, imageMode, activeMode, reasoningValue, addMessage, setMessagesWindow, pinAutoscroll, chat])

  const chatTitle = chat?.title ?? 'Чат'

  return (
    <main className="chat-main split-chat-pane">
      <div className="split-chat-header no-drag">
        <span className="split-chat-header-icon">
          <AppIcon name="columns" size="xs" tone="accent" />
        </span>
        <span className="split-chat-header-title" title={chatTitle}>{chatTitle}</span>
        {!isIncognito && (
          <button
            className={`split-chat-editor-btn${splitEditorMode ? ' split-chat-editor-btn--active' : ''}`}
            onClick={() => { if (!splitEditorMode) useChatStore.getState().enterEditorMode(chatId) }}
            title={splitEditorMode ? 'Редактор активен' : 'Редактор чата'}
            aria-label="Редактор чата"
          >
            <AppIcon name="edit" size="xs" />
          </button>
        )}
        <button className="split-chat-close" onClick={onClose} title="Закрыть сплит">
          <AppIcon name="x" size="sm" />
        </button>
      </div>

      {/* ── Редактор чата: компактная плашка режима правки (общий хук
          useChatEditor — та же логика применения, что в ChatPage) ── */}
      <AnimatePresence>
        {splitEditorMode && (
          <motion.div
            key="split-editor-bar"
            className="chat-editor-bar chat-editor-bar--split"
            initial={{ opacity: 0, y: -14, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -14, scale: 0.97 }}
            transition={{ type: 'spring', stiffness: 420, damping: 30 }}
          >
            <span className="chat-editor-bar__icon">
              <AppIcon name="edit" size="xs" />
            </span>
            <span className="chat-editor-bar__label">Редактирование</span>
            {splitEditorDraftsCount > 0 && (
              <span className="chat-editor-bar__chips">
                {splitEditorEditsCount > 0 && (
                  <span className="chat-editor-bar__chip chat-editor-bar__chip--edit">
                    <AppIcon name="edit" size="xs" /> {splitEditorEditsCount}
                  </span>
                )}
                {splitEditorHiddenCount > 0 && (
                  <span className="chat-editor-bar__chip chat-editor-bar__chip--hidden">
                    <AppIcon name="eyeOff" size="xs" /> {splitEditorHiddenCount}
                  </span>
                )}
                {splitEditorDeletedCount > 0 && (
                  <span className="chat-editor-bar__chip chat-editor-bar__chip--deleted">
                    <AppIcon name="trash" size="xs" /> {splitEditorDeletedCount}
                  </span>
                )}
              </span>
            )}
            <div className="chat-editor-bar__actions">
              <button type="button" className="chat-editor-bar__btn chat-editor-bar__btn--ghost" onClick={splitEditorDiscard} disabled={splitEditorApplying}>
                <AppIcon name="x" size="xs" />
                <span>Отменить</span>
              </button>
              <button type="button" className="chat-editor-bar__btn chat-editor-bar__btn--primary" onClick={() => void splitEditorApply()} disabled={splitEditorApplying}>
                <AppIcon name="check" size="xs" />
                <span>{splitEditorApplying ? '…' : splitEditorDraftsCount === 0 ? 'Закрыть' : `Применить (${splitEditorDraftsCount})`}</span>
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {showSkeleton ? (
        <motion.div key="skel" className="chat-skeleton" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
          {[0.4, 0.7, 0.5, 0.9, 0.6, 0.8].map((w, i) => (
            <div key={i} className={`chat-skeleton-row ${i % 3 === 0 ? 'chat-skeleton-row--user' : ''}`}>
              <div className="chat-skeleton-bubble" style={{ width: `${w * 100}%` }} />
            </div>
          ))}
        </motion.div>
      ) : displayMessages.length === 0 && !isTyping ? (
        <div className="chat-empty-state">
          <div className="chat-empty-icon"><Logo size={40} /></div>
          <h2>{chatTitle}</h2>
          <p>Сплит-чат. Напишите сообщение…</p>
        </div>
      ) : (
        <div className="chat-messages" ref={scrollContainerRef} onScroll={handleScroll} onWheel={handleWheel} onMouseDown={handleMouseDown} onTouchStart={handleTouchStart} onTouchMove={handleTouchMove}>
          {isLoadingOlder && isLargeChat && (
            <div style={{ position: 'absolute', top: 0, left: 0, right: 0, display: 'flex', justifyContent: 'center', padding: '6px 0', zIndex: 2, pointerEvents: 'none' }}>
              <div style={{ width: 18, height: 18, borderRadius: '50%', border: '2px solid rgba(127,127,127,0.25)', borderTopColor: 'rgba(127,127,127,0.7)', animation: 'chat-older-spin 0.7s linear infinite' }} />
            </div>
          )}
          <ChatRemeasureContext.Provider value={requestRemeasure}>
            <div ref={chatContentRef} style={{ height: virtualizer.getTotalSize(), width: '100%', position: 'relative' }}>
              {virtualizer.getVirtualItems().map(vItem => {
                const msg = displayMessages[vItem.index]
                const isLive = msg.id === 'split-live-streaming-bubble'
                const liveThinking = isLive && (liveIsThinkingLive || liveThinkingMs !== undefined)
                  ? { isLive: liveIsThinkingLive, ms: liveThinkingMs, storeChatId: chatId }
                  : undefined
                const shouldAnimate = !animatedMsgIdsRef.current.has(msg.id)
                if (shouldAnimate) animatedMsgIdsRef.current.add(msg.id)
                return (
                  <VirtualMessageItem
                    key={msg.id}
                    msg={msg}
                    vItemStart={vItem.start}
                    vItemIndex={vItem.index}
                    measureRef={measureRef}
                    toolOutputMode={toolOutputMode}
                    onPin={handlePin}
                    onCopy={handleCopy}
                    onReply={handleReply}
                    onRewind={handleRewind}
                    liveThinking={liveThinking}
                    isStreaming={isLive && isTyping}
                    isWaiting={isLive && isTyping}
                    rateLimitSec={isLive ? liveRateLimitSec : undefined}
                    shouldAnimate={shouldAnimate}
                    editorAvailable={!isIncognito}
                    flash={jumpFlashId === msg.id}
                  />
                )
              })}
            </div>
          </ChatRemeasureContext.Provider>
        </div>
      )}

      {/* Миникарта сообщений — точки навигации справа по центру панели. */}
      <ChatMinimap
        virtualizer={virtualizer}
        messages={displayMessages}
        scrollContainerRef={scrollContainerRef}
        onJumpIndex={jumpToMessageIndex}
        historyPartial={hasOlderMessages}
        totalCount={chat?.messageCount}
        returnLabel={jumpReturnTarget?.label ?? null}
        onReturn={jumpReturnToPrevious}
      />

      <AnimatePresence>
        {showScrollDownBtn && (
          <motion.button
            className="chat-scroll-down-btn"
            onClick={handleScrollDownClick}
            initial={{ opacity: 0, y: 8, scale: 0.8 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 8, scale: 0.8 }}
            transition={{ type: 'spring', stiffness: 500, damping: 30 }}
            whileTap={{ scale: 0.9 }}
            whileHover={{ scale: 1.08 }}
            title="Прокрутить вниз"
          >
            <AppIcon name="chevronDown" size="sm" />
          </motion.button>
        )}
      </AnimatePresence>

      <div ref={chatInputWrapRef} style={{ display: 'contents' }}>
          <ChatInput
            chatId={chatId}
            onSend={handleSend}
            disabled={isTyping || runStatusBusy || splitEditorMode}
          isIncognito={isIncognito}
          replyTo={replyTo}
          onCancelReply={handleCancelReply}
            isGenerating={isTyping || isAgentRunning || runStatusBusy}
          onStop={handleStop}
          contextInfo={contextInfo}
          showContextRing={showContextRing}
          value={draft}
          onChangeValue={handleDraftChange}
          inputHistory={inputHistory}
          mainModelId={mainModelId}
          mainModelProviderId={mainModelProviderId}
          onMainModelChange={handleMainModelChange}
          reasoningValue={reasoningValue}
          reasoningLoaded={reasoningLoaded}
          onReasoningChange={handleReasoningChange}
          planningMode={planningMode}
          onPlanningModeChange={(v) => { setPlanningMode(v); persistPlanningMode(v) }}
          imageMode={imageMode}
          onImageModeChange={(v) => { setImageMode(v); persistImageMode(v) }}
          askMode={askMode}
          onAskModeChange={(v) => { setAskMode(v); persistAskMode(v) }}
          workdir={currentWorkdir}
          compactSessionStats={compactSessionStats}
          customCommands={customCommands}
          attachments={draftAttachments}
          onAttachmentsChange={handleAttachmentsChange}
          lastTurnChanges={badgeChanges}
          badgeLive={badgeLive}
        />
      </div>
    </main>
  )
}

export default memo(SplitChatPane)
