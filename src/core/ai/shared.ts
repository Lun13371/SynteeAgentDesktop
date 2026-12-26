import { log } from '../logger'

// Извлекает строку из любого формата reasoning токена
// Провайдеры могут слать: string, {text: "..."}, {thinking: "..."}, {content: "..."}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function extractReasoningText(val: any): string {
  if (val == null) return ''
  if (typeof val === 'string') return val
  if (typeof val === 'object') {
    // Anthropic: { type: "thinking", thinking: "..." }
    if (typeof val.thinking === 'string') return val.thinking
    // Некоторые прокси: { text: "..." }
    if (typeof val.text === 'string') return val.text
    // { content: "..." }
    if (typeof val.content === 'string') return val.content
    // { delta: { thinking: "..." } }
    if (val.delta && typeof val.delta.thinking === 'string') return val.delta.thinking
    // Массив блоков: [{type:"thinking", thinking:"..."}]
    if (Array.isArray(val)) {
      return val
        .map((b: any) => typeof b === 'string' ? b : (b.thinking ?? b.text ?? b.content ?? ''))
        .filter(Boolean)
        .join('')
    }
  }
  return ''
}

export async function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export function backoffDelay(attempt: number): number {
  const base = 1000 * Math.pow(2, attempt)
  const jitter = base * 0.3 * Math.random()
  return Math.min(base + jitter, 60000)  // max 60с
}

// Общий wall-clock deadline на все retry-попытки одного запроса.
// Если суммарное время ожидания (с учётом backoff) превысит этот лимит,
// цикл прерывается с понятным сообщением вместо тихого ожидания 8-10 минут.
export const OVERALL_TIMEOUT_MS = 4 * 60 * 1000  // 4 минуты

// Защитный потолок выполнения одного тула (Promise.race в executeCall).
// Гарантия, что любая итерация закрывается tool_result'ом — даже если тул
// завис без собственного таймаута (MCP stdio-транспорт с повисшим пайпом,
// spawn_agent с зависшим суб-агентом, исключение до эмита результата).
// Без этого агентский цикл блокируется навсегда, а UI крутит спиннер
// «Выполняется…» пока весь агент не завершится.
export const MAX_TOOL_TIMEOUT_MS = 180 * 1000  // 180 секунд

// Отдельный потолок для run_command. У самой команды таймаут по умолчанию
// 900 с (DEFAULT_COMMAND_TIMEOUT_SEC), и общий guard выше срезал бы её на
// 180-й секунде — сборка/установка зависимостей обрывалась бы «на ровном
// месте» без внятной причины. Здесь чуть больше собственного таймаута
// команды: запас на убийство дерева процессов и сбор вывода.
export const MAX_RUN_COMMAND_TIMEOUT_MS = 960 * 1000  // 960 секунд

// Отдельный потолок для медиа-инструментов. Их собственный таймаут живёт в
// mediaSupport.requestMediaAnalysis: 120 с по умолчанию, 600 с для видео через
// OpenAI-совместимый транспорт (Syntee-Gateway), максимум 900 с. Общий guard в
// 180 с срезал бы анализ на середине загрузки файла — как и run_command, они
// получают потолок чуть выше собственного таймаута.
export const MAX_MEDIA_TOOL_TIMEOUT_MS = 960 * 1000  // 960 секунд

// Дефолтные параметры генерации. Ранее читались из store ('temperature' /
// 'maxTokens'), но UI-контролы сохраняли в другой ключ (modelParams) —
// настройки пользователя фактически ни на что не влияли. Поля убраны из UI;
// используем фиксированные значения (Anthropic API требует max_tokens).
export const DEFAULT_TEMPERATURE = 0.7
export const DEFAULT_MAX_TOKENS = 16384

export { log }
