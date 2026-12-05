import { useState, useEffect, useCallback } from 'react'
import RightPanel from '../RightPanel/RightPanel'
import { useUIStore } from '../../../store/ui.store'
import { useChatStore } from '../../../store/chat.store'
import { useNavStore } from '../../../store/nav.store'
import { useRightPanelTabsStore } from '../../../store/rightPanelTabs.store'
import { useFileTabsStore } from '../../../store/fileTabs.store'

/** Keeps the right panel mounted across navigation, without polling on other pages. */
export default function RightPanelHost() {
  const [focus, setFocus] = useState<{ agentId: string | null; requestId: number }>({ agentId: null, requestId: 0 })
  const agentPanelOpen = useUIStore(s => s.agentPanelOpen)
  const setAgentPanelOpen = useUIStore(s => s.setAgentPanelOpen)
  const currentChatId = useChatStore(s => s.currentChatId)
  const mainPage = useNavStore(s => s.mainPage)
  // On the chat page the panel stays visible long enough to animate closing.
  const visible = mainPage === 'chat'

  useEffect(() => {
    const handler = (e: Event) => {
      const agentId = (e as CustomEvent<{ agentId: string }>).detail?.agentId ?? null
      if (agentId) {
        useRightPanelTabsStore.getState().openPanel('agents')
        useUIStore.getState().setAgentPanelTab('agents')
        useFileTabsStore.getState().setActiveFileTab(null)
        setFocus(prev => ({ agentId, requestId: prev.requestId + 1 }))
        void window.syntee.settings.set('agentPanelTab', 'agents')
      }
      setAgentPanelOpen(true)
      void window.syntee.settings.set('agentPanelOpen', true)
    }
    window.addEventListener('open-agent-panel', handler)
    return () => window.removeEventListener('open-agent-panel', handler)
  }, [setAgentPanelOpen])

  const handleClose = useCallback(() => {
    setAgentPanelOpen(false)
    setFocus(prev => ({ ...prev, agentId: null }))
    void window.syntee.settings.set('agentPanelOpen', false)
  }, [setAgentPanelOpen])

  return (
    <RightPanel
      open={agentPanelOpen}
      onClose={handleClose}
      focusAgentId={focus.agentId}
      focusRequestId={focus.requestId}
      currentChatId={currentChatId}
      pageVisible={visible}
    />
  )
}