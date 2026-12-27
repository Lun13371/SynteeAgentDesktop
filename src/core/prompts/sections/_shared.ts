/**
 * Shared types for system-prompt sections.
 * These are imported by the individual section builders and re-exported
 * from buildSystemPrompt.ts for backwards compatibility.
 */

import type { ProjectInstructions } from '../projectInstructions'
import type { Skill } from '../../../shared/types'

/** Plugin info for system-prompt injection (see shared/types/plugin.ts). */
export type PluginPromptInfo = import('../../../shared/types').PluginPromptInfo

/** One-shot skill — instructions temporarily injected for this run. */
export interface OneShotSkill {
  name: string
  instructions: string
  /** Папка скилла: относительные ссылки инструкций разрешаются от неё. */
  baseDir?: string
}

/** Снимок состояния карты кода для динамического контекста сессии. */
export interface ProjectMapPromptInfo {
  state: import('../../../shared/projectMap').CodeMapState
  files: number
  nodes: number
  edges: number
}

/** One system-prompt section: content + the tools it depends on. */
export interface PromptSection {
  id: string
  content: string
  placement: 'static' | 'dynamic'
  /** Section is dropped when any of these tools is unavailable in this run. */
  requiredTools?: string[]
}

/** Code-mode block params. */
export interface CodeModeBlockParams {
  workdir?: string
  projectContext?: string
  projectInstructions?: ProjectInstructions[] | ProjectInstructions | null
}

export type { ProjectInstructions, Skill }
