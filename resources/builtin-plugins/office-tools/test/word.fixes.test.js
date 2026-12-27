// word.fixes.test.js — регрессии по отчёту «БАГИ Office Tools 2.0 (Word)».
// Запуск: node test/word.fixes.test.js (cwd = папка плагина)

const fs = require('fs')
const os = require('os')
const path = require('path')

const P = path.join(__dirname, '..', 'dist')
const { buildDocument } = require(P + '/lib/word/spec')
const { Package } = require(P + '/lib/core/ooxml')
const { readDocument } = require(P + '/lib/word/read')
const { applyOps } = require(P + '/lib/word/edit')
const { ommlToLatex, latexToMathElement } = require(P + '/lib/word/math')
const { validateWordSpec, validateWordBuffer } = require(P + '/lib/word/validate')
const { xmlWellFormed } = require(P + '/lib/core/validate')
const checks = require(P + '/lib/checks')
const docstate = require(P + '/lib/core/docstate')
const safefile = require(P + '/lib/core/safefile')
const bridge = require(P + '/lib/com/bridge')
const { buildWordScript } = require(P + '/lib/com/word')

const TMP = path.join(os.tmpdir(), 'office-tools-fixes-test')
fs.rmSync(TMP, { recursive: true, force: true })
fs.mkdirSync(TMP, { recursive: true })

let failed = 0
let passed = 0
function check(name, cond, extra) {
  if (cond) { passed++; console.log('  ok  ' + name) }
  else { failed++; console.error('  FAIL ' + name + (extra !== undefined ? ' → ' + JSON.stringify(extra).slice(0, 400) : '')) }
}

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
const pngPath = path.join(TMP, 'pic.png')
fs.writeFileSync(pngPath, PNG)
const readImage = async (p) => ({ base64: fs.readFileSync(p).toString('base64'), ext: 'png' })

async function docXmlOf(buf) { return Package.fromBuffer(buf).text('word/document.xml') }

async function main() {
  // ── [1] highlight: HEX → w:shd, именованный → w:highlight, мусор → ошибка
  console.log('[1] подсветка текста')
  {
    const built = await buildDocument({
      content: [
        { type: 'paragraph', runs: [
          { text: 'hex', highlight: 'D9E2F3' },
          { text: 'named', highlight: 'darkBlue' },
          { text: 'none', highlight: 'none' },
        ] },
      ],
    }, { readImage })
    const xml = await docXmlOf(built.buffer)
    check('HEX не попадает в w:highlight', !/<w:highlight w:val="D9E2F3"/i.test(xml))
    check('HEX превращается в w:shd fill=D9E2F3', /<w:shd[^>]*w:fill="D9E2F3"/.test(xml), (xml.match(/<w:shd[^>]*>/g) || []).slice(0, 3))
    check('именованный цвет → w:highlight darkBlue', /<w:highlight w:val="darkBlue"\/>/.test(xml))
    const v = validateWordBuffer(built.buffer, { mode: 'create' })
    check('проверка готового docx: ошибок нет', v.errors.length === 0, v.errors)

    let threw = null
    try {
      await buildDocument({ content: [{ type: 'paragraph', runs: [{ text: 'x', highlight: 'FFZZ00' }] }] }, { readImage })
    } catch (e) { threw = e.message }
    check('недопустимый highlight — понятная ошибка с путём', threw && /content\[0\]\.runs\[0\]\.highlight/.test(threw), threw && threw.slice(0, 200))
  }

  // ── [1b] правка существующего документа: HEX→shd, обратно named→highlight
  console.log('[1b] подсветка при правке')
  {
    const f = path.join(TMP, 'hl.docx')
    const built = await buildDocument({ content: [{ type: 'paragraph', text: 'Абзац для подсветки' }] }, { readImage })
    fs.writeFileSync(f, built.buffer)
    await docstate.forget(f)
    const b0 = await readDocument(f, 'blocks', {})
    const id = b0.blocks[0].id
    await applyOps(f, [{ op: 'style_text', target: id, find: 'Абзац', style: { highlight: 'FFE699' } }])
    let xml = await docXmlOf(fs.readFileSync(f))
    check('правка: HEX → w:shd, без w:highlight', /<w:shd[^>]*w:fill="FFE699"/.test(xml) && !/<w:highlight\b/.test(xml))
    const b1 = await readDocument(f, 'blocks', {})
    await applyOps(f, [{ op: 'style_text', target: b1.blocks[0].id, find: 'Абзац', style: { highlight: 'cyan' } }])
    xml = await docXmlOf(fs.readFileSync(f))
    check('правка: именованный → w:highlight, shd снят', /<w:highlight w:val="cyan"\/>/.test(xml) && !/<w:shd[^>]*w:fill="FFE699"/.test(xml))
  }

  // ── [2][3] формулы: pmatrix, cases
  console.log('[2][3] формулы')
  {
    const build = async (latex) => {
      const b = await buildDocument({ content: [{ type: 'math', latex }] }, { readImage })
      return (await docXmlOf(b.buffer)).match(/<m:oMath\b[\s\S]*?<\/m:oMath>/)[0]
    }
    const pm = await build('A = \\begin{pmatrix} a_{11} & a_{12} \\\\ a_{21} & a_{22} \\end{pmatrix}')
    const pmRows = [...pm.matchAll(/<m:mr>([\s\S]*?)<\/m:mr>/g)]
    check('pmatrix: 2 строки', pmRows.length === 2, pmRows.length)
    check('pmatrix: 2 колонки (по 2 ячейки m:e верхнего уровня)', pmRows.every(m => (m[1].match(/^<m:e>/g) || []).length === 2) || pmRows.every(m => (m[1].split('<m:e>').length - 1) >= 2))
    check('pmatrix: нет текста «endpmatrix»', !/>endpmatrix|>pmatrix|>begin/.test(pm))
    const cs = await build('f(x) = \\begin{cases} x^2, & x \\geq 0 \\\\ -x, & x < 0 \\end{cases}')
    const csRows = [...cs.matchAll(/<m:mr>([\s\S]*?)<\/m:mr>/g)]
    check('cases: 2 строки', csRows.length === 2, csRows.length)
    check('cases: только левая { (begChr="{", endChr="")', /<m:begChr m:val="\{"/.test(cs) && /<m:endChr m:val=""/.test(cs), cs.slice(0, 300))
    check('cases: в тексте нет «endcases»', !/>endcases/.test(cs))
    check('roundtrip pmatrix', ommlToLatex(pm).includes('\\begin{pmatrix}') && ommlToLatex(pm).includes('\\\\'), ommlToLatex(pm))
    check('roundtrip cases', ommlToLatex(cs).includes('\\begin{cases}') && ommlToLatex(cs).includes('\\end{cases}'), ommlToLatex(cs))
    const el = latexToMathElement('\\begin{pmatrix} 1 & 2 \\\\ 3 & 4 \\end{pmatrix}')
    check('latexToMathElement не падает', !!el)
    // без пробелов тоже работает
    const tight = await build('\\begin{pmatrix}1&2\\\\3&4\\end{pmatrix}')
    check('pmatrix без пробелов: 2 строки', [...tight.matchAll(/<m:mr>/g)].length === 2)
  }

  // ── [13] mathText в word_read
  console.log('[13] формула читается как LaTeX')
  {
    const f = path.join(TMP, 'math-read.docx')
    const built = await buildDocument({
      content: [
        { type: 'math', latex: 'x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}' },
        { type: 'paragraph', runs: [{ text: 'inline ' }, { math: 'E = mc^2' }, { text: ' tail' }] },
      ],
    }, { readImage })
    fs.writeFileSync(f, built.buffer)
    await docstate.forget(f)
    const blocks = await readDocument(f, 'blocks', {})
    const mb = blocks.blocks.find(x => x.math)
    check('blocks: mathText содержит \\frac', mb && /\\frac/.test(mb.mathText || ''), mb)
    const one = await readDocument(f, 'block', { id: mb.id })
    check('block: mathText и runs.math', /\\frac/.test(one.mathText || '') && (one.runs || []).some(r => r.math && /\\frac/.test(r.text)), one)
    const s = await readDocument(f, 'search', { query: 'sqrt' })
    check('search находит формулу по LaTeX', s.total >= 1, s)
  }

  // ── [4] docstate: чтение фиксирует версию, внешняя правка разблокирует
  console.log('[4] версии документа')
  {
    const f = path.join(TMP, 'ver.docx')
    const built = await buildDocument({ content: [{ type: 'paragraph', text: 'Первый абзац' }, { type: 'paragraph', text: 'Второй абзац' }] }, { readImage })
    fs.writeFileSync(f, built.buffer)
    await docstate.forget(f)
    const r1 = await readDocument(f, 'blocks', {})
    const cur1 = await docstate.current(f)
    check('после чтения версия записана', cur1 && cur1.version === r1.version, { cur: cur1 && cur1.version, r: r1.version })
    // «внешнее» сохранение: меняем байты файла
    const buf = fs.readFileSync(f)
    const xml = Package.fromBuffer(buf).text('word/document.xml').replace('Первый абзац', 'Первый абзац (правка из Word)')
    const pkg = Package.fromBuffer(buf); pkg.set('word/document.xml', xml); fs.writeFileSync(f, pkg.toBuffer())
    let err1 = null
    try { await applyOps(f, [{ op: 'set_text', target: r1.blocks[0].id, text: 'x' }]) } catch (e) { err1 = e.message }
    check('после внешней правки старая версия отклоняется', !!err1 && /изменён после последнего чтения/.test(err1), err1)
    // перечитываем и правим — должно сработать (раньше тут был вечный отказ)
    const r2 = await readDocument(f, 'blocks', {})
    check('повторное чтение видит новую версию', r2.version !== r1.version)
    let err2 = null
    let ok2 = false
    try { const res = await applyOps(f, [{ op: 'set_text', target: r2.blocks[0].id, text: 'Работает после перечитывания' }]); ok2 = res.changed } catch (e) { err2 = e.message }
    check('правка после перечитывания проходит', ok2 && !err2, err2)
    const r3 = await readDocument(f, 'text', {})
    check('режим text тоже фиксирует версию', (await docstate.current(f)).version === safefile.versionOf(fs.readFileSync(f)))
  }

  // ── [7] водяной знак во все варианты колонтитулов (создание и правка)
  console.log('[7] водяной знак')
  {
    const f = path.join(TMP, 'wm.docx')
    const built = await buildDocument({
      page: { differentFirstPage: true, evenAndOdd: true, watermark: { text: 'ДЕМО', color: 'C0C0C0', opacity: 0.3 } },
      header: { blocks: [{ type: 'paragraph', text: 'Колонтитул' }] },
      content: [{ type: 'paragraph', text: 'Текст' }],
    }, { readImage })
    fs.writeFileSync(f, built.buffer)
    const pkg = Package.fromBuffer(fs.readFileSync(f))
    const docXml = pkg.text('word/document.xml')
    const refs = [...docXml.matchAll(/<w:headerReference[^>]*>/g)].map(m => m[0])
    check('создание: ссылки default/first/even', /w:type="default"/.test(refs.join()) && /w:type="first"/.test(refs.join()) && /w:type="even"/.test(refs.join()), refs)
    const headers = pkg.names().filter(n => /^word\/header\d+\.xml$/.test(n))
    check('создание: водяной знак во всех колонтитулах', headers.length === 3 && headers.every(h => /PowerPlusWaterMarkObject/.test(pkg.text(h))), headers)

    const f2 = path.join(TMP, 'wm-edit.docx')
    const b2 = await buildDocument({
      page: { differentFirstPage: true },
      header: { blocks: [{ type: 'paragraph', text: 'Верх' }] },
      content: [{ type: 'paragraph', text: 'Текст' }],
    }, { readImage })
    fs.writeFileSync(f2, b2.buffer)
    await docstate.forget(f2)
    await readDocument(f2, 'outline', {})
    const res = await applyOps(f2, [{ op: 'watermark', text: 'ЧЕРНОВИК' }])
    const pkg2 = Package.fromBuffer(fs.readFileSync(f2))
    const hs2 = pkg2.names().filter(n => /^word\/header\d+\.xml$/.test(n))
    check('правка: знак и в default, и в first', hs2.filter(h => /PowerPlusWaterMarkObject/.test(pkg2.text(h))).length === hs2.length && hs2.length >= 2, { applied: res.applied, hs2 })
  }

  // ── [8] картинки: уникальные docPr id, имя, alt
  console.log('[8] изображения')
  {
    const built = await buildDocument({
      content: [
        { type: 'image', path: pngPath, width: 20, height: 20 },
        { type: 'image', path: pngPath, width: 20, height: 20, alt: 'Схема процесса' },
        { type: 'image', path: pngPath, width: 20, height: 20 },
      ],
    }, { readImage })
    const xml = await docXmlOf(built.buffer)
    const docPr = [...xml.matchAll(/<wp:docPr[^>]*>/g)].map(m => m[0])
    const ids = docPr.map(t => (/ id="(\d+)"/.exec(t) || [])[1])
    check('docPr id уникальны (1,2,3)', new Set(ids).size === 3, ids)
    check('docPr name заполнены', docPr.every(t => /name="Рисунок \d+"/.test(t)), docPr)
    check('docPr descr берётся из alt', /descr="Схема процесса"/.test(docPr[1] || ''), docPr[1])
    const v = validateWordBuffer(built.buffer, { mode: 'create' })
    check('валидатор не видит дублей docPr', !v.errors.some(e => e.code === 'DUPLICATE_DOCPR'), v.errors)
  }

  // ── [9] заголовок оглавления не глава
  console.log('[9] оглавление')
  {
    const built = await buildDocument({
      content: [
        { type: 'heading', level: 1, text: 'Введение' },
        { type: 'toc', title: 'СОДЕРЖАНИЕ', levels: 2 },
        { type: 'heading', level: 1, text: 'Заключение' },
      ],
    }, { readImage })
    const xml = await docXmlOf(built.buffer)
    check('стиль TOCHeading у «СОДЕРЖАНИЕ»', /w:val="TOCHeading"/.test(xml))
    check('«СОДЕРЖАНИЕ» не Heading1', !/<w:pStyle w:val="Heading1"\/>(?:(?!<\/w:p>).)*СОДЕРЖАНИЕ/s.test(xml))
    check('outline без «СОДЕРЖАНИЕ»', built.outline.length === 2 && !built.outline.some(h => /СОДЕРЖАНИЕ/.test(h.text)), built.outline)
  }

  // ── [12] соседние таблицы разлепляются
  console.log('[12] соседние таблицы')
  {
    const built = await buildDocument({
      content: [
        { type: 'table', rows: [[{ text: 'A' }]] },
        { type: 'table', rows: [[{ text: 'B' }]] },
      ],
    }, { readImage })
    const xml = await docXmlOf(built.buffer)
    check('между таблицами вставлен абзац-разделитель', !/<\/w:tbl>\s*<w:tbl[\s>]/.test(xml) && /w:vanish\/>/.test(xml))
    // правка: удаление абзаца между таблицами не склеивает их
    const f = path.join(TMP, 'tbls.docx')
    const b2 = await buildDocument({
      content: [
        { type: 'table', rows: [[{ text: 'T1' }]] },
        { type: 'paragraph', text: 'Между таблицами' },
        { type: 'table', rows: [[{ text: 'T2' }]] },
      ],
    }, { readImage })
    fs.writeFileSync(f, b2.buffer)
    await docstate.forget(f)
    const blocks = await readDocument(f, 'blocks', {})
    const mid = blocks.blocks.find(b => /Между таблицами/.test(b.text))
    await applyOps(f, [{ op: 'delete_blocks', targets: [mid.id] }])
    const xml2 = await docXmlOf(fs.readFileSync(f))
    check('после удаления абзаца таблицы разлеплены', !/<\/w:tbl>\s*<w:tbl[\s>]/.test(xml2))
  }

  // ── [10][11] office_check: безопасные находки и точечные исправления
  console.log('[10][11] office_check')
  {
    const f = path.join(TMP, 'check.docx')
    const long = 'Это достаточно длинный абзац основного текста, чтобы проверка красной строки вообще обратила на него внимание.'
    const built = await buildDocument({
      page: { margins: { top: 2, right: 1.5, bottom: 2, left: 3 } },
      content: [
        { type: 'paragraph', alignment: 'center', text: long }, // подпись по центру — не трогаем
        { type: 'paragraph', indent: { left: 720, hanging: 360 }, text: long }, // висячий отступ — не трогаем
        { type: 'paragraph', indent: { firstLine: 0 }, text: long }, // реальный дефект
        { type: 'paragraph', text: '' },
        { type: 'paragraph', text: '' },
        { type: 'paragraph', text: 'Разделитель' },
        { type: 'paragraph', text: '' },
        { type: 'paragraph', text: '' },
      ],
    }, { readImage })
    fs.writeFileSync(f, built.buffer)
    await docstate.forget(f)
    const res = await checks.checkFile(f, {})
    const fli = res.findings.find(x => x.id === 'first_line_indent')
    check('first_line_indent: только 1 настоящий дефект', fli && fli.count === 1, fli && fli.items)
    const ep = res.findings.find(x => x.id === 'empty_paragraphs')
    check('empty_paragraphs: найдены 2 серии по 2 абзаца', ep && ep.count === 4, ep && ep.items)

    // dryRun: файл не меняется, есть план
    const before = fs.readFileSync(f)
    const plan = await checks.checkFile(f, { fix: true, dryRun: true })
    check('dryRun: файл не изменён', Buffer.compare(before, fs.readFileSync(f)) === 0)
    check('dryRun: план не пуст', plan.plan && plan.plan.plan && plan.plan.plan.length >= 1, plan.plan)

    // only: чиним только пустые абзацы
    const onlyEmpty = await checks.checkFile(f, { fix: true, only: ['empty_paragraphs'] })
    check('only: пустые исправлены, красная строка осталась', onlyEmpty.findings.some(x => x.id === 'first_line_indent') && !onlyEmpty.findings.some(x => x.id === 'empty_paragraphs'), onlyEmpty.findings.map(x => x.id))

    // полный фикс + повторная проверка
    const full = await checks.checkFile(f, { fix: true })
    check('после fix: находок нет / только неустранимые', !full.findings.some(x => x.id === 'first_line_indent' || x.id === 'empty_paragraphs'), full.findings)
    check('после fix: есть сводка before/after', full.before && full.summary, { before: full.before && full.before.summary, after: full.summary })
    // обе серии: по одному абзацу осталось; центрированный и висячий не тронуты
    const docXml = await docXmlOf(fs.readFileSync(f))
    const scan = require(P + '/lib/word/ooxml').scanBody(docXml)
    const emptyLeft = scan.blocks.filter(b => b.type === 'paragraph' && !b.text.trim() && !/<w:vanish\b/.test(docXml.slice(b.start, b.end))).length
    // После двух проходов остаётся: пустой абзац из середины (один из серии)
    // + серия в конце схлопнута до одного и затем удалена как хвостовая.
    check('пустые абзацы схлопнуты (остался 1 в середине)', emptyLeft === 1, emptyLeft)
    const centered = scan.blocks.find(b => b.alignment === 'center')
    check('центрированному абзацу красная строка не поставлена', !centered || !/w:firstLine="\d+"/.test(docXml.slice(centered.start, centered.end)))
  }

  // ── служебный абзац и поля: не пустые
  console.log('[11b] поля и служебные абзацы')
  {
    const f = path.join(TMP, 'fields.docx')
    const built = await buildDocument({
      content: [
        { type: 'toc', title: 'СОДЕРЖАНИЕ', levels: 2 },
        { type: 'heading', level: 1, text: 'Глава' },
        { type: 'paragraph', text: 'Текст' },
      ],
    }, { readImage })
    fs.writeFileSync(f, built.buffer)
    await docstate.forget(f)
    const res = await checks.checkFile(f, {})
    check('поле TOC не считается пустыми абзацами', !res.findings.some(x => x.id === 'empty_paragraphs'), res.findings)
    // поле с пустыми абзацами внутри (как результат TOC) — не трогаем
    const pkg = Package.fromBuffer(fs.readFileSync(f))
    let xml = pkg.text('word/document.xml')
    const fieldXml = '<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> TOC \\o "1-2" </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r></w:p>'
      + '<w:p></w:p><w:p></w:p>'
      + '<w:p><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>'
    xml = xml.replace('</w:body>', fieldXml + '</w:body>')
    pkg.set('word/document.xml', xml)
    fs.writeFileSync(f, pkg.toBuffer())
    await docstate.forget(f)
    const res2 = await checks.checkFile(f, {})
    check('пустые абзацы внутри поля TOC не флагаются', !res2.findings.some(x => x.id === 'empty_paragraphs'), res2.findings.map(x => x.id))
  }

  // ── валидация пакета и XML
  console.log('[6] валидация результата')
  {
    const built = await buildDocument({ content: [{ type: 'paragraph', text: 'Текст' }] }, { readImage })
    check('собранный docx валиден', safefile.verify(built.buffer, 'docx').ok)
    const withBad = Package.fromBuffer(built.buffer)
    withBad.set('word/document.xml', withBad.text('word/document.xml').replace('</w:document>', '<w:p><w:r><w:rPr><w:highlight w:val="D9E2F3"/></w:rPr><w:t>x</w:t></w:r></w:p></w:document>'))
    const v = validateWordBuffer(withBad.toBuffer(), { mode: 'create' })
    check('HEX в готовом XML ловится валидатором', v.errors.some(e => e.code === 'BAD_HIGHLIGHT'), v.errors.map(e => e.code))
    const vEdit = validateWordBuffer(withBad.toBuffer(), { mode: 'edit' })
    check('в edit-режиме — только предупреждение', vEdit.errors.length === 0 && vEdit.warnings.some(w => w.code === 'BAD_HIGHLIGHT'), vEdit.warnings.map(w => w.code))
    const broken = Package.fromBuffer(built.buffer)
    broken.set('word/document.xml', broken.text('word/document.xml').replace('</w:body>', ''))
    check('незакрытый тег ловится', !safefile.verify(broken.toBuffer(), 'docx').ok)
    check('xmlWellFormed: битый → ошибка', !xmlWellFormed('<a><b></a>').ok && xmlWellFormed('<a b="1"><c/></a>').ok)
    const specBad = validateWordSpec({ content: [{ type: 'heading', level: 9, text: 'x' }, { type: 'math', latex: '\\frac{a}{b' }] })
    check('validateWordSpec ловит уровень и скобку', specBad.errors.length >= 2, specBad.errors)
  }

  // ── COM: скрипт с гарантированным закрытием и понятным результатом
  console.log('[5] COM-скрипты')
  {
    const s = buildWordScript({ path: "C:\\x\\'quoted.docx", body: ['$doc.Fields.Update() | Out-Null'], result: '@{ success = $true }' })
    check('экранирование кавычек пути', s.includes("C:\\\\x\\\\''quoted.docx") || s.includes("''quoted.docx"), s.split('\n')[1])
    check('DisplayAlerts = 0', s.includes('$word.DisplayAlerts = 0'))
    check('finally закрывает документ и Quit(0)', /finally \{[\s\S]*Open/.test(s) && s.includes('$doc.Close(0)') && s.includes('$word.Quit(0)'))
    check('ReleaseComObject + GC', s.includes('ReleaseComObject($word)') && s.includes('[GC]::Collect()'))
    check('этапы create/open/run для понятной ошибки', s.includes("$stage = 'open'") && s.includes("$stage = 'run'") && s.includes('Emit-Fail $stage $_'))
    check('exit только после finally', s.lastIndexOf('if (-not $ok) { exit 1 }') > s.lastIndexOf('finally'))
    check('kill только невидимых новых WINWORD', s.includes('MainWindowTitle') && s.includes('$beforeWord -notcontains $p.Id'))
    const json = Buffer.from(JSON.stringify({ success: false, stage: 'open', message: 'Файл повреждён.' }), 'utf8').toString('base64')
    const parsed = bridge.parseResult({ stdout: 'OT_RESULT ' + json + '\r\n', stderr: '', code: 1 })
    check('parseResult: base64 JSON → объект', parsed && parsed.success === false && parsed.message === 'Файл повреждён.', parsed)
    check('parseResult: legacy ERR', (bridge.parseResult({ stdout: 'ERR: boom', stderr: '', code: 1 }) || {}).message === 'boom')
    check('parseResult: legacy OK', (bridge.parseResult({ stdout: 'OK:3', stderr: '', code: 0 }) || {}).success === true)
    let thrown = null
    try { bridge.assertOk({ stdout: 'OT_RESULT ' + json, stderr: '', code: 1, result: parsed }, 'Word update fields') } catch (e) { thrown = e.message }
    check('assertOk: текст ошибки с этапом', thrown && /Файл повреждён\./.test(thrown) && /этап: open/.test(thrown), thrown)
  }

  console.log(failed ? '\nFAILED: ' + failed + ' / ' + (passed + failed) : '\nPASSED: ' + passed + ' проверок word.fixes.test.js')
  process.exit(failed ? 1 : 0)
}

main().catch(e => { console.error(e); process.exit(1) })
