/**
 * Стабилизация промежуточного текста живой диктовки.
 *
 * Живая сессия перераспознаёт незакрытый хвост фразы, поэтому один и тот же
 * звук даёт слегка разные строки: то обрубок на середине слова, то более
 * полный вариант, то «откат» назад. Если показывать их как есть, в поле
 * ввода мелькает каша. Здесь чистая логика без DOM и Electron — модуль
 * общий для main и renderer (лежит в shared, как voiceText).
 *
 * Правила показа:
 *   - текст вырос (прошлый — начало нового) — показываем сразу;
 *   - изменился только хвост (большая часть слов совпадает) — уточнение,
 *     показываем сразу;
 *   - текст «откатился» назад — шум распознавания, оставляем более полный;
 *   - строка переписана радикально — показываем, только если она повторилась
 *     дважды подряд (иначе это дрожание одного и того же звука).
 */

/** Разбивает текст на слова (кириллица и любые Unicode-буквы). */
export function splitWords(text: string): string[] {
  return (text ?? '').trim().split(/\s+/).filter(Boolean)
}

/** Слово без регистра и хвостовой пунктуации — для сравнения вариантов. */
function normWord(word: string): string {
  return word.toLowerCase().replace(/[.,;:!?…]+$/u, '')
}

/** Длина общего начала двух списков слов. */
export function commonPrefixWords(a: string[], b: string[]): number {
  const n = Math.min(a.length, b.length)
  let i = 0
  while (i < n && normWord(a[i]) === normWord(b[i])) i++
  return i
}

/** Доля совпадения, при которой изменение считается уточнением хвоста. */
const TAIL_REFINE_RATIO = 0.5

/**
 * Стабилизатор предпросмотра.
 *
 * `push(candidate)` возвращает текст, который нужно показать: он либо равен
 * прошлому, либо принят как новое состояние. Пустой кандидат никогда не
 * стирает уже показанное (для сброса есть `reset()`).
 */
export class PartialStabilizer {
  private last = ''
  private pending = ''

  /** Сброс на новом сегменте речи / после финала / при отмене. */
  reset(): void {
    this.last = ''
    this.pending = ''
  }

  /** Текущий показанный текст. */
  get text(): string {
    return this.last
  }

  push(candidate: string): string {
    const cand = splitWords(candidate).join(' ')
    if (!cand) return this.last
    if (!this.last) {
      this.last = cand
      this.pending = ''
      return cand
    }
    if (cand === this.last) return this.last

    const prevW = splitWords(this.last)
    const candW = splitWords(cand)
    const common = commonPrefixWords(prevW, candW)

    // Фраза выросла: прошлый текст — начало нового. Принимаем сразу.
    if (common === prevW.length) {
      this.last = cand
      this.pending = ''
      return cand
    }
    // Откат назад (новый текст — начало прошлого) — шум, оставляем полный.
    if (common === candW.length) return this.last

    // Почти всё совпадает, меняется только хвост — уточнение.
    const minLen = Math.min(prevW.length, candW.length)
    if (common >= Math.ceil(minLen * TAIL_REFINE_RATIO)) {
      this.last = cand
      this.pending = ''
      return cand
    }

    // Радикально другая строка: показываем, только если она повторилась.
    if (this.pending === cand) {
      this.last = cand
      this.pending = ''
      return cand
    }
    this.pending = cand
    return this.last
  }
}
