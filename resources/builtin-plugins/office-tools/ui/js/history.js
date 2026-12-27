// history — история версий текущего документа в панели: список, сравнение, откат.
// Раньше рядом с файлом оставался только один .bak, теперь каждая правка
// кладёт версию в историю (см. lib/core/history.js), и любую можно вернуть.
;(function () {
  'use strict'

  var currentPath = null

  function err(msg) {
    var el = document.getElementById('ot-history-err')
    if (el) {
      el.style.display = msg ? 'block' : 'none'
      el.textContent = msg || ''
    }
  }

  function renderVersions(data) {
    var root = document.getElementById('ot-history')
    if (!root) return
    if (!data || !data.path) {
      root.innerHTML = '<div class="ot-muted">Нет активного документа</div>'
      return
    }
    if (!data.versions || !data.versions.length) {
      root.innerHTML = '<div class="ot-muted">Версий пока нет — документ ещё не правился через Office Tools</div>'
      return
    }
    var html = '<div class="ot-hist-list">'
    for (var i = 0; i < data.versions.length && i < 10; i++) {
      var v = data.versions[i]
      html += '<div class="ot-hist-row" data-id="' + OT.esc(v.id) + '">'
        + '<div class="ot-hist-meta">'
        + '<div class="ot-hist-date">' + OT.esc(OT.fmtDate(v.at)) + '</div>'
        + '<div class="ot-hist-size">' + OT.esc(OT.fmtSize(v.size)) + '</div>'
        + '</div>'
        + '<div class="ot-hist-btns">'
        + '<button class="ot-link-btn ot-hist-diff" data-id="' + OT.esc(v.id) + '" title="Сравнить с текущим файлом">Сравнить</button>'
        + '<button class="ot-link-btn ot-hist-restore" data-id="' + OT.esc(v.id) + '">Откатить</button>'
        + '</div>'
        + '</div>'
    }
    html += '</div><div class="ot-diff" id="ot-diff" style="display:none"></div>'
    root.innerHTML = html
  }

  function load(path) {
    currentPath = path || null
    err('')
    if (!path) return renderVersions(null)
    OT.bridge.call('getHistory', { path: path }).then(renderVersions).catch(function (e) {
      err('Не удалось прочитать историю: ' + e.message)
    })
  }

  function showDiff(version) {
    var box = document.getElementById('ot-diff')
    if (!box) return
    box.style.display = 'block'
    box.textContent = 'Сравнение…'
    OT.bridge.call('diffVersion', { path: currentPath, version: version }).then(function (r) {
      box.textContent = (r && r.text) || 'Различий нет'
    }).catch(function (e) {
      box.textContent = 'Ошибка сравнения: ' + e.message
    })
  }

  function restore(version, btn) {
    if (btn.dataset.armed !== '1') {
      btn.dataset.armed = '1'
      btn.textContent = 'Точно откатить?'
      setTimeout(function () {
        if (btn && btn.dataset) { btn.dataset.armed = '0'; btn.textContent = 'Откатить' }
      }, 3000)
      return
    }
    btn.disabled = true
    btn.textContent = 'Откат…'
    OT.bridge.call('restoreVersion', { path: currentPath, version: version }).then(function (r) {
      err('')
      load(currentPath)
      var box = document.getElementById('ot-diff')
      if (box && r && r.text) { box.style.display = 'block'; box.textContent = r.text }
    }).catch(function (e) {
      btn.disabled = false
      btn.textContent = 'Откатить'
      err('Откат не удался: ' + e.message)
    })
  }

  function init() {
    var root = document.getElementById('ot-history')
    if (!root) return
    root.addEventListener('click', function (ev) {
      var t = ev.target
      if (!t || !t.dataset) return
      if (t.classList.contains('ot-hist-diff')) showDiff(t.dataset.id)
      else if (t.classList.contains('ot-hist-restore')) restore(t.dataset.id, t)
    })

    OT.bridge.call('getCurrent').then(function (cur) {
      if (!cur || !cur.path) return renderVersions(null)
      renderVersions(null)
      var r2 = document.getElementById('ot-history')
      if (r2) r2.innerHTML = '<div class="ot-muted">Загрузка…</div>'
      load(cur.path)
    }).catch(function () { renderVersions(null) })

    // любое действие тулов обновляет «текущий документ» → перечитываем историю
    OT.bridge.on('office:update', function (p) {
      if (p && p.current && p.current.path) load(p.current.path)
    })
  }

  window.OT.history = { init: init }
})()
