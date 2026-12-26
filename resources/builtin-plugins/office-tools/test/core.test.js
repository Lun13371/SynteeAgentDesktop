// core.test.js — ядро Office Tools 2.0: xml-хелперы, адресуемые id,
// zip-пакет, безопасное сохранение с историей версий.
// Запуск: node test/core.test.js (cwd = папка плагина)

const fs = require('fs')
const os = require('os')
const path = require('path')
const X = require('../dist/lib/core/xml')
const ids = require('../dist/lib/core/ids')
const { Package } = require('../dist/lib/core/ooxml')
const sf = require('../dist/lib/core/safefile')
const history = require('../dist/lib/core/history')
const { buildDocument } = require('../dist/lib/word/spec')

let failures = 0
function check(name, cond, extra) {
  if (cond) console.log('  ok  ' + name)
  else { failures++; console.error('  FAIL ' + name + (extra !== undefined ? ' → ' + JSON.stringify(extra) : '')) }
}

const TMP = path.join(os.tmpdir(), 'office-tools-core-test')

async function main() {
  fs.rmSync(TMP, { recursive: true, force: true })
  fs.mkdirSync(TMP, { recursive: true })

  console.log('[1] xml: поиск элементов верхнего уровня')
  const xml = '<w:body>'
    + '<w:p><w:r><w:t>Первый</w:t></w:r></w:p>'
    + '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Ячейка</w:t></w:r></w:p></w:tc></w:tr></w:tbl>'
    + '<w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t>Второй</w:t></w:r><w:r><w:t xml:space="preserve"> и хвост</w:t></w:r></w:p>'
    + '</w:body>'
  const top = X.elementsAny(xml, ['w:p', 'w:tbl'])
  check('верхний уровень body: абзац, таблица, абзац', top.map(e => e.name).join(',') === 'w:p,w:tbl,w:p', top.map(e => e.name))
  check('текст первого абзаца', X.textOf(top[0].xml, 'w:t') === 'Первый')
  check('текст второго абзаца склеен из двух w:t', X.textOf(top[2].xml, 'w:t') === 'Второй и хвост')
  check('elements(w:p) видит и вложенный в таблицу абзац', X.elements(xml, 'w:p').length === 3)
  const tbls = X.elements(xml, 'w:tbl')
  check('таблица найдена, вложенный абзац внутри неё', tbls.length === 1 && X.elements(tbls[0].xml, 'w:p').length === 1)

  console.log('[2] xml: атрибуты, экранирование, правка строки')
  check('getAttr', X.getAttr('<w:pgSz w:w="11906" w:h="16838"/>', 'w:h') === '16838')
  check('setAttr заменяет существующий', X.setAttr('<w:jc w:val="center"/>', 'w:val', 'right') === '<w:jc w:val="right"/>')
  check('setAttr добавляет в self-closing', X.setAttr('<w:jc/>', 'w:val', 'left') === '<w:jc w:val="left"/>')
  check('delAttr', X.delAttr('<w:jc w:val="center"/>', 'w:val') === '<w:jc/>')
  check('esc экранирует &<>', X.esc('a & b < c') === 'a &amp; b &lt; c')
  check('escAttr экранирует кавычки', X.escAttr('a "b"') === 'a &quot;b&quot;')
  check('unesc декодирует числовые', X.unesc('&#1055;&#x440;&amp;') === 'Пр&')
  check('splice вырезает диапазон', X.splice('abcdef', 2, 4, 'XY') === 'abXYef')

  console.log('[3] ids: адресация и восстановление после сдвига')
  const fp = ids.fp('Привет   мир')
  check('fp одинаков для разного пробельного шума', fp === ids.fp('Привет мир'))
  const id = ids.makeId('p', 12, 'Привет мир')
  check('формат id p12-xxxx', /^p12-[0-9a-f]{4}$/.test(id), id)
  check('parseId', JSON.stringify(ids.parseId(id)) === JSON.stringify({ kind: 'p', index: 12, fp }))
  const blocks = [
    { kind: 'p', index: 0, fp: ids.fp('Первый'), id: 'p0-' + ids.fp('Первый') },
    { kind: 'p', index: 1, fp: ids.fp('Второй'), id: 'p1-' + ids.fp('Второй') },
  ]
  check('точное совпадение', ids.resolve(blocks, 'p1-' + ids.fp('Второй')).moved === false)
  const shifted = ids.resolve(blocks, 'p9-' + ids.fp('Второй'))
  check('id со сдвинутым номером находится по хешу', shifted && shifted.moved === true && shifted.item.index === 1)
  check('чужой текст по id не находится', ids.resolve(blocks, 'p1-dead') === null)
  check('несуществующий id → null', ids.resolve(blocks, 'nonsense') === null)

  console.log('[4] pkg: чтение/запись частей, связи, content types')
  const built = await buildDocument({
    content: [{ type: 'paragraph', text: 'Тестовый документ Office Tools 2.0' }],
  }, {})
  const DOCX = path.join(TMP, 'core.docx')
  fs.writeFileSync(DOCX, built.buffer)
  const pkg = Package.fromFile(DOCX)
  check('word/document.xml читается', typeof pkg.text('word/document.xml') === 'string')
  const rels = pkg.rels('word/document.xml')
  check('связи документа разобраны', rels.length > 0 && rels.every(r => r.id && r.type && r.target), rels)
  const target = Package.resolveTarget('word/document.xml', rels[0].target)
  check('resolveTarget → абсолютный путь части', typeof target === 'string' && !target.includes('..'), target)
  check('relsPathOf', Package.relsPathOf('word/document.xml') === 'word/_rels/document.xml.rels')
  check('relsPathOf для ppt', Package.relsPathOf('ppt/slides/slide2.xml') === 'ppt/slides/_rels/slide2.xml.rels')
  const rId = pkg.addRel('word/document.xml', { type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink', target: 'https://example.com', mode: 'External' })
  check('addRel вернул новый id', /^rId\d+$/.test(rId), rId)
  check('новая связь читается обратно', pkg.rels('word/document.xml').some(r => r.id === rId && r.mode === 'External'))
  check('removeRel', pkg.removeRel('word/document.xml', rId) === true && !pkg.rels('word/document.xml').some(r => r.id === rId))
  check('nextName свободен', /^word\/header\d+\.xml$/.test(pkg.nextName('word/header', 'xml')))
  const pkg2 = Package.fromBuffer(pkg.toBuffer())
  check('toBuffer возвращает читаемый пакет', !!pkg2.text('[Content_Types].xml'))
  check('ensureOverride добавляет запись', pkg2.ensureOverride('word/header9.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml') === true
    && pkg2.text('[Content_Types].xml').includes('/word/header9.xml'))
  check('ensureOverride не дублирует', pkg2.ensureOverride('word/header9.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml') === false)
  check('ensureDefault по расширению', pkg2.ensureDefault('wmf', 'image/x-wmf') === true && pkg2.ensureDefault('wmf', 'image/x-wmf') === false)

  console.log('[5] safefile: проверка, атомарная запись, откат')
  check('verify принимает целый docx', sf.verify(built.buffer, 'docx').ok === true)
  check('verify отвергает мусор', sf.verify(Buffer.from('not a zip'), 'docx').ok === false)
  check('kindOf', sf.kindOf('a/b/c.docx') === 'docx' && sf.kindOf('c.pdf') === null)
  const original = fs.readFileSync(DOCX)
  const newBuf = built.buffer
  const res = sf.commit(DOCX, newBuf, { historyRoot: TMP })
  check('commit вернул версию', /^[0-9a-f]{12}$/.test(res.version), res.version)
  check('commit создал версию в истории', !!res.backup && fs.existsSync(res.backup.file))
  check('файл на диске читается после commit', sf.verify(fs.readFileSync(DOCX), 'docx').ok)
  check('временных файлов не осталось', !fs.readdirSync(TMP).some(n => n.includes('.tmp-')))
  let failed = false
  try { sf.commit(DOCX, Buffer.from('broken'), { historyRoot: TMP }) } catch { failed = true }
  check('битый буфер не записывается', failed && sf.verify(fs.readFileSync(DOCX), 'docx').ok)

  console.log('[6] history: версии и восстановление')
  const before2 = sf.verify(fs.readFileSync(DOCX), 'docx')
  check('файл цел перед второй правкой', before2.ok)
  sf.commit(DOCX, newBuf, { historyRoot: TMP })
  const versions = history.list(DOCX, { root: TMP })
  check('в истории 2 версии', versions.length === 2, versions.map(v => v.id))
  const first = history.read(DOCX, versions[versions.length - 1].id, { root: TMP })
  check('версия читается и является docx', sf.verify(first, 'docx').ok)
  history.prune(DOCX, 1, TMP)
  check('prune оставил 1 версию', history.list(DOCX, { root: TMP }).length === 1)
  // временный .bak больше не создаётся
  check('.bak рядом с файлом не появился', !fs.existsSync(DOCX + '.bak'))

  console.log(failures ? '\nFAILED: ' + failures : '\nPASSED: все проверки core.test.js прошли')
  process.exit(failures ? 1 : 0)
}

main().catch(e => { console.error(e); process.exit(1) })
