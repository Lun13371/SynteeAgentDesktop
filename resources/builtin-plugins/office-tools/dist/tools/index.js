// tools — реестр тулов Office Tools 2.0.
//
// Ядро (9 тулов: office_tools, office_help, office_history, office_restore,
// office_check, word_read, word_create, excel_read, excel_create, ppt_read,
// ppt_create) регистрируется сразу. Остальные группы — по требованию через
// office_tools {load:[…]}: word_edit, excel_edit, ppt_edit, convert, templates, check.

const registry = require('./registry')
const { registerOfficeTools } = require('./office')
const { registerWordTools } = require('./wordCreate')
const { registerWordReadTools } = require('./wordRead')
const { registerWordEditTools } = require('./wordEdit')
const { registerWordCompareTools } = require('./wordCompare')
const { registerExcelTools } = require('./excelCreate')
const { registerExcelReadTools } = require('./excelRead')
const { registerExcelEditTools } = require('./excelEdit')
const { registerConvertTools } = require('./convert')
const { registerComTools } = require('./com')
const { registerPptTools } = require('./pptCreate')
const { registerPptReadTools } = require('./pptRead')
const { registerPptEditTools } = require('./pptEdit')
const { registerPptTemplateTools } = require('./pptTemplates')

/** Модули, которые регистрируют тулы напрямую: перехватываем их в группу. */
function capture(register) {
  const defs = []
  register({ registerTool: d => defs.push(d) })
  return defs
}

function registerTools(syntee) {
  registry.reset()

  // Ядро
  registerOfficeTools(syntee)
  registerWordReadTools(syntee)
  registerWordTools(syntee)
  registerExcelReadTools(syntee)
  registerExcelTools(syntee)
  registerPptReadTools(syntee)
  registerPptTools(syntee)

  // Группы по требованию
  registerWordEditTools(syntee)
  registerExcelEditTools(syntee)
  registerPptEditTools(syntee)
  registerWordCompareTools(syntee)

  registry.defineGroup('convert',
    'Конвертация, экспорт PDF/видео, открытие в MS Office, COM-операции (Word: поля/ревизии/замена в колонтитулах, Excel: диаграммы)',
    [...capture(registerConvertTools), ...capture(registerComTools)])

  registry.defineGroup('templates', 'Каталог, поиск и применение шаблонов презентаций', capture(registerPptTemplateTools))

  registry.registerCore(syntee)
}

/** Восстановить группы, выбранные моделью/пользователем в прошлых сессиях. */
async function restoreLoadedGroups(syntee) {
  try { return await registry.restoreLoaded(syntee) } catch { return [] }
}

module.exports = { registerTools, restoreLoadedGroups }
