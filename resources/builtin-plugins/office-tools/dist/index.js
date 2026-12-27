// index — ТОЛЬКО wiring: подключает модули
const state = require('./state')
const { registerTools, restoreLoadedGroups } = require('./tools')
const { registerCommands } = require('./commands')
const { registerUi } = require('./ui')

module.exports.activate = async function (syntee) {
  state.init(syntee)
  registerTools(syntee)
  registerCommands(syntee)
  registerUi(syntee)
  const restored = await restoreLoadedGroups(syntee)
  syntee.log.info('Office Tools 2.0 активирован'
    + (restored.length ? ' (группы из прошлой сессии: ' + restored.join(', ') + ')' : ''))
}

module.exports.deactivate = function () {
  state.cleanup()
}
