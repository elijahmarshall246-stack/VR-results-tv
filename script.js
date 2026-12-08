(function(){
  /* =================================================================
     CONFIG
     ================================================================= */
  const CONFIG = {
    sheetId: '1KmJvICKMVe44DewudUdgdW9AhC_Rif83u6CwELpvZls',
    pollSeconds: 10,
    // Qualifying TV layout. true  → Overall Fastest + By Heats shown side by side.
    //                       false → cycle between the two full-screen (like Knockout TV).
    // Overridden by the "QFTVSidebySide" key in the Settings sheet, which is
    // re-read on every poll — flipping the cell retargets a running TV session.
    qfTvSideBySide: true,
    // Dwell per screen when cycling — used by BOTH Qualifying TV (Overall ⟷ Heats)
    // and Knockout TV (category ⟶ category). Overridden by the "TVScreen Cycle"
    // key in the Settings sheet, in SECONDS (e.g. 12).
    qfTvCycleMs: 12000,
    // When a heat's time lands, that heat is held full-size on its own for this
    // long before the grid fades back. TV mode only.
    heatSpotMs: 15000,
    // Which TV view is on screen: 'qualifying' | 'knockouts' | null (unset).
    // Driven by the "Display" key in the Settings sheet — the remote equivalent of
    // pressing Enter. Applied when the sheet VALUE CHANGES, not on every poll, so a
    // local Enter press isn't snapped back ten seconds later.
    display: null,
    // Ad playback. Overridden by the "Play Ads" key in the Settings sheet.
    playAds: false,
    ads: {
      folder: 'ads',
      // Hold time per still image. Overridden by the "TVAd Cycle" key in the
      // Settings sheet, in SECONDS. Videos ignore it — they play to their end.
      imageMs: 15000,
      imageExts: ['jpg','jpeg','png','webp','gif'],
      videoExts: ['mp4','webm','m4v'],                 // played to their natural end
      maxProbe: 60,        // highest adN we ever look for
      probeGap: 2,         // stop after this many consecutive missing numbers
      retryMs: 30000,      // when the folder is empty, look again this often
    },
    // Events + Settings live in a SEPARATE spreadsheet, read via gviz JSONP
    // (replaces the old Apps Script web app).
    eventsSheetId: '1ghHvvVe4kNnkVUbYTsBHxrfB2MLH-erhOCvlOBbU3Uc',
    eventsGid:   '1914616841',   // drives the header "LIVE" badge (any row live === "Yes")
    settingsGid: '1288723697',   // key|value config: Title, Date, ShowWinner, Show <category>
    // Results come from the RallySprint "Web" tab of MASTER Streaming RS, read by
    // header label through rsweb.js (loaded first by loader.js): qualifying, every
    // class's bracket and each driver's class, all from one poll. No cell
    // addresses live here — moving a column on the Web tab can't break the TV.
    webGid: '119230625',
    knockouts: {
      showWinner: false,   // overridden by the Settings sheet's ShowWinner
      hidden: {},          // normalised class -> true, from "Show <Class> = No"
    },
  };
  const SENTINEL_MS = 30*60000;        // times >= 30:00 treated as "no time set"

  /* ===== TIME HELPERS ===== */
  function parseTimeRaw(v){
    if(v==null||v==='') return null;
    if(typeof v==='number'&&!isNaN(v)) return Math.round(v*1000);
    const s=String(v).trim(); if(!s||/^(dnf|dns|dsq|—|-)$/i.test(s)) return null;
    const p=s.split(/[:.]/).map(x=>x.trim());
    if(p.some(x=>x===''||isNaN(x))){ const f=parseFloat(s); return isNaN(f)?null:Math.round(f*1000); }
    const padMs=x=>(String(x)+'000').slice(0,3); let min=0,sec=0,ms=0;
    if(p.length>=3){ min=+p[0]; sec=+p[1]; ms=+padMs(p[2]); }
    else if(p.length===2){ if(/\./.test(s)&&!/:/.test(s)){ sec=+p[0]; ms=+padMs(p[1]); } else { min=+p[0]; sec=+p[1]; } }
    else sec=+p[0];
    return ((min*60)+sec)*1000+ms;
  }
  /* Single choke point for every time read off the sheet. A faulted timer writes
     0:00:000 into cells; left alone those sort straight to the top of the
     leaderboard and win their bracket match. Every caller already handles null,
     so rejecting non-positive times here covers leaderboard sorting, fastest-lap
     markers, heat-best highlighting and the bracket ADV/winner comparisons. */
  function parseTime(v){
    var n=parseTimeRaw(v);
    return (typeof n==='number'&&isFinite(n)&&n>0)?n:null;
  }
  function fmtTime(ms){ if(ms==null) return '—'; let t=Math.round(ms);
    const m=Math.floor(t/60000); t-=m*60000; const s=Math.floor(t/1000), mm=t-s*1000;
    return String(m).padStart(2,'0')+':'+String(s).padStart(2,'0')+':'+String(mm).padStart(3,'0'); }
  function fmtGap(ms){ const s=Math.floor(ms/1000), mm=ms%1000; return '+'+s+'.'+String(mm).padStart(3,'0'); }

  /* ===== STATE ===== */
  let _gvizSeq=0;  // unique counter for JSONP callback names
  let activeView=0, lastChange=Date.now(), lastDataStr='', tvOn=false;
  let prevPos={}, prevOverallMs={}, prevHeatMs={}, driverToClass={};
  const el=id=>document.getElementById(id), root=el('lb'), list=el('lbList'), grid=el('lbHeatGrid');

  [...el('lbTabs').children].forEach(b=>b.onclick=()=>setView(+b.dataset.view));
  function setView(i){ activeView=i; [...el('lbTabs').children].forEach(b=>b.classList.toggle('active',+b.dataset.view===i));
    el('lbQualifying').classList.toggle('hide',i!==0); el('lbKnockouts').classList.toggle('hide',i!==1);
    el('lbTitleSub').textContent = i===1 ? '· Knockouts' : '· Qualifying'; }

  // Same key rsweb.js uses for its driver → class map.
  function normName(s){return String(s==null?'':s).toLowerCase().replace(/[^a-z0-9]/g,'');}
  function classOf(driver){return driverToClass[normName(driver)]||'';}

  /* ===== DERIVE OVERALL FROM HEATS ===== */
  function deriveOverall(runs){
    const best={};
    runs.forEach(run=> run.heats.forEach(h=> h.entries.forEach(e=>{
      if(e.ms==null||e.ms>=SENTINEL_MS) return; const k=String(e.num);
      if(!best[k]||e.ms<best[k].ms) best[k]={num:e.num,driver:e.driver,ms:e.ms,round:run.label,heat:h.heat};
    })));
    const rows=Object.values(best).map(d=>({id:String(d.num),num:d.num,driver:d.driver,ms:d.ms,round:d.round,heat:d.heat,
      _changed: prevOverallMs[String(d.num)]!=null && prevOverallMs[String(d.num)]!==d.ms}));
    rows.sort((a,b)=>a.ms-b.ms);
    rows.forEach(r=> prevOverallMs[String(r.num)]=r.ms);
    return rows;
  }

  /* ===== RENDER OVERALL (with FLIP) ===== */
  function renderOverall(rows){
    list.style.zoom=''; // reset zoom so FLIP measurements are at 1:1 scale
    // Rows on another Overall page have no box; leaving them out of `first` lets
    // them fade in rather than slide from the top of the screen.
    const first={}; [...list.children].forEach(r=>{ const b=r.getBoundingClientRect(); if(b.height) first[r.dataset.id]=b.top; });
    const leaderMs=rows[0]?.ms ?? null;
    list.innerHTML='';
    rows.forEach((d,idx)=>{
      const pos=idx+1, prev=prevPos[d.id];
      let trend='same', sym='–';
      if(prev!=null&&prev>pos){trend='up'; sym='▲'+(prev-pos);} else if(prev!=null&&prev<pos){trend='down'; sym='▼'+(pos-prev);}
      const row=document.createElement('div');
      row.className='lb__row'+(pos===1?' p1':pos===2?' p2':pos===3?' p3':''); row.dataset.id=d.id;
      // Keep the current Overall page on screen through a rebuild (scaleTvList
      // re-checks the split a frame later).
      if(tvOvRange&&(idx<tvOvRange.from||idx>=tvOvRange.to)) row.classList.add('tvpage-off');
      const gap=d.ms===leaderMs?'FASTEST':fmtGap(d.ms-leaderMs);
      const roundShort=d.round?'QF'+((d.round.match(/\d+/)||[''])[0]):'';
      const roundLbl=roundShort?`<span class="lb__round">${roundShort}</span>`:'';
      const cls=classOf(d.driver);
      const clsLbl=cls?`<span class="lb__rowclass">${cls}</span>`:'';
      row.innerHTML=`<div class="lb__pos">${pos}</div><div class="lb__num">${d.num}</div>`+
        `<div class="lb__who"><div style="min-width:0"><div class="lb__name">${d.driver}</div></div></div>`+
        `<div class="lb__end">${clsLbl}<span class="lb__trend ${trend}">${sym}</span>`+
        `<div class="lb__time${d.ms===leaderMs?' best':''}">${fmtTime(d.ms)}<small>${gap}</small></div>${roundLbl}</div>`;
      list.appendChild(row);
      if(d._changed) row.classList.add('flash');
      prevPos[d.id]=pos;
    });
    [...list.children].forEach((r,i)=>{ const f=first[r.dataset.id];
      if(f!=null){ const dy=f-r.getBoundingClientRect().top; if(dy){ r.style.transform=`translateY(${dy}px)`; r.style.transition='none';
        requestAnimationFrame(()=>{ r.style.transition='transform .55s cubic-bezier(.2,.8,.2,1)'; r.style.transform=''; }); } }
      else { r.style.opacity='0'; r.style.transform='translateY(8px)';
        requestAnimationFrame(()=>{ r.style.transition='all .4s ease '+(i*0.03)+'s'; r.style.opacity=''; r.style.transform=''; }); }
    });
    if(tvOn) scaleTvList();
  }

  /* The board shows ONE qualifying run at a time: whichever is currently being
     timed, i.e. the LAST run carrying any time. The moment the first Qualifying 2
     time lands the board moves off Qualifying 1. Before any time exists at all the
     first run with rows is shown, so the grid is never blank while a field stages.
     Only the on-screen grid is narrowed — Overall Fastest still derives from every
     run, so earlier rounds keep counting towards a driver's best. */
  function currentRun(runs){
    const hasTime=r=>r.heats.some(h=>h.entries.some(e=>e.ms!=null));
    for(let i=runs.length-1;i>=0;i--) if(hasTime(runs[i])) return runs[i];
    return runs.find(r=>r.heats.length)||null;
  }

  /* ===== RENDER HEATS GRID ===== */
  function renderHeats(allRuns){
    grid.innerHTML='';
    const live=currentRun(allRuns);
    const runs=live?[live]:[];
    // Up to 3 runs sit in a single row; 4+ wrap into two rows (4 runs → 2×2) so the
    // columns stay wide enough to read rather than being sliced ever thinner.
    const cols = runs.length<=3 ? Math.max(1,runs.length) : Math.ceil(runs.length/2);
    grid.style.setProperty('--hcols', cols);
    grid.classList.toggle('tight', cols>=4);
    runs.forEach(run=>{
      let runBest=Infinity; run.heats.forEach(h=>h.entries.forEach(e=>{ if(e.ms!=null&&e.ms<SENTINEL_MS&&e.ms<runBest) runBest=e.ms; }));
      const col=document.createElement('div'); col.className='lb__hcol';
      let html=`<div class="lb__hcolhead"><span>${run.label}</span></div>`;
      // The heats sit in two columns under the one full-width header. Build each
      // heat's markup on its own so the list can be split down the middle below.
      const heatHtml=run.heats.map(h=>{
        let html=`<div class="lb__heat"><div class="lb__heatno">${h.heat}</div><div class="lb__hpair">`;
        const heatBest=h.entries.reduce((b,e)=>(e.ms!=null&&e.ms<SENTINEL_MS&&(b===null||e.ms<b))?e.ms:b, null);
        h.entries.forEach(e=>{
          const key=run.label+'|'+e.num, changed=prevHeatMs[key]!=null&&prevHeatMs[key]!==e.ms; prevHeatMs[key]=e.ms;
          const dnf=e.ms==null||e.ms>=SENTINEL_MS;
          const isHeatFastest=!dnf&&heatBest!==null&&e.ms===heatBest;
          const cls=dnf?'dnf':(e.ms===runBest?'best':'');
          html+=`<div class="lb__hentry${changed?' flash':''}${isHeatFastest?' heat-best':''}"><span class="lb__hnum">${e.num}</span>`+
            `<span class="lb__hdrv">${e.driver}</span><span class="lb__htime ${cls}">${dnf?'—':fmtTime(e.ms)}</span></div>`;
        });
        return html+`</div></div>`;
      });
      // Split down the middle so heats read top-to-bottom in the left column, then
      // continue down the right — the odd heat out goes to the left column.
      const half=Math.ceil(heatHtml.length/2);
      const group=h=>`<div class="lb__hgroup">${h.join('')}</div>`;
      html+=`<div class="lb__hbody">`+(heatHtml.length>1
        ? group(heatHtml.slice(0,half))+group(heatHtml.slice(half))
        : group(heatHtml))+`</div>`;
      col.innerHTML=html; grid.appendChild(col);
    });
    // Every run is checked, not just the live one, so a run's heats are already on
    // record by the time it goes live — otherwise its opening heat would be seeded
    // silently and never spotlighted. Only the live run can actually raise one.
    // This also runs off TV, keeping signatures current so entering TV mid-session
    // doesn't replay heats that landed while it was off.
    let fresh=null;
    allRuns.forEach(r=>{ const f=checkNewHeat(r); if(f&&live&&r.label===live.label) fresh=f; });
    heatSigSeeded=true;
    if(tvOn&&fresh) showHeatSpot(fresh.run,fresh.heat);
    if(tvOn) scaleTvHeats();
  }

  /* ===== NEW-HEAT SPOTLIGHT =====
     When a heat posts a time, the grid fades out and that heat is held on its own
     for CONFIG.heatSpotMs, then fades back. TV only: off TV the overlay has no
     fixed height to fill, and the browser view is the operator's console anyway. */
  const spot=el('lbHeatSpot'), heats=el('lbHeats');
  let prevHeatSig={};      // run|heat → {sig, n} as last seen
  let heatSigSeeded=false; // first pass only records; nothing is "new" on load
  let spotTimer=null, spotKey=null;

  const realTimes=h=>h.entries.filter(e=>e.ms!=null&&e.ms<SENTINEL_MS).length;

  /* Returns the heat that most recently gained a time, or null. A heat counts as
     new only when it holds MORE real times than last poll — an edited time, or a
     driver scratched to DNF, must not re-trigger a heat already shown. A heat never
     seen before starts from zero, so a heat that appears already timed does count;
     the heatSigSeeded gate is what stops the first load replaying the whole sheet.
     Heats are walked in ascending order, so when two land in one poll the later
     one wins. */
  function checkNewHeat(run){
    let fresh=null;
    run.heats.forEach(h=>{
      const key=run.label+'|'+h.heat;
      const sig=h.entries.map(e=>e.ms==null?'':e.ms).join(','), n=realTimes(h);
      const prev=prevHeatSig[key]||{sig:'',n:0};
      prevHeatSig[key]={sig:sig,n:n};
      if(!heatSigSeeded) return;
      if(sig!==prev.sig&&n>prev.n) fresh={run:run,heat:h};
    });
    return fresh;
  }

  /* A second time landing in the same heat refreshes the card in place and extends
     the hold rather than re-opening it; a different heat takes it over outright. */
  function showHeatSpot(run,h){
    const key=run.label+'|'+h.heat, reopen=spotKey!==key||!spotTimer;
    spotKey=key;
    const best=h.entries.reduce((b,e)=>(e.ms!=null&&e.ms<SENTINEL_MS&&(b===null||e.ms<b))?e.ms:b,null);
    spot.innerHTML=`<div class="lb__spotcard"><div class="lb__spothead">${run.label} &middot; Heat ${h.heat}</div>`+
      h.entries.map(e=>{
        const dnf=e.ms==null||e.ms>=SENTINEL_MS, win=!dnf&&best!==null&&e.ms===best;
        return `<div class="lb__spotrow${win?' win':''}"><span class="lb__spotnum">${e.num}</span>`+
          `<span class="lb__spotdrv">${e.driver}</span>`+
          `<span class="lb__spottime">${dnf?'—':fmtTime(e.ms)}</span></div>`;
      }).join('')+`</div>`;
    if(reopen){
      heats.classList.add('spotting');
      // The Overall/Heats crossfade would swap views mid-hold, so it is paused for
      // the duration and picked up again in hideHeatSpot().
      if(tvQfInterval){ clearInterval(tvQfInterval); tvQfInterval=null; setTvQf(1); }
      requestAnimationFrame(()=>spot.classList.add('show'));
    }
    clearTimeout(spotTimer);
    spotTimer=setTimeout(hideHeatSpot, CONFIG.heatSpotMs);
  }

  function hideHeatSpot(){
    clearTimeout(spotTimer); spotTimer=null; spotKey=null;
    spot.classList.remove('show'); heats.classList.remove('spotting');
    setTimeout(()=>{ if(!spotTimer) spot.innerHTML=''; }, 600);
    // Resume the cycle ON the heats grid. Restarting it from the top would flip to
    // Overall Fastest the instant the spotlight faded, which reads as a glitch.
    if(tvOn&&!CONFIG.qfTvSideBySide&&!tvQfInterval){
      tvQfInterval=setInterval(nextTvQf, CONFIG.qfTvCycleMs);
    }
  }

  function hideLoading(){
    const s=el('lbSpinner'); if(s) s.classList.add('done');
    const v=el('lbViews'); if(v) v.classList.remove('loading');
  }

  function markUpdated(ok,dataChanged){
    if(dataChanged){ lastChange=Date.now(); const u=el('lbUpdated'); u.classList.add('flash'); setTimeout(()=>u.classList.remove('flash'),350); }
    el('lbErr').style.display=ok?'none':'block'; }
  setInterval(()=>{ const s=Math.round((Date.now()-lastChange)/1000);
    let txt; if(s<2) txt='just now'; else if(s<60) txt='updated '+s+'s ago';
    else { const m=Math.floor(s/60), r=s%60; txt='updated '+m+'m'+(r?' '+r+'s':'')+' ago'; }
    el('lbUpdatedTxt').textContent=txt; },1000);

  /* ===== LIVE: one read of the Web tab feeds qualifying, classes AND knockouts ===== */
  const VRW=window.VRRsWeb;
  function loadLive(cb){
    VRW.load(CONFIG.sheetId, {gid:CONFIG.webGid}, got=>{
      if(!got.q && !got.k){
        el('lbErr').textContent='Could not read the results sheet — check the "Web" tab is shared ("Anyone with link") and published to the web.';
        hideLoading(); markUpdated(false,false); return;
      }
      const data=VRW.parse(got);
      // Heats keep the Web tab's own numbering. A qualifying run with nothing in
      // the sheet is dropped rather than rendered as an empty column, and
      // Qualifying 4 or later additionally needs at least one real time: a
      // pre-loaded Q4 entry list would otherwise earn a permanently blank column
      // at an event that only runs three rounds. Q1-Q3 are never time-gated —
      // that would hide a round while it is staging or part-way through its
      // first heat.
      data.runs=data.runs.filter(run=> run.heats.length &&
        (parseInt(run.key.slice(1),10)<4 || run.heats.some(ht=>ht.entries.some(e=>e.ms!=null))));
      cb(data);
    });
  }

  /* ===== EVENTS / SETTINGS SHEET (separate spreadsheet, gviz JSONP) ===== */
  /* Generic row reader for the events+settings spreadsheet. headers=0 so row 0
     is returned as data; cb(rows) on success, cb(null) on any failure. */
  function gvizRows(gid, cb){
    const base=`https://docs.google.com/spreadsheets/d/${CONFIG.eventsSheetId}/gviz/tq?gid=${gid}&headers=0`;
    const cbName='__gvizCfg'+(++_gvizSeq);
    const script=document.createElement('script');
    window[cbName]=function(resp){ delete window[cbName]; script.remove();
      cb(resp&&resp.status==='ok'?((resp.table&&resp.table.rows)||[]):null); };
    script.onerror=function(){ delete window[cbName]; script.remove(); cb(null); };
    script.src=base+'&tqx=out:json;responseHandler:'+cbName;
    document.head.appendChild(script);
  }
  const cellVal=c=>c?(c.f!=null?c.f:(c.v!=null?String(c.v):'')):'';

  /* ===== LIVE BADGE: a RallySprint event row with live === "Yes" =====
     Only RallySprint events drive the badge — a live Social/Speed/etc. row
     (e.g. "RB26 Practice") must NOT light it up. */
  function loadLiveStatus(){
    gvizRows(CONFIG.eventsGid, rows=>{
      if(!rows){ el('lbLive').style.display='none'; el('lbUpdated').style.display='none'; return; }
      const headers=(rows[0]&&rows[0].c||[]).map(c=>String(cellVal(c)).trim().toLowerCase());
      const liveIdx=headers.indexOf('live'); const typeIdx=headers.indexOf('type'); let live=false;
      if(liveIdx>=0) for(let r=1;r<rows.length;r++){
        const cells=rows[r].c||[];
        const isLive=String(cellVal(cells[liveIdx])).trim().toLowerCase()==='yes';
        const isRallySprint=typeIdx>=0 && String(cellVal(cells[typeIdx])).trim().toLowerCase()==='rallysprint';
        if(isLive&&isRallySprint){ live=true; break; }
      }
      el('lbLive').style.display=live?'':'none';
      el('lbUpdated').style.display=live?'':'none';
    });
  }

  /* ===== SETTINGS: key|value rows → normalized map, then applied to CONFIG/DOM ===== */
  function loadSettings(cb){
    gvizRows(CONFIG.settingsGid, rows=>{
      const out={};
      if(rows) rows.forEach(r=>{
        const cells=r.c||[]; const k=String(cellVal(cells[0])).trim();
        if(k) out[k.toLowerCase().replace(/[^a-z0-9]/g,'')]=String(cellVal(cells[1])).trim();
      });
      cb(out);
    });
  }
  /* Returns true when the visible category set changed, so the caller can rebuild
     the buttons and refetch brackets. */
  function applySettings(s){
    const truthy=v=>/^(yes|true|1|on)$/i.test(String(v||'').trim());
    /* Cycle times are entered in SECONDS ("12", "12s", "12 sec"). A value of 1000
       or more is taken as milliseconds instead, so an operator who types 12000
       still gets 12 seconds rather than a screen that never changes. Anything
       unparseable or absurdly short is ignored and the current value stands. */
    const cycleMs=v=>{
      const n=parseFloat(String(v||'').replace(/[^0-9.]/g,''));
      if(!isFinite(n)||n<=0) return null;
      const ms=n>=1000?n:n*1000;
      return ms>=1000?Math.round(ms):null;
    };
    if('tvscreencycle' in s){ const ms=cycleMs(s.tvscreencycle); if(ms) CONFIG.qfTvCycleMs=ms; }
    if('tvadcycle' in s){ const ms=cycleMs(s.tvadcycle); if(ms) CONFIG.ads.imageMs=ms; }
    if(s.title){ const t=el('lbTitleName'); if(t) t.textContent=s.title; }
    if(s.date){ const d=el('lbDate'); if(d) d.textContent=s.date; }
    if('showwinner' in s) CONFIG.knockouts.showWinner=truthy(s.showwinner);
    if('qftvsidebyside' in s) CONFIG.qfTvSideBySide=truthy(s.qftvsidebyside);
    if('playads' in s) CONFIG.playAds=truthy(s.playads);
    if('display' in s){
      const d=String(s.display||'').toLowerCase().replace(/[^a-z]/g,'');
      if(d.charAt(0)==='q') CONFIG.display='qualifying';
      else if(d.charAt(0)==='k') CONFIG.display='knockouts';
    }
    // Category visibility: "Show <Class> = No" hides that class's bracket.
    // Classes come from the Web tab, so any class can be hidden. Rebuilt from
    // scratch on every read, so switching a class back on brings it back.
    const hidden={};
    Object.keys(s).forEach(k=>{ if(/^show./.test(k) && k!=='showwinner' && !truthy(s[k])) hidden[k.slice(4)]=true; });
    const changed=JSON.stringify(hidden)!==JSON.stringify(CONFIG.knockouts.hidden);
    CONFIG.knockouts.hidden=hidden;
    return changed;
  }

  /* Re-read the Settings tab and push any change into the live UI. */
  function refreshSettings(){
    loadSettings(s=>{
      const catsChanged=applySettings(s);
      if(catsChanged && lastData){
        activeCat=0; ktvCat=0; lastKnockoutStr=''; catNamesStr='';
        applyKnockouts(lastData);
      }
      applyDisplayMode();
      applyQfLayout();
      applyCycleTime();
      applyAdsMode();
    });
  }

  /* ===== ORCHESTRATION ===== */
  let lastData=null;
  function cycle(isInit){
    const done=data=>{
      lastData=data;
      driverToClass=data.classMap||{};
      const runs=data.runs;
      const str=JSON.stringify(runs.map(r=>r.heats.map(h=>h.entries.map(e=>e.ms))));
      const changed=str!==lastDataStr; lastDataStr=str;
      renderHeats(runs); renderOverall(deriveOverall(runs));
      applyKnockouts(data);
      hideLoading();
      if(!isInit) markUpdated(true,changed);
    };
    loadLive(done);
  }
  function start(){ cycle(true); markUpdated(true,true); loadLiveStatus();
    setInterval(()=>{ cycle(false); loadLiveStatus(); refreshSettings(); }, CONFIG.pollSeconds*1000); }

  /* ===== TV "OVERALL FASTEST" AUTO-FIT =====
     Keeps the Overall list clear of the credit footer.
     - Side-by-side TV mode: the list lives in a narrow column, so shrink-to-fit (zoom).
     - Solo/cycling mode: one column if it fits, else two. Never more than two — at
       three or four columns the full-size times squeezed the driver names to nothing.
       A field too big for two columns is split into PAGES (e.g. 42 drivers → 1–21,
       22–42), each shown at full size as its own screen in the qualifying cycle. */
  let tvOvPage=0, tvOvPages=1, tvOvRange=null;   // tvOvRange = rows on screen while paged
  const ovLabel=el('lbOverall').querySelector('.lb__viewlabel');
  function clearOverallPaging(){
    tvOvRange=null; tvOvPages=1;
    list.classList.remove('tvcols');
    list.style.removeProperty('height');
    list.style.removeProperty('--tvcols');
    [...list.children].forEach(r=>r.classList.remove('tvpage-off'));
    if(ovLabel) ovLabel.textContent='Overall Fastest';
  }
  function scaleTvList(){
    list.style.zoom='';
    const solo=tvOn&&root.classList.contains('tvsolo');
    // In solo mode the paging is left in place until the new layout is worked out,
    // so a ten-second poll doesn't flash the whole field for a frame.
    if(!solo) clearOverallPaging();
    if(!tvOn) return;
    requestAnimationFrame(()=>{
      // Cap against the credit footer's actual top edge (the header height varies,
      // so a fixed estimate would let the list run under the footer).
      const credit=root.querySelector('.lb__credit');
      const limitBottom=credit?credit.getBoundingClientRect().top-8
                              :el('lbViews').getBoundingClientRect().bottom-4;
      const availH=limitBottom-list.getBoundingClientRect().top;
      if(!(availH>0)) return;
      if(solo){ pageOverall(availH); return; }
      const listH=list.scrollHeight;
      if(listH>availH) list.style.zoom=String(Math.max(0.55,availH/listH).toFixed(3));
    });
  }
  /* Works from one row's height (not the list's), so it gives the same answer
     whether or not the list is currently paged. */
  function pageOverall(availH){
    const rows=[...list.children], n=rows.length;
    const sample=rows.find(r=>!r.classList.contains('tvpage-off'));
    if(!sample){ tvOvPage=0; clearOverallPaging(); return; }
    const gap=parseFloat(getComputedStyle(list).rowGap)||0;
    const perCol=Math.max(1,Math.floor((availH+gap)/(sample.offsetHeight+gap)));
    if(n<=perCol){ tvOvPage=0; clearOverallPaging(); return; }   // one column fits
    tvOvPages=Math.ceil(n/(perCol*2));
    const perPage=Math.ceil(n/tvOvPages);   // balanced: 42 → 21 + 21, not 22 + 20
    if(tvOvPage>=tvOvPages) tvOvPage=0;
    const from=tvOvPage*perPage, to=Math.min(n,from+perPage);
    tvOvRange={from,to};
    rows.forEach((r,i)=>r.classList.toggle('tvpage-off',i<from||i>=to));
    list.style.setProperty('--tvcols',2);
    list.style.height=availH+'px';
    list.classList.add('tvcols');
    if(ovLabel) ovLabel.textContent=tvOvPages>1?`Overall Fastest · ${from+1}–${to}`:'Overall Fastest';
  }
  /* Fades the list out, swaps page, fades back in. */
  function flipOverallPage(p){
    const ov=el('lbOverall');
    ov.classList.add('pgfade');
    setTimeout(()=>{
      tvOvPage=p; scaleTvList();
      requestAnimationFrame(()=>requestAnimationFrame(()=>ov.classList.remove('pgfade')));
    },400);
  }

  /* Same shrink-to-fit for the heats grid. Once it wraps to two rows (4+ qualifying
     runs) it can run past the credit footer, so zoom it down until it fits. */
  function scaleTvHeats(){
    grid.style.zoom='';
    if(!tvOn) return;
    requestAnimationFrame(()=>{
      const credit=root.querySelector('.lb__credit');
      const limitBottom=credit?credit.getBoundingClientRect().top-8
                              :el('lbViews').getBoundingClientRect().bottom-4;
      const availH=limitBottom-grid.getBoundingClientRect().top, gridH=grid.scrollHeight;
      if(gridH>availH&&availH>0) grid.style.zoom=String(Math.max(0.5,availH/gridH).toFixed(3));
    });
  }

  /* ===== TV MODE (both views) ===== */
  let tvHideTimer=null, tvQfCat=0, tvQfInterval=null;
  let appliedQfSideBySide=null;   // layout currently on screen; null = none applied yet
  const tvExit=el('lbTvExit');
  function showTvExit(){ tvExit.classList.add('show'); clearTimeout(tvHideTimer); tvHideTimer=setTimeout(()=>tvExit.classList.remove('show'),3000); }
  /* When QFTVSidebySide is off, show one qualifying view at a time (0=Overall, 1=Heats)
     and crossfade between them — mirrors the Knockout TV category cycling. */
  function setTvQf(i){ tvQfCat=i;
    el('lbOverall').classList.toggle('qf-hidden', i!==0);
    el('lbHeats').classList.toggle('qf-hidden', i!==1);
    // Leaving Overall: once it has faded out, rewind it to page 1 so it comes
    // back from the top next time round.
    if(i===1&&tvOvPage!==0){ tvOvPage=0; setTimeout(()=>{ if(tvQfCat===1) scaleTvList(); },500); }
    if(tvOn) requestAnimationFrame(i===0?scaleTvList:scaleTvHeats); }
  /* One step of the cycle: Overall page 1 → page 2 → … → Heats → Overall page 1. */
  function nextTvQf(){
    if(tvQfCat===0&&tvOvPage<tvOvPages-1) flipOverallPage(tvOvPage+1);
    else setTvQf(tvQfCat===0?1:0);
  }
  /* Separate from startQfCycle so the dwell time can be changed mid-session
     without snapping the display back to Overall. */
  function armQfCycle(){
    clearInterval(tvQfInterval);
    tvQfInterval=setInterval(nextTvQf, CONFIG.qfTvCycleMs);
  }
  function startQfCycle(){
    root.classList.add('tvsolo'); tvOvPage=0; setTvQf(0);
    armQfCycle();
  }
  function stopQfCycle(){
    clearInterval(tvQfInterval); tvQfInterval=null;
    root.classList.remove('tvsolo');
    el('lbOverall').classList.remove('qf-hidden'); el('lbHeats').classList.remove('qf-hidden');
  }
  /* Puts the qualifying TV layout in sync with CONFIG.qfTvSideBySide. Safe to call
     on every settings poll: it no-ops unless the setting actually changed, so a
     running crossfade is never restarted from the top. */
  function applyQfLayout(){
    if(!tvOn){ appliedQfSideBySide=null; return; }
    if(appliedQfSideBySide===CONFIG.qfTvSideBySide) return;
    appliedQfSideBySide=CONFIG.qfTvSideBySide;
    if(CONFIG.qfTvSideBySide) stopQfCycle(); else startQfCycle();
    requestAnimationFrame(()=>{ scaleTvList(); scaleTvHeats(); });
  }
  /* Pushes a changed "TVScreen Cycle" into whichever cycle is running. Like
     applyQfLayout it no-ops unless the value actually changed, so a running
     dwell isn't restarted from zero on every ten-second settings poll.
     (The ad cycle needs no equivalent: CONFIG.ads.imageMs is read when each
     image goes up, so a new value takes effect on the next slide.) */
  let appliedCycleMs=null;
  function applyCycleTime(){
    if(appliedCycleMs===CONFIG.qfTvCycleMs) return;
    appliedCycleMs=CONFIG.qfTvCycleMs;
    if(tvQfInterval) armQfCycle();
    if(ktvInterval) armKtvCycle();
  }
  function enterTV(){ tvOn=true; root.classList.add('tv'); el('lbTitleSub').textContent='· Qualifying';
    appliedQfSideBySide=null; applyQfLayout(); applyAdsMode();
    showTvExit(); requestAnimationFrame(()=>{ scaleTvList(); scaleTvHeats(); }); if(root.requestFullscreen) root.requestFullscreen().catch(()=>{}); }
  // keepFs means we're switching Qualifying⟷Knockout TV, so ads carry on uninterrupted.
  function exitTV(keepFs){ tvOn=false; hideHeatSpot(); root.classList.remove('tv'); stopQfCycle(); appliedQfSideBySide=null; clearOverallPaging(); tvOvPage=0; list.style.zoom=''; grid.style.zoom=''; clearTimeout(tvHideTimer); tvExit.classList.remove('show'); if(!keepFs){ applyAdsMode(); if(document.fullscreenElement) document.exitFullscreen().catch(()=>{}); } }
  document.addEventListener('mousemove',()=>{ if(tvOn||ktvOn) showTvExit(); });
  // TV build: a single "Start TV" launcher (a real user click → fullscreen is allowed).
  const startScreen=el('lbStart');
  { const sb=el('lbStartBtn'); if(sb) sb.onclick=()=>{ if(startScreen) startScreen.classList.add('hide');
      if(CONFIG.display==='knockouts') enterKnockoutTV(); else { setView(0); enterTV(); } }; }
  { const b=el('lbTvBtn'); if(b) b.onclick=enterTV; }   // legacy button, absent in this build
  tvExit.onclick=()=>{ exitTV(); exitKnockoutTV(); };
  // Re-show the launcher whenever we leave fullscreen (Esc / F11 / browser chrome).
  document.addEventListener('fullscreenchange',()=>{
    if(!document.fullscreenElement){ exitTV(); exitKnockoutTV(); if(startScreen) startScreen.classList.remove('hide'); }
  });
  /* Enter toggles between Qualifying TV and Knockout TV without leaving fullscreen */
  function toggleTvMode(){
    if(tvOn){ exitTV(true); enterKnockoutTV(); }
    else if(ktvOn){ exitKnockoutTV(true); setView(0); enterTV(); }
  }
  /* Remote equivalent of Enter, driven by the Settings sheet's "Display" key.
     Deliberately fires only when the sheet value CHANGES: the operator can still
     press Enter at the machine without the next poll yanking it back. Editing the
     cell always wins from that point on. */
  let appliedDisplay=null;
  function applyDisplayMode(){
    const want=CONFIG.display;
    if(!want||want===appliedDisplay) return;
    appliedDisplay=want;
    if(!(tvOn||ktvOn)){ setView(want==='knockouts'?1:0); return; }  // Start TV honours it later
    // keepFs so the switch happens without dropping out of fullscreen, exactly
    // as toggleTvMode does. requestFullscreen without a user gesture just no-ops
    // here because we're already fullscreen on the same element.
    if(want==='knockouts'&&!ktvOn){ exitTV(true); enterKnockoutTV(); }
    else if(want==='qualifying'&&!tvOn){ exitKnockoutTV(true); setView(0); enterTV(); }
  }
  document.addEventListener('keydown',e=>{
    if(e.key==='Escape'){ exitTV(); exitKnockoutTV(); }
    else if(e.key==='Enter' && (tvOn||ktvOn)){ e.preventDefault(); toggleTvMode(); }
  });

  /* ===== KNOCKOUTS ===== */
  let activeCat=0, knockoutData=null, lastKnockoutStr='';
  let ktvOn=false, ktvCat=0, ktvInterval=null;

  /* Brackets come from the Web tab's knockout table, one per class in the
     order the sheet lists them. rsweb.js shapeRounds decides which rounds
     show: it skips the rounds before the first with data, keeps every slot of
     the rest (so columns stay lined up), and runs the two-stage Round of 32
     (R32 + R16 only until the first Round of 16 time lands). */
  function koFromData(data){
    return (data.knockouts||[])
      .filter(ko=>!CONFIG.knockouts.hidden[normName(ko.name)])
      .map(ko=>({name:ko.name, rounds:VRW.shapeRounds(ko.rounds,{live:true})}));
  }

  /* --- build one slot element --- */
  function makeSlot(slot, adv){
    const isBye=slot.car==='Bye'||slot.driver==='Bye'||(!slot.driver&&(slot.car===''||slot.car==='?'));
    const isTbd=!slot.driver&&!isBye;
    let cls='lb__bslot'+(slot.winner?' winner':isBye?' bye':isTbd?' tbd':'');
    const carDisp=slot.car||'';
    const nameDisp=slot.driver||'TBD';
    const timeDisp=slot.time&&slot.time!==''?`<span class="lb__btime">${slot.time}</span>`:'';
    const advBadge=adv?`<span class="lb__badv">ADV</span>`:'';
    return `<div class="${cls}"><span class="lb__bnum">${carDisp}</span><span class="lb__bname">${nameDisp}</span>${advBadge}<span class="lb__bfill"></span>${timeDisp}</div>`;
  }

  /* --- render bracket for one category --- */
  function renderBracket(catData){
    const bracket=el('lbBracket');
    const bempty=msg=>{ bracket.innerHTML='<div class="lb__bempty">'+msg+'</div>';
      bracket.classList.remove('has-r32'); fitKtvBracket(); };
    if(!catData){ bempty('No knockout data yet.'); return; }
    if(catData.error){ bempty(catData.error); return; }
    if(!Object.keys(catData.rounds||{}).length){ bempty('Bracket not started yet.'); return; }
    const ROUND_LABELS={R32:'Round of 32', R16:'Round of 16', QF:'Quarter-Finals', SF:'Semi-Finals', F:'Finals'};
    const ROUNDS=['R32','R16','QF','SF','F'];
    let html='';
    ROUNDS.forEach(rk=>{
      const matches=catData.rounds[rk]||[];
      if(!matches.length) return;
      html+=`<div class="lb__bround r-${rk}"><div class="lb__broundhead">${ROUND_LABELS[rk]||rk}</div><div class="lb__bmatches">`;
      function mkMatch(m){
        let h=`<div class="lb__bmatchlabel">${rk==='F'?'Final':`${rk}#${m.match}`}</div>`;
        let adv1=false, adv2=false;
        if(rk!=='F'){
          const s1Active=!!(m.slot1.car||m.slot1.driver);
          const s2Active=!!(m.slot2.car||m.slot2.driver);
          const s1Absent=!s1Active||m.slot1.car==='Bye'||m.slot1.driver==='Bye';
          const s2Absent=!s2Active||m.slot2.car==='Bye'||m.slot2.driver==='Bye';
          if(s1Active&&s2Absent){ adv1=true; }
          else if(s2Active&&s1Absent){ adv2=true; }
          else{ const t1=parseTime(m.slot1.time),t2=parseTime(m.slot2.time);
            if(t1!=null&&t2!=null){ adv1=t1<=t2; adv2=!adv1; } }
        }
        return h+makeSlot(m.slot1,adv1)+makeSlot(m.slot2,adv2);
      }
      for(let pi=0; pi<matches.length; pi+=2){
        const m1=matches[pi], m2=matches[pi+1];
        if(!m1) continue;
        const hasPair=!!m2;
        html+=`<div class="lb__bpair${hasPair?'':' single'}">`;
        html+=`<div class="lb__bmatch">${mkMatch(m1)}</div>`;
        if(hasPair) html+=`<div class="lb__bmatch">${mkMatch(m2)}</div>`;
        html+=`</div>`;
      }
      html+=`</div></div>`;
    });
    // Winner column
    const finalsMatches=catData.rounds['F'];
    if(CONFIG.knockouts.showWinner&&finalsMatches&&finalsMatches.length){
      const final=finalsMatches[0];
      const winnerSlot=final.slot1.winner?final.slot1:(final.slot2.winner?final.slot2:null);
      const displaySlot=winnerSlot||{car:'?',driver:'TBD',time:''};
      html+=`<div class="lb__bwinner"><div class="lb__bwinnerlabel">Winner</div>`;
      html+=`<div class="lb__bwinnerslot">${makeSlot({...displaySlot,winner:!!winnerSlot})}</div></div>`;
    }
    bracket.innerHTML=html;
    bracket.classList.toggle('has-r32', !!(catData.rounds.R32||[]).length);
    fitKtvBracket();
  }

  /* Knockout TV: the bracket has a fixed screen height. With a Round of 32 it
     holds 32 slots a column, more than fit at normal size even in the compact
     .has-r32 layout, so scale the whole bracket down until it fits — height and
     width both, as the extra column can push a Winner column off the right. */
  function fitKtvBracket(){
    const b=el('lbBracket');
    b.style.zoom=''; b.style.removeProperty('height'); b.style.removeProperty('width');
    if(!ktvOn) return;
    requestAnimationFrame(()=>{
      const H=b.clientHeight, W=b.clientWidth;
      const z=Math.min(1, H/b.scrollHeight, W/b.scrollWidth);
      if(!(z<0.995)) return;
      const zz=Math.max(0.45,z);
      b.style.zoom=zz.toFixed(3);
      b.style.height=(H/zz)+'px'; b.style.width=(W/zz)+'px';
    });
  }

  /* --- category button wiring --- */
  function setCat(i){
    activeCat=i;
    [...el('lbKcatBtns').children].forEach(b=>b.classList.toggle('active',+b.dataset.cat===i));
    if(knockoutData) renderBracket(knockoutData[i]);
  }
  /* Category buttons follow the classes on the Web tab (minus hidden ones). */
  let catNamesStr='';
  function buildCatButtons(){
    const wrap=el('lbKcatBtns');
    const cats=knockoutData||[];
    if(activeCat>=cats.length) activeCat=0;
    wrap.innerHTML=cats.map((cat,i)=>
      `<button class="lb__kcatbtn${i===activeCat?' active':''}" data-cat="${i}">${cat.name}</button>`).join('');
    [...wrap.children].forEach(b=>b.onclick=()=>setCat(+b.dataset.cat));
  }

  /* Called on every poll with the freshly parsed Web tab. */
  function applyKnockouts(data){
    const cats=koFromData(data);
    const names=JSON.stringify(cats.map(c=>c.name));
    const str=JSON.stringify(cats);
    const changed=str!==lastKnockoutStr; lastKnockoutStr=str;
    knockoutData=cats;
    if(names!==catNamesStr){ catNamesStr=names; buildCatButtons(); if(ktvCat>=cats.length) ktvCat=0; }
    if(changed){
      if(ktvOn) renderBracket(knockoutData[ktvCat]);
      else renderBracket(knockoutData[activeCat]);
    }
  }

  /* --- knockout TV mode --- */
  function setKtvCat(i){
    const label=el('lbKtvLabel');
    label.style.opacity='0';
    setTimeout(()=>{
      ktvCat=i;
      if(knockoutData&&knockoutData[i]) renderBracket(knockoutData[i]);
      label.textContent=(knockoutData&&knockoutData[i])?knockoutData[i].name:'';
      label.style.opacity='1';
    },300);
  }
  /* Same dwell as Qualifying TV, and re-armable mid-session (see armQfCycle). */
  function armKtvCycle(){
    clearInterval(ktvInterval);
    ktvInterval=setInterval(()=>{
      const next=(ktvCat+1)%((knockoutData&&knockoutData.length)||1);
      setKtvCat(next);
    }, CONFIG.qfTvCycleMs);
  }
  function enterKnockoutTV(){
    ktvOn=true;
    setView(1);
    root.classList.add('ktv');
    setKtvCat(0);
    applyAdsMode();
    showTvExit();
    armKtvCycle();
    if(root.requestFullscreen) root.requestFullscreen().catch(()=>{});
  }
  function exitKnockoutTV(keepFs){
    if(!ktvOn) return;
    ktvOn=false;
    clearInterval(ktvInterval); ktvInterval=null;
    root.classList.remove('ktv');
    fitKtvBracket();   // ktvOn is false now, so this just clears the TV scaling
    el('lbKtvLabel').style.opacity='0';
    clearTimeout(tvHideTimer); tvExit.classList.remove('show');
    if(!keepFs){ applyAdsMode(); if(document.fullscreenElement) document.exitFullscreen().catch(()=>{}); }
  }
  { const b=el('lbKtvBtn'); if(b) b.onclick=enterKnockoutTV; }   // legacy button, absent in this build

  /* ===== ADVERTISEMENTS =====
     A browser can't list a directory, so ad files are found by convention:
     ads/ad1.<ext>, ads/ad2.<ext>, … probed in order until CONFIG.ads.probeGap
     consecutive numbers come back empty. Images hold for imageMs, videos play to
     their natural end. The folder is re-probed every time the playlist wraps, so
     files dropped in mid-session appear without reloading the page. */
  let adsOn=false;                 // desired state, mirrored from the Settings sheet
  let adPlaylist=[], adIndex=0, adTimer=null, adRetry=null, adProbing=false;
  const adImg=el('lbAdImg'), adVid=el('lbAdVid');

  function clearAdTimer(){ clearTimeout(adTimer); adTimer=null; }

  /* Resolve one ad slot. Every extension is tried at once; if more than one
     exists the earliest in the configured order wins. Resolves null if none do. */
  function probeAdSlot(n){
    const a=CONFIG.ads, exts=a.imageExts.concat(a.videoExts);
    return new Promise(resolve=>{
      let pending=exts.length, found=null;
      exts.forEach((ext,rank)=>{
        const url=a.folder+'/ad'+n+'.'+ext;
        const isVid=a.videoExts.indexOf(ext)>=0;
        const done=ok=>{
          if(ok&&(!found||rank<found.rank)) found={url,isVid,rank};
          if(--pending===0) resolve(found);
        };
        if(isVid){
          const v=document.createElement('video');
          v.preload='metadata'; v.muted=true;
          v.onloadedmetadata=()=>{ v.onerror=null; done(true); };
          v.onerror=()=>{ v.onloadedmetadata=null; done(false); };
          v.src=url;
        } else {
          const i=new Image();
          i.onload=()=>done(true); i.onerror=()=>done(false);
          i.src=url;
        }
      });
    });
  }

  async function discoverAds(){
    if(adProbing) return adPlaylist;
    adProbing=true;
    const found=[]; let misses=0;
    for(let n=1; n<=CONFIG.ads.maxProbe && misses<CONFIG.ads.probeGap; n++){
      const hit=await probeAdSlot(n);
      if(hit){ found.push(hit); misses=0; } else misses++;
    }
    adProbing=false;
    return found;
  }

  function showAd(){
    if(!adsOn) return;
    if(!adPlaylist.length){ stopAds(); return; }
    const ad=adPlaylist[adIndex];
    clearAdTimer();
    if(ad.isVid){
      adImg.classList.remove('show');
      adVid.classList.add('show');
      adVid.src=ad.url; adVid.load();
      const p=adVid.play();
      if(p&&p.catch) p.catch(()=>nextAd());   // blocked/undecodable → don't stall
    } else {
      adVid.classList.remove('show'); adVid.pause();
      adImg.src=ad.url;
      adImg.classList.add('show');
      adTimer=setTimeout(nextAd, CONFIG.ads.imageMs);
    }
  }

  function nextAd(){
    if(!adsOn) return;
    clearAdTimer();
    adIndex++;
    if(adIndex<adPlaylist.length){ showAd(); return; }
    adIndex=0;
    discoverAds().then(list=>{
      if(!adsOn) return;
      if(list.length) adPlaylist=list;   // keep the old list if a probe comes back empty
      showAd();
    });
  }

  /* A video that stalls would freeze the screen forever, so back 'ended' up with a
     timer sized to the clip. Duration is only known once metadata has loaded. */
  adVid.addEventListener('loadedmetadata',()=>{
    if(!adsOn) return;
    const d=adVid.duration;
    clearAdTimer();
    adTimer=setTimeout(nextAd, (isFinite(d)&&d>0 ? d*1000 : 60000)+3000);
  });
  adVid.addEventListener('ended',()=>{ if(adsOn) nextAd(); });
  adVid.addEventListener('error',()=>{ if(adsOn&&adVid.getAttribute('src')) nextAd(); });

  function startAds(){
    clearTimeout(adRetry); adRetry=null;
    adIndex=0;
    discoverAds().then(list=>{
      if(!adsOn) return;
      adPlaylist=list;
      if(!list.length){
        // Nothing to play — leave the results up rather than blanking the screen.
        root.classList.remove('ads');
        adRetry=setTimeout(startAds, CONFIG.ads.retryMs);
        return;
      }
      root.classList.add('ads');
      showAd();
    });
  }
  function stopAds(){
    clearAdTimer(); clearTimeout(adRetry); adRetry=null;
    root.classList.remove('ads');
    adImg.classList.remove('show'); adVid.classList.remove('show');
    adVid.pause();
  }
  /* Mirrors applyQfLayout: safe to call on every settings poll, no-ops unless the
     effective state changed. Ads only take over an actual TV session. */
  function applyAdsMode(){
    const want=!!CONFIG.playAds && (tvOn||ktvOn);
    if(want===adsOn) return;
    adsOn=want;
    if(want) startAds(); else stopAds();
  }

  /* ===== BOOT: load settings first, apply, then start everything ===== */
  function boot(){
    start();             // Web tab poll (qualifying + knockouts) + live badge + settings
  }
  // applyQfLayout covers the case where "Start TV" was clicked before this first
  // settings read landed — TV would otherwise be stuck on the hardcoded default.
  loadSettings(s=>{ applySettings(s); applyDisplayMode(); applyQfLayout(); applyAdsMode(); boot(); });
})();