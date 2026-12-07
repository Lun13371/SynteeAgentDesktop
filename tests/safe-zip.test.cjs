/* global require, Buffer */
/* eslint-disable @typescript-eslint/no-require-imports -- isolate TS module for unit tests */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const zlib = require('node:zlib')
const Module = require('node:module')
const ts = require('typescript')
const AdmZip = require('adm-zip')

// ── Загружаем src/core/archive/safeZip.ts как CommonJS ────────────────────
const tsLoader = (module_, filename) => {
  const result = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  })
  module_._compile(result.outputText, filename)
}
let safeZip
const originalTsLoader = Module._extensions['.ts']
Module._extensions['.ts'] = tsLoader
try {
  safeZip = require('../src/core/archive/safeZip.ts')
} finally {
  if (originalTsLoader) Module._extensions['.ts'] = originalTsLoader
  else delete Module._extensions['.ts']
}
const { listZipEntries, readZipEntryData, SAFE_ZIP_MAX_ENTRIES } = safeZip

/** Патч центрального/локального заголовка: подменяем ЗАЯВЛЕННЫЙ размер. */
function patchCentralDeclaredSize(zipBuffer, entryName, declaredSize) {
  const signature = Buffer.from([0x50, 0x4b, 0x01, 0x02])
  let pos = 0
  while ((pos = zipBuffer.indexOf(signature, pos)) >= 0) {
    const nameLength = zipBuffer.readUInt16LE(pos + 28)
    const extraLength = zipBuffer.readUInt16LE(pos + 30)
    const commentLength = zipBuffer.readUInt16LE(pos + 32)
    const name = zipBuffer.toString('utf8', pos + 46, pos + 46 + nameLength)
    if (name === entryName) {
      zipBuffer.writeUInt32LE(declaredSize >>> 0, pos + 24)
      return zipBuffer
    }
    pos += 46 + nameLength + extraLength + commentLength
  }
  throw new Error(`entry not found: ${entryName}`)
}

test('reads stored and deflated entries of a real .syntee-chat-like archive', () => {
  const zip = new AdmZip()
  zip.addFile('chat.json', Buffer.from(JSON.stringify({ format: 'syntee-chat', version: 1 }), 'utf8'))
  // Большие данные жмутся deflate-ом
  zip.addFile('attachments/0-big.png', Buffer.from('a'.repeat(50_000), 'utf8'))
  const buffer = zip.toBuffer()

  const entries = listZipEntries(buffer)
  assert.deepEqual(entries.map(entry => entry.name).sort(), ['attachments/0-big.png', 'chat.json'])

  const manifest = entries.find(entry => entry.name === 'chat.json')
  assert.ok([0, 8].includes(manifest.method))
  assert.equal(readZipEntryData(buffer, manifest, 1024).toString('utf8'), '{"format":"syntee-chat","version":1}')

  const big = entries.find(entry => entry.name === 'attachments/0-big.png')
  assert.equal(big.method, 8, 'adm-zip пакует как deflate')
  const data = readZipEntryData(buffer, big, 1_000_000)
  assert.equal(data.length, 50_000)
  assert.equal(data.toString('utf8', 0, 4), 'aaaa')
})

test('decompression is bounded: lying header cannot allocate beyond the limit', () => {
  const zip = new AdmZip()
  zip.addFile('chat.json', Buffer.from('{}', 'utf8'))
  // 40 МБ нулей жмутся в ~40 КБ — классическая бомба
  zip.addFile('attachments/0-bomb.bin', Buffer.alloc(40 * 1024 * 1024))
  const buffer = patchCentralDeclaredSize(zip.toBuffer(), 'attachments/0-bomb.bin', 16)

  const entries = listZipEntries(buffer)
  const bomb = entries.find(entry => entry.name === 'attachments/0-bomb.bin')
  assert.equal(bomb.declaredSize, 16, 'заголовок врёт про размер')
  assert.ok(bomb.compressedSize < 200_000, 'сжатые данные крошечные')
  assert.throws(
    () => readZipEntryData(buffer, bomb, 64 * 1024),
    /превышает допустимый размер/,
    'zlib обрывается по maxOutputLength, а не раздувает 40 МБ',
  )
})

test('honest oversized entry is rejected before inflation', () => {
  const zip = new AdmZip()
  zip.addFile('attachments/0-big.bin', Buffer.alloc(5 * 1024 * 1024))
  const buffer = zip.toBuffer()
  const entry = listZipEntries(buffer)[0]
  assert.throws(() => readZipEntryData(buffer, entry, 1024 * 1024), /превышает допустимый размер/)
})

test('rejects non-zip input and truncated archives', () => {
  assert.throws(() => listZipEntries(Buffer.from('not a zip at all')), /не ZIP-архив/)
  assert.throws(() => listZipEntries(Buffer.alloc(0)), /не ZIP-архив/)

  const zip = new AdmZip()
  zip.addFile('chat.json', Buffer.from('{}', 'utf8'))
  const full = zip.toBuffer()
  // Обрезаем половину: границы записей больше не сходятся.
  assert.throws(() => listZipEntries(full.subarray(0, full.length - 20)), /Архив повреждён/)
})

test('rejects encrypted entries and unsupported compression methods', () => {
  const zip = new AdmZip()
  zip.addFile('chat.json', Buffer.from('{}', 'utf8'))
  const buffer = zip.toBuffer()
  const [entry] = listZipEntries(buffer)
  assert.throws(() => readZipEntryData(buffer, { ...entry, flags: entry.flags | 0x1 }, 1024), /Зашифрованные/)
  assert.throws(() => readZipEntryData(buffer, { ...entry, method: 12 }, 1024), /Неподдерживаемый метод/)
})

test('caps the number of listed entries', () => {
  const zip = new AdmZip()
  for (let i = 0; i < 5; i++) zip.addFile(`attachments/${i}.txt`, Buffer.from('x', 'utf8'))
  const buffer = zip.toBuffer()
  assert.equal(listZipEntries(buffer).length, 5)
  assert.throws(() => listZipEntries(buffer, 3), /слишком много записей/)
  assert.ok(SAFE_ZIP_MAX_ENTRIES >= 1000)
})

test('zlib maxOutputLength is the actual guard (not the declared size)', () => {
  // Прямая проверка механизма, на который опирается readZipEntryData.
  const bomb = zlib.deflateRawSync(Buffer.alloc(8 * 1024 * 1024))
  assert.throws(() => zlib.inflateRawSync(bomb, { maxOutputLength: 32 * 1024 }), /larger than|output length/i)
})