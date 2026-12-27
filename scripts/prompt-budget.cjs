/**
 * Печатает бюджет системного промпта и описаний инструментов.
 *
 * Usage: node scripts/prompt-budget.cjs [--print]
 *   --print  дополнительно выводит готовый статический префикс и хвост
 *
 * Бюджет важен как регрессия: стартовый контекст платит пользователь в каждом
 * чате, а раздувание возвращается незаметно (одна «полезная» справка на 1.5k).
 */
const fs = require('fs')
const path = require('path')
const ts = require('typescript')

const root = path.resolve(__dirname, '..')
const cache = new Map()

function load(relPath) {
  const abs = path.resolve(root, relPath)
  if (cache.has(abs)) return cache.get(abs)
  const source = fs.readFileSync(abs, 'utf8')
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText
  const module = { exports: {} }
  const req = (spec) => {
    if (spec.startsWith('.')) {
      const target = path.resolve(path.dirname(abs), spec)
      for (const candidate of [target, `${target}.ts`, path.join(target, 'index.ts')]) {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return load(path.relative(root, candidate))
        }
      }
    }
    if (spec.endsWith('toolSettings')) return { isToolDisabled: () => false, filterToolSchemas: list => list }
    return require(spec)
  }
  new Function('exports', 'require', 'module', js)(module.exports, req, module)
  cache.set(abs, module.exports)
  return module.exports
}

const { buildSystemPromptParts } = load('src/core/prompts/buildSystemPrompt.ts')

const parts = buildSystemPromptParts({
  userName: 'Luneex',
  workdir: root,
  projectMap: { state: 'ready', files: 922, nodes: 13305, edges: 35211 },
  memoryContext: '[Память о пользователе]\n- предпочтения: таблицы ПО с версиями\n\n[Решения проекта]\n- Дизайн сессии',
  workingMemory: '## Текущая задача\nПравка промпта',
  compactionSummary: 'Краткое резюме прошлой части диалога.',
  maxParallelSubAgents: 5,
  memoryEnabled: true,
  globalMemoryEnabled: true,
  query: 'почему раздувается системный промпт',
})

const print = process.argv.includes('--print')
const rows = parts.sections.map(section => ({
  id: section.id,
  placement: section.placement,
  chars: section.content.length,
}))

console.log('── sections ──────────────────────────────────')
for (const row of rows) console.log(`${row.placement.padEnd(8)} ${String(row.chars).padStart(5)}  ${row.id}`)
console.log('──────────────────────────────────────────────')
console.log(`static : ${parts.staticPart.length} chars`)
console.log(`dynamic: ${parts.dynamicPart.length} chars`)
console.log(`total  : ${parts.staticPart.length + parts.dynamicPart.length} chars`)

// Tool descriptions (без браузерных, MCP и плагинов — их набор зависит от сессии)
const domains = ['read', 'search', 'agent', 'code', 'plan', 'memory', 'extensions', 'vision', 'media', 'chats', 'dots', 'command', 'edit']
let toolChars = 0
console.log('\n── tool descriptions (без browser/mcp/plugins) ──')
for (const domain of domains) {
  const source = fs.readFileSync(path.join(root, 'src/shared/toolSchemas', `${domain}.ts`), 'utf8')
  const flat = source.replace(/^\s*\/\/.*$/gm, '')
  const parts = [...flat.matchAll(/\bdescription:\s*'((?:[^'\\]|\\.)*)'/g)].map(m => m[1].replace(/\\./g, '_'))
  const size = parts.join('').length
  toolChars += size
  console.log(`${String(size).padStart(5)}  ${domain}`)
}
console.log('──────────────────────────────────────────────')
console.log(`tool descriptions: ${toolChars} chars`)

if (print) {
  console.log('\n══════════ STATIC ══════════\n')
  console.log(parts.staticPart)
  console.log('\n══════════ DYNAMIC ══════════\n')
  console.log(parts.dynamicPart)
}
