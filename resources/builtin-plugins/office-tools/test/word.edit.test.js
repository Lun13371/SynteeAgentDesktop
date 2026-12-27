// word.edit.test.js — новый движок правок .docx (Office Tools 2.0):
// адресуемые id, вставка блоков без пересборки, замена текста, форматирование,
// таблицы, страницы, колонтитулы, нулевые правки не перезаписывают файл.
// Запуск: node test/word.edit.test.js (cwd = папка плагина)

const fs = require('fs')
const path = require('path')
const AdmZip = require('adm-zip')
const { buildDocument } = require('../dist/lib/word/spec')
const { readDocument } = require('../dist/lib/word/read')
const { applyOps } = require('../dist/lib/word/edit')
const O = require('../dist/lib/word/ooxml')
const docstate = require('../dist/lib/core/docstate')
const { buildTestSpec, TMP_DIR, PNG_1X1 } = require('./word.test')

const EDIT_DOCX = path.join(TMP_DIR, 'word-edit.docx')

let failures = 0
function check(name, cond, extra) {
  if (cond) console.log('  ok  ' + name)
  else { failures++; console.error('  FAIL ' + name + (extra !== undefined ? ' → ' + JSON.stringify(extra) : '')) }
}

function xmlOf(docxPath, entry) {
  return new AdmZip(docxPath).readAsText(entry)
}

async function blocksOf(file) {
  return (await readDocument(file, 'blocks', { count: 200 })).blocks
}

async function main() {
  fs.mkdirSync(TMP_DIR, { recursive: true })

  console.log('[1] исходный документ и адресуемые id')
  const built = await buildDocument(buildTestSpec(), {})
  fs.writeFileSync(EDIT_DOCX, built.buffer)
  try { fs.unlinkSync(EDIT_DOCX + '.bak') } catch { /* нет старого бэкапа */ }
  await docstate.forget(EDIT_DOCX)

  const outline0 = await readDocument(EDIT_DOCX, 'outline')
  check('outline: есть заголовки с id', outline0.outline.length > 0 && outline0.outline.every(h => /^p\d+-[0-9a-f]{4}$/.test(h.id)), outline0.outline[0])
  check('outline: версия файла', /^[0-9a-f]{12}$/.test(outline0.version), outline0.version)
  const list0 = await blocksOf(EDIT_DOCX)
  const total0 = (await readDocument(EDIT_DOCX, 'blocks', { count: 1 })).total
  check('blocks: выдаются id и типы', list0.length > 0 && list0.every(b => b.id && b.type), list0.slice(0, 2))
  check('blocks: пагинация работает', total0 >= list0.length, { total0, list0: list0.length })

  const lastId = list0[list0.length - 1].id
  const heading2 = list0.find(b => b.type === 'heading' && b.level === 2)
  const para3 = list0.find(b => b.type === 'paragraph' && /Абзац с выравниванием/.test(b.text))

  console.log('[2] пакет правок: вставка + замена + таблица + формат + удаление')
  const res = await applyOps(EDIT_DOCX, [
    { op: 'insert_blocks', at: 'end', blocks: [
      { type: 'heading', level: 2, text: 'Приложение после правки' },
      { type: 'paragraph', text: 'Дописанный абзац через word_edit.' },
    ] },
    { op: 'replace_text', find: 'Конец документа', replace: 'Финал документа' },
    { op: 'insert_blocks', after: lastId, blocks: [
      { type: 'table', header: true, style: 'table-grid', rows: [
        [{ text: 'Новая' }, { text: 'таблица' }],
        [{ text: 'x', fill: 'FFF2CC' }, { text: 'y' }],
      ] },
    ] },
    { op: 'format', targets: [para3.id], textStyle: { bold: true, color: 'C00000' } },
    { op: 'delete_blocks', targets: [heading2.id] },
  ])

  check('изменения применены', res.changed === true)
  check('applied: 5 строк', Array.isArray(res.applied) && res.applied.length === 5, res.applied)
  check('applied: replace_text нашёл 1 замену', /replace_text .*: заменено 1/.test(res.applied[1]), res.applied[1])
  check('applied: insert_blocks', /insert_blocks/.test(res.applied[2]), res.applied[2])
  check('версия в истории сохранена', !!res.backup && fs.existsSync(res.backup.file))
  check('.bak рядом не создаётся', !fs.existsSync(EDIT_DOCX + '.bak'))

  console.log('[3] проверка результата чтением')
  const text = await readDocument(EDIT_DOCX, 'text')
  check('текст: замена применена', text.includes('Финал документа'), text.slice(-200))
  check('текст: старой фразы нет', !text.includes('Конец документа'))
  check('текст: дописанный абзац есть', text.includes('Дописанный абзац через word_edit.'))
  check('текст: новая таблица читается', text.includes('Новая') && text.includes('таблица'))
  const outline = await readDocument(EDIT_DOCX, 'outline')
  check('outline: новый заголовок на месте', outline.outline.some(h => h.text === 'Приложение после правки'), outline.outline)
  check('outline: удалённого заголовка нет', !outline.outline.some(h => h.text === heading2.text), { deleted: heading2.text, outline: outline.outline })
  check('stats: таблиц стало 2', outline.stats.tables === 2, outline.stats)
  const totalAfter = (await readDocument(EDIT_DOCX, 'blocks', { count: 1 })).total
  // +2 в конец, +1 таблица, -1 заголовок
  check('блоков стало исходное + 2', totalAfter === total0 + 2, { total0, totalAfter })

  console.log('[4] целостность нетронутого содержимого')
  const zip = new AdmZip(EDIT_DOCX)
  const docXml = zip.readAsText('word/document.xml')
  check('картинки не потеряны', zip.getEntries().some(e => /word\/media\//.test(e.entryName)), zip.getEntries().map(e => e.entryName).filter(n => /media/.test(n)))
  check('формулы/поля TOC не потеряны', docXml.includes('TOC') || docXml.includes('w:fldChar'), 'нет полей')
  check('колонтитулы не потеряны', zip.getEntries().some(e => /word\/header\d*\.xml/.test(e.entryName)))
  check('стили документа на месте', zip.readAsText('word/styles.xml').includes('Heading1'))
  check('формат абзаца применён (цвет C00000)', /<w:color w:val="C00000"\/>/.test(docXml))

  console.log('[5] нулевые правки не перезаписывают файл')
  const keepBlock = (await blocksOf(EDIT_DOCX)).find(b => /Финал документа/.test(b.text))
  const keepId = keepBlock.id
  const keepText = (await readDocument(EDIT_DOCX, 'block', { id: keepId })).text
  const bytesBefore = fs.readFileSync(EDIT_DOCX)
  const mtimeBefore = fs.statSync(EDIT_DOCX).mtimeMs
  const zero = await applyOps(EDIT_DOCX, [
    { op: 'replace_text', find: 'такой фразы точно нет', replace: 'x' },
    { op: 'set_text', target: keepId, text: keepText },
  ])
  check('changed === false', zero.changed === false, zero.applied)
  check('сообщение о 0 совпадений', /0 совпадений/.test(zero.applied[0]), zero.applied[0])
  check('файл не изменился (байты)', Buffer.compare(bytesBefore, fs.readFileSync(EDIT_DOCX)) === 0)
  check('файл не изменился (mtime)', fs.statSync(EDIT_DOCX).mtimeMs === mtimeBefore)
  check('новая версия в истории не создана', zero.backup === null)

  console.log('[6] ошибки: плохой id, неизвестная операция, пустой список')
  let threw = 0
  try { await applyOps(EDIT_DOCX, [{ op: 'delete_blocks', targets: ['p99-dead'] }]) } catch { threw++ }
  try { await applyOps(EDIT_DOCX, [{ op: 'no_such_op' }]) } catch { threw++ }
  try { await applyOps(EDIT_DOCX, []) } catch { threw++ }
  try { await applyOps(EDIT_DOCX, [{ op: 'delete_blocks', targets: [list0.find(b => b.type === 'table').id] }]) } catch { /* валидный id — не ошибка */ }
  check('3 ошибочных вызова бросили исключения', threw === 3, threw)

  console.log('[7] устаревшие id: файл изменился после чтения')
  // Чтение теперь фиксирует версию (touch), поэтому id берём ДО записи
  // «чужой» версии — имитация правки файла в Word после нашего чтения.
  const staleTargetId = (await blocksOf(EDIT_DOCX))[0].id
  await docstate.record(EDIT_DOCX, 'deadbeef0000')
  let staleErr = null
  try { await applyOps(EDIT_DOCX, [{ op: 'set_text', target: staleTargetId, text: 'x' }]) } catch (e) { staleErr = e.message }
  check('правка остановлена с понятной ошибкой', !!staleErr && /изменён после последнего чтения/.test(staleErr), staleErr)
  await docstate.forget(EDIT_DOCX)

  console.log('[8] set_text, insert before, table_*')
  let blocks = await blocksOf(EDIT_DOCX)
  const target = blocks.find(b => b.type === 'paragraph' && /Дописанный абзац/.test(b.text))
  await applyOps(EDIT_DOCX, [{ op: 'set_text', target: target.id, text: 'Заменённый текст абзаца.' }])
  let text2 = await readDocument(EDIT_DOCX, 'text')
  check('set_text заменил текст', text2.includes('Заменённый текст абзаца.') && !text2.includes('Дописанный абзац'))

  blocks = await blocksOf(EDIT_DOCX)
  const newPara = blocks.find(b => /Заменённый текст абзаца/.test(b.text))
  await applyOps(EDIT_DOCX, [{ op: 'insert_blocks', before: newPara.id, blocks: [{ type: 'paragraph', text: 'ВСТАВКА ПЕРЕД' }] }])
  blocks = await blocksOf(EDIT_DOCX)
  const idxInserted = blocks.findIndex(b => /ВСТАВКА ПЕРЕД/.test(b.text))
  check('insert before поставил абзац перед целевым', idxInserted >= 0 && /Заменённый текст/.test(blocks[idxInserted + 1].text), blocks.slice(idxInserted, idxInserted + 2))

  const tbl = blocks.filter(b => b.type === 'table').pop()
  const tblId = (await readDocument(EDIT_DOCX, 'blocks', { count: 200 })).blocks.find(b => b.id === tbl.id).id
  await applyOps(EDIT_DOCX, [
    { op: 'table_add_row', target: tblId, cells: ['Итого', '42'] },
    { op: 'table_set_cell', target: tblId, row: 0, col: 0, text: 'Заголовок A' },
  ])
  blocks = await blocksOf(EDIT_DOCX)
  const tbl2 = (await blocksOf(EDIT_DOCX)).filter(b => b.type === 'table').pop()
  const tblFull = await readDocument(EDIT_DOCX, 'block', { id: tbl2.id })
  check('table_add_row добавил строку', tblFull.rows === 3, tblFull.cells)
  check('table_set_cell изменил ячейку', tblFull.cells[0][0] === 'Заголовок A', tblFull.cells[0])

  console.log('[9] страница, колонтитулы, водяной знак, типографика')
  const resPage = await applyOps(EDIT_DOCX, [{ op: 'page', margins: { top: 1.11, bottom: 1.5 } }])
  check('applied: page', /page: margins/.test(resPage.applied[0]), resPage.applied)
  const afterXml = xmlOf(EDIT_DOCX, 'word/document.xml')
  const afterTop = /<w:pgMar[^>]*w:top="(\d+)"/.exec(afterXml)
  const afterBottom = /<w:pgMar[^>]*w:bottom="(\d+)"/.exec(afterXml)
  check('w:pgMar w:top ≈ 1.11 см (629 twips)', afterTop && Math.abs(Number(afterTop[1]) - 629) <= 2, afterTop && afterTop[1])
  check('w:pgMar w:bottom ≈ 1.5 см (850 twips)', afterBottom && Math.abs(Number(afterBottom[1]) - 850) <= 2, afterBottom && afterBottom[1])
  const fullP = await readDocument(EDIT_DOCX, 'full')
  check('full: spec.page.margins.top ≈ 1.11', fullP.spec.page && Math.abs(fullP.spec.page.margins.top - 1.11) < 0.02, fullP.spec.page)

  const resLayout = await applyOps(EDIT_DOCX, [
    { op: 'header_footer', which: 'footer', text: 'Отчёт', pageNumber: 'center' },
    { op: 'watermark', text: 'ЧЕРНОВИК', color: 'C00000', opacity: 0.3 },
    { op: 'typography', firstLineIndent: 'on', smartBreaks: true },
  ])
  check('applied: 3 layout-операции', resLayout.applied.length === 3, resLayout.applied)
  const zipAfter = new AdmZip(EDIT_DOCX)
  const headerXml = zipAfter.getEntries().filter(e => /^word\/header\d*\.xml$/.test(e.entryName)).map(e => zipAfter.readAsText(e.entryName)).join('')
  const footerXml = zipAfter.getEntries().filter(e => /^word\/footer\d*\.xml$/.test(e.entryName)).map(e => zipAfter.readAsText(e.entryName)).join('')
  check('watermark: v:shape в header xml', headerXml.includes('v:shape'))
  check('footer: текст и поле PAGE', footerXml.includes('Отчёт') && /instrText[^>]*> PAGE </.test(footerXml), footerXml.slice(0, 300))
  const resWm2 = await applyOps(EDIT_DOCX, [{ op: 'remove_watermark' }])
  check('applied: remove_watermark', /remove_watermark: удалено 1/.test(resWm2.applied[0]), resWm2.applied[0])
  check('watermark удалён из header', !new AdmZip(EDIT_DOCX).readAsText('word/header1.xml').includes('PowerPlusWaterMarkObject'))

  console.log('[10] документ остаётся читаемым и валидным')
  const textFinal = await readDocument(EDIT_DOCX, 'text')
  check('финальный документ читается', textFinal.includes('Заменённый текст абзаца') && textFinal.includes('ВСТАВКА ПЕРЕД'), textFinal.slice(0, 300))
  const finalScan = O.scanBody(xmlOf(EDIT_DOCX, 'word/document.xml'))
  check('сканирование финального XML работает', finalScan.blocks.length > 5, finalScan.blocks.length)
  check('стиль документа не сброшен (стили из исходника живы)', xmlOf(EDIT_DOCX, 'word/styles.xml').includes('Calibri'))

  if (failures) {
    console.error('\nFAILED: ' + failures + ' проверок не прошло')
    process.exit(1)
  }
  console.log('\nPASSED: все проверки word.edit.test.js прошли')
}

if (require.main === module) {
  main().catch((e) => {
    console.error('TEST ERROR:', e)
    process.exit(1)
  })
}

module.exports = { PNG_1X1 }
