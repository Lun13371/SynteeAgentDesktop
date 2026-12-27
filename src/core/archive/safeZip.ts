// ── Bounded ZIP reader для НЕДОВЕРЕННЫХ архивов (.syntee-chat) ─────────────
//
// Почему не adm-zip на импорте: ZipEntry.getData() вызывает
// zlib.inflateRawSync БЕЗ maxOutputLength, а заявленный в central directory
// размер ничем не ограничивает фактический выход. «Zip-бомба» (сотни байт
// deflate → гигабайты) валит main-процесс по памяти ДО того, как кто-либо
// успеет проверить размер.
//
// Здесь:
//   • читается только central directory (имена / заявленные размеры / метод);
//   • распаковка идёт через zlib.inflateRawSync с ЖЁСТКИМ maxOutputLength —
//     выход ограничен до выделения памяти;
//   • заявленный размер проверяется ДО распаковки (быстрый отказ для честных
//     больших записей), после распаковки фактическая длина проверяется ещё раз;
//   • никаких записей на диск, никакого доверия к именам — модуль чистый и
//     покрывается юнит-тестом tests/safe-zip.test.cjs.
//
// ZIP64, шифрование и нестандартные методы сжатия отклоняются: .syntee-chat
// всегда создаётся самим приложением (deflate/stored, < 64 МБ).

import { inflateRawSync } from 'zlib'

const EOCD_SIG = 0x06054b50
const CENTRAL_SIG = 0x02014b50
const LOCAL_SIG = 0x04034b50
/** Минимальный размер end-of-central-directory (без комментария). */
const EOCD_MIN_BYTES = 22
/** Максимальная длина ZIP-комментария (поле u16). */
const MAX_COMMENT_BYTES = 0xffff
/** Сентинел ZIP64 в 32-битных полях. */
const ZIP64_SENTINEL = 0xffffffff
const METHOD_STORE = 0
const METHOD_DEFLATE = 8
const FLAG_ENCRYPTED = 0x1

/** Сколько записей вообще готовы перечислять (архив чата — единицы тысяч). */
export const SAFE_ZIP_MAX_ENTRIES = 4096

export interface SafeZipEntry {
  /** Имя записи как в ZIP (НЕ путь: вызывающая сторона валидирует сама). */
  name: string
  /** Заявленный размер распаковки — НЕДОВЕРЕННОЕ значение. */
  declaredSize: number
  compressedSize: number
  /** 0 = stored, 8 = deflate. */
  method: number
  flags: number
  /** Абсолютное смещение сжатых данных в буфере архива. */
  dataOffset: number
}

function corrupt(reason: string): Error {
  return new Error(`Архив повреждён: ${reason}`)
}

/**
 * Перечисляет записи архива, НЕ распаковывая их. Бросает на любом признаке
 * повреждения/неподдерживаемого формата: наружу отдаются только записи с
 * проверенными границами.
 */
export function listZipEntries(buffer: Buffer, maxEntries: number = SAFE_ZIP_MAX_ENTRIES): SafeZipEntry[] {
  if (!Buffer.isBuffer(buffer) || buffer.length < EOCD_MIN_BYTES) {
    throw new Error('Это не ZIP-архив: файл слишком мал.')
  }
  const searchFrom = Math.max(0, buffer.length - EOCD_MIN_BYTES - MAX_COMMENT_BYTES)
  let eocd = -1
  for (let pos = buffer.length - EOCD_MIN_BYTES; pos >= searchFrom; pos--) {
    if (buffer.readUInt32LE(pos) === EOCD_SIG) {
      eocd = pos
      break
    }
  }
  if (eocd < 0) throw corrupt('не найдена таблица записей (EOCD).')

  const diskNumber = buffer.readUInt16LE(eocd + 4)
  const centralDisk = buffer.readUInt16LE(eocd + 6)
  const entriesOnDisk = buffer.readUInt16LE(eocd + 8)
  const totalEntries = buffer.readUInt16LE(eocd + 10)
  const centralSize = buffer.readUInt32LE(eocd + 12)
  const centralOffset = buffer.readUInt32LE(eocd + 16)

  if (diskNumber !== 0 || centralDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw new Error('Архив повреждён: многотомные ZIP не поддерживаются.')
  }
  if (totalEntries === 0xffff || centralOffset === ZIP64_SENTINEL || centralSize === ZIP64_SENTINEL) {
    throw new Error('Архив использует ZIP64 — такой формат не поддерживается.')
  }
  if (totalEntries === 0) return []
  if (totalEntries > maxEntries) {
    throw new Error(`В архиве слишком много записей (${totalEntries} > ${maxEntries}).`)
  }
  if (centralOffset + centralSize > buffer.length || centralOffset + 46 > buffer.length) {
    throw corrupt('таблица записей выходит за пределы файла.')
  }

  const entries: SafeZipEntry[] = []
  let pos = centralOffset
  for (let index = 0; index < totalEntries; index++) {
    if (pos + 46 > buffer.length) throw corrupt(`запись №${index + 1} выходит за пределы файла.`)
    if (buffer.readUInt32LE(pos) !== CENTRAL_SIG) throw corrupt(`некорректный заголовок записи №${index + 1}.`)

    const flags = buffer.readUInt16LE(pos + 8)
    const method = buffer.readUInt16LE(pos + 10)
    const compressedSize = buffer.readUInt32LE(pos + 20)
    const declaredSize = buffer.readUInt32LE(pos + 24)
    const nameLength = buffer.readUInt16LE(pos + 28)
    const extraLength = buffer.readUInt16LE(pos + 30)
    const commentLength = buffer.readUInt16LE(pos + 32)
    const diskStart = buffer.readUInt16LE(pos + 34)
    const localOffset = buffer.readUInt32LE(pos + 42)

    if (compressedSize === ZIP64_SENTINEL || declaredSize === ZIP64_SENTINEL || localOffset === ZIP64_SENTINEL) {
      throw new Error('Архив использует ZIP64 — такой формат не поддерживается.')
    }
    if (diskStart !== 0) throw new Error('Архив повреждён: многотомные ZIP не поддерживаются.')

    const nameStart = pos + 46
    const nameEnd = nameStart + nameLength
    if (nameEnd > buffer.length) throw corrupt(`имя записи №${index + 1} выходит за пределы файла.`)
    const name = buffer.toString('utf8', nameStart, nameEnd)
    pos = nameEnd + extraLength + commentLength

    // Фактическое начало данных задаёт ЛОКАЛЬНЫЙ заголовок, а не central directory.
    if (localOffset + 30 > buffer.length) throw corrupt(`нет локального заголовка записи «${name}».`)
    if (buffer.readUInt32LE(localOffset) !== LOCAL_SIG) throw corrupt(`некорректный локальный заголовок записи «${name}».`)
    const localNameLength = buffer.readUInt16LE(localOffset + 26)
    const localExtraLength = buffer.readUInt16LE(localOffset + 28)
    const dataOffset = localOffset + 30 + localNameLength + localExtraLength
    if (dataOffset + compressedSize > buffer.length) throw corrupt(`данные записи «${name}» выходят за пределы файла.`)

    entries.push({ name, declaredSize, compressedSize, method, flags, dataOffset })
  }
  return entries
}

/**
 * Распаковка одной записи с ЖЁСТКИМ лимитом выхода.
 *
 * maxOutputLength — максимум байт, который разрешено выделить под результат.
 * Превышение заявленного размера отклоняется до распаковки, превышение
 * фактического — обрывается zlib-ом (ERR_BUFFER_TOO_LARGE) без раздувания
 * памяти.
 */
export function readZipEntryData(buffer: Buffer, entry: SafeZipEntry, maxOutputLength: number): Buffer {
  if (!Number.isFinite(maxOutputLength) || maxOutputLength <= 0) {
    throw new Error('Некорректный лимит распаковки.')
  }
  if ((entry.flags & FLAG_ENCRYPTED) !== 0) {
    throw new Error('Зашифрованные записи архива не поддерживаются.')
  }
  // Быстрый отказ для честно заявленных размеров — до любой распаковки.
  if (entry.declaredSize > maxOutputLength || entry.compressedSize > maxOutputLength) {
    throw new Error('Запись архива превышает допустимый размер.')
  }
  const start = entry.dataOffset
  const end = start + entry.compressedSize
  if (start < 0 || end > buffer.length || start > end) {
    throw corrupt(`данные записи «${entry.name}» выходят за пределы файла.`)
  }

  if (entry.method === METHOD_STORE) {
    if (entry.compressedSize !== entry.declaredSize) {
      throw corrupt(`некорректный размер записи «${entry.name}».`)
    }
    // Копия: не держим ссылку на весь буфер архива ради одной записи.
    return Buffer.from(buffer.subarray(start, end))
  }
  if (entry.method !== METHOD_DEFLATE) {
    throw new Error('Неподдерживаемый метод сжатия записи архива.')
  }

  let inflated: Buffer
  try {
    inflated = inflateRawSync(buffer.subarray(start, end), { maxOutputLength })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') {
      throw new Error('Запись архива превышает допустимый размер.')
    }
    throw corrupt(`не удалось распаковать запись «${entry.name}».`)
  }
  // Страховка на случай изменения семантики maxOutputLength в zlib.
  if (inflated.length > maxOutputLength) {
    throw new Error('Запись архива превышает допустимый размер.')
  }
  return inflated
}