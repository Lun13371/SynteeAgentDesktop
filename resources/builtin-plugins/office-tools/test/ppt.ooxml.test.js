// ppt.ooxml.test — новые XML-операции ppt_edit и устойчивые id ppt_read:
// move вперёд/назад, find_replace по разбитым run, slide-фильтр, 0-совпадений,
// заметки в 2 абзаца, delete_slide с чисткой сирот, add_slide, duplicate_slide,
// set_text/set_shape_position/set_background, id из read → адресация фигуры.
const fs = require('fs')
const path = require('path')
const nodePath = require('path')
const AdmZip = require('adm-zip')
const { buildPresentation } = require('../dist/lib/ppt/spec')
const { readPresentation, listShapes } = require('../dist/lib/ppt/read')
const { applyOps } = require('../dist/lib/ppt/edit')

const TMP = path.join(__dirname, '.tmp')
fs.mkdirSync(TMP, { recursive: true })

let passed = 0
let failed = 0
function ok(cond, label) {
  if (cond) { passed++; console.log('  ok: ' + label) }
  else { failed++; console.log('  FAIL: ' + label) }
}

const RED_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

/** Все внутренние связи пакета, ведущие в несуществующие части. */
function danglingRels(zip) {
  const bad = []
  for (const e of zip.getEntries()) {
    const name = e.entryName
    if (!name.endsWith('.rels')) continue
    const xml = zip.readAsText(name)
    const re = /<Relationship\b[^>]*>/g
    let m
    while ((m = re.exec(xml))) {
      const tag = m[0]
      if (/TargetMode="External"/.test(tag)) continue
      const target = (/Target="([^"]*)"/.exec(tag) || [])[1] || ''
      const base = name.slice(0, -'.rels'.length)
      const i = base.lastIndexOf('/_rels/')
      const owner = i >= 0 ? base.slice(0, i + 1) + base.slice(i + '/_rels/'.length) : ''
      const ownerDir = owner.includes('/') ? owner.slice(0, owner.lastIndexOf('/') + 1) : ''
      const part = target.startsWith('/') ? target.slice(1) : nodePath.posix.normalize(nodePath.posix.join(ownerDir, target))
      if (!zip.getEntry(part)) bad.push(name + ' → ' + part)
    }
  }
  return bad
}

function slideTexts(file) {
  return readPresentation(file, 'slides').slides.map((s) => (s.texts || []).join(' | '))
}

async function buildDeck(file) {
  const spec = {
    layout: '16x9',
    slides: [
      {
        notes: 'Заметки первого слайда',
        objects: [
          {
            type: 'text',
            x: 0.5, y: 0.5, w: 9, h: 1,
            runs: [
              { text: 'Разбитый ', options: { bold: true, color: 'FF0000', fontSize: 32 } },
              { text: 'текст', options: { italic: true, color: '00FF00', fontSize: 32 } },
            ],
          },
        ],
      },
      {
        notes: 'Заметки второго слайда',
        objects: [
          { type: 'text', text: 'Второй слайд', x: 0.5, y: 0.3, w: 9, h: 0.6, options: { fontSize: 28 } },
          { type: 'chart', chartType: 'bar', data: [{ name: 'S', labels: ['A', 'B'], values: [1, 2] }], x: 0.5, y: 1.2, w: 5, h: 2.5 },
          { type: 'image', data: RED_PNG, x: 6, y: 1.2, w: 2, h: 1.5 },
        ],
      },
      {
        objects: [
          { type: 'text', text: 'Третий слайд', x: 0.5, y: 0.3, w: 9, h: 0.6, options: { fontSize: 28 } },
          { type: 'table', x: 0.5, y: 1.2, w: 8, rows: [['A', 'B'], ['1', '2']] },
        ],
      },
      {
        objects: [{ type: 'text', text: 'Четвёртый слайд', x: 0.5, y: 0.5, w: 9, h: 0.8, options: { fontSize: 32 } }],
      },
    ],
  }
  const built = await buildPresentation(spec, { async readImage() { throw new Error('no images') } })
  fs.writeFileSync(file, built.buffer)
}

async function main() {
  const file = path.join(TMP, 'ppt-ooxml.pptx')
  await buildDeck(file)

  console.log('== [1] move_slide: вперёд и назад ==')
  await applyOps(file, [{ op: 'move_slide', slide: 1, to: 4 }])
  ok(slideTexts(file)[3].includes('Разбитый'), '1→4: бывший первый на позиции 4: ' + slideTexts(file)[3])
  ok(slideTexts(file)[0].includes('Второй'), '1→4: позиция 1 = второй слайд')
  await buildDeck(file)
  await applyOps(file, [{ op: 'move_slide', slide: 2, to: 3 }])
  ok(slideTexts(file)[1].includes('Третий') && slideTexts(file)[2].includes('Второй'), '2→3: порядок [' + slideTexts(file).map((t) => t.slice(0, 6)).join(', ') + ']')
  await buildDeck(file)
  await applyOps(file, [{ op: 'move_slide', slide: 4, to: 1 }])
  ok(slideTexts(file)[0].includes('Четвёртый') && slideTexts(file)[3].includes('Третий'), '4→1: порядок [' + slideTexts(file).map((t) => t.slice(0, 6)).join(', ') + ']')
  await buildDeck(file)

  console.log('== [2] find_replace по тексту, разбитому на run ==')
  let res = await applyOps(file, [{ op: 'find_replace', find: 'Разбитый текст', replace: 'Собранный текст' }])
  ok(res.applied[0].includes('1 замен'), 'найдено через границу run: ' + res.applied[0])
  let deck = readPresentation(file, 'slides')
  ok((deck.slides[0].texts || []).some((t) => t === 'Собранный текст'), 'текст склеен и заменён: ' + JSON.stringify(deck.slides[0].texts))
  let z = new AdmZip(file)
  let s1 = z.readAsText('ppt/slides/slide1.xml')
  ok(/<a:rPr[^>]*b="1"/.test(s1) && s1.includes('FF0000'), 'rPr первого run (bold, FF0000) сохранён')
  ok(s1.includes('00FF00') && /i="1"/.test(s1), 'rPr второго run (italic, 00FF00) не тронут')

  console.log('== [3] find_replace с фильтром по слайду ==')
  res = await applyOps(file, [{ op: 'find_replace', find: 'слайд', replace: 'СЛАЙД', slide: 3 }])
  deck = readPresentation(file, 'slides')
  ok(res.applied[0].includes('1 замен'), 'только слайд 3: ' + res.applied[0])
  ok(deck.slides[2].texts[0].includes('СЛАЙД'), 'слайд 3 заменён: ' + deck.slides[2].texts[0])
  ok(deck.slides[1].texts[0].includes('слайд') && deck.slides[3].texts[0].includes('слайд'), 'слайды 2 и 4 не тронуты')

  console.log('== [4] find_replace: 0 совпадений → warning, файл не пишется ==')
  const before = fs.readFileSync(file)
  res = await applyOps(file, [{ op: 'find_replace', find: 'НЕСУЩЕСТВУЮЩАЯ СТРОКА', replace: 'x' }])
  ok(res.applied[0].includes('0 замен'), 'отчёт 0 замен: ' + res.applied[0])
  ok(res.warnings.length >= 1 && /не найден/.test(res.warnings[0]), 'warning: ' + res.warnings[0])
  ok(res.changed === false, 'changed === false')
  ok(Buffer.compare(before, fs.readFileSync(file)) === 0, 'файл байт-в-байт тот же')

  console.log('== [5] set_notes: два абзаца ==')
  await applyOps(file, [{ op: 'set_notes', slide: 3, notes: 'Первый абзац заметок\nВторой абзац заметок' }])
  deck = readPresentation(file, 'slides')
  ok(deck.slides[2].notes === 'Первый абзац заметок\nВторой абзац заметок', 'round-trip двух абзацев: ' + JSON.stringify(deck.slides[2].notes))
  z = new AdmZip(file)
  const nsFiles = z.getEntries().map((e) => e.entryName).filter((n) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(n))
  const nsForSlide3 = nsFiles.find((n) => z.readAsText(n).includes('Первый абзац'))
  const nsXml = z.readAsText(nsForSlide3)
  const bodySp = listShapes(nsXml).find((sh) => sh.phType === 'body')
  ok(bodySp && (bodySp.xml.match(/<a:p>/g) || []).length === 2, 'notesSlide слайда 3: 2 абзаца <a:p> в body-плейсхолдере')
  ok(/<a:lstStyle\/>/.test(nsXml) && /<a:rPr\b/.test(nsXml), 'body-плейсхолдер сохранил lstStyle/rPr')

  console.log('== [6] id из ppt_read → set_text / set_shape_position ==')
  deck = readPresentation(file, 'slides')
  const shape0 = deck.slides[0].shapes[0]
  ok(/^s1-\d+-[0-9a-f]{4}$/.test(shape0.id), 'id фигуры: ' + shape0.id)
  ok(shape0.kind === 'text' && shape0.text === 'Собранный текст', 'shape kind/text: ' + shape0.kind)
  const counts2 = deck.slides[1].counts
  ok(counts2.charts === 1 && counts2.images === 1, 'counts слайда 2: ' + JSON.stringify(counts2))
  ok(deck.slides[2].counts.tables === 1, 'counts таблиц: ' + JSON.stringify(deck.slides[2].counts))
  ok(deck.slides[1].shapes.some((s) => s.kind === 'chart') && deck.slides[1].shapes.some((s) => s.kind === 'image'), 'chart/image видны в slides-режиме')
  ok(deck.slides[2].shapes.some((s) => s.kind === 'table' && s.preview === '2×2'), 'таблица с preview 2×2')
  ok(typeof deck.version === 'string' && /^[0-9a-f]{8}$/.test(deck.version), 'slides.version = ' + deck.version)
  ok(typeof readPresentation(file, 'meta').version === 'string' && typeof readPresentation(file, 'full').version === 'string', 'meta/full.version есть')
  const full = readPresentation(file, 'full')
  ok(full.slides[1].objects.every((o) => typeof o.id === 'string' && o.id.startsWith('s2-')), 'full: id у всех объектов')

  res = await applyOps(file, [{ op: 'set_text', slide: 1, shape: shape0.id, text: 'Заменённый текст' }])
  deck = readPresentation(file, 'slides')
  ok(deck.slides[0].texts[0] === 'Заменённый текст', 'set_text по id: ' + deck.slides[0].texts[0])
  z = new AdmZip(file)
  s1 = z.readAsText('ppt/slides/slide1.xml')
  ok(/<a:rPr[^>]*b="1"/.test(s1) && s1.includes('FF0000'), 'set_text сохранил rPr первого run')
  ok(deck.slides[0].shapes[0].id !== shape0.id, 'id пересчитался после смены текста (новый hash)')

  // set_text без shape — самая крупная текстовая фигура
  await applyOps(file, [{ op: 'set_text', slide: 4, text: 'Без shape' }])
  deck = readPresentation(file, 'slides')
  ok(deck.slides[3].texts[0] === 'Без shape', 'set_text без shape (крупнейшая фигура): ' + deck.slides[3].texts[0])

  // set_shape_position по id (slide берётся из s<slide>-…)
  deck = readPresentation(file, 'slides')
  const posId = deck.slides[3].shapes[0].id
  res = await applyOps(file, [{ op: 'set_shape_position', shape: posId, x: 1.5, y: 2, w: 4, h: 1.25 }])
  z = new AdmZip(file)
  const s4 = z.readAsText('ppt/slides/slide4.xml')
  const exp = (v) => String(Math.round(v * 914400))
  ok(s4.includes('<a:off x="' + exp(1.5) + '" y="' + exp(2) + '"/>'), 'off = дюймы×914400')
  ok(s4.includes('<a:ext cx="' + exp(4) + '" cy="' + exp(1.25) + '"/>'), 'ext = дюймы×914400')
  ok(/set_shape_position/.test(res.applied[0]), 'отчёт: ' + res.applied[0])

  console.log('== [7] set_background ==')
  await applyOps(file, [{ op: 'set_background', slide: 4, color: '#112233' }])
  z = new AdmZip(file)
  ok(/<p:bg><p:bgPr><a:solidFill><a:srgbClr val="112233"\/><\/a:solidFill>/.test(z.readAsText('ppt/slides/slide4.xml')), 'фон слайда 4 = 112233')
  ok(!/<p:bg>/.test(z.readAsText('ppt/slides/slide3.xml')), 'слайд 3 без фона')
  await applyOps(file, [{ op: 'set_background', color: 'AABBCC' }])
  z = new AdmZip(file)
  const withBg = [1, 2, 3, 4].filter((n) => /<p:bg>/.test(z.readAsText('ppt/slides/slide' + n + '.xml')))
  ok(withBg.length === 4, 'set_background без slide → все 4 слайда')
  let threw = false
  try { await applyOps(file, [{ op: 'set_background', color: 'zzz' }]) } catch (e) { threw = /RRGGBB/.test(e.message) }
  ok(threw, 'невалидный цвет → ошибка')

  console.log('== [8] duplicate_slide (диаграмма, media, заметки) ==')
  await buildDeck(file)
  const beforeDup = readPresentation(file, 'slides')
  const chartBefore = new AdmZip(file).getEntries().map((e) => e.entryName).find((n) => /^ppt\/charts\/chart\d+\.xml$/.test(n))
  res = await applyOps(file, [{ op: 'duplicate_slide', slide: 2 }])
  deck = readPresentation(file, 'slides')
  ok(deck.slideCount === 5, 'slideCount = ' + deck.slideCount)
  ok(deck.slides[1].texts[0].includes('Второй') && deck.slides[2].texts[0].includes('Второй'), 'копия сразу после оригинала: ' + deck.slides.map((s) => (s.texts || [])[0]).join(' / '))
  ok(deck.slides[2].notes === beforeDup.slides[1].notes, 'заметки скопированы: ' + deck.slides[2].notes)
  ok(deck.slides[2].counts.charts === 1 && deck.slides[2].counts.images === 1, 'counts копии: ' + JSON.stringify(deck.slides[2].counts))
  z = new AdmZip(file)
  const charts = z.getEntries().map((e) => e.entryName).filter((n) => /^ppt\/charts\/chart\d+\.xml$/.test(n))
  ok(charts.length === 2 && charts.includes(chartBefore), 'диаграмма склонирована: ' + charts.join(', '))
  const pres = z.readAsText('ppt/presentation.xml')
  const ids2 = (pres.match(/<p:sldId\b[^>]*id="(\d+)"/g) || []).map((t) => (/id="(\d+)"/.exec(t) || [])[1])
  ok(new Set(ids2).size === ids2.length, 'sldId уникальны: ' + ids2.join(','))
  ok((pres.match(/<p:sldId\b/g) || []).length === 5, 'sldIdLst: 5 записей')
  const ct = z.readAsText('[Content_Types].xml')
  ok(/<Override PartName="\/ppt\/slides\/slide5\.xml"/.test(ct), 'Content_Types: override нового слайда')
  ok(danglingRels(z).length === 0, 'висячих связей нет: ' + danglingRels(z).join('; '))
  // связь копии — со своей диаграммой
  const newRels = z.readAsText('ppt/slides/_rels/slide5.xml.rels')
  const chartTargets = (newRels.match(/Target="\.\.\/charts\/chart\d+\.xml"/g) || [])
  ok(chartTargets.length === 1 && !newRels.includes(chartBefore.split('/').pop()), 'копия ссылается на свою диаграмму: ' + chartTargets.join(','))

  console.log('== [9] add_slide ==')
  await buildDeck(file)
  res = await applyOps(file, [
    { op: 'add_slide', after: 1, layout: 'titleAndContent', title: 'Новый заголовок', body: 'Пункт 1\nПункт 2' },
    { op: 'add_slide', layout: null, title: 'В конец' },
  ])
  deck = readPresentation(file, 'slides')
  ok(deck.slideCount === 6, 'slideCount = ' + deck.slideCount)
  ok((deck.slides[1].texts || []).includes('Новый заголовок'), 'слайд 2 = новый заголовок: ' + JSON.stringify(deck.slides[1].texts))
  ok((deck.slides[1].texts || []).includes('Пункт 1\nПункт 2'), 'body в два абзаца: ' + JSON.stringify(deck.slides[1].texts))
  ok((deck.slides[5].texts || []).includes('В конец'), 'слайд 6 = добавленный в конец: ' + JSON.stringify(deck.slides[5].texts))
  ok(res.warnings.some((w) => /layout "titleAndContent" не найден/.test(w)), 'warning про отсутствующий макет: ' + res.warnings[0])
  z = new AdmZip(file)
  const ctAdd = z.readAsText('[Content_Types].xml')
  const added = z.getEntries().map((e) => e.entryName).filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
  ok(added.length === 6, 'новые части слайдов: ' + added.join(', '))
  ok(added.every((p) => ctAdd.includes('PartName="/' + p + '"')), 'Override для каждого слайда в Content_Types')
  const newSlideRels = z.readAsText('ppt/slides/_rels/slide5.xml.rels')
  ok(/slideLayout\d+\.xml/.test(newSlideRels), 'rels нового слайда → макет: ' + newSlideRels.slice(newSlideRels.indexOf('Target=')))
  const presAdd = z.readAsText('ppt/presentation.xml')
  ok((presAdd.match(/<p:sldId\b/g) || []).length === 6, 'sldIdLst: 6 записей')
  ok(danglingRels(z).length === 0, 'висячих связей нет: ' + danglingRels(z).join('; '))
  threw = false
  try { await applyOps(file, [{ op: 'add_slide', layout: 'nope' }]) } catch (e) { threw = /layout/.test(e.message) }
  ok(threw, 'неизвестный layout → ошибка')

  console.log('== [10] delete_slide: сироты и связи ==')
  await buildDeck(file)
  const zBefore = new AdmZip(file)
  const chartPart = zBefore.getEntries().map((e) => e.entryName).find((n) => /^ppt\/charts\/chart\d+\.xml$/.test(n))
  ok(!!chartPart, 'до удаления: диаграмма есть (' + chartPart + ')')
  ok(zBefore.getEntries().some((e) => /^ppt\/media\//.test(e.entryName) && !e.entryName.endsWith('/')), 'до удаления: media есть')
  res = await applyOps(file, [{ op: 'delete_slide', slide: 2 }])
  z = new AdmZip(file)
  const names = z.getEntries().map((e) => e.entryName)
  const fileParts = names.filter((n) => !n.endsWith('/'))
  ok(!fileParts.some((n) => /^ppt\/charts\/chart\d+\.xml$/.test(n)), 'ppt/charts/* удалены (сироты): ' + fileParts.filter((n) => n.startsWith('ppt/charts/')).join(','))
  ok(!fileParts.some((n) => /^ppt\/charts\/_rels\//.test(n)), 'rels диаграммы удалены')
  ok(!fileParts.some((n) => /^ppt\/media\/[^/]+\.png$/.test(n)), 'media слайда 2 удалена (больше никем не используется)')
  ok(!fileParts.some((n) => /^ppt\/embeddings\//.test(n)), 'вложение (xlsx диаграммы) удалено')
  ok(danglingRels(z).length === 0, 'висячих связей нет: ' + danglingRels(z).join('; '))
  const ctDel = z.readAsText('[Content_Types].xml')
  ok(!ctDel.includes('/' + chartPart), 'Override диаграммы удалён')
  const presRels = z.readAsText('ppt/_rels/presentation.xml.rels')
  const slideRelCount = (presRels.match(/\/slide"/g) || []).length
  ok(slideRelCount === 3, 'связей presentation→slide осталось 3: ' + slideRelCount)
  ok(res.applied[0].includes('удалено частей'), 'отчёт: ' + res.applied[0])
  deck = readPresentation(file, 'slides')
  ok(deck.slideCount === 3 && (deck.slides[0].texts || [])[0].includes('Разбитый'), 'оставшиеся слайды целы: ' + slideTexts(file).join(' / '))

  // общий media не удаляется: дублируем слайд 2 (общая картинка), потом удаляем оригинал
  await buildDeck(file)
  await applyOps(file, [{ op: 'duplicate_slide', slide: 2 }])
  const zDup = new AdmZip(file)
  const mediaCount = zDup.getEntries().map((e) => e.entryName).filter((n) => /^ppt\/media\/[^/]+\.png$/.test(n)).length
  ok(mediaCount === 2, 'у копии своя media: ' + mediaCount)
  await applyOps(file, [{ op: 'delete_slide', slide: 2 }])
  z = new AdmZip(file)
  const leftMedia = z.getEntries().map((e) => e.entryName).filter((n) => /^ppt\/media\/[^/]+\.png$/.test(n))
  ok(leftMedia.length === 1, 'media копии осталась: ' + leftMedia.join(','))
  ok(danglingRels(z).length === 0, 'висячих связей нет: ' + danglingRels(z).join('; '))

  console.log('\nИтог: ' + passed + ' passed, ' + failed + ' failed')
  process.exit(failed ? 1 : 0)
}

main().catch((e) => {
  console.error('CRASH:', e)
  process.exit(1)
})
