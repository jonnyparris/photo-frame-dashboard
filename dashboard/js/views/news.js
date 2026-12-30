// News & Briefing view: Portugal, UK, World & Tech, Grafana headlines + NET stock + daily B2 PT-PT vocab quiz.
(function () {
  'use strict';
  var D = window.DATA, V = { tab: 'headlines', qIdx: 0, progCache: {}, lastQuizId: '' };

  function relTime(iso) {
    if (!iso) return '';
    var ms = Date.now() - Date.parse(iso);
    if (!Number.isFinite(ms) || ms < 0) return '';
    var m = Math.round(ms / 60000);
    if (m < 60) return Math.max(1, m) + 'm';
    var h = Math.round(m / 60);
    if (h < 24) return h + 'h';
    return Math.round(h / 24) + 'd';
  }

  function sparkline(closes, up) {
    if (!closes || closes.length < 2) return '';
    var lo = Math.min.apply(null, closes), hi = Math.max.apply(null, closes);
    var span = hi - lo || 1, w = 68, h = 24, pad = 3;
    var pts = closes.map(function (v, i) {
      var x = pad + (i / (closes.length - 1)) * (w - pad * 2);
      var y = h - pad - ((v - lo) / span) * (h - pad * 2);
      return x.toFixed(1) + ',' + y.toFixed(1);
    }).join(' ');
    return '<svg class="nw-spark" width="' + w + '" height="' + h + '" viewBox="0 0 ' + w + ' ' + h + '" aria-hidden="true">' +
      '<polyline fill="none" stroke="' + (up ? 'var(--ok)' : 'var(--alert)') + '" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" points="' + pts + '"/></svg>';
  }

  function stockBadge() {
    var s = D.stock;
    if (!s || typeof s.price !== 'number') {
      return '<div class="nw-stock is-empty"><span class="nw-sym">NET</span><small>Loading…</small></div>';
    }
    var up = s.change >= 0;
    var sign = up ? '+' : '';
    return '<div class="nw-stock ' + (up ? 'is-up' : 'is-down') + '">' +
      '<span class="nw-sym">NET</span>' +
      '<b class="num">$' + s.price.toFixed(2) + '</b>' +
      '<span class="nw-chg num">' + sign + s.changePct.toFixed(2) + '%</span>' +
      sparkline(s.closes, up) +
      '</div>';
  }

  // ---- PT Quiz persistence (keyed by date + hash of words, answers, and choices)
  function quizId(q) {
    if (!q || !Array.isArray(q.items)) return '';
    var sig = (q.date || '') + ':' + (q.source || '') + ':' + JSON.stringify(q.items.map(function (it) {
      return [it.word, it.answer, it.choices];
    }));
    var h = 2166136261;
    for (var i = 0; i < sig.length; i++) h = Math.imul(h ^ sig.charCodeAt(i), 16777619);
    return (q.date || '') + ':' + (h >>> 0).toString(36);
  }
  function quizKey(id) { return 'homehq:ptquiz:' + id; }
  function loadProgress(q) {
    var id = quizId(q);
    if (!id) return { answers: {} };
    if (V.progCache[id]) return V.progCache[id];
    var prog = { answers: {} };
    try {
      var raw = localStorage.getItem(quizKey(id));
      if (raw) {
        var parsed = JSON.parse(raw);
        if (parsed && parsed.answers && typeof parsed.answers === 'object') prog = { answers: parsed.answers };
      }
    } catch (e) {}
    V.progCache[id] = prog;
    return prog;
  }
  function saveProgress(q, prog) {
    var id = quizId(q);
    if (!id) return;
    V.progCache[id] = prog;
    try { localStorage.setItem(quizKey(id), JSON.stringify(prog)); } catch (e) {}
  }

  function quizStats() {
    var q = D.ptQuiz;
    if (!q || !q.items || !q.items.length) return { done: 0, right: 0, total: 5 };
    var p = loadProgress(q);
    var done = 0, right = 0;
    q.items.forEach(function (it, i) {
      var pick = p.answers[i];
      if (pick) { done++; if (pick === it.answer) right++; }
    });
    return { done: done, right: right, total: q.items.length };
  }

  var SECTIONS = [
    { key: 'portugal', title: 'Portugal', accent: '#006644' },
    { key: 'uk', title: 'United Kingdom', accent: '#1D4ED8' },
    { key: 'techWorld', title: 'World & Tech', accent: '#111111' },
    { key: 'grafana', title: 'Grafana', accent: '#E6522C' }
  ];

  function renderHeadlines() {
    var sec = (D.news && D.news.sections) || {};
    var emptyText = D.newsLoaded ? 'Headlines unavailable' : 'Fetching headlines…';
    return '<div class="nw-grid">' + SECTIONS.map(function (s) {
      var items = (sec[s.key] || []).slice(0, 3);
      var rows = items.length ? items.map(function (it, idx) {
        var age = relTime(it.pubDate);
        return '<button class="nw-item" data-sec="' + s.key + '" data-idx="' + idx + '">' +
          '<span class="nw-meta"><b>' + App.esc(it.source || s.title) + '</b>' + (age ? '<span>' + age + '</span>' : '') + '</span>' +
          '<span class="nw-title">' + App.esc(it.title) + '</span>' +
          '</button>';
      }).join('') : '<div class="nw-empty serif"><i>' + emptyText + '</i></div>';
      return '<div class="nw-card card" style="--sec:' + s.accent + '">' +
        '<div class="nw-card-head"><i class="nw-dot"></i><span class="label">' + s.title + '</span></div>' +
        '<div class="nw-list">' + rows + '</div>' +
        '</div>';
    }).join('') + '</div>';
  }

  function renderQuiz() {
    var q = D.ptQuiz;
    if (!q || !q.items || !q.items.length) {
      return '<div class="qz-wrap card"><div class="nw-empty serif"><i>Preparing today\u2019s Portuguese B2 quiz…</i></div></div>';
    }
    var qid = quizId(q);
    if (V.lastQuizId && V.lastQuizId !== qid) V.qIdx = 0;
    V.lastQuizId = qid;
    var prog = loadProgress(q);
    var total = q.items.length;
    var stats = quizStats();
    var idx = Math.max(0, Math.min(total - 1, V.qIdx));
    var item = q.items[idx];
    var picked = prog.answers[idx] || '';
    var isCorrect = picked && picked === item.answer;

    var dots = q.items.map(function (it, i) {
      var a = prog.answers[i];
      var cls = 'qz-dot' + (i === idx ? ' is-cur' : '') + (a ? (a === it.answer ? ' is-ok' : ' is-no') : '');
      return '<button class="' + cls + '" data-qjump="' + i + '">' + (i + 1) + '</button>';
    }).join('');

    var choices = item.choices.map(function (c, ci) {
      var cls = 'qz-opt';
      if (picked) {
        if (c === item.answer) cls += ' is-ok';
        else if (c === picked) cls += ' is-no';
        else cls += ' is-dim';
      }
      return '<button class="' + cls + '" data-qpick="' + ci + '"' + (picked ? ' disabled' : '') + '>' +
        '<span class="qz-opt-k">' + String.fromCharCode(65 + ci) + '</span>' +
        '<span class="qz-opt-t">' + App.esc(c) + '</span>' +
        '</button>';
    }).join('');

    var footer = '';
    if (picked) {
      var nextUnanswered = -1;
      for (var j = 1; j <= total; j++) {
        var cand = (idx + j) % total;
        if (!prog.answers[cand]) { nextUnanswered = cand; break; }
      }
      var actionBtn = nextUnanswered >= 0
        ? '<button class="btn btn--solid" data-qjump="' + nextUnanswered + '">Next word ' + App.icon('right', 20) + '</button>'
        : '<button class="btn btn--ghost" data-qreset>Practice again</button>';
      footer = '<div class="qz-reveal ' + (isCorrect ? 'is-ok' : 'is-no') + '">' +
        '<div class="qz-ex">' +
        '  <div class="qz-ex-pt serif">' + App.esc(item.examplePt) + '</div>' +
        '  <div class="qz-ex-en">' + App.esc(item.exampleEn) + '</div>' +
        '</div>' +
        '<div class="qz-act">' +
        (stats.done === total ? '<span class="qz-score num">' + stats.right + '/' + total + ' today</span>' : '') +
        actionBtn + '</div></div>';
    } else {
      footer = '<div class="qz-hint">Tap the closest English meaning · European Portuguese (B2)</div>';
    }

    return '<div class="qz-wrap card">' +
      '<div class="qz-top">' +
      '  <div class="qz-dots">' + dots + '</div>' +
      '  <div class="qz-meta"><span class="label">' + (q.source === 'ai' ? 'Topical B2 · PT-PT' : 'Daily B2 · PT-PT') + '</span>' +
      (item.topic ? '<span class="qz-topic">' + App.esc(item.topic) + '</span>' : '') + '</div>' +
      '</div>' +
      '<div class="qz-prompt">' +
      '  <div class="qz-word serif">' + App.esc(item.word) + '</div>' +
      (item.pos ? '<span class="qz-pos">' + App.esc(item.pos) + '</span>' : '') +
      '</div>' +
      '<div class="qz-opts">' + choices + '</div>' +
      footer +
      '</div>';
  }

  function openArticle(secKey, idx) {
    var list = (D.news && D.news.sections && D.news.sections[secKey]) || [];
    var it = list[idx];
    if (!it) return;
    var sec = SECTIONS.filter(function (s) { return s.key === secKey; })[0] || { title: 'News' };
    var age = relTime(it.pubDate);
    App.sheet(
      '<div class="sheet-pad">' +
      '<div class="label">' + App.esc(sec.title) + ' · ' + App.esc(it.source || '') + (age ? ' · ' + age + ' ago' : '') + '</div>' +
      '<h2 class="sheet-h serif nw-sheet-h">' + App.esc(it.title) + '</h2>' +
      (it.summary ? '<p class="sheet-p nw-sheet-p">' + App.esc(it.summary) + '</p>' : '') +
      '<div class="sheet-actions"><button class="btn btn--solid" data-close>Done</button></div>' +
      '</div>'
    );
  }

  function render() {
    if (!V.el) return;
    var n = App.now();
    var stats = quizStats();
    var qBadge = stats.done === stats.total ? ('\u2713 ' + stats.right + '/' + stats.total) : (stats.done + '/' + stats.total);
    V.el.innerHTML = '<div class="news">' +
      '<div class="nw-head">' +
      '  <div class="nw-head-l"><h1 class="serif">Briefing</h1><span class="label">' + App.fmt.day(n) + ', ' + App.fmt.month(n) + ' ' + n.getDate() + '</span></div>' +
      '  <div class="seg nw-seg">' +
      '    <button class="' + (V.tab === 'headlines' ? 'is-on' : '') + '" data-ntab="headlines">Headlines</button>' +
      '    <button class="' + (V.tab === 'quiz' ? 'is-on' : '') + '" data-ntab="quiz">PT Quiz <span class="num">' + qBadge + '</span></button>' +
      '  </div>' +
      '  ' + stockBadge() +
      '</div>' +
      '<div class="nw-body">' + (V.tab === 'quiz' ? renderQuiz() : renderHeadlines()) + '</div>' +
      '</div>';
  }

  function onClick(e) {
    var tab = e.target.closest('[data-ntab]');
    if (tab) {
      V.tab = tab.dataset.ntab;
      if (V.tab === 'quiz' && D.ptQuiz && D.ptQuiz.items) {
        var p = loadProgress(D.ptQuiz);
        var firstOpen = D.ptQuiz.items.findIndex(function (_, i) { return !p.answers[i]; });
        if (firstOpen >= 0) V.qIdx = firstOpen;
      }
      render();
      return;
    }
    var item = e.target.closest('[data-sec]');
    if (item) { openArticle(item.dataset.sec, Number(item.dataset.idx)); return; }

    var jump = e.target.closest('[data-qjump]');
    if (jump) { V.qIdx = Number(jump.dataset.qjump); render(); return; }

    var pick = e.target.closest('[data-qpick]');
    if (pick && D.ptQuiz && D.ptQuiz.items) {
      var q = D.ptQuiz, it = q.items[V.qIdx];
      if (!it) return;
      var prog = loadProgress(q);
      if (prog.answers[V.qIdx]) return;
      prog.answers[V.qIdx] = it.choices[Number(pick.dataset.qpick)];
      saveProgress(q, prog);
      render();
      return;
    }

    if (e.target.closest('[data-qreset]') && D.ptQuiz) {
      saveProgress(D.ptQuiz, { answers: {} });
      V.qIdx = 0;
      render();
    }
  }

  App.register('news', {
    show: function (el, opts) {
      if (!V.el) {
        V.el = el;
        el.addEventListener('click', onClick);
      }
      if (opts && opts.tab) V.tab = opts.tab;
      render();
    },
    resume: function () { render(); }
  });
  App.on('data', function () { if (App.current === 'news') render(); });
})();
