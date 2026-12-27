/**
 * System-prompt sections barrel — combines all section builders.
 */

export {
  buildCodeModeBlock,
  buildEnvironmentBlock,
  buildToolsBlock,
  buildWebBlock,
  buildExtensionsBlock,
  buildDotsBlock,
  buildChildChatsBlock,
  buildToolEfficiencyBlock,
} from './codeModeSection'
export { PROJECT_MAP_GUIDANCE } from '../../../shared/codeNavigationGuidance'
export { buildPlanningInjection, buildAskInjection } from './planningSection'
export { buildOneShotSkillBlock, buildSkillsBlock, buildRelevantSkillsBlock } from './skillsSection'
export { buildRelevantExtensionsBlock } from './relevantExtensionsSection'
export { buildExtensionInstallRule, buildInstallPathsReference } from './mcpSection'
export { buildPluginsBlock } from './pluginsSection'
export { buildProjectMapBlock } from './projectMapSection'
export { buildSecretsBlock, buildSecretsRulesBlock } from './secretsSection'
export type { ProtectedVarPromptInfo } from './secretsSection'

export type {
  PluginPromptInfo,
  PromptSection,
  OneShotSkill,
  CodeModeBlockParams,
  ProjectMapPromptInfo,
} from './_shared'
