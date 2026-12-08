/* Picks which TV board runs: RallySprint (rsweb.js + script.js) or RallyCross
   (rxtv.js + rxtv.css).

   It reads the Live Calendar (same sheet the boards use for the LIVE badge):
     - a row with Live = Yes and a RallyCross-format Type → RallyCross board
     - anything else (RallySprint live, nothing live, sheet unreachable) →
       RallySprint board, exactly as before this file existed.
   Add ?event=rx or ?event=rs to the address to force one board.

   While the page is open it re-checks every minute. When a different kind of
   event goes live it reloads into the right board — straight away if the TV
   isn't running full screen, otherwise as soon as full screen is left (a reload
   can't re-enter full screen without someone clicking Start TV). */
(function(){
  const TV = {
    // Event types shown with the RallyCross board. Case and spaces don't matter.
    rxTypes: ['RallyCross', 'RallyChase'],
    eventsSheetId: '1ghHvvVe4kNnkVUbYTsBHxrfB2MLH-erhOCvlOBbU3Uc',
    eventsGid: '1914616841',
    boards: {
      rs: { js: ['rsweb.js?v=1', 'script.js?v=3'], css: [] },
      rx: { js: ['rxweb.js?v=1', 'rxtv.js?v=2'], css: ['rxtv.css?v=1'] },
    },
    timeoutMs: 6000,     // give up on the calendar and run RallySprint after this
    recheckMs: 60000,
  };
  const norm = s => String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9]/g, '');
  TV.isRxType = t => TV.rxTypes.some(x => norm(x) === norm(t));
  window.VRTV = TV;

  const forced = (/[?&]event=(rx|rs)(?:&|$)/i.exec(location.search) || [])[1];

  /* cb(type) — the live event's Type ('' when nothing is live), or null when
     the calendar couldn't be read. A RallyCross-format row wins over others. */
  let seq = 0;
  function liveType(cb){
    const name = '__vrTvCal' + (++seq), s = document.createElement('script');
    let done = false;
    const finish = v => { if (done) return; done = true; clearTimeout(timer);
      window[name] = function(){}; s.remove(); cb(v); };
    const timer = setTimeout(() => finish(null), TV.timeoutMs);
    window[name] = resp => {
      if (!resp || resp.status !== 'ok') return finish(null);
      const rows = (resp.table && resp.table.rows) || [];
      const txt = (r, i) => { const c = r && r.c && r.c[i]; return c ? String(c.f != null ? c.f : (c.v != null ? c.v : '')).trim() : ''; };
      const head = ((rows[0] && rows[0].c) || []).map((c, i) => norm(txt(rows[0], i)));
      const li = head.indexOf('live'), ti = head.indexOf('type');
      if (li < 0 || ti < 0) return finish(null);
      let found = '';
      for (let r = 1; r < rows.length; r++) {
        if (norm(txt(rows[r], li)) !== 'yes') continue;
        const t = txt(rows[r], ti);
        if (TV.isRxType(t)) { found = t; break; }
        if (!found && norm(t) === 'rallysprint') found = t;
      }
      finish(found);
    };
    s.onerror = () => finish(null);
    s.src = `https://docs.google.com/spreadsheets/d/${TV.eventsSheetId}/gviz/tq?gid=${TV.eventsGid}&headers=0&tqx=out:json;responseHandler:${name}`;
    document.head.appendChild(s);
  }
  const modeFor = type => TV.isRxType(type) ? 'rx' : 'rs';

  function load(mode){
    TV.mode = mode;
    document.documentElement.setAttribute('data-board', mode);
    const b = TV.boards[mode];
    b.css.forEach(href => { const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = href; document.head.appendChild(l); });
    b.js.forEach(src => { const s = document.createElement('script'); s.src = src; s.async = false; document.body.appendChild(s); });
  }

  let pendingReload = false;
  function watch(){
    setInterval(() => liveType(type => {
      if (!type) return;                     // nothing live / unreadable: keep the current board
      if (modeFor(type) === TV.mode) return;
      if (document.fullscreenElement) pendingReload = true; else location.reload();
    }), TV.recheckMs);
    document.addEventListener('fullscreenchange', () => {
      if (pendingReload && !document.fullscreenElement) location.reload();
    });
  }

  if (forced) { load(forced.toLowerCase()); return; }
  liveType(type => { load(type ? modeFor(type) : 'rs'); watch(); });
})();
