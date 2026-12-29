/**
 * Единая точка открытия вкладки «Контекст» в правой панели.
 * Используется кольцом контекста, slash-командой /context и будущими ссылками.
 * `mode` позволяет открыть сразу нужный раздел (Обзор / Управление).
 */
import { useUIStore } from '../store/ui.store'
import { useRightPanelTabsStore } from '../store/rightPanelTabs.store'
import { useNavStore } from '../store/nav.store'

export type ContextInspectorMode = 'overview' | 'manage'

export function openContextInspector(mode: ContextInspectorMode = 'overview'): void {
  try {
    useNavStore.getState().setMainPage('chat')
  } catch { /* nav store может быть не инициализирован в тестах */ }
  useRightPanelTabsStore.getState().openPanel('context')
  useUIStore.getState().setAgentPanelTab('context')
  useUIStore.getState().setAgentPanelOpen(true)
  try {
    void window.syntee?.settings?.set('agentPanelTab', 'context')
    void window.syntee?.settings?.set('agentPanelOpen', true)
  } catch { /* вне electron */ }
  // Уже смонтированная вкладка переключит раздел по этому событию.
  window.dispatchEvent(new CustomEvent('syntee:context-open-mode', { detail: { mode } }))
}
