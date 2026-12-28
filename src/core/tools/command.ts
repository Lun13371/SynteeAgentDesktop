import { homedir } from 'os'
import { exec, spawn, type ExecOptions } from 'child_process'
import { stripAnsi, type ToolResult } from './_shared'

/**
 * Claude Code approach: persistent cwd через pwd marker.
 *
 * Каждая команда выполняется в fresh subprocess (child_process.exec),
 * но после команды мы добавляем уникальный маркер `__SYNTEE_CWD__:<path>`,
 * который выводит текущую рабочую директорию. Маркер парсится из вывода,
 * путь сохраняется и передаётся как cwd в следующий runCommand — так cd
 * переживает между вызовами без PTY-сессии.
 *
 * Преимущества над PTY-путём:
 * - Нет ConPTY багов (reprint, clear screen, resize crash, write truncation)
 * - && работает нативно (через cmd.exe или bash)
 * - Ctrl+C / timeout через child_process работает надёжно
 * - Нет echo stripping проблем (pipes не эхоят ввод)
 * - Маркеры не нужны для exit code — он приходит напрямую
 * - Параллельность: несколько runCommand через Promise.all
 * - Стабильно на любой версии Windows
 */

/** Маркер для извлечения cwd из вывода команды. */
const CWD_MARKER = '__SYNTEE_CWD__'

/**
 * Дефолтный таймаут команды: 900 секунд (15 минут).
 *
 * Раньше было 60 с — сборки, установки зависимостей и тестовые прогоны
 * (npm install, gradle, dotnet build) не укладывались и обрывались на
 * середине. Потолок для самого тула поднят отдельно (MAX_RUN_COMMAND_TIMEOUT_MS
 * в core/ai/shared.ts), иначе общий guard агента (180 с) срезал бы команду
 * раньше её собственного таймаута.
 */
export const DEFAULT_COMMAND_TIMEOUT_SEC = 900

export interface RunCommandOptions {
  /** Отмена конкретного вызова (кнопка «Остановить» в карточке тула).
   *  По сигналу убивается всё дерево процессов команды, а не только shell —
   *  иначе дочерние node/gradle-процессы остаются висеть после остановки. */
  signal?: AbortSignal
  /** Верхний аварийный предел на один поток (символов) для вызовов ВНЕ Agent.
   *  Внутри Agent передаётся 0 (без обрезки) — вывод архивируется в Janitor
   *  и подаётся модели адаптивным бюджетом, а не теряется навсегда. */
  maxOutputChars?: number
}

/** Предохранитель для автономных вызовов runCommand вне агента (авто-проверки и т.п.). */
export const STANDALONE_COMMAND_MAX_CHARS = 100_000

function cleanCommandStream(text: string): string {
  return stripAnsi(stripClixmlNoise(text)).replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

/** Без потери данных для агента: уведомление о том, что показано начало и конец потока. */
function capStream(text: string, maxChars: number | undefined): string {
  if (!text || !maxChars || maxChars <= 0 || text.length <= maxChars) return text
  const head = Math.floor(maxChars * 0.7)
  const tail = maxChars - head
  return `${text.slice(0, head)}\n\n...[output cap: omitted ${text.length - maxChars} chars; increase max_chars or narrow the command]...\n\n${text.slice(-tail)}`
}

/** Убивает процесс вместе с дочерними. Windows — taskkill /T, POSIX — группа. */
function killProcessTree(pid: number | undefined): void {
  if (!pid) return
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' })
        .on('error', () => { /* процесс уже умер */ })
    } else {
      try {
        // detached-ребёнок — лидер своей группы: минус pid гасит всё дерево.
        process.kill(-pid, 'SIGKILL')
      } catch {
        process.kill(pid, 'SIGKILL')
      }
    }
  } catch { /* процесс уже завершился */ }
}

interface ExecOutcome {
  stdout: string
  stderr: string
  error?: (Error & { code?: unknown; killed?: boolean; signal?: string; stdout?: string; stderr?: string }) | undefined
  cancelled: boolean
}

type ExecError = Error & {
  code?: unknown
  killed?: boolean
  signal?: string
  stdout?: string
  stderr?: string
}

/** Ошибка в той же форме, что отдаёт exec, — вызывающий код читает её поля. */
function makeExecError(cmd: string, fields: Partial<ExecError> & { message?: string }): ExecError {
  const error = new Error(fields.message ?? `Command failed: ${cmd}`) as ExecError
  return Object.assign(error, fields)
}

/**
 * POSIX-путь: собственный spawn, а не exec.
 *
 * exec собирает строку `shell -c cmd` и жёстко обнуляет `detached`, поэтому
 * дочерний процесс остаётся в группе родителя: `kill(-pid)` даёт ESRCH, гасится
 * только сам bash, а внуки (node, gradle, npm) переживают остановку и держат
 * пайпы открытыми — колбэк exec ждёт их выхода. Здесь ребёнок становится
 * лидером своей группы, и SIGKILL по -pid снимает всё дерево сразу.
 *
 * Буферизация повторяет поведение exec: maxBuffer, timeout с killed/signal,
 * числовой код выхода и прикреплённые stdout/stderr.
 */
function spawnTracked(cmd: string, opts: ExecOptions, signal?: AbortSignal): Promise<ExecOutcome> {
  return new Promise<ExecOutcome>(resolve => {
    const shellPath = typeof opts.shell === 'string' ? opts.shell : '/bin/sh'
    const maxBuffer = typeof opts.maxBuffer === 'number' ? opts.maxBuffer : 1024 * 1024
    const timeoutMs = typeof opts.timeout === 'number' ? opts.timeout : 0
    let stdout = ''
    let stderr = ''
    let size = 0
    let cancelled = false
    let timedOut = false
    let overflow = false
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let child: ReturnType<typeof spawn> | undefined

    const finish = (outcome: ExecOutcome): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve(outcome)
    }
    const stop = (): void => killProcessTree(child?.pid)
    const onAbort = (): void => {
      if (settled) return
      cancelled = true
      stop()
    }

    // Уже отменённый сигнал: команду не запускаем вовсе.
    if (signal?.aborted) {
      finish({ stdout: '', stderr: '', cancelled: true })
      return
    }

    try {
      child = spawn(shellPath, ['-c', cmd], {
        cwd: typeof opts.cwd === 'string' ? opts.cwd : undefined,
        env: (opts.env ?? undefined) as NodeJS.ProcessEnv | undefined,
        // Своя группа процессов: kill(-pid) гасит всё дерево, а не только shell.
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (e) {
      finish({ stdout: '', stderr: '', error: e as ExecError, cancelled: false })
      return
    }

    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      size += Buffer.byteLength(chunk)
      stdout += chunk
      if (size > maxBuffer && !overflow) {
        overflow = true
        stop()
      }
    })
    child.stderr?.on('data', (chunk: string) => {
      size += Buffer.byteLength(chunk)
      stderr += chunk
      if (size > maxBuffer && !overflow) {
        overflow = true
        stop()
      }
    })

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true
        stop()
      }, timeoutMs)
    }

    child.on('error', (e: ExecError) => {
      finish({ stdout, stderr, error: e, cancelled })
    })

    child.on('close', (code, sig) => {
      if (overflow) {
        finish({
          stdout,
          stderr,
          error: makeExecError(cmd, {
            code: 'ERR_CHILD_PROCESS_STDOUT_MAXBUFFER',
            stdout,
            stderr,
            message: `Command failed: ${cmd}\nstdout maxBuffer length exceeded`,
          }),
          cancelled,
        })
        return
      }
      if (code === 0) {
        finish({ stdout, stderr, cancelled })
        return
      }
      finish({
        stdout,
        stderr,
        error: makeExecError(cmd, {
          code: typeof code === 'number' ? code : 1,
          killed: timedOut,
          signal: sig ?? undefined,
          stdout,
          stderr,
          message: `Command failed: ${cmd}\n${stderr}`,
        }),
        cancelled,
      })
    })

    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * exec с ручкой отмены. promisify(exec) не отдаёт ChildProcess, поэтому
 * остановить команду извне было невозможно. Здесь держим ссылку на процесс и
 * по сигналу гасим всё дерево.
 *
 * Windows остаётся на exec: там дерево снимает `taskkill /T`, а ручная сборка
 * аргументов ComSpec (`/d /s /c "…"`) повторяла бы внутренности Node.
 */
function execTracked(cmd: string, opts: ExecOptions, signal?: AbortSignal): Promise<ExecOutcome> {
  if (process.platform !== 'win32') return spawnTracked(cmd, opts, signal)
  return new Promise<ExecOutcome>(resolve => {
    let cancelled = false
    let settled = false
    const onAbort = (): void => {
      if (settled) return
      cancelled = true
      killProcessTree(child?.pid)
    }
    let child: ReturnType<typeof exec> | undefined
    const finish = (outcome: ExecOutcome): void => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      resolve(outcome)
    }
    try {
      child = exec(cmd, opts, (error, stdout, stderr) => {
        // Node 24: у ошибки из колбэка нет .stdout/.stderr (их добавляет
        // только promisify-обёртка exec). Прикрепляем сами — вызывающий код
        // (и cwd-маркер в catch) читает именно эти поля.
        if (error) {
          const enriched = error as Error & { stdout?: string; stderr?: string }
          if (enriched.stdout === undefined) enriched.stdout = String(stdout ?? '')
          if (enriched.stderr === undefined) enriched.stderr = String(stderr ?? '')
        }
        finish({
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          error: error ?? undefined,
          cancelled,
        })
      })
    } catch (e) {
      finish({ stdout: '', stderr: '', error: e as Error, cancelled: false })
      return
    }
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
  })
}

/** Строит суффикс-команду для маркера cwd в зависимости от шелла. */
function buildCwdMarkerSuffix(shell: string | undefined, isWin: boolean): string {
  if (isWin && shell === 'cmd') {
    // CALL expands the escaped variables after the user command runs.
    return ` & call set __syntee_status=%^errorlevel%& for %I in (.) do @echo ${CWD_MARKER}:%~fI& call exit /b %^__syntee_status%`
  } else if (isWin) {
    // Статус определяем по $LASTEXITCODE, если он определён (был native-вызов):
    // это единственный надёжный код выхода процесса. Голый $? для native-команд
    // в PS 5.1 врёт: любой вывод в stderr при перенаправлении (2>&1, пайп)
    // делает $? = false даже при exit code 0, и успешная команда получала
    // красный крестик. $? используем только когда native-вызова не было
    // ($LASTEXITCODE = $null) — это ошибки самих cmdlet'ов PowerShell.
    return `; $__syntee_ok = $?; $__syntee_status = $LASTEXITCODE; Write-Output "${CWD_MARKER}:$($PWD.Path)"; if ($null -ne $__syntee_status) { if ($__syntee_status -ne 0) { exit $__syntee_status }; exit 0 }; if (!$__syntee_ok) { exit 1 }; exit 0`
  } else {
    // bash/zsh — pwd -P возвращает физический путь (без symlink'ов)
    return `\n__syntee_status=$?; echo "${CWD_MARKER}:$(pwd -P)"; exit "$__syntee_status"`
  }
}

/**
 * Извлекает cwd-маркер из stdout, удаляет его из вывода.
 * Возвращает { stdout, cwd } — очищенный stdout и путь (или undefined).
 */
function extractCwdMarker(stdout: string): { stdout: string; cwd?: string } {
  const re = new RegExp(`${CWD_MARKER}:(.+?)[\\r\\n]*$`, 'm')
  const m = stdout.match(re)
  if (!m) return { stdout }
  const cwd = m[1].trim()
  const cleaned = stdout.replace(new RegExp(re.source, re.flags + 'g'), '').replace(/\n{3}/g, '\n\n').trim()
  return { stdout: cleaned, cwd }
}

/**
 * Разворачивает XML-сущности и _xHHHH_-эскейпы, которыми PS сериализует
 * переводы строк в CLIXML (`_x000D__x000A_`).
 */
function decodeClixmlText(raw: string): string {
  return raw
    .replace(/_x([0-9A-Fa-f]{4})_/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

/**
 * Убирает служебный CLIXML-шум PowerShell из stdout/stderr.
 *
 * PowerShell 5.1 при запуске с -EncodedCommand пишет в stderr:
 *   #< CLIXML
 *   <Objs Version="1.1.0.1" …><Obj S="progress" …>…</Obj></Objs>
 * Записи `S="progress"` — прогресс-бары модулей («Подготовка модулей к первому
 * использованию»); это не ошибка команды, но раньше они попадали в результат
 * тула, в UI и в контекст модели. Записи `S="warning"`/`S="error"` —
 * настоящие сообщения: разворачиваем их в плоский текст, чтобы они остались
 * видны. Текст без маркера `#< CLIXML` не трогаем.
 *
 * Маркер ищем именно строкой целиком (`#< CLIXML` на своей строке) вместе с
 * `<Objs`: иначе любой вывод, где этот шум просто упоминается — лог, документация,
 * сообщение коммита — переписывался бы как CLIXML.
 */
function stripClixmlNoise(text: string): string {
  if (!text || !/(?:^|\n)[ \t]*#<\s*CLIXML[ \t]*(?=\r?\n|$)/.test(text) || !text.includes('<Objs')) return text
  return text
    // Записи прогресса — всегда шум (вложенных Obj в них не бывает).
    .replace(/<Obj\s+S="progress"[\s\S]*?<\/Obj>/g, '')
    // Остальные записи: <S S="warning">текст</S> → текст.
    .replace(/<S\s+S="[^"]*">([\s\S]*?)<\/S>/g, (_m, body: string) => `${decodeClixmlText(body)}\n`)
    // Сама обёртка CLIXML.
    .replace(/#<\s*CLIXML/g, '')
    .replace(/<Objs\b[^>]*>/g, '')
    .replace(/<\/Objs>/g, '')
}

export async function runCommand(
  cmd: string,
  cwd?: string,
  shell?: string,
  timeout?: number,
  options?: RunCommandOptions,
): Promise<ToolResult> {
  let effectiveTimeout = timeout ?? DEFAULT_COMMAND_TIMEOUT_SEC
  try {
    const isWin = process.platform === 'win32'

    // ── Pre-processing команды ──
    let processedCmd = cmd

    // #5: PowerShell 5.1 не поддерживает && — заменяем на ; (с note)
    let ampersandNote = ''
    if (isWin && (shell !== 'cmd') && processedCmd.includes('&&')) {
      processedCmd = processedCmd.replace(/&&/g, '; ')
      ampersandNote = '[note: && replaced with ; for PowerShell 5.1 compatibility]\n'
    }

    // #4,#12: git --no-pager + GIT_PAGER=cat — убираем pager (less), который
    // виснет в non-interactive PTY, ожидая нажатия q.
    if (/^\s*git\s+/.test(processedCmd)) {
      processedCmd = processedCmd.replace(/^(\s*)git\s+/, '$1git --no-pager ')
    }

    // #6: tsc/eslint — --pretty false убирает ANSI escape-последовательности,
    // которые забивают PTY-буфер и замедляют вывод. Для tsc увеличиваем timeout.
    const isTsc = /\btsc\b/.test(processedCmd) && !/--pretty\s+false/.test(processedCmd) && !/--pretty\s+true/.test(processedCmd)
    if (isTsc) {
      processedCmd = processedCmd.replace(/\btsc\b/, 'tsc --pretty false')
    }

    // ── Claude Code approach: append cwd marker ──
    // После команды добавляем echo-маркер с текущей директорией.
    // Маркер парсится из stdout после выполнения — cwd переживает между вызовами.
    processedCmd += buildCwdMarkerSuffix(shell, isWin)

    if (isTsc && timeout === undefined && effectiveTimeout < 120) effectiveTimeout = 120
    const timeoutMs = effectiveTimeout * 1000
    const maxBuffer = 50 * 1024 * 1024  // 50MB — большие документы/XML; сверх этого просим писать в файл

    let execCmd: string
    let execOpts: ExecOptions

    if (isWin) {
      // Windows: PowerShell по умолчанию — понимает ls/cat/rm/mkdir/grep и т.д.
      // cmd только если явно указан shell: 'cmd'
      if (shell === 'cmd') {
        // chcp 65001 переключает code page консоли на UTF-8 ДО запуска
        // пользовательской команды. Без этого нативные exe (aapt2, git,
        // tsc) пишут логи в OEM-кодировке (cp866 на русской локали) —
        // Node декодирует stdout как utf8 и получает `attr/??` вместо
        // реальных кириллических имён. `>nul` глушит вывод "65001" из
        // chcp, чтобы он не засорял результат команды.
        execCmd = `chcp 65001 >nul && ${processedCmd}`
        execOpts = {
          cwd: cwd || homedir(),
          timeout: timeoutMs,
          shell: 'cmd.exe',
          encoding: 'utf8',
          maxBuffer,
          env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', GIT_PAGER: 'cat' },
        }
      } else {
        // PowerShell: используем -EncodedCommand (base64 UTF-16LE) вместо
        // встраивания команды в двойные кавычки. Это полностью устраняет
        // проблему экранирования (", $(), backtick и т.д.) — команда передаётся
        // как данные, а не как часть shell-строки.
        // OutputEncoding — как PS декодирует stdout нативных exe в строки.
        // InputEncoding — как PS кодирует строки при записи в консоль и
        // pipe; без него кириллица в аргументах/pipe ломается в PS 5.1.
        // pwsh 7+ UTF-8 по умолчанию — обе строки безвредны (idempotent).
        // $ProgressPreference — PowerShell 5.1 в неинтерактивном режиме
        // (-EncodedCommand) сериализует прогресс-бары модулей («Подготовка
        // модулей к первому использованию») в stderr как CLIXML (`#< CLIXML`).
        // Это служебный шум, не ошибка, но он попадал в вывод тула и в контекст
        // модели. SilentlyContinue отключает запись прогресса, не трогая
        // настоящие ошибки и предупреждения.
        // $global:LASTEXITCODE = $null — сбрасываем перед командой, чтобы
        // суффикс cwd-маркера мог отличить «native-вызова не было» от «код 0».
        const psScript = `$ProgressPreference = 'SilentlyContinue'; [Console]::OutputEncoding=[System.Text.Encoding]::UTF8; [Console]::InputEncoding=[System.Text.Encoding]::UTF8; $global:LASTEXITCODE = $null; ${processedCmd}`
        const encoded = Buffer.from(psScript, 'utf16le').toString('base64')
        execCmd = `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${encoded}`
        execOpts = {
          cwd: cwd || homedir(),
          timeout: timeoutMs,
          encoding: 'utf8',
          maxBuffer,
          env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', GIT_PAGER: 'cat' },
        }
      }
    } else {
      // C.UTF-8 is available on Linux even when no locales have been generated.
      const utf8Locale = process.platform === 'linux' ? 'C.UTF-8' : 'en_US.UTF-8'
      execCmd = processedCmd
      execOpts = {
        cwd: cwd || homedir(),
        timeout: timeoutMs,
        shell: '/bin/bash',
        encoding: 'utf8',
        maxBuffer,
        env: {
          ...process.env,
          PYTHONIOENCODING: 'utf-8',
          PYTHONUTF8: '1',
          LANG: utf8Locale,
          LC_ALL: utf8Locale,
          GIT_PAGER: 'cat',
        },
      }
    }

    const outcome = await execTracked(execCmd, execOpts, options?.signal)
    const { stdout, stderr } = outcome

    // ── Извлекаем cwd-маркер из stdout ──
    const { stdout: stdoutNoMarker, cwd: detectedCwd } = extractCwdMarker(stdout || '')

    // #4: Фильтр git LF/CRLF warnings — забивают вывод и вызывают таймауты
    const gitWarnRe = /^warning:.*LF will be replaced by CRLF.*$/gm
    // ВАЖНО: здесь НЕТ необратимого smartTrimOutput(4000). Агент получает полный
    // очищенный вывод, а уже слой контекста (Agent + ActiveContext) решает, сколько
    // показать сейчас и что сохранить целиком в recall-архиве.
    const streamLimit = options?.maxOutputChars === undefined ? STANDALONE_COMMAND_MAX_CHARS : options.maxOutputChars
    const stdoutClean = capStream(cleanCommandStream(stdoutNoMarker.replace(gitWarnRe, '')), streamLimit)
    const stderrClean = capStream(cleanCommandStream((stderr || '').replace(gitWarnRe, '')), streamLimit)
    let out = stdoutClean || '(no output)'
    if (stderrClean) out += `\n[stderr]:\n${stderrClean}`

    // Остановка пользователем: команда убита, но частичный вывод сохраняем —
    // иначе карточка в чате остаётся пустой и непонятно, что успело выполниться.
    if (outcome.cancelled) {
      return {
        success: false,
        output: `[stopped by user]\n${out}`,
        error: 'Command was stopped by the user.',
        ...(detectedCwd ? { cwd: detectedCwd } : {}),
      }
    }
    if (outcome.error) throw outcome.error
    return {
      success: true,
      output: `${ampersandNote}[exit: 0]\n${out}`,
      ...(detectedCwd ? { cwd: detectedCwd } : {}),
    }
  } catch (e: any) {
    const streamLimit = options?.maxOutputChars === undefined ? STANDALONE_COMMAND_MAX_CHARS : options.maxOutputChars
    const stderrPart = capStream(cleanCommandStream(String(e.stderr ?? '')), streamLimit)

    // Пытаемся извлечь cwd-маркер даже из ошибочного вывода — cd мог успеть
    // сработать до того, как команда упала.
    const { stdout, cwd: detectedCwd } = extractCwdMarker(stripClixmlNoise(String(e.stdout ?? '').trim()).trim())
    const stdoutPart = capStream(cleanCommandStream(stdout), streamLimit)

    // Node child_process marks a process killed by timeout: e.killed=true,
    // e.signal='SIGTERM' (sometimes null, but killed=true). execAsync throws
    // with e.code = null/string (not a number) in this case. Without an
    // explicit check, the timeout was masked as "Command failed" exit:1 —
    // the AI did not understand the command timed out and retried the same
    // call in a loop.
    const timedOut = e.killed === true || e.signal === 'SIGTERM'
    if (timedOut) {
      let out = `[timeout: ${effectiveTimeout}s — process killed]`
      if (stdoutPart) out += `\n[stdout before kill]:\n${stdoutPart}`
      if (stderrPart) out += `\n[stderr before kill]:\n${stderrPart}`
      return {
        success: false,
        output: out,
        error: `Command exceeded the timeout (${effectiveTimeout}s). Pass a larger timeout (up to ${DEFAULT_COMMAND_TIMEOUT_SEC}), run the command in the background, or break it into shorter steps.`,
        ...(detectedCwd ? { cwd: detectedCwd } : {}),
      }
    }
    // maxBuffer exceeded — Node кидает ERR_CHILD_PROCESS_STDOUT_MAXBUFFER
    // с e.code = 'ERR_CHILD_PROCESS_STDOUT_MAXBUFFER'. Без явной проверки
    // это маскировалось как "Command failed" exit:1.
    if (e.code === 'ERR_CHILD_PROCESS_STDOUT_MAXBUFFER') {
      let out = `[output exceeded 50MB limit — partial output below]\n[stdout (partial)]:\n${stdoutPart}`
      if (stderrPart) out += `\n[stderr]:\n${stderrPart}`
      return {
        success: false,
        output: out,
        error: 'Command output exceeded the 50MB maxBuffer limit. Redirect output to a file and read it with read_file (offset/limit) or narrow the command.',
        ...(detectedCwd ? { cwd: detectedCwd } : {}),
      }
    }
    const exitCode = typeof e.code === 'number' ? e.code : 1
    let out = `[exit: ${exitCode}]`
    if (stdoutPart) out += `\n[stdout]:\n${stdoutPart}`
    if (stderrPart) out += `\n[stderr]:\n${stderrPart}`
    return {
      success: false,
      output: out,
      error: stderrPart || e.message?.replace(/Command failed:.+\n?/, '').trim() || 'Command failed',
      ...(detectedCwd ? { cwd: detectedCwd } : {}),
    }
  }
}
