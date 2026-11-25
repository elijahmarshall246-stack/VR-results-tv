/* RallyCross TV board. Loaded by loader.js instead of script.js when a
   RallyCross-format event (RallyCross, RallyChase) is live, or with ?event=rx.

   Data: MASTER Streaming RX → "Web" tab, the same three tables the website's
   RallyCross board reads, columns looked up BY HEADER LABEL:
     Qualifying  Round | Heat | Class | No | Driver | Time | P
     Knockouts   Class | Race | Start | GridTime | No | Driver | Time | Finish
     Settings    Setting | Value   (DriversPerHeat, Class1 … ClassN)
   TV settings (Title, Date, Display, QFTVSidebySide, TVScreen Cycle, Play Ads,
   TVAd Cycle, Show <Class>, Sheet ID) come from the VR Website Settings
   spreadsheet's RallyCross tab.

   Reuses index.html's markup and style.css; the knockouts area is swapped for
   race cards. TV behaviour matches script.js: Start TV, Enter switches
   Qualifying ⟷ Knockouts, Esc exits, Display drives it remotely, ads overlay. */
(function(){
  /* =================================================================
     CONFIG
     ================================================================= */
  const CONFIG = {
    sheetId: '11VG6EY8_0XvEbxc4OcKHPabpAUZ75gELDOv3T-dL_Ao',   // MASTER Streaming RX
    gid:     '1325113839',                                     // "Web" tab
    ranges:  { qualifying: 'A1:G', knockouts: 'I1:P', settings: 'R1:S' },
    pollSeconds: 10,
    eventsSheetId: '1ghHvvVe4kNnkVUbYTsBHxrfB2MLH-erhOCvlOBbU3Uc',
    eventsGid:   '1914616841',   // Live Calendar → LIVE badge
    settingsGid: '1774615058',   // RallyCross Live Results Settings
    defaults: { title: 'International RallyCross', date: '' },
    qfTvSideBySide: true,        // "QFTVSidebySide"
    qfTvCycleMs: 12000,          // "TVScreen Cycle" (seconds in the sheet)
    heatSpotMs: 15000,           // a heat that just posted times is held this long
    display: null,               // "Display": 'qualifying' | 'knockouts'
    playAds: false,              // "Play Ads"
    ads: {
      folder: 'ads', imageMs: 15000,   // "TVAd Cycle"
      imageExts: ['jpg','jpeg','png','webp','gif'], videoExts: ['mp4','webm','m4v'],
      maxProbe: 60, probeGap: 2, retryMs: 30000,
    },
  };
  const TV = window.VRTV || {};
  const isRxType = TV.isRxType || (t => /^rally(cross|chase)$/i.test(String(t||'').replace(/\s+/g,'')));

  /* ===== HELPERS (same rules as the website's rxboard.js) ===== */
  const VR_ERR_RE=/^#(ref|n\/?a|name|value|div\/0|null|num|spill|getting_data)[!?]?$/i;
  const noErr=v=>VR_ERR_RE.test(String(v==null?'':v).trim()) ? '' : v;
  const SENTINEL_MS=30*60000;   // 30:00+ = placeholder / penalty → DNF, never fastest
  const norm=s=>String(s==null?'':s).toLowerCase().replace(/[^a-z0-9]/g,'');
  const esc=s=>String(s==null?'':s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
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
  function parseTime(v){ const n=parseTimeRaw(v); return (typeof n==='number'&&isFinite(n)&&n>0) ? n : null; }
  function fmtTime(ms){ if(ms==null) return '—'; let t=Math.round(ms);
    const m=Math.floor(t/60000); t-=m*60000; const s=Math.floor(t/1000), mm=t-s*1000;
    return String(m).padStart(2,'0')+':'+String(s).padStart(2,'0')+':'+String(mm).padStart(3,'0'); }
  function fmtGap(ms){ const s=Math.floor(ms/1000), mm=ms%1000; return '+'+s+'.'+String(mm).padStart(3,'0'); }
  const isValid=ms=>ms!=null&&ms<SENTINEL_MS;
  function timeDisp(txt,ms){
    if(ms!=null&&ms>=SENTINEL_MS) return {text:'DNF', cls:'dnf'};
    if(ms!=null) return {text:fmtTime(ms), cls:''};
    const t=String(txt||'').trim();
    if(t&&!/^[0:.]+$/.test(t)) return {text:t.toUpperCase(), cls:'dnf'};
    return {text:'—', cls:'dnf'};
  }
  const numOr=(v,d)=>{ const n=parseFloat(String(v||'').replace(/[^0-9.]/g,'')); return isNaN(n)?d:n; };
  const isNumeric=v=>/^\s*\d+\s*$/.test(String(v==null?'':v));
  const truthy=v=>/^(yes|true|1|on)$/i.test(String(v||'').trim());

  /* ===== GVIZ (JSONP) — cb(table|null, error) ===== */
  let _seq=0;
  function gviz(sheetId, params, cb){
    const cbName='__rxTv'+(++_seq);
    const s=document.createElement('script');
    let done=false;
    const finish=(table,err)=>{ if(done) return; done=true; clearTimeout(timer);
      window[cbName]=function(){}; setTimeout(()=>{ try{ delete window[cbName]; }catch(e){} },60000);
      s.remove(); cb(table,err); };
    const timer=setTimeout(()=>finish(null,'timeout'),15000);
    window[cbName]=resp=>{
      if(resp&&resp.status==='ok') finish(resp.table||{cols:[],rows:[]},null);
      else finish(null,(resp&&resp.errors&&resp.errors[0]&&(resp.errors[0].detailed_message||resp.errors[0].message))||'sheet error');
    };
    s.onerror=()=>finish(null,'network');
    s.src=`https://docs.google.com/spreadsheets/d/${sheetId}/gviz/tq?${params}&tqx=out:json;responseHandler:${cbName}`;
    document.head.appendChild(s);
  }
  const cellText=(row,i)=>{ const c=row&&row.c&&row.c[i]; return c?String(noErr(c.f!=null?c.f:(c.v!=null?c.v:''))).trim():''; };
  function records(table, want){
    let rows=(table&&table.rows)||[];
    const keys=Object.keys(want);
    const indexFrom=labels=>{ const idx={}; keys.forEach(k=>{ idx[k]=labels.indexOf(norm(want[k])); }); return idx; };
    const found=idx=>keys.filter(k=>idx[k]>=0).length;
    let idx=indexFrom(((table&&table.cols)||[]).map(c=>norm(c&&c.label)));
    if(found(idx)<keys.length && rows.length){
      const first=rows[0], alt=indexFrom(((first&&first.c)||[]).map((c,i)=>norm(cellText(first,i))));
      if(found(alt)>found(idx)){ idx=alt; rows=rows.slice(1); }
    }
    return rows.map(r=>{ const o={}; keys.forEach(k=>{ o[k]=idx[k]>=0?cellText(r,idx[k]):''; }); return o; });
  }

  /* ===== PARSE (identical to the website) ===== */
  function parseQualifying(recs){
    const runs={};
    recs.forEach((r,i)=>{
      const round=String(r.round||'').toUpperCase().replace(/\s+/g,'');
      const m=round.match(/^Q(\d+)$/); if(!m) return;
      if(!r.driver&&!r.num) return;
      const run=runs[round]||(runs[round]={label:round, n:+m[1], heats:{}});
      const hk=String(r.heat||'').trim()||'—';
      (run.heats[hk]||(run.heats[hk]=[])).push({num:r.num, driver:r.driver, cls:r.cls,
        timeTxt:r.time, ms:parseTime(r.time), p:String(r.p||'').trim(), _i:i});
    });
    return Object.values(runs).sort((a,b)=>a.n-b.n).map(run=>({label:run.label, n:run.n,
      heats:Object.keys(run.heats).sort((a,b)=>numOr(a,1e9)-numOr(b,1e9)||a.localeCompare(b)).map(hk=>{
        const entries=run.heats[hk];
        const rank=e=>isNumeric(e.p)?+e.p:(e.ms!=null?1e6:1e9);
        if(entries.some(e=>isNumeric(e.p))) entries.sort((a,b)=>rank(a)-rank(b)||a._i-b._i);
        return {heat:hk, entries:entries.map(({_i,...e})=>e)};
      })}));
  }
  const RACE_ORDER=['QF1','QF2','QF3','QF4','SF1','SF2','BFINAL','AFINAL'];
  function raceName(key, raw){
    let m=key.match(/^QF(\d+)$/); if(m) return 'Quarter-Final '+m[1];
    m=key.match(/^SF(\d+)$/); if(m) return 'Semi-Final '+m[1];
    if(key==='BFINAL') return 'B Final';
    if(key==='AFINAL') return 'A Final';
    return raw||key;
  }
  function parseKnockouts(recs){
    const byClass={}, classOrder=[];
    recs.forEach((r,i)=>{
      const cls=String(r.cls||'').trim(), rawRace=String(r.race||'').trim();
      if(!cls||!rawRace) return;
      if(!r.driver&&!r.num) return;
      if(!byClass[cls]){ byClass[cls]={}; classOrder.push(cls); }
      const key=rawRace.toUpperCase().replace(/\s+/g,'');
      const race=byClass[cls][key]||(byClass[cls][key]={key, name:raceName(key,rawRace), entries:[], _i:i});
      race.entries.push({start:String(r.start||'').trim(), num:r.num, driver:r.driver,
        gridTxt:r.grid, gridMs:parseTime(r.grid), timeTxt:r.time, ms:parseTime(r.time),
        finish:String(r.finish||'').trim(), _i:i});
    });
    const out={};
    classOrder.forEach(cls=>{
      const races=Object.values(byClass[cls]);
      races.sort((a,b)=>{ const ia=RACE_ORDER.indexOf(a.key), ib=RACE_ORDER.indexOf(b.key);
        return (ia<0?99:ia)-(ib<0?99:ib)||a._i-b._i; });
      out[cls]=races.map(race=>{
        const hasFinish=race.entries.some(e=>e.finish);
        const run=hasFinish||race.entries.some(e=>e.ms!=null||String(e.timeTxt||'').trim());
        const finRank=e=>isNumeric(e.finish)?+e.finish:(e.finish?500:1000);
        race.entries.sort(hasFinish
          ? (a,b)=>finRank(a)-finRank(b)||numOr(a.start,1e9)-numOr(b.start,1e9)||a._i-b._i
          : (a,b)=>numOr(a.start,1e9)-numOr(b.start,1e9)||a._i-b._i);
        return {key:race.key, name:race.name, run,
          entries:race.entries.map(({_i,...e})=>Object.assign(e,{winner:isNumeric(e.finish)&&+e.finish===1}))};
      });
    });
    return {classOrder, byClass:out};
  }
  function parseKeyValues(recs){ const out={}; recs.forEach(r=>{ const k=norm(r.k); if(k) out[k]=String(r.v||'').trim(); }); return out; }

  /* ===== MARKUP: index.html's board, knockouts swapped for race cards ===== */
  const el=id=>document.getElementById(id);
  const root=el('lb');
  root.classList.add('rx');
  el('lbTitleName').textContent=CONFIG.defaults.title;
  el('lbDate').textContent=CONFIG.defaults.date;
  el('lbKnockouts').innerHTML=
    '<div class="lb__viewlabel">Knockouts</div>'+
    '<div class="lb__kcat" id="lbKcatBtns"></div>'+
    '<div class="rx-races" id="rxRaces"><div class="rx-races__inner" id="rxRacesInner"></div></div>';
  { const h=document.querySelector('.lb__starthint'); if(h) h.insertAdjacentHTML('afterbegin','<b>RallyCross</b> &nbsp;·&nbsp; '); }
  const list=el('lbList'), grid=el('lbHeatGrid'), racesOut=el('rxRacesInner');

  /* ===== STATE ===== */
  const state={ runs:[], ko:{classOrder:[],byClass:{}}, sheet:{}, settings:{} };
  let activeView=0, lastChange=Date.now(), lastDataStr='', tvOn=false, ktvOn=false;
  let prevPos={}, prevOverallMs={}, prevHeatMs={}, prevKo={};
  let activeCls=null, ktvIdx=0, ktvInterval=null;

  /* ===== VIEW TABS ===== */
  [...el('lbTabs').children].forEach(b=>b.onclick=()=>setView(+b.dataset.view));
  function setView(i){ activeView=i; [...el('lbTabs').children].forEach(b=>b.classList.toggle('active',+b.dataset.view===i));
    el('lbQualifying').classList.toggle('hide',i!==0); el('lbKnockouts').classList.toggle('hide',i!==1);
    el('lbTitleSub').textContent = i===1 ? '· Knockouts' : '· Qualifying'; }

  /* ===== OVERALL FASTEST (best valid time per car across every round) ===== */
  function deriveOverall(runs){
    const best={};
    runs.forEach(run=>run.heats.forEach(h=>h.entries.forEach(e=>{
      if(!isValid(e.ms)) return;
      const k=String(e.num||e.driver);
      if(!best[k]||e.ms<best[k].ms) best[k]={id:k, num:e.num, driver:e.driver, cls:e.cls, ms:e.ms, round:run.label};
    })));
    const rows=Object.values(best).sort((a,b)=>a.ms-b.ms);
    rows.forEach(r=>{ r._changed=prevOverallMs[r.id]!=null&&prevOverallMs[r.id]!==r.ms; prevOverallMs[r.id]=r.ms; });
    return rows;
  }
  function renderOverall(rows){
    list.style.zoom='';
    const first={}; [...list.children].forEach(r=>{ if(r.dataset.id) first[r.dataset.id]=r.getBoundingClientRect().top; });
    if(!rows.length){ list.innerHTML='<div class="lb__bempty">No qualifying times yet.</div>'; if(tvOn) scaleTvList(); return; }
    const leader=rows[0].ms;
    list.innerHTML='';
    rows.forEach((d,idx)=>{
      const pos=idx+1, prev=prevPos[d.id];
      let trend='same', sym='–';
      if(prev!=null&&prev>pos){trend='up'; sym='▲'+(prev-pos);} else if(prev!=null&&prev<pos){trend='down'; sym='▼'+(pos-prev);}
      const row=document.createElement('div');
      row.className='lb__row'+(pos===1?' p1':pos===2?' p2':pos===3?' p3':''); row.dataset.id=d.id;
      const gap=d.ms===leader?'FASTEST':fmtGap(d.ms-leader);
      row.innerHTML=`<div class="lb__pos">${pos}</div><div class="lb__num">${esc(d.num)}</div>`+
        `<div class="lb__who"><div style="min-width:0"><div class="lb__name">${esc(d.driver)}</div></div></div>`+
        `<div class="lb__end">${d.cls?`<span class="lb__rowclass">${esc(d.cls)}</span>`:''}<span class="lb__trend ${trend}">${sym}</span>`+
        `<div class="lb__time${d.ms===leader?' best':''}">${fmtTime(d.ms)}<small>${gap}</small></div>`+
        `<span class="lb__round">${esc(d.round)}</span></div>`;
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

  /* ===== BY HEATS — the round being run now (last round with a time) ===== */
  function currentRun(runs){
    const hasTime=r=>r.heats.some(h=>h.entries.some(e=>e.ms!=null));
    for(let i=runs.length-1;i>=0;i--) if(hasTime(runs[i])) return runs[i];
    return runs[0]||null;
  }
  const roundTitle=run=>'Qualifying '+run.n;
  function heatEntryHtml(run,e,roundBest){
    const key=run.label+'|'+(e.num||e.driver);
    const changed=prevHeatMs[key]!==undefined&&prevHeatMs[key]!==e.ms; prevHeatMs[key]=e.ms;
    const t=timeDisp(e.timeTxt,e.ms);
    const best=isValid(e.ms)&&e.ms===roundBest;
    const p1=isNumeric(e.p)&&+e.p===1;
    return `<div class="lb__hentry rx-hentry${p1?' rx-p1':''}${changed?' flash':''}">`+
      `<span class="lb__hnum">${esc(e.num)}</span><span class="lb__hdrv">${esc(e.driver)}</span>`+
      `<span class="lb__htime ${best?'best':t.cls}">${esc(t.text)}</span>`+
      `<span class="rx-p">${e.p?esc(e.p):''}</span></div>`;
  }
  function renderHeats(runs){
    const live=currentRun(runs);
    grid.style.setProperty('--hcols','1');
    if(!live){ grid.innerHTML='<div class="lb__bempty">No heats yet.</div>'; return; }
    let roundBest=Infinity;
    live.heats.forEach(h=>h.entries.forEach(e=>{ if(isValid(e.ms)&&e.ms<roundBest) roundBest=e.ms; }));
    const heatHtml=live.heats.map(h=>`<div class="lb__heat rx-heat"><div class="lb__heatno">${esc(h.heat)}</div><div class="lb__hpair">`+
      h.entries.map(e=>heatEntryHtml(live,e,roundBest)).join('')+`</div></div>`);
    // Heats read down the left column then the right, as on the RallySprint TV.
    const half=Math.ceil(heatHtml.length/2), group=h=>`<div class="lb__hgroup">${h.join('')}</div>`;
    grid.innerHTML=`<div class="lb__hcol"><div class="lb__hcolhead"><span>${esc(roundTitle(live))}</span><span class="t">Time · P</span></div>`+
      `<div class="lb__hbody">`+(heatHtml.length>1?group(heatHtml.slice(0,half))+group(heatHtml.slice(half)):group(heatHtml))+`</div></div>`;
    let fresh=null;
    runs.forEach(r=>{ const f=checkNewHeat(r); if(f&&r.label===live.label) fresh=f; });
    heatSigSeeded=true;
    if(tvOn&&fresh) showHeatSpot(fresh.run,fresh.heat);
    if(tvOn) scaleTvHeats();
  }

  /* ===== NEW-HEAT SPOTLIGHT (TV only) — same rules as script.js ===== */
  const spot=el('lbHeatSpot'), heatsEl=el('lbHeats');
  let prevHeatSig={}, heatSigSeeded=false, spotTimer=null, spotKey=null, tvQfCat=0, tvQfInterval=null;
  const realTimes=h=>h.entries.filter(e=>isValid(e.ms)).length;
  function checkNewHeat(run){
    let fresh=null;
    run.heats.forEach(h=>{
      const key=run.label+'|'+h.heat;
      const sig=h.entries.map(e=>(e.ms==null?'':e.ms)+'/'+e.p).join(','), n=realTimes(h);
      const prev=prevHeatSig[key]||{sig:'',n:0};
      prevHeatSig[key]={sig,n};
      if(!heatSigSeeded) return;
      if(sig!==prev.sig&&n>prev.n) fresh={run,heat:h};
    });
    return fresh;
  }
  function showHeatSpot(run,h){
    const key=run.label+'|'+h.heat, reopen=spotKey!==key||!spotTimer;
    spotKey=key;
    spot.innerHTML=`<div class="lb__spotcard"><div class="lb__spothead">${esc(roundTitle(run))} &middot; Heat ${esc(h.heat)}</div>`+
      h.entries.map(e=>{
        const t=timeDisp(e.timeTxt,e.ms), win=isNumeric(e.p)&&+e.p===1;
        return `<div class="lb__spotrow rx-spotrow${win?' win':''}"><span class="rx-spotp">${esc(e.p)}</span>`+
          `<span class="lb__spotnum">${esc(e.num)}</span><span class="lb__spotdrv">${esc(e.driver)}</span>`+
          `<span class="lb__spottime">${esc(t.text)}</span></div>`;
      }).join('')+`</div>`;
    if(reopen){
      heatsEl.classList.add('spotting');
      if(tvQfInterval){ clearInterval(tvQfInterval); tvQfInterval=null; setTvQf(1); }
      requestAnimationFrame(()=>spot.classList.add('show'));
    }
    clearTimeout(spotTimer);
    spotTimer=setTimeout(hideHeatSpot, CONFIG.heatSpotMs);
  }
  function hideHeatSpot(){
    clearTimeout(spotTimer); spotTimer=null; spotKey=null;
    spot.classList.remove('show'); heatsEl.classList.remove('spotting');
    setTimeout(()=>{ if(!spotTimer) spot.innerHTML=''; },600);
    if(tvOn&&!CONFIG.qfTvSideBySide&&!tvQfInterval) armQfCycle();
  }

  /* ===== KNOCKOUTS ===== */
  // Class order: Class1…ClassN from the Web tab's settings table, then any other
  // class in the data. "Show <Class> = No" in the settings tab hides one.
  function koClasses(){
    const found=[];
    Object.keys(state.sheet).forEach(k=>{
      const m=/^class(\d+)$/.exec(k)||/^ko(\d+)class$/.exec(k);
      if(m&&state.sheet[k]) found.push({n:+m[1], c:state.sheet[k]});
    });
    const list=[];
    const add=c=>{ if(c&&!list.some(x=>norm(x)===norm(c))) list.push(c); };
    found.sort((a,b)=>a.n-b.n).forEach(x=>add(x.c));
    state.ko.classOrder.forEach(add);
    return list.filter(c=>{ const k='show'+norm(c); return (k in state.settings)?truthy(state.settings[k]):true; });
  }
  function racesFor(cls){
    const key=Object.keys(state.ko.byClass).find(c=>norm(c)===norm(cls));
    return key?state.ko.byClass[key]:[];
  }
  function raceCard(cls, race, races){
    let entries=race.entries.slice();
    const isA=race.key==='AFINAL', hasB=races.some(r=>r.key==='BFINAL');
    if(isA&&hasB&&!entries.some(e=>numOr(e.start,0)===7)&&!race.run)
      entries.push({start:'7', num:'', driver:'B Final winner', gridTxt:'', gridMs:null, timeTxt:'', ms:null, finish:'', placeholder:true});
    const rows=entries.map(e=>{
      const key=cls+'|'+race.key+'|'+(e.num||e.driver), sig=(e.ms==null?'':e.ms)+'|'+e.finish;
      const changed=!e.placeholder&&prevKo[key]!==undefined&&prevKo[key]!==sig;
      if(!e.placeholder) prevKo[key]=sig;
      const g=timeDisp(e.gridTxt,e.gridMs), t=timeDisp(e.timeTxt,e.ms);
      return `<tr class="${e.winner?'is-winner':''}${e.placeholder?' is-placeholder':''}${changed?' flash':''}">`+
        `<td class="c rx-start">${esc(e.start)}</td><td class="c rx-num">${esc(e.num)}</td>`+
        `<td class="rx-drv">${esc(e.driver)}${e.winner?' <span class="rx-win">Winner</span>':''}</td>`+
        `<td class="r rx-mono rx-col-grid${g.cls?' rx-muted':''}">${e.placeholder?'':esc(g.text)}</td>`+
        `<td class="r rx-mono${t.cls?' rx-muted':''}">${e.placeholder?'':esc(t.text)}</td>`+
        `<td class="c rx-fin">${esc(e.finish)}</td></tr>`;
    }).join('');
    return `<article class="rx-race${/FINAL$/.test(race.key)?' rx-race--final':''}${race.run?'':' is-pending'}">`+
      `<header class="rx-race__head"><h3 class="rx-race__name">${esc(race.name)}</h3>`+
        (race.run?'':'<span class="rx-race__tag">Not run yet</span>')+`</header>`+
      `<table class="rx-race__table"><thead><tr><th class="c">Start</th><th class="c">No.</th><th>Driver</th>`+
        `<th class="r rx-col-grid">Grid time</th><th class="r">Time</th><th class="c">Fin</th></tr></thead><tbody>${rows}</tbody></table>`+
      (isA&&hasB?'<p class="rx-race__note">B Final winner starts 7th</p>':'')+`</article>`;
  }
  /* A TV screen fits two stages, so show the latest two that have a grid:
     Quarter-Finals + Semi-Finals early on, Semi-Finals + Finals later. */
  function stagesFor(races){
    return [
      races.filter(r=>/^QF/.test(r.key)),
      races.filter(r=>/^SF/.test(r.key)),
      races.filter(r=>r.key==='BFINAL'||r.key==='AFINAL'),
      races.filter(r=>!/^(QF|SF)/.test(r.key)&&r.key!=='BFINAL'&&r.key!=='AFINAL'),
    ].filter(s=>s.length);
  }
  function renderKnockouts(){
    const classes=koClasses(), btns=el('lbKcatBtns');
    if(!activeCls||!classes.some(c=>norm(c)===norm(activeCls))) activeCls=classes[0]||null;
    btns.innerHTML=classes.map(c=>`<button class="lb__kcatbtn${norm(c)===norm(activeCls)?' active':''}" data-cls="${esc(c)}">${esc(c)}</button>`).join('');
    [...btns.children].forEach(b=>b.onclick=()=>{ activeCls=b.dataset.cls; renderKnockouts(); });
    // Keep the flash memory current for classes that aren't on screen.
    classes.forEach(c=>{ if(norm(c)!==norm(activeCls)) racesFor(c).forEach(r=>raceCard(c,r,racesFor(c))); });
    racesOut.style.zoom='';
    if(!activeCls){ racesOut.innerHTML='<div class="lb__bempty">Knockouts haven’t started yet.</div>'; return; }
    const races=racesFor(activeCls);
    if(!races.length){ racesOut.innerHTML='<div class="lb__bempty">No knockout races for '+esc(activeCls)+' yet.</div>'; return; }
    let stages=stagesFor(races);
    if(ktvOn) stages=stages.slice(-2);
    racesOut.innerHTML=stages.map(s=>`<div class="rx-stage" style="--n:${Math.min(s.length,4)}">${s.map(r=>raceCard(activeCls,r,races)).join('')}</div>`).join('');
    if(ktvOn){ const lbl=el('lbKtvLabel'); lbl.textContent=activeCls; scaleTvRaces(); }
  }

  /* ===== FETCH ===== */
  function sheetId(){ const s=state.settings.sheetid; return (s&&/^[A-Za-z0-9_-]{25,}$/.test(s))?s:CONFIG.sheetId; }
  function fetchTables(cb){
    const got={}; let left=3, failed=null;
    const done=()=>{ if(--left) return; cb(got,(!got.q&&!got.k)?(failed||'empty'):null); };
    const get=(key,range)=>gviz(sheetId(), `gid=${CONFIG.gid}&headers=1&range=${encodeURIComponent(range)}`, (table,err)=>{
      if(table) got[key]=table; else failed=failed||err; done(); });
    get('q',CONFIG.ranges.qualifying); get('k',CONFIG.ranges.knockouts); get('s',CONFIG.ranges.settings);
  }
  function hideLoading(){ const s=el('lbSpinner'); if(s) s.classList.add('done'); const v=el('lbViews'); if(v) v.classList.remove('loading'); }
  function showError(msg){ const e=el('lbErr'); if(msg){ e.textContent=msg; e.style.display='block'; } else e.style.display='none'; }
  function markChanged(){ lastChange=Date.now(); const u=el('lbUpdated'); u.classList.add('flash'); setTimeout(()=>u.classList.remove('flash'),350); }
  setInterval(()=>{ const s=Math.round((Date.now()-lastChange)/1000);
    let txt; if(s<2) txt='just now'; else if(s<60) txt='updated '+s+'s ago';
    else { const m=Math.floor(s/60), r=s%60; txt='updated '+m+'m'+(r?' '+r+'s':'')+' ago'; }
    el('lbUpdatedTxt').textContent=txt; },1000);

  function renderAll(){
    renderHeats(state.runs);
    renderOverall(deriveOverall(state.runs));
    renderKnockouts();
  }
  function cycle(isInit){
    fetchTables((got,err)=>{
      hideLoading();
      if(err){ showError(err==='timeout'||err==='network'
        ? 'Couldn’t reach the RallyCross results sheet — check it is shared as “Anyone with the link can view”.'
        : 'RallyCross sheet error: '+err); return; }
      showError(null);
      if(got.q) state.runs=parseQualifying(records(got.q,{round:'Round',heat:'Heat',cls:'Class',num:'No',driver:'Driver',time:'Time',p:'P'}));
      if(got.k) state.ko=parseKnockouts(records(got.k,{cls:'Class',race:'Race',start:'Start',grid:'GridTime',num:'No',driver:'Driver',time:'Time',finish:'Finish'}));
      if(got.s) state.sheet=parseKeyValues(records(got.s,{k:'Setting',v:'Value'}));
      const str=JSON.stringify([state.runs,state.ko,state.sheet]);
      const changed=str!==lastDataStr; lastDataStr=str;
      if(changed||isInit) renderAll();
      if(changed&&!isInit) markChanged();
    });
  }

  /* ===== LIVE BADGE: a RallyCross-format calendar row with Live = Yes ===== */
  function loadLiveStatus(){
    gviz(CONFIG.eventsSheetId, `gid=${CONFIG.eventsGid}&headers=0`, table=>{
      const rows=(table&&table.rows)||[];
      const head=((rows[0]&&rows[0].c)||[]).map((c,i)=>norm(cellText(rows[0],i)));
      const li=head.indexOf('live'), ti=head.indexOf('type');
      let live=false;
      if(li>=0&&ti>=0) for(let r=1;r<rows.length;r++) if(norm(cellText(rows[r],li))==='yes'&&isRxType(cellText(rows[r],ti))){ live=true; break; }
      el('lbLive').style.display=live?'':'none';
      el('lbUpdated').style.display=live?'':'none';
    });
  }

  /* ===== SETTINGS (RallyCross tab of VR Website Settings) ===== */
  function loadSettings(cb){
    gviz(CONFIG.eventsSheetId, `gid=${CONFIG.settingsGid}&headers=0`, table=>{
      const out={};
      ((table&&table.rows)||[]).forEach(r=>{ const k=norm(cellText(r,0)); if(k) out[k]=cellText(r,1); });
      cb(out, !!table);
    });
  }
  function applySettings(s){
    const cycleMs=v=>{ const n=parseFloat(String(v||'').replace(/[^0-9.]/g,'')); if(!isFinite(n)||n<=0) return null;
      const ms=n>=1000?n:n*1000; return ms>=1000?Math.round(ms):null; };
    state.settings=s;
    if('tvscreencycle' in s){ const ms=cycleMs(s.tvscreencycle); if(ms) CONFIG.qfTvCycleMs=ms; }
    if('tvadcycle' in s){ const ms=cycleMs(s.tvadcycle); if(ms) CONFIG.ads.imageMs=ms; }
    el('lbTitleName').textContent=s.title||CONFIG.defaults.title;
    el('lbDate').textContent=s.date||CONFIG.defaults.date;
    if('qftvsidebyside' in s) CONFIG.qfTvSideBySide=truthy(s.qftvsidebyside);
    if('playads' in s) CONFIG.playAds=truthy(s.playads);
    if('display' in s){ const d=norm(s.display);
      if(d.charAt(0)==='q') CONFIG.display='qualifying'; else if(d.charAt(0)==='k') CONFIG.display='knockouts'; }
  }
  let lastSettingsStr='';
  function refreshSettings(){
    loadSettings((s,ok)=>{
      if(!ok) return;            // keep the last good settings if a read fails
      applySettings(s);
      const str=JSON.stringify(s);
      if(str!==lastSettingsStr){ lastSettingsStr=str; renderKnockouts(); }
      applyDisplayMode(); applyQfLayout(); applyCycleTime(); applyAdsMode();
    });
  }

  /* ===== TV AUTO-FIT ===== */
  const creditTop=()=>{ const c=root.querySelector('.lb__credit'); return c?c.getBoundingClientRect().top-8:el('lbViews').getBoundingClientRect().bottom-4; };
  function scaleTvList(){
    list.style.zoom=''; list.classList.remove('tvcols'); list.style.removeProperty('height'); list.style.removeProperty('--tvcols');
    if(!tvOn) return;
    requestAnimationFrame(()=>{
      const availH=creditTop()-list.getBoundingClientRect().top, listH=list.scrollHeight;
      if(!(listH>availH&&availH>0)) return;
      if(root.classList.contains('tvsolo')){
        list.style.setProperty('--tvcols', Math.max(2,Math.ceil(listH/availH)));
        list.style.height=availH+'px'; list.classList.add('tvcols');
      } else list.style.zoom=String(Math.max(0.55,availH/listH).toFixed(3));
    });
  }
  function scaleTvHeats(){
    grid.style.zoom='';
    if(!tvOn) return;
    requestAnimationFrame(()=>{
      const availH=creditTop()-grid.getBoundingClientRect().top, h=grid.scrollHeight;
      if(h>availH&&availH>0) grid.style.zoom=String(Math.max(0.5,availH/h).toFixed(3));
    });
  }
  function scaleTvRaces(){
    racesOut.style.zoom='';
    if(!ktvOn) return;
    requestAnimationFrame(()=>{
      const availH=creditTop()-racesOut.getBoundingClientRect().top, h=racesOut.scrollHeight;
      if(h>availH&&availH>0) racesOut.style.zoom=String(Math.max(0.45,availH/h).toFixed(3));
    });
  }
  window.addEventListener('resize',()=>{ if(tvOn){ scaleTvList(); scaleTvHeats(); } if(ktvOn) scaleTvRaces(); });

  /* ===== QUALIFYING TV ===== */
  let tvHideTimer=null, appliedQfSideBySide=null;
  const tvExit=el('lbTvExit');
  function showTvExit(){ tvExit.classList.add('show'); clearTimeout(tvHideTimer); tvHideTimer=setTimeout(()=>tvExit.classList.remove('show'),3000); }
  function setTvQf(i){ tvQfCat=i;
    el('lbOverall').classList.toggle('qf-hidden',i!==0); el('lbHeats').classList.toggle('qf-hidden',i!==1);
    if(tvOn) requestAnimationFrame(i===0?scaleTvList:scaleTvHeats); }
  function armQfCycle(){ clearInterval(tvQfInterval); tvQfInterval=setInterval(()=>setTvQf((tvQfCat+1)%2), CONFIG.qfTvCycleMs); }
  function startQfCycle(){ root.classList.add('tvsolo'); setTvQf(0); armQfCycle(); }
  function stopQfCycle(){ clearInterval(tvQfInterval); tvQfInterval=null; root.classList.remove('tvsolo');
    el('lbOverall').classList.remove('qf-hidden'); el('lbHeats').classList.remove('qf-hidden'); }
  function applyQfLayout(){
    if(!tvOn){ appliedQfSideBySide=null; return; }
    if(appliedQfSideBySide===CONFIG.qfTvSideBySide) return;
    appliedQfSideBySide=CONFIG.qfTvSideBySide;
    if(CONFIG.qfTvSideBySide) stopQfCycle(); else startQfCycle();
    requestAnimationFrame(()=>{ scaleTvList(); scaleTvHeats(); });
  }
  let appliedCycleMs=null;
  function applyCycleTime(){
    if(appliedCycleMs===CONFIG.qfTvCycleMs) return;
    appliedCycleMs=CONFIG.qfTvCycleMs;
    if(tvQfInterval) armQfCycle();
    if(ktvInterval) armKtvCycle();
  }
  function enterTV(){ tvOn=true; setView(0); root.classList.add('tv');
    appliedQfSideBySide=null; applyQfLayout(); applyAdsMode();
    showTvExit(); requestAnimationFrame(()=>{ scaleTvList(); scaleTvHeats(); });
    if(root.requestFullscreen&&!document.fullscreenElement) root.requestFullscreen().catch(()=>{}); }
  function exitTV(keepFs){ if(!tvOn) return; tvOn=false; hideHeatSpot(); root.classList.remove('tv'); stopQfCycle(); appliedQfSideBySide=null;
    list.style.zoom=''; grid.style.zoom=''; clearTimeout(tvHideTimer); tvExit.classList.remove('show');
    if(!keepFs){ applyAdsMode(); if(document.fullscreenElement) document.exitFullscreen().catch(()=>{}); } }

  /* ===== KNOCKOUT TV — one class per screen, cycling ===== */
  function setKtvClass(i){
    const label=el('lbKtvLabel'), classes=koClasses();
    label.style.opacity='0';
    setTimeout(()=>{
      ktvIdx=classes.length?i%classes.length:0;
      activeCls=classes[ktvIdx]||null;
      renderKnockouts();
      label.textContent=activeCls||'';
      label.style.opacity='1';
    },300);
  }
  function armKtvCycle(){ clearInterval(ktvInterval);
    ktvInterval=setInterval(()=>setKtvClass(ktvIdx+1), CONFIG.qfTvCycleMs); }
  function enterKnockoutTV(){
    ktvOn=true; setView(1); root.classList.add('ktv');
    setKtvClass(0); applyAdsMode(); showTvExit(); armKtvCycle();
    if(root.requestFullscreen&&!document.fullscreenElement) root.requestFullscreen().catch(()=>{});
  }
  function exitKnockoutTV(keepFs){
    if(!ktvOn) return;
    ktvOn=false; clearInterval(ktvInterval); ktvInterval=null;
    root.classList.remove('ktv'); el('lbKtvLabel').style.opacity='0'; racesOut.style.zoom='';
    clearTimeout(tvHideTimer); tvExit.classList.remove('show');
    renderKnockouts();
    if(!keepFs){ applyAdsMode(); if(document.fullscreenElement) document.exitFullscreen().catch(()=>{}); }
  }

  /* ===== START SCREEN, KEYS, REMOTE "Display" ===== */
  document.addEventListener('mousemove',()=>{ if(tvOn||ktvOn) showTvExit(); });
  const startScreen=el('lbStart');
  el('lbStartBtn').onclick=()=>{ if(startScreen) startScreen.classList.add('hide');
    if(CONFIG.display==='knockouts') enterKnockoutTV(); else enterTV(); };
  tvExit.onclick=()=>{ exitTV(); exitKnockoutTV(); };
  document.addEventListener('fullscreenchange',()=>{
    if(!document.fullscreenElement){ exitTV(); exitKnockoutTV(); if(startScreen) startScreen.classList.remove('hide'); }
  });
  function toggleTvMode(){
    if(tvOn){ exitTV(true); enterKnockoutTV(); }
    else if(ktvOn){ exitKnockoutTV(true); enterTV(); }
  }
  let appliedDisplay=null;
  function applyDisplayMode(){
    const want=CONFIG.display;
    if(!want||want===appliedDisplay) return;
    appliedDisplay=want;
    if(!(tvOn||ktvOn)){ setView(want==='knockouts'?1:0); return; }
    if(want==='knockouts'&&!ktvOn){ exitTV(true); enterKnockoutTV(); }
    else if(want==='qualifying'&&!tvOn){ exitKnockoutTV(true); enterTV(); }
  }
  document.addEventListener('keydown',e=>{
    if(e.key==='Escape'){ exitTV(); exitKnockoutTV(); }
    else if(e.key==='Enter'&&(tvOn||ktvOn)){ e.preventDefault(); toggleTvMode(); }
  });

  /* ===== ADVERTISEMENTS (same as script.js: ads/ad1.<ext>, ad2… ) ===== */
  let adsOn=false, adPlaylist=[], adIndex=0, adTimer=null, adRetry=null, adProbing=false;
  const adImg=el('lbAdImg'), adVid=el('lbAdVid');
  function clearAdTimer(){ clearTimeout(adTimer); adTimer=null; }
  function probeAdSlot(n){
    const a=CONFIG.ads, exts=a.imageExts.concat(a.videoExts);
    return new Promise(resolve=>{
      let pending=exts.length, found=null;
      exts.forEach((ext,rank)=>{
        const url=a.folder+'/ad'+n+'.'+ext, isVid=a.videoExts.indexOf(ext)>=0;
        const done=ok=>{ if(ok&&(!found||rank<found.rank)) found={url,isVid,rank}; if(--pending===0) resolve(found); };
        if(isVid){ const v=document.createElement('video'); v.preload='metadata'; v.muted=true;
          v.onloadedmetadata=()=>{ v.onerror=null; done(true); }; v.onerror=()=>{ v.onloadedmetadata=null; done(false); }; v.src=url; }
        else { const i=new Image(); i.onload=()=>done(true); i.onerror=()=>done(false); i.src=url; }
      });
    });
  }
  async function discoverAds(){
    if(adProbing) return adPlaylist;
    adProbing=true; const found=[]; let misses=0;
    for(let n=1;n<=CONFIG.ads.maxProbe&&misses<CONFIG.ads.probeGap;n++){ const hit=await probeAdSlot(n); if(hit){ found.push(hit); misses=0; } else misses++; }
    adProbing=false; return found;
  }
  function showAd(){
    if(!adsOn) return;
    if(!adPlaylist.length){ stopAds(); return; }
    const ad=adPlaylist[adIndex]; clearAdTimer();
    if(ad.isVid){ adImg.classList.remove('show'); adVid.classList.add('show'); adVid.src=ad.url; adVid.load();
      const p=adVid.play(); if(p&&p.catch) p.catch(()=>nextAd()); }
    else { adVid.classList.remove('show'); adVid.pause(); adImg.src=ad.url; adImg.classList.add('show'); adTimer=setTimeout(nextAd, CONFIG.ads.imageMs); }
  }
  function nextAd(){
    if(!adsOn) return; clearAdTimer(); adIndex++;
    if(adIndex<adPlaylist.length){ showAd(); return; }
    adIndex=0; discoverAds().then(l=>{ if(!adsOn) return; if(l.length) adPlaylist=l; showAd(); });
  }
  adVid.addEventListener('loadedmetadata',()=>{ if(!adsOn) return; const d=adVid.duration; clearAdTimer();
    adTimer=setTimeout(nextAd,(isFinite(d)&&d>0?d*1000:60000)+3000); });
  adVid.addEventListener('ended',()=>{ if(adsOn) nextAd(); });
  adVid.addEventListener('error',()=>{ if(adsOn&&adVid.getAttribute('src')) nextAd(); });
  function startAds(){
    clearTimeout(adRetry); adRetry=null; adIndex=0;
    discoverAds().then(l=>{ if(!adsOn) return; adPlaylist=l;
      if(!l.length){ root.classList.remove('ads'); adRetry=setTimeout(startAds, CONFIG.ads.retryMs); return; }
      root.classList.add('ads'); showAd(); });
  }
  function stopAds(){ clearAdTimer(); clearTimeout(adRetry); adRetry=null; root.classList.remove('ads');
    adImg.classList.remove('show'); adVid.classList.remove('show'); adVid.pause(); }
  function applyAdsMode(){ const want=!!CONFIG.playAds&&(tvOn||ktvOn); if(want===adsOn) return; adsOn=want; if(want) startAds(); else stopAds(); }

  /* ===== BOOT ===== */
  loadSettings((s,ok)=>{
    applySettings(s); if(ok) lastSettingsStr=JSON.stringify(s);
    applyDisplayMode(); applyQfLayout(); applyAdsMode();
    cycle(true); loadLiveStatus();
    setInterval(()=>{ cycle(false); loadLiveStatus(); refreshSettings(); }, Math.max(5,CONFIG.pollSeconds)*1000);
  });
})();
