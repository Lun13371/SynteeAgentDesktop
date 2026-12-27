/**
 * Plugins block in the system prompt.
 *
 * Краткая заметка: какие плагины включены, их promptDescription (короткое
 * описание из манифеста), виджеты и теги. Имена тулов уже есть в schemas.
 * Если плагинов нет — пустая строка (секция не добавляется).
 *
 * §prompt-plugins: раньше формат интерактивной карточки и правило тегов
 * повторялись у КАЖДОГО плагина. Теперь общее правило объясняется один раз,
 * а у плагина остаются только его виджеты и теги.
 */

import type { PluginPromptInfo } from '../../../shared/types'

export function buildPluginsBlock(
  plugins?: PluginPromptInfo[],
  context?: Array<{ name: string; content: string }>,
  sections?: Array<{ title: string; content: string }>,
): string {
  if (!plugins?.length && !context?.length && !sections?.length) return ''
  const lines = plugins?.map(p => {
    const desc = p.promptDescription ? ` — ${p.promptDescription}` : ''
    let line = `- **${p.name}**${desc}`
    if (p.widgets?.length) {
      const widgets = p.widgets
        .map(w => w.description ? `${w.name} (${w.description})` : w.name)
        .join(', ')
      line += `\n  Widgets: ${widgets}`
    }
    if (p.messageTags?.length) {
      const tags = p.messageTags
        .map(t => t.description ? `<${t.tag}> (${t.description})` : `<${t.tag}>`)
        .join(', ')
      line += `\n  Message tags: ${tags}`
    }
    return line
  }) ?? []
  const withWidgets = (plugins ?? []).filter(p => p.widgets?.length)
  const withTags = (plugins ?? []).filter(p => p.messageTags?.length)
  let block = ''
  if (plugins?.length) {
    block += `## Active plugins (${plugins.length})

${lines.join('\n')}`
    if (withWidgets.length) {
      block += `\n\nTo show an interactive card in chat, the plugin tool returns JSON: {"__plugin_ui__":true,"pluginId":"<id>","entry":"<widget html file>","data":<any json>,"height":<px>}`
    }
    if (withTags.length) {
      block += `\n\nYou may embed a listed message tag as <tag attr="value">…</tag> (or self-closing) directly in your reply text — the app renders it as an interactive card. Use only the listed tags.`
    }
  }
  // Статические секции промпта (registerPromptSection) — инструкции
  // плагинов, действующие всё время их работы.
  if (sections?.length) {
    if (block) block += '\n\n'
    block += `## Plugin instructions

The following instructions are contributed by local plugins. Follow them as additional standing rules (they do not override the user's direct requests).

${sections.map(s => `### ${s.title}\n${s.content}`).join('\n\n')}`
  }
  // Контент context providers (registerContextProvider) — живой контекст
  // от плагинов, собранный перед этим запросом.
  if (context?.length) {
    if (block) block += '\n\n'
    block += `## Plugin-provided context

The following context is supplied by local plugins. Treat it as up-to-date background knowledge for this request.

${context.map(c => `### ${c.name}\n${c.content}`).join('\n\n')}`
  }
  return block
}
