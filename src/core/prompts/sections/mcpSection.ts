/**
 * Extension installation reference.
 *
 * §extension-install — раньше ОДНА И ТА ЖЕ мини-документация (пути скиллов,
 * MCP, плагинов, формат plugin.json, API, имена тулов) уходила в системный
 * промпт каждого чата — ~15% базового промпта на вопрос «почему не работает
 * кнопка». Теперь в постоянном промпте только правило-указатель
 * (buildExtensionInstallRule), а сама справка отдаётся по требованию через
 * list_extensions({ scope: "installation" }).
 */

/** Short standing rule; the full reference is served by list_extensions. */
export function buildExtensionInstallRule(): string {
  return 'To install or register a skill, MCP server or plugin, call list_extensions with scope="installation" first — it returns the exact paths and record formats. Never delete existing entries: add a new key. Never invent secrets or env values: ask the user. Writing the file does not prove the server connected — verify its status with list_extensions.'
}

/** On-demand reference, same text that used to sit in every system prompt. */
export function buildInstallPathsReference(workdir?: string, globalSkillsDir?: string, globalPluginsDir?: string): string {
  const skillsLines: string[] = []
  if (globalSkillsDir) skillsLines.push(`- Globally: ${globalSkillsDir.replace(/\\/g, '/')}/  (absolute path)`)
  if (workdir) skillsLines.push(`- In project:  .syntee/skills/  (relative to workdir)`)
  const mcpLines: string[] = ['- Globally: ~/.syntee/mcp.json']
  if (workdir) mcpLines.push('- In project:  .mcp.json  (relative to workdir)')
  const pluginLines: string[] = []
  if (globalPluginsDir) pluginLines.push(`- Globally: ${globalPluginsDir.replace(/\\/g, '/')}/{pluginId}/  (absolute path)`)
  if (workdir) pluginLines.push('- In project:  .syntee/plugins/{pluginId}/  (relative to workdir)')

  const pluginsSection = pluginLines.length > 0 ? `

## Plugins
Folder with a plugin.json manifest + CJS entry:
${pluginLines.join('\n')}
plugin.json: { "id", "name", "version", "description", "promptDescription" (short, ~200 chars — goes into the system prompt), "main": "dist/index.js", "permissions": ["net","clipboard","notifications",...] }
Entry exports activate(syntee) / deactivate(). syntee API: registerTool({name, description, parameters, handler}), log(), storage.get/set/delete, clipboard, notifications, net.fetch (permission-gated). Plugin tools are named plugin__{pluginId}__{toolName}.` : ''

  return `## Where to install extensions

## Skills
One package = one folder named after the package inside the skills directory. Copy the WHOLE package folder — never flatten it into loose .md files:
  <skills>/<package>/SKILL.md                  (Agent Skill: Claude Code, Codex, Syntee)
  <skills>/<package>/skills/<name>/SKILL.md    (collections, e.g. superpowers)
  <skills>/<package>/commands/<cmd>.md         (Claude commands; also .toml for Gemini CLI, *.prompt.md for Copilot)
  <skills>/<package>/references|scripts|assets/…  (supporting files, keep relative links)
${skillsLines.join('\n')}
Supported formats: SKILL.md frontmatter (name, description, version, license, compatibility, allowed-tools, argument-hint, user-invocable, disable-model-invocation, metadata), Cursor .mdc rules, GitHub Copilot .instructions.md, legacy single .md.
Every enabled user-invocable skill becomes a slash command /{name} (on conflict /{package}:{name}). disable-model-invocation skills are manual-only (/{name}) and stay out of the agent catalogue. Relative links inside a skill resolve from the skill's base directory.

## MCP servers
JSON, Claude Code format:
${mcpLines.join('\n')}
Record format:
\`\`\`
{ "mcpServers": { "<name>": { "command": "...", "args": [...], "env": {...} } } }
\`\`\`
For a remote server instead of command/args: { "url": "https://...", "type": "streamable-http" }

On install: do NOT delete existing entries — add a new key. Do NOT invent secrets/env-vars — ask the user. A written config is not a connection: verify the server status (enabled policy + connected status) with list_extensions.${pluginsSection}`
}
