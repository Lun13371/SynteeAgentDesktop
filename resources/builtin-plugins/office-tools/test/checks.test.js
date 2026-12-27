// checks.test.js — office_check: находки и безопасные автоисправления.
// Регрессия: объект шире слайда раньше только сдвигался (w оставалось 11 на
// слайде 10), и находка «выходит за границы» оставалась после fix.
// Запуск: node test/checks.test.js (cwd = папка плагина)

const fs = require('fs')
const os = require('os')
const path = require('path')
const { buildDocument } = require('../dist/lib/word/spec')
const { buildPresentation } = require('../dist/lib/ppt/spec')
const { checkFile } = require('../dist/lib/checks')

const TMP = path.join(os.tmpdir(), 'office-tools-checks-test')
let failures = 0
function check(name, cond, extra) {
  if (cond) console.log('  ok  ' + name)
  else { failures++; console.error('  FAIL ' + name + (extra !== undefined ? ' → ' + JSON.stringify(extra).slice(0, 300) : '')) }
}

async function main() {
  fs.rmSync(TMP, { recursive: true, force: true })
  fs.mkdirSync(TMP, { recursive: true })

  console.log('[1] Word: пустые абзацы и красная строка, автоисправление')
  const docx = path.join(TMP, 'doc.docx')
  const built = await buildDocument({
    page: { margins: { top: 2, right: 1.5, bottom: 2, left: 3 } },
    content: [
      { type: 'heading', level: 1, text: 'Введение' },
      { type: 'paragraph', indent: { firstLine: 0 }, text: 'Длинный абзац без красной строки — он нужен, чтобы проверка first_line_indent сработала на тексте длиннее шестидесяти символов.' },
      { type: 'paragraph', text: '' },
      { type: 'paragraph', text: '' },
    ],
  }, {})
  fs.writeFileSync(docx, built.buffer)

  const res = await checkFile(docx, {})
  const ids = res.findings.map(f => f.id)
  check('найдены пустые абзацы подряд', ids.includes('empty_paragraphs'), ids)
  check('найден абзац без красной строки', ids.includes('first_line_indent'), ids)
  check('находки помечены fixable', res.findings.filter(f => f.id === 'empty_paragraphs' || f.id === 'first_line_indent').every(f => f.fixable === true))

  const fixed = await checkFile(docx, { fix: true })
  check('fix вернул применённые правки', fixed.fixed && fixed.fixed.applied.length >= 2, fixed.fixed)
  const after = await checkFile(docx, {})
  check('после fix пустых абзацев подряд нет', !after.findings.some(f => f.id === 'empty_paragraphs'), after.findings.map(f => f.id))
  check('после fix красная строка на месте', !after.findings.some(f => f.id === 'first_line_indent'), after.findings.map(f => f.id))

  console.log('[2] PowerPoint: объект больше слайда — fix уменьшает и сдвигает')
  const pptx = path.join(TMP, 'deck.pptx')
  const pres = await buildPresentation({
    template: 'corporate-blue',
    slides: [
      { objects: [
        { type: 'text', text: 'Широкий заголовок, который не влезает в слайд', x: 0.8, y: 0.4, w: 11, h: 1.2, fontSize: 28, bold: true },
        { type: 'text', text: 'Нормальный блок', x: 0.8, y: 2, w: 5, h: 1, fontSize: 16 },
      ] },
    ],
  }, {})
  fs.writeFileSync(pptx, pres.buffer)

  const before = await checkFile(pptx, {})
  const oob = before.findings.find(f => f.id === 'ppt_out_of_bounds')
  check('найден объект за границей слайда', !!oob && oob.count >= 1, before.findings)
  const fixedPpt = await checkFile(pptx, { fix: true })
  check('fix подвинул/уменьшил объект', fixedPpt.fixed && fixedPpt.fixed.applied.some(a => /set_shape_position/.test(a)), fixedPpt.fixed)
  const afterPpt = await checkFile(pptx, {})
  check('после fix выхода за границы нет', !afterPpt.findings.some(f => f.id === 'ppt_out_of_bounds'), afterPpt.findings)

  console.log(failures ? '\nFAILED: ' + failures : '\nPASSED: все проверки checks.test.js прошли')
  process.exit(failures ? 1 : 0)
}

main().catch(e => { console.error(e); process.exit(1) })
