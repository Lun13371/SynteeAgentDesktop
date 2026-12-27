/* global require */
/**
 * Уведомления: нативные (системные) как дефолт, overlay — опция для Windows.
 *
 * Покрывается:
 *  - дефолт notifications.mode = 'native' в DEFAULT_SETTINGS (апгрейд существующих
 *    настроек: поле отсутствует → нативные уведомления);
 *  - AppUserModelID в src/main/index.ts совпадает с appId установщика
 *    (electron-builder.windows.yml) — иначе Windows не показывает тосты;
 *  - маршрутизация NotificationManager: native ↔ overlay, платформенный гейт
 *    (на не-Windows всегда native), гейты enabled/showWhen;
 *  - клик по системному тосту permission НЕ выдаёт и не отклоняет разрешение,
 *    а открывает приложение;
 *  - primaryActionId: permission → open, git_sync → open-git.
 */
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')
const ts = require('typescript')

const root = path.join(__dirname, '..')
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8')

function transpile(relPath, requireShim = {}) {
  const source = read(...relPath.split('/'))
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText
  const module = { exports: {} }
  const shim = (spec) => (spec in requireShim ? requireShim[spec] : require(spec))
  new Function('exports', 'require', 'module', js)(module.exports, shim, module)
  return module.exports
}

const withPlatform = (platform, run) => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  try {
    return run()
  } finally {
    Object.defineProperty(process, 'platform', { ...descriptor, configurable: true })
  }
}

function makeWindow({ visible = true, focused = false, minimized = false } = {}) {
  const sent = []
  const win = {
    isVisible: () => visible,
    isFocused: () => focused,
    isMinimized: () => minimized,
    webContents: { send: (channel, payload) => sent.push({ channel, payload }) },
    sent,
  }
  return win
}

function loadNotificationManager({ stored = {}, win = makeWindow(), platform = 'win32' } = {}) {
  const calls = { overlayPushes: [], warmups: 0, hubMessages: [], resolves: [], nativeShows: [], shown: [] }
  const native = {
    isSupported: () => true,
    closeAll: () => {},
    close: () => {},
    show(payload, onAction) {
      calls.nativeShows.push(payload)
      calls.shown.push(onAction)
      return true
    },
  }
  const overlay = {
    sendHub: (channel, data) => calls.hubMessages.push({ channel, data }),
    warmupHub: () => { calls.warmups += 1 },
    showHub: () => {},
    hideAll: () => {},
  }
  const mainWindow = {
    getWindow: () => win,
    show: () => calls.mainWindowShown = true,
  }
  const store = { get: (key) => stored[key] }
  const api = withPlatform(platform, () => transpile('src/main/managers/NotificationManager.ts', {
    '../ipc/notification.ipc': {
      pushNotification: (_overlay, payload) => calls.overlayPushes.push(payload),
    },
    '../ipc/chatShared': {
      resolveConfirm: (reqId, approved) => calls.resolves.push({ reqId, approved }),
    },
    './NativeNotificationManager': { NativeNotificationManager: function () { return native } },
  }))
  const manager = new api.NotificationManager(store, mainWindow, overlay)
  return { manager, calls, api, win, overlay, mainWindow }
}

// ── Конфиг и установщик ────────────────────────────────────────────────────

test('по умолчанию уведомления системные, overlay — не дефолт', () => {
  const constants = transpile('src/shared/constants.ts')
  assert.equal(constants.DEFAULT_SETTINGS.notifications.mode, 'native')
  assert.equal(constants.DEFAULT_SETTINGS.notifications.enabled, true)
})

test('существующие настройки без поля mode получают нативные уведомления', () => {
  const { manager } = loadNotificationManager({
    stored: { notifications: { enabled: true, types: {} } },
  })
  withPlatform('win32', () => {
    assert.equal(manager.getEffectiveMode(), 'native')
    assert.equal(manager.usesOverlayNotifications(), false)
  })
})

test('AppUserModelID Windows совпадает с appId установщика', () => {
  const mainSource = read('src', 'main', 'index.ts')
  const windowsConfig = read('electron-builder.windows.yml')
  const appId = windowsConfig.match(/^appId:\s*(\S+)$/m)?.[1]
  assert.ok(appId, 'appId не найден в electron-builder.windows.yml')
  // Тосты Windows привязываются к AUMID: несовпадение с ярлыком = нет тостов.
  assert.match(mainSource, new RegExp(`process\\.platform === 'win32' \\? '${appId.replace(/\./g, '\\.')}'`))
  assert.match(mainSource, /setAppUserModelId\(/)
})

// ── Маршрутизация ─────────────────────────────────────────────────────────

test('Windows + native: уведомление уходит в системный тост, overlay не трогаем', () => {
  const { manager, calls } = loadNotificationManager({
    stored: { notifications: { enabled: true, mode: 'native', types: {} } },
  })
  withPlatform('win32', () => manager.push({
    type: 'agent_done', title: 'Готово', body: 'Чат', priority: 'success',
    actions: [{ id: 'open', label: 'Открыть' }], chatId: 'c1',
  }))
  assert.equal(calls.nativeShows.length, 1)
  assert.equal(calls.overlayPushes.length, 0)
  assert.equal(calls.nativeShows[0].type, 'agent_done')
})

test('Windows + overlay: уведомление уходит в хаб Syntee, системный тост не нужен', () => {
  const { manager, calls } = loadNotificationManager({
    stored: { notifications: { enabled: true, mode: 'overlay', types: {} } },
  })
  withPlatform('win32', () => manager.push({
    type: 'agent_done', title: 'Готово', body: 'Чат', priority: 'success',
    actions: [{ id: 'open', label: 'Открыть' }], chatId: 'c1',
  }))
  assert.equal(calls.overlayPushes.length, 1)
  assert.equal(calls.nativeShows.length, 0)
})

test('Linux игнорирует overlay-настройку: только системные уведомления', () => {
  const { manager, calls } = loadNotificationManager({
    stored: { notifications: { enabled: true, mode: 'overlay', types: {} } },
    platform: 'linux',
  })
  withPlatform('linux', () => {
    assert.equal(manager.getState().effectiveMode, 'native')
    assert.equal(manager.getState().overlayAvailable, false)
    manager.push({ type: 'agent_done', title: 'Готово', body: 'Чат', priority: 'success', actions: [] })
  })
  assert.equal(calls.nativeShows.length, 1)
  assert.equal(calls.overlayPushes.length, 0)
})

test('гейты enabled и showWhen работают в нативном режиме', () => {
  const disabled = loadNotificationManager({
    stored: { notifications: { enabled: false, mode: 'native', types: {} } },
  })
  disabled.manager.push({ type: 'ai_response', title: 't', priority: 'info', actions: [] })
  assert.equal(disabled.calls.nativeShows.length, 0)

  // ai_response по умолчанию showWhen: 'inactive' — окно активно → тишина.
  const focusedWindow = makeWindow({ visible: true, focused: true })
  const inactive = loadNotificationManager({
    stored: { notifications: { enabled: true, mode: 'native', types: {} } },
    win: focusedWindow,
  })
  inactive.manager.push({ type: 'ai_response', title: 't', priority: 'info', actions: [] })
  assert.equal(inactive.calls.nativeShows.length, 0)

  // permission по умолчанию 'always' — показывается даже поверх активного окна.
  inactive.manager.push({ type: 'permission', title: 't', priority: 'warning', actions: [] })
  assert.equal(inactive.calls.nativeShows.length, 1)
})

test('refreshMode прогревает хаб только для overlay', () => {
  const native = loadNotificationManager({
    stored: { notifications: { enabled: true, mode: 'native', types: {} } },
  })
  withPlatform('win32', () => native.manager.refreshMode())
  assert.equal(native.calls.warmups, 0)

  const overlay = loadNotificationManager({
    stored: { notifications: { enabled: true, mode: 'overlay', types: {} } },
  })
  withPlatform('win32', () => overlay.manager.refreshMode())
  assert.equal(overlay.calls.warmups, 1)
})

// ── Клик по системному тосту ──────────────────────────────────────────────

test('клик по тосту permission открывает приложение и не решает за пользователя', () => {
  const { manager, calls } = loadNotificationManager({
    stored: { notifications: { enabled: true, mode: 'native', types: {} } },
  })
  withPlatform('win32', () => manager.push({
    type: 'permission', title: 'Запрос', body: 'run_command', priority: 'urgent',
    actions: [{ id: 'approve', label: 'Разрешить' }, { id: 'deny', label: 'Отклонить' }],
    reqId: 'req-1', chatId: 'c1',
  }))
  assert.equal(calls.shown.length, 1)
  withPlatform('win32', () => calls.shown[0]('open'))
  assert.equal(calls.resolves.length, 0, 'клик по тосту не должен approve/deny')
  assert.equal(calls.mainWindowShown, true)
})

test('явное действие approve/deny в overlay по-прежнему решает запрос', () => {
  const { manager, calls } = loadNotificationManager({
    stored: { notifications: { enabled: true, mode: 'overlay', types: {} } },
  })
  manager.handleAction({ id: 'n1', actionId: 'approve', type: 'permission', reqId: 'req-2' })
  manager.handleAction({ id: 'n2', actionId: 'deny', type: 'permission', reqId: 'req-3' })
  assert.deepEqual(calls.resolves, [
    { reqId: 'req-2', approved: true },
    { reqId: 'req-3', approved: false },
  ])
})

test('основное действие тоста: permission → open, git_sync → open-git', () => {
  const { primaryActionId } = transpile('src/main/managers/NativeNotificationManager.ts', {
    electron: {
      Notification: class {},
      nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
      app: { isPackaged: false },
    },
  })
  assert.equal(primaryActionId({ type: 'permission', actions: [{ id: 'approve', label: 'A' }, { id: 'deny', label: 'D' }] }), 'open')
  assert.equal(primaryActionId({ type: 'ask_user', actions: [{ id: 'open', label: 'Открыть' }] }), 'open')
  assert.equal(primaryActionId({ type: 'git_sync', actions: [{ id: 'apply', label: 'A' }, { id: 'open-git', label: 'G' }] }), 'open-git')
  assert.equal(primaryActionId({ type: 'agent_done', actions: [{ id: 'open', label: 'Открыть' }] }), 'open')
  assert.equal(primaryActionId({ type: 'system', actions: [{ id: 'plugin:p:cmd', label: 'Cmd' }] }), 'open')
  assert.equal(primaryActionId({ type: 'updates', actions: [] }), 'open')
})
