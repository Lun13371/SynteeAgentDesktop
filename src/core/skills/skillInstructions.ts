import { dirname } from 'path'
import type { Skill } from '../../shared/types'

/** Порог, после которого скилл считается большим и получает оглавление. */
const LARGE_SKILL_CHARS = 8000
/** Сколько разделов оглавления показывать максимум. */
const MAX_OUTLINE_ENTRIES = 40

interface Heading {
  level: number
  title: string
  /** Символ начала раздела (позиция '#' в тексте). */
  start: number
  /** Символ конца раздела (начало следующего заголовка того же/верхнего уровня). */
  end: number
}

/**
 * §skills-sections — заголовки markdown-скилла как разделы.
 * Уровень 1 (`# Name`) пропускаем: это сам скилл, а не раздел.
 */
export function extractSkillSections(instructions: string): Heading[] {
  const lines = instructions.split('\n')
  const headings: Heading[] = []
  let offset = 0
  for (const line of lines) {
    const match = /^(#{2,4})\s+(.+?)\s*#*\s*$/.exec(line)
    if (match) headings.push({ level: match[1].length, title: match[2].trim(), start: offset, end: instructions.length })
    offset += line.length + 1
  }
  for (let i = 0; i < headings.length; i += 1) {
    for (let j = i + 1; j < headings.length; j += 1) {
      if (headings[j].level <= headings[i].level) { headings[i].end = headings[j].start; break }
    }
  }
  return headings
}

function outlineBlock(headings: Heading[], instructions: string): string {
  const listed = headings.slice(0, MAX_OUTLINE_ENTRIES)
  const lines = listed.map(h => `${'  '.repeat(h.level - 2)}- ${h.title} (~${h.end - h.start} симв.)`)
  const more = headings.length > listed.length ? `\n…ещё разделов: ${headings.length - listed.length}` : ''
  return [
    '',
    '## Разделы скилла',
    `Инструкции большие (${instructions.length} симв.). Они загружены целиком; ниже — оглавление. Если позже понадобится только часть, вызови get_skill с параметром section (название раздела) — вернётся лишь этот раздел.`,
    ...lines,
  ].join('\n') + more
}

/**
 * Shared, unambiguous lookup for get_skill(name); IDs also work in the same parameter.
 *
 * §skills-sections: для большого скилла добавляем оглавление разделов, а
 * параметр `section` отдаёт только выбранный раздел — большой скилл больше не
 * обязан каждый раз занимать контекст целиком.
 */
export function getSkillInstructions(skills: Skill[], nameOrId: string, section?: string): string {
  const byId = skills.find(s => s.id === nameOrId)
  const matches = byId ? [byId] : skills.filter(s => s.name === nameOrId)
  if (!matches.length) return `Скилл "${nameOrId}" не найден. Доступные: ${skills.map(s => `${s.name} (id: ${s.id})`).join(', ') || 'нет'}`
  if (matches.length > 1) {
    return `Найдено несколько скиллов "${nameOrId}". Вызови get_skill с точным id в параметре name:\n${matches.map(s => `- ${s.id} — ${s.filePath}`).join('\n')}`
  }
  const skill = matches[0]
  const header = [
    `# ${skill.name}`,
    `ID: ${skill.id}`,
    `Файл скилла: ${skill.filePath}`,
    `Базовая папка: ${skill.baseDir ?? dirname(skill.filePath)}`,
    'Относительные ссылки в инструкциях разрешай от базовой папки скилла, НЕ от рабочей папки проекта. Читай связанные файлы через read_file по абсолютному пути, только когда они нужны. Вложенные материалы не загружаются автоматически.',
    skill.description ? `Описание: ${skill.description}` : '',
  ].filter(Boolean)

  const headings = extractSkillSections(skill.instructions ?? '')
  const wanted = (section ?? '').trim().toLowerCase()
  if (wanted) {
    const target = headings.find(h => h.title.toLowerCase() === wanted)
      ?? headings.find(h => h.title.toLowerCase().includes(wanted))
    if (!target) {
      const list = headings.length
        ? headings.map(h => `- ${h.title}`).join('\n')
        : '(в скилле нет разделов с заголовками)'
      return `Раздел "${section}" в скилле «${skill.name}» не найден. Доступные разделы:\n${list}`
    }
    return [
      ...header,
      `Раздел: ${target.title} (${target.level === 2 ? '##' : target.level === 3 ? '###' : '####'})`,
      '',
      skill.instructions.slice(target.start, target.end).trim(),
    ].join('\n')
  }

  const body = skill.instructions ?? ''
  const outline = body.length > LARGE_SKILL_CHARS && headings.length > 1 ? outlineBlock(headings, body) : ''
  return [...header, '', body].join('\n') + outline
}
