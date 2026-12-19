// The results site's one script. It only adds to pages that read whole without it: a playhead with a
// readout on each scenario chart, and a file pane beside the list of an agent's steps. It makes no
// request, stores nothing, and builds what it shows from nodes already in the page (cloned, or set as
// text), never from a string taken as markup.
(function () {
  'use strict';
  var SVG = 'http://www.w3.org/2000/svg';

  function el(name, cls, text) {
    var e = document.createElement(name);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  // A scenario chart: follow the pointer with a line, and say the values at that time. The values come
  // from the "values at each change" table of the same scenario.
  function chart(svg) {
    var max = Number(svg.getAttribute('data-max'));
    var x0 = Number(svg.getAttribute('data-x0'));
    var x1 = Number(svg.getAttribute('data-x1'));
    var scenario = svg.closest('.scenario');
    var table = scenario ? scenario.querySelector('.frames-table') : null;
    if (!(max > 0) || !(x1 > x0) || !table) return;
    var heads = Array.prototype.slice.call(table.querySelectorAll('thead th'), 1).map(function (th) { return th.textContent; });
    var rows = Array.prototype.map.call(table.querySelectorAll('tbody tr[data-t]'), function (tr) {
      return { t: Number(tr.getAttribute('data-t')), tr: tr };
    });
    if (rows.length === 0) return;
    // From this time on the table lists no values (a limit), so the readout must not show any as current.
    var until = table.hasAttribute('data-until') ? Number(table.getAttribute('data-until')) : NaN;
    var line = document.createElementNS(SVG, 'line');
    line.setAttribute('class', 'playhead');
    line.setAttribute('y1', svg.getAttribute('data-top'));
    line.setAttribute('y2', svg.getAttribute('data-bottom'));
    line.setAttribute('visibility', 'hidden');
    svg.appendChild(line);
    var readout = el('p', 'readout', 'Move over the chart to read the values at a time.');
    (svg.closest('.scene') || svg.parentNode).insertAdjacentElement('afterend', readout);
    var current = null;
    function show(clientX) {
      var box = svg.getBoundingClientRect();
      var width = svg.viewBox.baseVal.width;
      if (!(box.width > 0)) return;
      var ux = Math.min(Math.max(((clientX - box.left) / box.width) * width, x0), x1);
      var t = ((ux - x0) / (x1 - x0)) * max;
      line.setAttribute('x1', String(ux));
      line.setAttribute('x2', String(ux));
      line.setAttribute('visibility', 'visible');
      if (current) current.classList.remove('is-now');
      current = null;
      readout.textContent = '';
      readout.appendChild(el('b', '', t.toFixed(2) + ' s'));
      if (isFinite(until) && t >= until - 1e-9) {
        readout.appendChild(document.createTextNode('   values from ' + Number(until.toPrecision(6)) + ' s on are not listed (a limit; see the note under the chart)'));
        return;
      }
      var row = rows[0];
      for (var i = 0; i < rows.length && rows[i].t <= t + 1e-9; i += 1) row = rows[i];
      current = row.tr;
      current.classList.add('is-now');
      var cells = row.tr.querySelectorAll('td');
      for (var c = 0; c < cells.length && c < heads.length; c += 1) {
        if (cells[c].textContent === '') continue;
        readout.appendChild(document.createTextNode('   ' + heads[c] + ' '));
        readout.appendChild(el('b', '', cells[c].textContent));
      }
    }
    svg.addEventListener('pointermove', function (e) { show(e.clientX); });
    svg.addEventListener('pointerdown', function (e) { show(e.clientX); });
  }

  // The steps of a run: a pane beside the list shows the file a step left, and steps through the writes.
  function player(root) {
    var calls = Array.prototype.filter.call(root.querySelectorAll('.call'), function (c) { return c.querySelector('.preview'); });
    if (calls.length === 0) return;
    var cut = root.hasAttribute('data-cut');
    var pane = el('aside', 'pane');
    pane.setAttribute('aria-label', 'The file a step wrote');
    var bar = el('div', 'pane-bar');
    var title = el('p', 'pane-title');
    var prev = el('button', '', 'Previous write');
    var next = el('button', '', 'Next write');
    prev.type = 'button';
    next.type = 'button';
    bar.appendChild(title);
    bar.appendChild(prev);
    bar.appendChild(next);
    var meta = el('p', 'pane-meta');
    var body = el('div', 'pane-body');
    pane.appendChild(bar);
    pane.appendChild(meta);
    pane.appendChild(body);
    root.appendChild(pane);
    root.classList.add('js');
    var at = -1;
    function select(i, scroll) {
      if (i < 0 || i >= calls.length) return;
      if (at >= 0) calls[at].classList.remove('is-current');
      var marks = document.querySelectorAll('.mark-link.is-current');
      for (var m = 0; m < marks.length; m += 1) marks[m].classList.remove('is-current');
      at = i;
      var call = calls[i];
      call.classList.add('is-current');
      var mark = document.querySelector('.mark-link[href="#' + call.id + '"]');
      if (mark) mark.classList.add('is-current');
      var preview = call.querySelector('.preview');
      var n = call.querySelector('.call-n');
      var tool = call.querySelector('.call-tool');
      title.textContent = 'Step ' + (n ? n.textContent : '') + ', ' + (tool ? tool.textContent : '') + ': ' + (preview.getAttribute('data-path') || '');
      var sub = preview.querySelector('summary .sub');
      meta.textContent = 'Write ' + (i + 1) + ' of ' + calls.length + (cut ? ' kept (some files are not kept)' : '') + (sub ? '. ' + sub.textContent : '');
      body.textContent = '';
      for (var k = 0; k < preview.children.length; k += 1) {
        if (preview.children[k].tagName !== 'SUMMARY') body.appendChild(preview.children[k].cloneNode(true));
      }
      prev.disabled = i === 0;
      next.disabled = i === calls.length - 1;
      if (scroll) call.scrollIntoView({ block: 'nearest' });
    }
    calls.forEach(function (call, i) {
      call.classList.add('has-file');
      call.addEventListener('click', function () { select(i, false); });
    });
    prev.addEventListener('click', function () { select(at - 1, true); });
    next.addEventListener('click', function () { select(at + 1, true); });
    function fromHash() {
      var id = location.hash.slice(1);
      for (var i = 0; i < calls.length; i += 1) if (calls[i].id === id) { select(i, false); return true; }
      return false;
    }
    window.addEventListener('hashchange', fromHash);
    if (!fromHash()) select(calls.length - 1, false);
  }

  Array.prototype.forEach.call(document.querySelectorAll('svg.trace[data-max]'), chart);
  Array.prototype.forEach.call(document.querySelectorAll('[data-player]'), player);
})();
