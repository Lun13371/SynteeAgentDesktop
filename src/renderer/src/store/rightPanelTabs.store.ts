import { create } from 'zustand'
import { isValidTab, type RightPanelTab } from './ui.store'

// ── Динамические табы правой панели (Codex-style) ─────────────────────
// Панели (Файлы, Git, Терминал...) открываются как табы по требованию.
// openPanels персистится в electron-store ('rpOpenPanels').
// expanded — панель развёрнута на весь экран (хранится в ui.store).
//
// tabOrder — унифицированный порядок ВСЕХ табов правой панели (панели +
// файлы), ключи вида 'panel:{kind}' / 'file:{tabId}'. Персистится в
// 'rpTabOrder' и пишется ТОЛЬКО по окончании drag (не во время него),
// чтобы не спамить electron-store на каждый пиксель перетаскивания.

const SETTINGS_KEY = 'rpOpenPanels'
const ORDER_KEY = 'rpTabOrder'

/** Префиксы ключей унифицированного порядка табов. */
export const PANEL_TAB_KEY_PREFIX = 'panel:'
export const FILE_TAB_KEY_PREFIX = 'file:'

function persistPanels(panels: RightPanelTab[]) {
  try {
    void window.syntee?.settings?.set(SETTINGS_KEY, panels)
  } catch { /* ок — вне electron */ }
}

function persistOrder(order: string[]) {
  try {
    void window.syntee?.settings?.set(ORDER_KEY, order)
  } catch { /* ок — вне electron */ }
}

function isTabOrderKey(v: unknown): v is string {
  return typeof v === 'string'
    && (v.startsWith(PANEL_TAB_KEY_PREFIX) || v.startsWith(FILE_TAB_KEY_PREFIX))
}

interface RightPanelTabsStore {
  openPanels: RightPanelTab[]
  /** Унифицированный порядок табов (панели + файлы) — ключи 'panel:x'/'file:y'. */
  tabOrder: string[]
  openPanel: (kind: RightPanelTab) => void
  closePanel: (kind: RightPanelTab) => void
  setPanels: (panels: RightPanelTab[]) => void
  /** Зафиксировать порядок после drag (единственная точка записи rpTabOrder). */
  setTabOrder: (order: string[]) => void
  restorePanels: (panels: RightPanelTab[]) => void
  /** Восстановление порядка при boot (ключи фильтруются по формату). */
  restoreTabOrder: (order: unknown) => void
}

export const useRightPanelTabsStore = create<RightPanelTabsStore>((set, get) => ({
  openPanels: ['sidechat'],
  tabOrder: [],
  openPanel: (kind) => {
    if (!get().openPanels.includes(kind)) {
      const next = [...get().openPanels, kind]
      set({ openPanels: next })
      persistPanels(next)
    }
  },
  closePanel: (kind) => {
    const next = get().openPanels.filter(p => p !== kind)
    set({ openPanels: next })
    persistPanels(next)
  },
  setPanels: (panels) => {
    set({ openPanels: panels })
    persistPanels(panels)
  },
  setTabOrder: (order) => {
    set({ tabOrder: order })
    persistOrder(order)
  },
  restorePanels: (panels) => {
    if (Array.isArray(panels) && panels.length > 0) {
      // Фильтр по isValidTab: в персисте (rpOpenPanels) могли остаться табы
      // удалённых панелей (напр. legacy 'notes') — они бы висели пустыми.
      const valid = panels.filter(isValidTab)
      if (valid.length > 0) set({ openPanels: valid })
    }
  },
  restoreTabOrder: (order) => {
    if (!Array.isArray(order)) return
    // Ключи закрытых/удалённых панелей и файлов не вычищаем здесь —
    // RightPanel сверяет порядок с реально существующими табами.
    const valid = order.filter(isTabOrderKey)
    if (valid.length > 0) set({ tabOrder: valid })
  },
}))
