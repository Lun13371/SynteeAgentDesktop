// word.ooxml.test.js — точечные правки WordprocessingML: поиск блоков по id,
// замена текста в абзаце с несколькими runs, форматирование фрагмента,
// таблицы, свойства страницы, колонтитулы. Документ не пересобирается.
// Запуск: node test/word.ooxml.test.js (cwd = папка плагина)

const fs = require('fs')
const path = require('path')
const { buildDocument } = require('../dist/lib/word/spec')
const O = require('../dist/lib/word/ooxml')
const { Package } = require('../dist/lib/core/ooxml')
const X = require('../dist/lib/core/xml')

const TMP = path.join(__dirname, '.tmp')

let failures = 0
function check(name, cond, extra) {
  if (cond) console.log('  ok  ' + name)
  else { failures++; console.error('  FAIL ' + name + (extra !== undefined ? ' → ' + JSON.stringify(extra) : '')) }
}

function testSpec() {
  return {
    page: { size: 'a4', margins: { top: 2, right: 1.5, bottom: 2, left: 3 } },
    header: { blocks: [{ type: 'paragraph', text: 'Колонтитул документа' }] },
    content: [
      { type: 'heading', level: 1, text: 'Введение' },
      {
        type: 'paragraph',
        runs: [
          { text: 'Выполнил студент группы ' },
          { text: 'ИСП-21', bold: true },
          { text: ' Иванов Иван Иванович.' },
        ],
      },
      { type: 'paragraph', text: 'Второй абзац с обычным текстом и словом яблоко.' },
      {
        type: 'table',
        header: true,
        rows: [
          [{ text: 'Показатель' }, { text: 'Значение' }],
          [{ text: 'Выручка' }, { text: '15000' }],
          [{ text: 'Расход' }, { text: '9000' }],
        ],
      },
      { type: 'paragraph', text: 'Текст после таблицы.' },
    ],
  }
}

async function main() {
  fs.mkdirSync(TMP, { recursive: true })
  const file = path.join(TMP, 'word-ooxml.docx')
  const built = await buildDocument(testSpec(), {})
  fs.writeFileSync(file, built.buffer)

  const pkg = Package.fromFile(file)
  const docXml = pkg.text('word/document.xml')
  const scan = O.scanBody(docXml)
  const blocks = scan.blocks

  console.log('[1] сканирование: id, типы, структура')
  check('найдено 5 блоков (заголовок, 2 абзаца, таблица, абзац)', blocks.length === 5, blocks.map(b => b.type))
  check('первый блок — заголовок Heading1', blocks[0].type === 'heading' && blocks[0].heading === 1 && blocks[0].style === 'Heading1', blocks[0])
  check('id имеет вид p<номер>-<хеш>', /^p0-[0-9a-f]{4}$/.test(blocks[0].id), blocks[0].id)
  check('таблица распознана', blocks[3].type === 'table' && blocks[3].rows === 3 && blocks[3].cols === 2, { rows: blocks[3].rows, cols: blocks[3].cols })
  check('текст абзаца с runs склеен', blocks[1].text === 'Выполнил студент группы ИСП-21 Иванов Иван Иванович.', blocks[1].text)
  check('блок находится по id', O.findBlock(scan, blocks[3].id).item.index === 3)
  let threw = false
  try { O.findBlock(scan, 'p99-dead') } catch { threw = true }
  check('несуществующий id → понятная ошибка', threw)

  console.log('[2] замена текста внутри абзаца с несколькими runs')
  const para2 = docXml.slice(blocks[1].start, blocks[1].end)
  const r1 = O.replaceInParagraph(para2, 'ИСП-21', 'ИСП-22', true)
  check('одна замена', r1.count === 1, r1.count)
  check('текст заменён', O.paragraphText(r1.xml).includes('ИСП-22') && !O.paragraphText(r1.xml).includes('ИСП-21'))
  check('жирное выделение группы сохранилось', /<w:b\/>[\s\S]{0,80}ИСП-22/.test(r1.xml) || /ИСП-22[\s\S]{0,40}<w:b\/>/.test(r1.xml))
  check('оформление остальных run не тронуто (без новых w:b)', (r1.xml.match(/<w:b\/>/g) || []).length === 1, (r1.xml.match(/<w:b\/>/g) || []).length)

  // фраза, разбитая на два runs: «группы ИСП-21»
  const r2 = O.replaceInParagraph(para2, 'группы ИСП-21', 'группы ИСП-22', true)
  check('замена фразы через границу runs', r2.count === 1 && O.paragraphText(r2.xml).includes('группы ИСП-22'), O.paragraphText(r2.xml))

  const r3 = O.replaceInParagraph(para2, 'нет такого', 'x', true)
  check('нет совпадений → count 0 и XML не изменён', r3.count === 0 && r3.xml === para2)

  console.log('[3] замена всего текста абзаца')
  const para3 = docXml.slice(blocks[2].start, blocks[2].end)
  const r4 = O.setParagraphText(para3, 'Новый текст абзаца целиком.')
  check('текст заменён полностью', O.paragraphText(r4) === 'Новый текст абзаца целиком.')
  check('абзац остался одним абзацем', (r4.match(/<w:p\b/g) || []).length === 1)

  console.log('[4] свойства абзаца')
  let styled = O.applyParagraphProps(para3, { alignment: 'center', indent: { firstLine: 720, left: 360 }, spacing: { before: 240, after: 120, lineHeight: 1.5 } })
  check('выравнивание center', /<w:jc w:val="center"\/>/.test(styled))
  check('отступы абзаца', /<w:ind[^>]*w:firstLine="720"/.test(styled) && /<w:ind[^>]*w:left="360"/.test(styled))
  check('межстрочный 1.5 → line=360', /<w:spacing[^>]*w:line="360"/.test(styled), styled.slice(0, 400))
  check('порядок pPr: spacing до jc', styled.indexOf('<w:spacing') < styled.indexOf('<w:jc'), styled.slice(0, 300))
  styled = O.applyParagraphProps(styled, { alignment: 'justify' })
  check('justify → both, без дублей w:jc', (styled.match(/<w:jc\b/g) || []).length === 1 && /<w:jc w:val="both"\/>/.test(styled))
  styled = O.applyParagraphProps(styled, { pStyle: 'Heading2', keepNext: true })
  check('pStyle применён', /<w:pStyle w:val="Heading2"\/>/.test(styled))
  check('pStyle идёт первым в pPr', /<w:pPr><w:pStyle/.test(styled), styled.slice(0, 120))

  console.log('[5] форматирование фрагмента текста')
  const s1 = O.styleRuns(para2, 'Иванов', { bold: true, color: 'FF0000' })
  check('фрагмент найден один раз', s1.count === 1, s1.count)
  check('точное форматирование (run с одним w:t)', s1.precise === true)
  const styledRun = safeRun(s1.xml, 'Иванов')
  check('нужный фрагмент получил bold+color', styledRun && /<w:b\/>/.test(styledRun) && /<w:color w:val="FF0000"\/>/.test(styledRun), styledRun)
  check('текст абзаца не изменился', O.paragraphText(s1.xml).startsWith('Выполнил студент группы ИСП-21'))
  const s2 = O.styleRuns(para2, 'ИСП-21', { italic: true })
  check('стиль добавился к существующему bold', /<w:b\/>/.test(safeRun(s2.xml, 'ИСП-21') || '') && /<w:i\/>/.test(safeRun(s2.xml, 'ИСП-21') || ''), safeRun(s2.xml, 'ИСП-21'))
  check('соседний run без изменений', !/<w:i\/>[\s\S]{0,60}Иванов/.test(s2.xml))

  console.log('[6] таблицы')
  const tbl = docXml.slice(blocks[3].start, blocks[3].end)
  const t1 = O.cellTextAt(tbl, 1, 1, '18000')
  check('текст ячейки заменён', O.tableGrid(t1).rows[1].cells[1].text === '18000', O.tableGrid(t1).rows[1].cells.map(c => c.text))
  check('остальные ячейки не тронуты', O.tableGrid(t1).rows[0].cells[0].text === 'Показатель')
  const t2 = O.addTableRow(tbl, ['Итого', '27000'], 3).xml
  check('строка добавлена', O.tableGrid(t2).rows.length === 4 && O.tableGrid(t2).rows[3].cells[0].text === 'Итого', O.tableGrid(t2).rows.map(r => r.cells.map(c => c.text)))
  check('оформление таблицы сохранено (границы)', /<w:tblBorders>/.test(t2))
  const t3 = O.deleteTableRow(tbl, 2)
  check('строка удалена', O.tableGrid(t3).rows.length === 2)
  const t4 = O.mergeCells(tbl, 0, 0, 0, 1)
  check('горизонтальное объединение: gridSpan и одна ячейка', /<w:gridSpan w:val="2"\/>/.test(t4) && O.tableGrid(t4).rows[0].cells.length === 1, O.tableGrid(t4).rows[0].cells.length)
  const t5 = O.mergeCells(tbl, 0, 0, 1, 0)
  check('вертикальное объединение: vMerge restart/continue', /<w:vMerge w:val="restart"\/>/.test(t5) && /<w:vMerge\/>/.test(t5), t5.slice(0, 300))

  console.log('[7] свойства страницы')
  const sectEl = scan.sectPr.xml
  const page0 = O.readPageProps(sectEl)
  check('прочитаны поля', page0.margins && page0.margins.left === 3 && page0.margins.right === 1.5, page0)
  check('формат a4', page0.size === 'a4', page0.size)
  const sect2 = O.applyPageProps(sectEl, { orientation: 'landscape', margins: { top: 1, bottom: 1 } })
  const page2 = O.readPageProps(sect2)
  check('альбомная ориентация', page2.orientation === 'landscape')
  check('новые поля применились, старые сохранены', page2.margins.top === 1 && page2.margins.left === 3, page2.margins)
  check('pgSz не продублирован', (sect2.match(/<w:pgSz\b/g) || []).length === 1)

  console.log('[8] колонтитулы')
  const pkg2 = Package.fromFile(file)
  const doc2 = pkg2.text('word/document.xml')
  const scan2 = O.scanBody(doc2)
  const hf = O.ensureHeaderFooterPart(pkg2, scan2.sectPr.xml, 'header')
  check('существующий header найден', hf.created === false && /Колонтитул документа/.test(hf.xml), hf.part)
  const newHdr = O.setPartText(hf.xml, 'Новый колонтитул')
  check('текст колонтитула заменён', /Новый колонтитул/.test(newHdr) && !/Колонтитул документа/.test(newHdr), newHdr)
  const withField = O.addPageNumberField(newHdr, 'center')
  check('поле PAGE добавлено', /instrText[^>]*> PAGE </.test(withField) && (withField.match(/<w:p[ >]/g) || []).length === 2, withField)
  const fresh = O.ensureHeaderFooterPart(pkg2, '<w:sectPr></w:sectPr>', 'footer')
  check('отсутствующий footer создаётся', fresh.created === true && /<w:ftr /.test(fresh.xml) && /<w:footerReference\b/.test(fresh.newSectXml), fresh.part)

  console.log(failures ? '\nFAILED: ' + failures : '\nPASSED: все проверки word.ooxml.test.js прошли')
  process.exit(failures ? 1 : 0)
}

/** XML первого <w:r>, в тексте которого есть needle. */
function safeRun(pXml, needle) {
  for (const r of X.elements(pXml, 'w:r')) {
    if (O.paragraphText(r.xml).includes(needle)) return r.xml
  }
  return null
}

main().catch(e => { console.error(e); process.exit(1) })
