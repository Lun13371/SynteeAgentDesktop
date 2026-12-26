// preview — текущий документ в панели: статистика, структура с id блоков,
// проверка вёрстки и отправка выбранного блока в чат.
;(function () {
  'use strict'

  function statsLine(stats) {
    if (!stats) return ''
    var parts = []
    if (stats.paragraphs != null) parts.push(stats.paragraphs + ' абзацев')
    if (stats.words != null) parts.push(stats.words + ' слов')
    if (stats.tables != null) parts.push(stats.tables + ' таблиц')
    if (stats.images != null) parts.push(stats.images + ' изображений')
    if (stats.approxPages != null) parts.push('~' + stats.approxPages + ' стр.')
    return parts.join(' · ')
  }

  var curDoc = null

  function render(cur) {
    var root = document.getElementById('ot-preview')
    if (!cur || !cur.name) {
      root.innerHTML = '<div class="ot-muted">Нет активного документа</div>'
      return
    }
    curDoc = cur

    var html = '<div class="ot-preview">'
      + '<div class="ot-file">' + OT.kindBadge(cur.kind)
      + '<div class="ot-file-body">'
      + '<div class="ot-file-name" title="' + OT.esc(cur.path || '') + '">' + OT.esc(cur.name) + '</div>'
      + '<div class="ot-file-meta">' + OT.esc(OT.opLabel(cur.op)) + ' · ' + OT.esc(OT.fmtDate(cur.at)) + '</div>'
      + '</div></div>'

    var st = statsLine(cur.stats)
    if (st) html += '<div class="ot-file-meta" style="margin-top:6px">' + OT.esc(st) + '</div>'

    html += '<div class="ot-toolbar">'
      + '<button class="ot-btn" id="ot-check-btn">Проверить вёрстку</button>'
      + '</div>'
      + '<div id="ot-check-result"></div>'

    var outline = cur.outline
    if (outline && outline.length) {
      html += '<div class="ot-outline">'
      var max = 60
      for (var i = 0; i < outline.length && i < max; i++) {
        var h = outline[i]
        var lvl = Math.max(1, Math.min(4, Number(h.level) || 1))
        html += '<div class="ot-outline-item' + (lvl === 1 ? ' l1' : '') + '"'
          + ' style="padding-left:' + ((lvl - 1) * 14) + 'px"'
          + ' title="' + OT.esc(h.text) + '">'
          + '<span class="ot-outline-text">' + OT.esc(h.text) + '</span>'
          + (h.id ? '<button class="ot-link-btn ot-send-block" data-id="' + OT.esc(h.id) + '"'
            + ' data-text="' + OT.esc(h.text) + '" title="Отправить блок в чат">→</button>' : '')
          + '</div>'
      }
      if (outline.length > max) {
        html += '<div class="ot-muted">…ещё ' + (outline.length - max) + ' заголовков</div>'
      }
      html += '</div>'
    }

    html += '</div>'
    root.innerHTML = html
  }

  function sevColor(sev) {
    return sev === 'error' ? '#d13438' : sev === 'warn' ? '#c98a00' : '#5b616e'
  }

  function renderCheck(res) {
    var box = document.getElementById('ot-check-result')
    if (!box) return
    if (!res || !res.findings || !res.findings.length) {
      box.innerHTML = '<div class="ot-set-hint ot-ok">Замечаний нет</div>'
      return
    }
    var html = '<div class="ot-findings">'
    for (var i = 0; i < res.findings.length; i++) {
      var f = res.findings[i]
      html += '<div class="ot-finding">'
        + '<span class="ot-dot" style="background:' + sevColor(f.severity) + '"></span>'
        + '<span class="ot-finding-title">' + OT.esc(f.title) + '</span>'
        + '<span class="ot-finding-count">' + f.count + '</span>'
        + '</div>'
    }
    html += '</div>'
    var fixable = res.findings.some(function (f) { return f.fixable })
    if (fixable) html += '<div class="ot-toolbar"><button class="ot-btn" id="ot-fix-btn">Исправить безопасное</button></div>'
    html += '<div class="ot-finding-note">Подробный список с id — через office_check в чате.</div>'
    box.innerHTML = html
  }

  function runCheck(fix) {
    if (!curDoc || !curDoc.path) return
    var box = document.getElementById('ot-check-result')
    if (box) box.innerHTML = '<div class="ot-muted">' + (fix ? 'Исправление…' : 'Проверка…') + '</div>'
    OT.bridge.call('checkFile', { path: curDoc.path, fix: !!fix }).then(function (res) {
      renderCheck(res)
      if (fix) {
        OT.bridge.call('getCurrent').then(render).catch(function () {})
      }
    }).catch(function (e) {
      if (box) box.innerHTML = '<div class="ot-error">Ошибка проверки: ' + OT.esc(e.message) + '</div>'
    })
  }

  function init() {
    var root = document.getElementById('ot-preview')
    root.addEventListener('click', function (ev) {
      var t = ev.target
      if (!t) return
      if (t.id === 'ot-check-btn') return runCheck(false)
      if (t.id === 'ot-fix-btn') return runCheck(true)
      if (t.classList && t.classList.contains('ot-send-block')) {
        var prompt = 'Блок ' + t.dataset.id + ' в файле ' + curDoc.path + ' («' + (t.dataset.text || '').slice(0, 80) + '»): '
        OT.bridge.call('insertPrompt', { prompt: prompt }).catch(function () {})
      }
    })

    var bar = document.getElementById('ot-check-btn')
    if (bar) bar.addEventListener('click', function () { runCheck(false) })

    OT.bridge.call('getCurrent').then(render).catch(function () { render(null) })
    // живое обновление: тулы плагина эмитят 'office:update' { current, reason }
    OT.bridge.on('office:update', function (p) {
      if (p && p.current) {
        render(p.current)
      } else {
        OT.bridge.call('getCurrent').then(render).catch(function () { /* ignore */ })
      }
    })
  }

  window.OT.preview = { init: init }
})()
