// ooxml — обёртка над zip-пакетом Office (docx/xlsx/pptx): чтение и запись
// частей, связи (rels), типы содержимого. Точечная правка пакета сохраняет
// нетронутые части байт-в-байт — в отличие от пересборки документа.

const fs = require('fs')
const nodePath = require('path')
const AdmZip = require('adm-zip')
const X = require('./xml')

const REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const CT_NS = 'http://schemas.openxmlformats.org/package/2006/content-types'

class Package {
  constructor(zip) { this.zip = zip }

  static fromBuffer(buffer) {
    if (!buffer || !buffer.length) throw new Error('Пустой файл пакета Office')
    let zip
    try { zip = new AdmZip(buffer) } catch (e) { throw new Error('Файл повреждён или не является архивом Office: ' + e.message) }
    if (!zip.getEntries().length) throw new Error('Архив Office пуст')
    return new Package(zip)
  }

  static fromFile(path) { return Package.fromBuffer(fs.readFileSync(path)) }

  names() { return this.zip.getEntries().map(e => e.entryName) }

  has(name) { return !!this.zip.getEntry(name) }

  bytes(name) {
    const e = this.zip.getEntry(name)
    return e ? e.getData() : null
  }

  text(name) {
    const b = this.bytes(name)
    return b ? b.toString('utf8') : null
  }

  set(name, data) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8')
    if (this.has(name)) this.zip.updateFile(name, buf)
    else this.zip.addFile(name, buf)
  }

  remove(name) {
    if (!this.has(name)) return false
    try { this.zip.deleteFile(name) } catch { /* часть могла быть удалена вместе с папкой */ }
    return true
  }

  toBuffer() { return this.zip.toBuffer() }

  // ── Связи (relationships) ────────────────────────────────────────────────

  /** Путь к файлу связей для части: word/document.xml → word/_rels/document.xml.rels */
  static relsPathOf(part) {
    const i = part.lastIndexOf('/')
    const dir = i >= 0 ? part.slice(0, i + 1) : ''
    return dir + '_rels/' + part.slice(i + 1) + '.rels'
  }

  /** Разобранные связи части: [{ id, type, target, mode }]. */
  rels(part) {
    const p = Package.relsPathOf(part)
    const xml = this.text(p)
    if (!xml) return []
    const out = []
    const re = /<Relationship\b([^>]*?)\/?>/g
    let m
    while ((m = re.exec(xml))) {
      const attrs = m[1]
      out.push({
        id: X.getAttr(attrs, 'Id') || '',
        type: X.getAttr(attrs, 'Type') || '',
        target: X.getAttr(attrs, 'Target') || '',
        mode: X.getAttr(attrs, 'TargetMode') || undefined,
      })
    }
    return out
  }

  setRels(part, rels) {
    const body = rels.map(r =>
      '<Relationship Id="' + X.escAttr(r.id) + '" Type="' + X.escAttr(r.type) + '" Target="' + X.escAttr(r.target) + '"'
      + (r.mode ? ' TargetMode="' + X.escAttr(r.mode) + '"' : '') + '/>'
    ).join('')
    this.set(Package.relsPathOf(part),
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n'
      + '<Relationships xmlns="' + REL_NS + '">' + body + '</Relationships>')
  }

  /** Добавить связь; возвращает новый rId. */
  addRel(part, rel) {
    const list = this.rels(part)
    let n = 1
    for (const r of list) {
      const m = /^rId(\d+)$/.exec(r.id)
      if (m) n = Math.max(n, Number(m[1]) + 1)
    }
    const id = rel.id || ('rId' + n)
    list.push({ id, type: rel.type, target: rel.target, mode: rel.mode })
    this.setRels(part, list)
    return id
  }

  removeRel(part, id) {
    const list = this.rels(part)
    const next = list.filter(r => r.id !== id)
    if (next.length !== list.length) this.setRels(part, next)
    return next.length !== list.length
  }

  /** Абсолютный путь части по относительному Target из связей части-источника. */
  static resolveTarget(fromPart, target) {
    if (/^[a-z]+:\/\//i.test(target)) return target // внешняя ссылка
    const base = fromPart.lastIndexOf('/') >= 0 ? fromPart.slice(0, fromPart.lastIndexOf('/') + 1) : ''
    const joined = target.startsWith('/') ? target.slice(1) : base + target
    const parts = []
    for (const seg of joined.split('/')) {
      if (!seg || seg === '.') continue
      if (seg === '..') parts.pop()
      else parts.push(seg)
    }
    return parts.join('/')
  }

  /** Все части, на которые ссылается часть (с учётом TargetMode). */
  relTargets(part) { return this.rels(part).map(r => r.mode === 'External' ? null : Package.resolveTarget(part, r.target)).filter(Boolean) }

  // ── [Content_Types].xml ──────────────────────────────────────────────────

  /** Гарантировать Default по расширению (например png → image/png). */
  ensureDefault(ext, contentType) {
    const ct = this.text('[Content_Types].xml')
    if (!ct) throw new Error('В пакете нет [Content_Types].xml — файл повреждён')
    const e = X.escAttr(String(ext).toLowerCase())
    if (new RegExp('<Default\\b[^>]*Extension="' + X.reEsc(e) + '"', 'i').test(ct)) return false
    const next = ct.replace('</Types>', '<Default Extension="' + e + '" ContentType="' + X.escAttr(contentType) + '"/></Types>')
    this.set('[Content_Types].xml', next)
    return true
  }

  /** Гарантировать Override для части. */
  ensureOverride(part, contentType) {
    const ct = this.text('[Content_Types].xml')
    if (!ct) throw new Error('В пакете нет [Content_Types].xml — файл повреждён')
    const name = '/' + part
    if (new RegExp('<Override\\b[^>]*PartName="' + X.reEsc(X.escAttr(name)) + '"', 'i').test(ct)) return false
    const next = ct.replace('</Types>', '<Override PartName="' + X.escAttr(name) + '" ContentType="' + X.escAttr(contentType) + '"/></Types>')
    this.set('[Content_Types].xml', next)
    return true
  }

  removeOverride(part) {
    const ct = this.text('[Content_Types].xml')
    if (!ct) return
    const name = '/' + part
    const next = ct.replace(new RegExp('<Override\\b[^>]*PartName="' + X.reEsc(X.escAttr(name)) + '"[^>]*/>'), '')
    if (next !== ct) this.set('[Content_Types].xml', next)
  }

  /** Свободное имя части в папке: word/header3.xml (следующий номер). */
  nextName(prefix, ext) {
    const used = new Set(this.names().map(n => n.toLowerCase()))
    let n = 1
    while (used.has((prefix + n + '.' + ext).toLowerCase())) n++
    return prefix + n + '.' + ext
  }
}

module.exports = { Package, REL_NS, CT_NS }
