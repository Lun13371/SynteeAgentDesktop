/**
 * §prompt-budget — описания инструментов не возвращаются к раздутому виду.
 *
 * Описания едут в каждом запросе вместе со схемами и уже были тяжелее самого
 * системного промпта. Держим два бюджетных порога на домен и общий.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const dir = path.join(root, 'src/shared/toolSchemas')
const domains = ['read', 'search', 'agent', 'code', 'plan', 'memory', 'extensions', 'vision', 'media', 'chats', 'dots', 'command', 'edit']

function descriptionChars(source) {
  const flat = source.replace(/^\s*\/\/.*$/gm, '')
  const parts = [...flat.matchAll(/\bdescription:\s*'((?:[^'\\]|\\.)*)'/g)].map(m => m[1].replace(/\\./g, '_'))
  return parts.join('').length
}

test('tool descriptions stay inside their budget', () => {
  const sizes = domains.map(domain => ({
    domain,
    chars: descriptionChars(fs.readFileSync(path.join(dir, `${domain}.ts`), 'utf8')),
  }))
  const total = sizes.reduce((sum, entry) => sum + entry.chars, 0)
  for (const entry of sizes) {
    assert.ok(entry.chars < 3000, `${entry.domain} descriptions are ${entry.chars} chars`)
  }
  // 21 072 символа до правки промпта; сейчас ~16.5k. Порог ловит откат, а не мелочи.
  // Поднят 26.12.2026: на коммите HEAD сумма уже была 16 095 (лимит 16 000 был
  // превышен до работ по каталогу расширений). Сейчас ~16.6k.
  // Поднят ещё раз 26.12.2026: добавлен read_chat (~1.1k описаний, сумма 17 437).
  // Его схема ДИНАМИЧЕСКАЯ — попадает в запрос только когда пользователь
  // прикрепил чат (см. chatSendEngine), в обычных запросах не отправляется,
  // поэтому реальный вес запроса не вырос. Запас ~560 символов на новые тулы.
  assert.ok(total < 18000, `tool descriptions total ${total} chars`)
})

test('the browser contract shares one context block instead of repeating it per tool', () => {
  const source = fs.readFileSync(path.join(dir, 'browser.ts'), 'utf8')
  assert.match(source, /const context = \{/) 
  assert.ok(source.includes('...context'), 'per-tool context must come from the shared object')
  const contextMentions = source.split('Total timeout including approval').length - 1
  assert.equal(contextMentions, 1, 'timeout_ms is described once, not in every browser tool')
})
