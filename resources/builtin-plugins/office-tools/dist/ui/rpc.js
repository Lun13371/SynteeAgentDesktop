// rpc — хендлеры вызовов из iframe (панель + виджеты): synteeBridge.call(...)
const state = require('../state')
const settings = require('../lib/settings')
const paths = require('../lib/paths')
const recent = require('../lib/recent')

function registerHandlers(syntee) {
  // ── Недавние файлы / текущий документ ──
  syntee.ui.handle('getRecent', async () => recent.list())
  syntee.ui.handle('getCurrent', async () => recent.getCurrent())
  syntee.ui.handle('clearRecent', async () => {
    await recent.clear()
    return { ok: true }
  })

  // ── Настройки ──
  syntee.ui.handle('getSettings', async () => settings.get())
  syntee.ui.handle('setSettings', async (patch) => settings.set(patch || {}))
  syntee.ui.handle('pickSaveDir', async () => {
    const dir = await state.api.fs.pickDir({ title: 'Папка для документов Office' })
    if (dir) await settings.set({ saveDir: dir })
    return { dir }
  })
  syntee.ui.handle('getDefaultSaveDir', async () => paths.getSaveDir())

  // ── Действия над файлами (из карточек и панели) ──
  syntee.ui.handle('openFile', async ({ path }) => {
    const ext = (path.split('.').pop() || '').toLowerCase()
    if (ext === 'docx' || ext === 'doc') {
      const com = require('../lib/com/word')
      await com.openDoc(path)
    } else if (ext === 'xlsx' || ext === 'xls') {
      const com = require('../lib/com/excel')
      await com.openBook(path)
    } else if (ext === 'pptx' || ext === 'ppt' || ext === 'ppsx' || ext === 'pps') {
      const com = require('../lib/com/powerpoint')
      await com.openPres(path)
    } else {
      const shell = require('../lib/com/shell')
      await shell.openWithDefault(path)
    }
    return { ok: true }
  })
  syntee.ui.handle('showInFolder', async ({ path }) => {
    const shell = require('../lib/com/shell')
    await shell.showInFolder(path)
    return { ok: true }
  })
  syntee.ui.handle('exportPdf', async ({ path }) => {
    const ext = (path.split('.').pop() || '').toLowerCase()
    let out
    if (ext === 'pptx' || ext === 'ppt' || ext === 'ppsx' || ext === 'pps') {
      const com = require('../lib/com/powerpoint')
      out = path.replace(/\.(pptx|ppt|ppsx|pps)$/i, '.pdf')
      await com.exportPdf(path, out)
    } else {
      const com = require('../lib/com/word')
      out = path.replace(/\.(docx|doc)$/i, '.pdf')
      await com.exportPdf(path, out)
    }
    return { ok: true, out }
  })

  // ── Быстрые действия: промпт в чат (запускает агента) ──
  syntee.ui.handle('quickAction', async ({ prompt }) => {
    if (!prompt) throw new Error('prompt обязателен')
    await state.api.chat.send(prompt)
    return { ok: true }
  })
  syntee.ui.handle('insertPrompt', async ({ prompt }) => {
    // только вставить в поле ввода, не отправлять
    await state.api.chat.send(prompt, { silent: true })
    return { ok: true }
  })

  // ── 2.0: история версий, сравнение, откат, проверки ──
  syntee.ui.handle('getHistory', async ({ path }) => {
    const fs = require('fs')
    if (!path || !fs.existsSync(path)) return { path: null, versions: [] }
    const history = require('../lib/core/history')
    const safefile = require('../lib/core/safefile')
    return {
      path,
      current: safefile.versionOf(fs.readFileSync(path)),
      versions: history.list(path).map(v => ({ id: v.id, at: v.at, size: v.size })),
    }
  })
  syntee.ui.handle('diffVersion', async ({ path, version }) => {
    const { officeHistory } = require('../tools/office')
    return { text: await officeHistory({ path, action: 'diff', version }) }
  })
  syntee.ui.handle('restoreVersion', async ({ path, version }) => {
    const { officeRestore } = require('../tools/office')
    return { text: await officeRestore({ path, version }) }
  })
  syntee.ui.handle('checkFile', async ({ path, fix }) => {
    const { checkFile } = require('../lib/checks')
    return checkFile(path, { fix: !!fix })
  })

  // ── Шаблоны ──
  syntee.ui.handle('getTemplates', async () => {
    const templates = require('../lib/templates')
    return templates.getTemplates()
  })
}

module.exports = { registerHandlers }
