/*
 * NavalStrike AI — game + application logic
 *
 * ES module. Imports { t, applyStaticI18n } from ./i18n.js and translates the
 * static markup on boot. All user-facing strings go through t(); AI prompt
 * and system strings intentionally remain English.
 *
 * Game: a naval strike game on two 10×10 grids — hide a fleet of five ships
 * (Carrier 5, Ironclad 4, Cruiser 3, Submarine 3, Destroyer 2), then trade
 * shots until one fleet is sunk. Ships are placed by tap, drag or shuffle;
 * the shot log records hits, misses and sinkings.
 *
 * Built-in engine: a hunt/target gunnery AI (finish wounded ships, then sweep
 * on a parity lattice) is always available as the zero-setup fallback, so the
 * game is fully playable offline.
 *
 * Optional AI opponent via any OpenAI-compatible chat-completions endpoint
 * (BYOK — bring your own key); every AI call is validated against the squares
 * it has not fired at before being applied, with up to three re-asks on
 * illegal replies. Storage: localStorage key 'navalstrike-ai' (kept for
 * save compatibility).
 */

import { t, applyStaticI18n } from './i18n.js';
const AI_LANG_NAME={en:'English',zh:'Chinese',hi:'Hindi',es:'Spanish',fr:'French',id:'Indonesian',pt:'Portuguese',ru:'Russian',ar:'Arabic',ja:'Japanese',ko:'Korean',vn:'Vietnamese'}[(document.documentElement.lang||'en').slice(0,2).toLowerCase()]||'English';
const AI_LANG_NOTE='\nWrite the "thought" field in '+AI_LANG_NAME+'.';


applyStaticI18n();

(function(){
'use strict';

/* ===== RULES START ===== */
const N=10;
const LETTERS='ABCDEFGHIJ';
const SHIP_DEFS=[
  {key:'ship.carrier',name:'Carrier',len:5},
  {key:'ship.ironclad',name:'Ironclad',len:4},
  {key:'ship.cruiser',name:'Cruiser',len:3},
  {key:'ship.submarine',name:'Submarine',len:3},
  {key:'ship.destroyer',name:'Destroyer',len:2}
];

/** Localized display name for a ship definition or placed-ship record.
 * @param {object} ship - ship with a `key` field
 * @returns {string} translated ship name
 */
function shipName(ship){ return t(ship.key); }
/** Localized label for a placement direction.
 * @param {boolean} horiz - true = across a row, false = down rows
 * @returns {string} e.g. 'across' / 'down'
 */
function dirName(horiz){ return t(horiz?'dir.across':'dir.down'); }

/* A1 is top-left; index is row-major so A1=0 and J10=99. */
/** Convert a row-major grid index (0-99) to a coordinate like 'B7'.
 * @param {number} i - grid index
 * @returns {string} board coordinate
 */
function cellName(i){ return LETTERS[i%N]+(((i/N)|0)+1); }
/** Parse a 'B7'-style coordinate back to a grid index.
 * @param {string} name - coordinate text (whitespace/case tolerated)
 * @returns {number} grid index, or -1 when invalid or off-board
 */
function cellIndex(name){
  const s=String(name||'').toUpperCase().replace(/\s+/g,'');
  const m=s.match(/^([A-J])(\d{1,2})$/);
  if(!m) return -1;
  const c=LETTERS.indexOf(m[1]);
  const r=Number(m[2])-1;
  if(c<0||r<0||r>=N) return -1;
  return r*N+c;
}

/** Build an empty fleet: ship records plus `grid` (square → ship index)
 * * and `shots` (null | 'hit' | 'miss') per square.
 */
function newFleet(){
  /* grid maps a square to a ship index; shots records null, 'hit', or 'miss'. */
  return {
    ships:SHIP_DEFS.map(function(d){ return {key:d.key,name:d.name,len:d.len,cells:[],hits:0,sunk:false}; }),
    grid:new Array(N*N).fill(null),
    shots:new Array(N*N).fill(null)
  };
}

/** Compute the `len` grid indices a ship would occupy from `start`.
 * * Caller must ensure it fits on the board.
 * @param {number} start - grid index of the first square
 * @param {number} len - ship length
 * @param {boolean} horiz - true extends along a row, false down rows
 * @returns {number[]} occupied grid indices
 */
function shipCells(start,len,horiz){
  /* horiz extends along a row; vertical extends down rows from the start square. */
  const cells=[];
  const x=start%N, y=(start/N)|0;
  for(let k=0;k<len;k++) cells.push(horiz ? y*N+x+k : (y+k)*N+x);
  return cells;
}

/** Whether a ship of `len` squares fits at `start` without overlap.
 * @param {object} fleet - fleet whose `grid` is checked
 * @param {number} start - grid index
 * @param {number} len - ship length
 * @param {boolean} horiz - orientation
 * @returns {boolean}
 */
function canPlace(fleet,start,len,horiz){
  if(start<0||start>=N*N) return false;
  const x=start%N, y=(start/N)|0;
  if(horiz && x+len>N) return false;
  if(!horiz && y+len>N) return false;
  const cells=shipCells(start,len,horiz);
  for(let k=0;k<cells.length;k++) if(fleet.grid[cells[k]]!==null) return false;
  return true;
}

/** Place ship `shipIdx` onto the fleet grid if legal.
 * * Side effect: mutates ship.cells and fleet.grid.
 * @returns {boolean} true when placed
 */
function placeShip(fleet,shipIdx,start,horiz){
  const ship=fleet.ships[shipIdx];
  if(ship.cells.length) return false;
  if(!canPlace(fleet,start,ship.len,horiz)) return false;
  const cells=shipCells(start,ship.len,horiz);
  ship.cells=cells;
  for(let k=0;k<cells.length;k++) fleet.grid[cells[k]]=shipIdx;
  return true;
}

/** Remove a ship from the grid and reset its hit/sunk bookkeeping.
 * * Side effect: mutates fleet.grid and the ship record.
 */
function unplaceShip(fleet,shipIdx){
  const ship=fleet.ships[shipIdx];
  for(let k=0;k<ship.cells.length;k++) fleet.grid[ship.cells[k]]=null;
  ship.cells=[];
  ship.hits=0;
  ship.sunk=false;
}

/** Try random orientations/starts until the ship fits.
 * * 400 tries is enough even for the last long ship on a crowded grid.
 * @returns {boolean} true when placed
 */
function randomPlace(fleet,shipIdx){
  const ship=fleet.ships[shipIdx];
  /* Retry random orientations/starts; 400 tries is enough for the last long ship. */
  for(let tries=0;tries<400;tries++){
    const horiz=Math.random()<0.5;
    const start=(Math.random()*N*N)|0;
    if(canPlace(fleet,start,ship.len,horiz)) return placeShip(fleet,shipIdx,start,horiz);
  }
  return false;
}

/** Resolve one shot against a fleet's hidden grid.
 * * `grid` is the truth; `shots` is what the shooter may know.
 * * Side effect: records 'hit'/'miss', increments ship hits, sets sunk.
 * @param {number} i - target grid index
 * @returns {object|null} {hit:boolean, sunk:ship|null}, or null if the
 * *   square is invalid or already fired at
 */
function fireAt(fleet,i){
  if(i<0||i>=N*N) return null;
  if(fleet.shots[i]) return null;
  /* grid is the hidden truth; shots is what the shooter is allowed to know. */
  const shipIdx=fleet.grid[i];
  if(shipIdx===null){
    fleet.shots[i]='miss';
    return {hit:false,sunk:null};
  }
  fleet.shots[i]='hit';
  const ship=fleet.ships[shipIdx];
  ship.hits++;
  if(ship.hits>=ship.len){
    ship.sunk=true;
    return {hit:true,sunk:ship};
  }
  return {hit:true,sunk:null};
}

/** Ships not yet sunk.
 * @param {object} fleet
 * @returns {object[]} afloat ship records
 */
function shipsAfloat(fleet){
  return fleet.ships.filter(function(s){ return !s.sunk; });
}
/** Whether every ship in the fleet is sunk (fleet destroyed).
 * @returns {boolean}
 */
function allSunk(fleet){
  return fleet.ships.every(function(s){ return s.sunk; });
}
/** How many ships have been placed on the grid.
 * @returns {number} 0-5
 */
function placedCount(fleet){
  return fleet.ships.filter(function(s){ return s.cells.length>0; }).length;
}
/** Grid indices of squares not yet fired at.
 * @returns {number[]} candidate target squares
 */
function unfired(fleet){
  const out=[];
  for(let i=0;i<N*N;i++) if(!fleet.shots[i]) out.push(i);
  return out;
}

/* hunt/target: finish wounded ships, then sweep on a parity lattice */
/** Hunt/target gunnery AI: finish wounded ship runs first, then sweep
 * * on a parity lattice (every ship is ≥2 long, so one parity must hit).
 * @param {object} fleet - the fleet being fired at
 * @param {number[]} pending - unresolved hit squares
 * @returns {number} grid index to fire at, or -1 when none remain
 */
function aiPickShot(fleet,pending){
  const open=unfired(fleet);
  if(!open.length) return -1;
  const live=pending.slice();
  if(live.length){
    /* Unresolved hits are grouped into runs so the AI can infer a ship's axis. */
    const inRun={};
    const runs=[];
    for(let k=0;k<live.length;k++){
      const i=live[k];
      if(inRun[i]) continue;
      const x=i%N, y=(i/N)|0;
      const row=[i];
      for(let q=x-1;q>=0 && live.indexOf(y*N+q)>=0;q--) row.unshift(y*N+q);
      for(let q=x+1;q<N && live.indexOf(y*N+q)>=0;q++) row.push(y*N+q);
      if(row.length>1){ row.forEach(function(c){ inRun[c]=1; }); runs.push({cells:row,axis:'h'}); continue; }
      const col=[i];
      for(let q=y-1;q>=0 && live.indexOf(q*N+x)>=0;q--) col.unshift(q*N+x);
      for(let q=y+1;q<N && live.indexOf(q*N+x)>=0;q++) col.push(q*N+x);
      if(col.length>1){ col.forEach(function(c){ inRun[c]=1; }); runs.push({cells:col,axis:'v'}); }
      else runs.push({cells:[i],axis:null});
    }
    runs.sort(function(a,b){ return b.cells.length-a.cells.length; });
    for(let r=0;r<runs.length;r++){
      const run=runs[r];
      const first=run.cells[0], last=run.cells[run.cells.length-1];
      const cands=[];
      if(run.axis==='h'||run.axis===null){
        if(first%N>0 && !fleet.shots[first-1]) cands.push(first-1);
        if(last%N<N-1 && !fleet.shots[last+1]) cands.push(last+1);
      }
      if(run.axis==='v'||run.axis===null){
        if(first>=N && !fleet.shots[first-N]) cands.push(first-N);
        if(last<N*N-N && !fleet.shots[last+N]) cands.push(last+N);
      }
      if(cands.length) return cands[(Math.random()*cands.length)|0];
    }
  }
  /* Every ship is at least two long, so one parity lattice must contain a hit. */
  const even=open.filter(function(i){ return ((i%N)+((i/N)|0))%2===0; });
  const pool=even.length?even:open;
  return pool[(Math.random()*pool.length)|0];
}
/* ===== RULES END ===== */

/* ------------------------------------------------------------------ *
 * Config (same conventions as the other aikit tools)
 * ------------------------------------------------------------------ */
/** querySelector shortcut scoped to a root (default document).
 * @param {string} s - CSS selector
 * @param {ParentNode} [r] - search root
 * @returns {Element|null}
 */
const $=(s,r)=>(r||document).querySelector(s);
/** querySelectorAll shortcut returning an array.
 * @param {string} s - CSS selector
 * @param {ParentNode} [r] - search root
 * @returns {Element[]}
 */
const $$=(s,r)=>Array.from((r||document).querySelectorAll(s));
/** HTML-escape a value for safe interpolation into markup.
 * @param {*} s - value to escape
 * @returns {string} escaped string
 */
const esc=s=>String(s==null?'':s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
/** Promise-based delay used to pace AI reveals.
 * @param {number} ms - milliseconds
 * @returns {Promise<void>}
 */
const sleep=ms=>new Promise(r=>setTimeout(r,ms));

const LS_KEY='navalstrike-ai';
const DEFAULT_CFG={baseUrl:'',apiKey:'',model:'',temperature:0.3};
const S={cfg:Object.assign({},DEFAULT_CFG)};

/** Persist AI settings (endpoint/key/model) to localStorage.
 * * Side effect: writes LS_KEY; silently ignores storage errors.
 */
function saveCfg(){ try{ localStorage.setItem(LS_KEY,JSON.stringify({cfg:S.cfg})); }catch(e){} }
/** Restore saved settings, merged over DEFAULT_CFG.
 * * Side effect: mutates S.cfg; ignores missing/corrupt data.
 */
function loadCfg(){
  let d=null;
  try{ d=JSON.parse(localStorage.getItem(LS_KEY)||'null'); }catch(e){ d=null; }
  if(d && d.cfg) S.cfg=Object.assign({},DEFAULT_CFG,d.cfg);
}
/** Whether a usable AI endpoint is configured.
 * * Custom endpoints may be keyless; api.openai.com requires a key.
 * @returns {boolean}
 */
function modelReady(){
  /* Custom endpoints may be keyless; OpenAI's hosted API requires a key. */
  const c=S.cfg;
  if(!String(c.baseUrl||'').trim() || !String(c.model||'').trim()) return false;
  if(c.apiKey && c.apiKey.trim()) return true;
  return !/api\.openai\.com/i.test(c.baseUrl);
}
/** Normalize a user-pasted URL into a .../chat/completions endpoint.
 * * Accepts bare host, /vN base, or full path; '' for empty input.
 * @param {string} raw - configured baseUrl
 * @returns {string} absolute completions URL or ''
 */
function resolveEndpoint(raw){
  let u=String(raw||'').trim().replace(/\s+/g,'');
  if(!u) return '';
  u=u.replace(/\/+$/,'');
  if(/\/chat\/completions$/i.test(u)) return u;
  if(/\/v\d+[a-z0-9]*$/i.test(u)) return u+'/chat/completions';
  return u+'/v1/chat/completions';
}
/** Derive the .../models listing URL from the configured endpoint.
 * @returns {string}
 */
function modelsEndpoint(){ return resolveEndpoint(S.cfg.baseUrl).replace(/\/chat\/completions$/i,'')+'/models'; }
/** Build request headers: JSON content type plus Bearer auth when set.
 * @param {object} cfg - settings record
 * @returns {object} headers map
 */
function authHeaders(cfg){
  const h={'Content-Type':'application/json'};
  if(cfg.apiKey && cfg.apiKey.trim()) h.Authorization='Bearer '+cfg.apiKey.trim();
  return h;
}
/** Map a fetch failure to a localized user-facing message.
 * * TypeError = network/CORS failure; AbortError = our 25s timeout.
 * @param {*} err
 * @returns {string}
 */
function describeFetchError(err){
  if(err && err.name==='AbortError') return t('err.timeout');
  if(err && err.status) return err.message;
  if(err instanceof TypeError) return t('err.unreachable');
  return (err && err.message) || t('err.generic');
}

/** POST a chat-completions request to the configured endpoint.
 * * Aborts after 25s. Retries/validation happen in callers.
 * @param {Array} messages - OpenAI-style message list
 * @param {object} [opts] - {temperature, maxTokens}
 * @returns {Promise<string>} assistant message content
 * @throws {Error} localized errors for no endpoint, HTTP failure,
 * *   non-JSON response, or empty reply
 */
async function chat(messages,opts){
  opts=opts||{};
  const url=resolveEndpoint(S.cfg.baseUrl);
  if(!url) throw new Error(t('err.noEndpoint'));
  const body={
    model:S.cfg.model,
    messages:messages,
    temperature: opts.temperature!=null ? opts.temperature : Number(S.cfg.temperature),
    max_tokens: opts.maxTokens || 220,
    stream:false
  };
  const ctrl=typeof AbortController!=='undefined' ? new AbortController() : null;
  const timer=ctrl ? setTimeout(function(){ ctrl.abort(); },25000) : null;
  let res;
  try{
    res=await fetch(url,{method:'POST',headers:authHeaders(S.cfg),body:JSON.stringify(body),signal:ctrl?ctrl.signal:undefined});
  }catch(err){
    if(timer) clearTimeout(timer);
    throw new Error(describeFetchError(err));
  }
  if(timer) clearTimeout(timer);
  if(!res.ok){
    let detail='';
    try{
      const txt=await res.text();
      try{
        const j=JSON.parse(txt);
        detail=(j && j.error && (j.error.message||j.error)) || j.message || '';
      }catch(e2){ detail=txt; }
    }catch(e3){}
    const err=new Error(t('err.requestFailed',{status:res.status})+(detail?': '+String(detail).slice(0,240):''));
    err.status=res.status;
    throw err;
  }
  let data;
  try{ data=await res.json(); }
  catch(e4){ throw new Error(t('err.notJson')); }
  const msg=data && data.choices && data.choices[0] && data.choices[0].message;
  let content=msg ? msg.content : '';
  if(Array.isArray(content)) content=content.map(c=>(c && (c.text||c.content)) || '').join('');
  content=String(content||'').trim();
  if(!content) throw new Error(t('err.emptyReply'));
  return content;
}

/* ------------------------------------------------------------------ *
 * Game state
 * ------------------------------------------------------------------ */
const G={
  phase:'setup',          /* setup | battle | over */
  first:'you',            /* who fires the opening shot: you | ai */
  playerFleet:newFleet(),
  aiFleet:newFleet(),
  horiz:true,
  current:0,              /* ship index being placed */
  turn:'you',
  busy:false,
  playerShots:0,
  playerHits:0,
  aiShots:0,
  aiHits:0,
  aiPending:[],           /* unresolved AI hits on your fleet drive hunt/target mode */
  lastPlayer:-1,
  lastAI:-1,
  moves:[],
  note:'',
  thought:'',
  won:null,
  edit:-1
};

let aiTimer=null;

/* ------------------------------------------------------------------ *
 * Rendering
 * ------------------------------------------------------------------ */
/** Build the 10×10 board HTML for 'own' (your fleet, ships visible)
 * * or 'enemy' (your shots only).
 * @param {string} kind - 'own' | 'enemy'
 * @returns {string} inner HTML for the grid
 */
function gridMarkup(kind){
  const fleet=kind==='own'?G.playerFleet:G.aiFleet;
  const parts=['<div class="corner"></div>'];
  for(let c=0;c<N;c++) parts.push('<div class="lbl">'+LETTERS[c]+'</div>');
  for(let r=0;r<N;r++){
    parts.push('<div class="lbl">'+(r+1)+'</div>');
    for(let c=0;c<N;c++){
      const i=r*N+c;
      const shot=fleet.shots[i];
      const shipIdx=fleet.grid[i];
      const ship=shipIdx!==null?fleet.ships[shipIdx]:null;
      let cls='cell';
      if(kind==='own'){
        cls+=' own';
        if(ship) cls+=' ship';
        if(ship && ship.sunk) cls+=' sunk';
        else if(shot==='hit') cls+=' hit';
        else if(shot==='miss') cls+=' miss';
        if(i===G.lastAI) cls+=' last';
      }else{
        if(shot==='miss') cls+=' miss';
        else if(shot==='hit') cls+=' hit';
        if(ship && ship.sunk) cls+=' sunk';
        if(G.phase==='battle' && !G.busy && G.turn==='you' && !shot) cls+=' target';
        if(i===G.lastPlayer) cls+=' last';
      }
      parts.push('<div class="'+cls+'" data-i="'+i+'"></div>');
    }
  }
  return parts.join('');
}

/** Re-render both grids plus their meta labels and the setup overlay.
 */
function renderBoards(){
  $('#ownGrid').innerHTML=gridMarkup('own');
  $('#enemyGrid').innerHTML=gridMarkup('enemy');
  const ownDown=G.playerFleet.ships.filter(function(s){ return s.sunk; }).length;
  const aiDown=G.aiFleet.ships.filter(function(s){ return s.sunk; }).length;
  $('#ownMeta').textContent=G.phase==='setup'
    ? t('meta.placed',{n:placedCount(G.playerFleet)})
    : t('meta.lost',{n:ownDown});
  $('#enemyMeta').textContent=G.phase==='setup' ? t('meta.hidden') : t('meta.sunk',{n:aiDown});
  $('#enemyOverlay').hidden=G.phase!=='setup';
}

/** Render fleet chips, the tray hint line and start-button state.
 */
function renderChips(){
  const fleet=G.playerFleet;
  $('#fleetChips').innerHTML=fleet.ships.map(function(s,idx){
    const done=s.cells.length>0;
    const on=G.phase==='setup' && idx===G.current && !done;
    const editing=G.phase==='setup' && idx===G.edit;
    const bars=new Array(s.len).fill('<s></s>').join('');
    return '<button type="button" class="chip'+(on?' on':'')+(done?' done':'')+(editing?' edit':'')+'" data-ship="'+idx+'" title="'+esc(done?t('chip.move',{ship:shipName(s)}):t('chip.place',{ship:shipName(s)}))+'">'
      +'<b>'+esc(shipName(s))+'</b><i>'+bars+'</i></button>';
  }).join('');
  const next=fleet.ships[G.current]||fleet.ships[0];
  const placed=placedCount(fleet);
  $('#trayHint').textContent = G.phase!=='setup'
    ? t('tray.hintSea')
    : (G.edit>=0 ? t('tray.hintMove',{ship:shipName(fleet.ships[G.edit]),rotate:t('tray.rotate')})
      : (placed===5 ? t('tray.hintAll')
        : t('tray.hintPlace',{ship:shipName(next),dir:dirName(G.horiz)})));
  $('#startBtn').disabled=placed<5;
  $('#tray').hidden=G.phase!=='setup';
  $('#battleBar').hidden=G.phase==='setup';
}

/** Render both fleet rosters (sunk ships marked) and the afloat count.
 */
function renderFleets(){
  const own=G.playerFleet, ai=G.aiFleet;
  $('#ownFleetList').innerHTML=own.ships.map(function(s){
    return '<div class="fleetRow'+(s.sunk?' sunk':'')+'"><span class="name">'+esc(shipName(s))+'</span><span class="len">'+(s.sunk?t('ship.sunk'):s.len)+'</span></div>';
  }).join('');
  $('#aiFleetList').innerHTML=ai.ships.map(function(s){
    return '<div class="fleetRow'+(s.sunk?' sunk':'')+'"><span class="name">'+esc(shipName(s))+'</span><span class="len">'+(s.sunk?t('ship.sunk'):s.len)+'</span></div>';
  }).join('');
  const left=shipsAfloat(ai).length;
  $('#fleetCount').textContent=t('fleets.afloat',{n:left});
}

/** Localized shot count ('1 shot' / 'n shots').
 * @param {number} n
 * @returns {string}
 */
function shotCount(n){ return t(n===1?'shots.one':'shots.many',{n:n}); }

/** Update the turn chip/dot, shot tallies, your-shot badge and the
 * * AI thought/note line.
 */
function renderStatus(){
  const dot=$('#turnDot'), chip=$('#turnChip'), sub=$('#turnSub');
  if(G.phase==='setup'){
    chip.textContent=t('status.setup');
    sub.textContent=t('status.placed',{n:placedCount(G.playerFleet)});
    dot.className='turnDot';
  }else if(G.phase==='over'){
    chip.textContent=G.won===null?t('status.over'):(G.won?t('result.youWin'):t('result.aiWin'));
    sub.textContent=t('status.fleetSunk');
    dot.className='turnDot done';
  }else{
    const yours=G.turn==='you';
    chip.textContent=yours?t('status.yourShot'):(G.busy?t('status.aiAiming'):t('status.aiToMove'));
    sub.textContent=t('who.you')+' '+G.playerShots+' · '+t('who.ai')+' '+G.aiShots;
    dot.className='turnDot '+(yours?'you':'ai')+(G.busy?' thinking':'');
  }
  $('#turnBadge').hidden=!(G.phase==='battle' && G.turn==='you' && !G.busy);
  $('#turnBadge').textContent=G.phase==='battle' ? t('battle.yourShot') : '';
  $('#battleLine').textContent=t('who.you')+' '+shotCount(G.playerShots)+' · '+t('who.ai')+' '+shotCount(G.aiShots);

  const thought=$('#thought');
  if(G.note){
    thought.hidden=false;
    thought.innerHTML='<b>AI</b>'+esc(G.note);
  }else if(G.thought && G.phase==='battle'){
    thought.hidden=false;
    thought.innerHTML='<b>AI</b>'+esc(G.thought);
  }else{
    thought.hidden=true;
    thought.textContent='';
  }
}

/** Localized annotation for a move-log entry (hit/miss/sank ship).
 * @param {object} m - move record with noteKind and optional ship
 * @returns {string}
 */
function moveNoteText(m){
  if(m.noteKind==='sank') return t('move.sank',{ship:shipName(m.ship)});
  return t('move.'+m.noteKind);
}

/** Render the shot log two moves per row and scroll it to the bottom.
 */
function renderLog(){
  const list=$('#moveList');
  if(!G.moves.length){
    list.innerHTML='<li class="mvEmpty">'+esc(t('log.empty'))+'</li>';
  }else{
    const rows=[];
    for(let k=0;k<G.moves.length;k+=2){
      const a=G.moves[k], b=G.moves[k+1];
      rows.push('<li class="mv"><span class="mvNo">'+(k/2+1)+'.</span>'
        +'<span class="mvGlyph you">●</span>'
        +'<span class="mvTxt">'+esc(a.text)+(a.noteKind?' <span class="mvNote'+(a.noteKind==='hit'?' hit':'')+'">'+esc(moveNoteText(a))+'</span>':'')+'</span>'
        +(b ? '<span class="mvGlyph ai">◉</span><span class="mvTxt">'+esc(b.text)+(b.noteKind?' <span class="mvNote'+(b.noteKind==='hit'?' hit':'')+'">'+esc(moveNoteText(b))+'</span>':'')+'</span>' : '<span class="mvTxt"></span>')
        +'</li>');
    }
    list.innerHTML=rows.join('');
    list.scrollTop=list.scrollHeight;
  }
  $('#moveCount').textContent=G.moves.length;
}

/** Re-render every UI region after a state change.
 */
function renderAll(){
  document.body.classList.toggle('setupMode', G.phase==='setup');
  renderBoards();
  renderChips();
  renderFleets();
  renderStatus();
  renderLog();
}

/* ------------------------------------------------------------------ *
 * Setup
 * ------------------------------------------------------------------ */
/** Index of the first ship with no cells placed.
 * @returns {number} ship index, or `fallback` when all are placed
 */
function nextUnplaced(fleet,fallback){
  const next=fleet.ships.findIndex(function(s){ return !s.cells.length; });
  return next<0?fallback:next;
}

/** Re-attach a ship to grid cells — rollback helper for failed moves.
 * * Side effect: mutates ship.cells and fleet.grid.
 */
function restoreShip(fleet,idx,cells){
  const ship=fleet.ships[idx];
  ship.cells=cells.slice();
  for(let k=0;k<ship.cells.length;k++) fleet.grid[ship.cells[k]]=idx;
}

/** Pick the localized reason a placement at `i` failed.
 * @param {object} fleet
 * @param {number} i - target grid index
 * @param {object} ship - ship record
 * @returns {string} toast message
 */
function fitMessage(fleet,i,ship){
  const inBounds=G.horiz ? (i%N)+ship.len<=N : ((i/N)|0)+ship.len<=N;
  const name=shipName(ship);
  if(!inBounds && canPlace(fleet,i,ship.len,!G.horiz)){
    return t('fit.rotate',{rotate:t('tray.rotate'),ship:name});
  }
  if(!inBounds) return t('fit.bounds',{ship:name,len:ship.len});
  return t('fit.taken',{ship:name});
}

/** Select a fleet chip; tapping a placed ship enters move mode.
 */
function selectShip(idx){
  const fleet=G.playerFleet, ship=fleet.ships[idx];
  const done=ship.cells.length>0;
  if(done && G.edit===idx){
    G.edit=-1;
    G.current=nextUnplaced(fleet,idx);
    renderAll();
    toast(t('toast.keepShip',{ship:shipName(ship)}));
    return;
  }
  if(done) G.horiz=shipHoriz(fleet,idx);
  G.current=idx;
  G.edit=done?idx:-1;
  renderChips();
  if(done) toast(t('toast.moveShip',{ship:shipName(ship),rotate:t('tray.rotate')}));
}

/** Handle a tap on the own grid: drop the ship being moved, select an
 * * occupied ship, or place the next unplaced ship.
 */
function placeAt(i){
  const fleet=G.playerFleet;
  if(G.edit>=0){
    const other=fleet.grid[i];
    if(other!==null && other!==G.edit){ selectShip(other); return; }
    const idx=G.edit, ship=fleet.ships[idx], old=ship.cells.slice();
    unplaceShip(fleet,idx);
    if(placeShip(fleet,idx,i,G.horiz)){
      G.edit=-1;
      hideToast();
      G.current=nextUnplaced(fleet,idx);
      renderAll();
      return;
    }
    const msg=fitMessage(fleet,i,ship);
    restoreShip(fleet,idx,old);
    renderChips();
    toast(msg);
    return;
  }
  if(fleet.grid[i]!==null){ selectShip(fleet.grid[i]); return; }
  let idx=G.current;
  if(fleet.ships[idx].cells.length){
    idx=fleet.ships.findIndex(function(s){ return !s.cells.length; });
    if(idx<0){ toast(t('toast.allPlaced')); return; }
    G.current=idx;
  }
  const ship=fleet.ships[idx];
  if(!placeShip(fleet,idx,i,G.horiz)){ toast(fitMessage(fleet,i,ship)); return; }
  hideToast();
  G.current=nextUnplaced(fleet,idx);
  renderAll();
}

/** Toggle placement direction; re-anchor the ship being moved in place.
 */
function rotate(){
  G.horiz=!G.horiz;
  if(G.edit>=0){
    const fleet=G.playerFleet, idx=G.edit, ship=fleet.ships[idx];
    const anchor=ship.cells[0], old=ship.cells.slice();
    unplaceShip(fleet,idx);
    if(placeShip(fleet,idx,anchor,G.horiz)){
      G.edit=-1;
      hideToast();
      G.current=nextUnplaced(fleet,idx);
      renderAll();
      toast(t('toast.rotateNow',{ship:shipName(ship),dir:dirName(G.horiz)}));
      return;
    }
    restoreShip(fleet,idx,old);
    renderChips();
    toast(t('toast.noRoomTurn',{ship:shipName(ship)}));
    return;
  }
  renderChips();
  toast(t('toast.placingDir',{dir:dirName(G.horiz)}));
}

/* Drag a placed ship to a new square */
/** Drag state: current drag, whether it crossed the move threshold,
 * * whether a synthetic click must be swallowed, and the ghost cells.
 */
let drag=null, dragActive=false, dragMoved=false, previewRun=[];

/** Orientation of a placed ship (falls back to G.horiz for length 1).
 * @returns {boolean}
 */
function shipHoriz(fleet,idx){
  const cells=fleet.ships[idx].cells;
  if(cells.length>1) return cells[1]-cells[0]===1;
  return G.horiz;
}

/** Like canPlace but ignores the dragged ship's own cells.
 * @returns {number[]|null} cells that would be occupied, or null
 */
function runFits(fleet,idx,target,horiz){
  const ship=fleet.ships[idx];
  const x=target%N, y=(target/N)|0;
  if(horiz ? x+ship.len>N : y+ship.len>N) return null;
  const cells=shipCells(target,ship.len,horiz);
  for(let k=0;k<cells.length;k++){
    const other=fleet.grid[cells[k]];
    if(other!==null && other!==idx) return null;
  }
  return cells;
}

/** Remove ghost/dragging classes from the board and reset previewRun.
 */
function clearPreview(){
  for(let k=0;k<previewRun.length;k++){
    const c=$('#ownGrid .cell[data-i="'+previewRun[k]+'"]');
    if(c) c.classList.remove('ghost','ghostBad');
  }
  previewRun=[];
  $$('#ownGrid .cell.dragging').forEach(function(c){ c.classList.remove('dragging'); });
}

/** Highlight where the dragged ship would land — green ghost when legal,
 * * red when not — including the partial run when out of bounds.
 */
function paintPreview(target){
  clearPreview();
  if(target<0 || !drag) return;
  const fleet=G.playerFleet, ship=fleet.ships[drag.idx];
  const src=ship.cells.slice();
  for(let k=0;k<src.length;k++){
    const c=$('#ownGrid .cell[data-i="'+src[k]+'"]');
    if(c) c.classList.add('dragging');
  }
  const ok=runFits(fleet,drag.idx,target,drag.horiz);
  const x=target%N, y=(target/N)|0;
  const inBounds=drag.horiz ? x+ship.len<=N : y+ship.len<=N;
  const cells=ok || (inBounds ? shipCells(target,ship.len,drag.horiz) : [target]);
  for(let k=0;k<cells.length;k++){
    const i=cells[k];
    if(i<0||i>=N*N) continue;
    const c=$('#ownGrid .cell[data-i="'+i+'"]');
    if(!c) continue;
    c.classList.add(ok?'ghost':'ghostBad');
    previewRun.push(i);
  }
}

/** Commit a drag-drop: place on success, restore old cells and warn on
 * * failure (leaving the ship in move mode).
 */
function dropShip(idx,target){
  const fleet=G.playerFleet, ship=fleet.ships[idx], horiz=drag?drag.horiz:shipHoriz(fleet,idx);
  const old=ship.cells.slice();
  unplaceShip(fleet,idx);
  const cells=runFits(fleet,idx,target,horiz);
  if(cells){
    ship.cells=cells;
    for(let k=0;k<cells.length;k++) fleet.grid[cells[k]]=idx;
    G.horiz=horiz;
    G.edit=-1;
    hideToast();
    G.current=nextUnplaced(fleet,idx);
    renderAll();
    return;
  }
  restoreShip(fleet,idx,old);
  G.horiz=horiz;
  G.edit=idx;
  toast(fitMessage(fleet,target,ship));
  renderAll();
}

/** Randomly place every ship that has no cells yet.
 */
function randomFleet(){
  const fleet=G.playerFleet;
  G.edit=-1;
  fleet.ships.forEach(function(s,idx){ if(!s.cells.length) randomPlace(fleet,idx); });
  const next=fleet.ships.findIndex(function(s){ return !s.cells.length; });
  G.current=next<0?0:next;
  renderAll();
}

/** Remove all placed ships from the player's fleet.
 */
function clearFleet(){
  const fleet=G.playerFleet;
  fleet.ships.forEach(function(s,idx){ if(s.cells.length) unplaceShip(fleet,idx); });
  G.current=0;
  G.edit=-1;
  renderAll();
  toast(t('toast.fleetCleared',{ship:shipName(fleet.ships[0])}));
}

/** Validate placement, random-place the hidden AI fleet, and begin —
 * * the chosen first shooter opens.
 */
function startBattle(){
  if(placedCount(G.playerFleet)<5){ toast(t('toast.placeAll')); return; }
  G.aiFleet=newFleet();
  G.aiFleet.ships.forEach(function(s,idx){ randomPlace(G.aiFleet,idx); });
  G.phase='battle';
  G.edit=-1;
  G.turn=G.first==='ai'?'ai':'you';
  G.busy=false;
  G.note='';
  G.thought='';
  renderAll();
  if(G.turn==='ai'){ beginAITurn(); return; }
  toast(t('toast.battleStations'));
}

/* ------------------------------------------------------------------ *
 * Battle
 * ------------------------------------------------------------------ */
/** Player fires at the enemy grid: record the shot, update the log,
 * * toast on sink, check victory, then hand off to the AI turn.
 */
function playerFire(i){
  if(G.phase!=='battle'||G.busy) return;
  if(G.turn!=='you') return;
  const fleet=G.aiFleet;
  if(fleet.shots[i]){ toast(t('toast.alreadyFired',{cell:cellName(i)})); return; }
  const res=fireAt(fleet,i);
  if(!res) return;
  G.playerShots++;
  if(res.hit) G.playerHits++;
  G.moves.push({
    text:cellName(i),
    noteKind: res.sunk ? 'sank' : (res.hit?'hit':'miss'),
    ship: res.sunk ? res.sunk : null
  });
  G.lastPlayer=i;
  G.note='';
  renderAll();
  if(res.sunk) toast(t('toast.sankYou',{ship:shipName(res.sunk)}));
  if(allSunk(fleet)){ endGame(true); return; }
  beginAITurn();
}

/** Mark the AI's turn busy and schedule aiTurn after a short beat.
 */
function beginAITurn(){
  G.turn='ai';
  G.busy=true;
  G.note='';
  renderAll();
  clearTimeout(aiTimer);
  aiTimer=setTimeout(function(){ aiTurn(); },620);
}

/** AI turn: ask the model when configured, fall back to the built-in
 * * hunt/target engine on error or illegal replies, then apply the shot.
 * @returns {Promise<void>}
 */
async function aiTurn(){
  if(G.phase!=='battle'||!G.busy) return;
  let idx=null, note='';

  if(modelReady()){
    try{
      const shot=await requestModelShot();
      if(shot){ idx=shot.i; note=shot.thought||''; }
      else{
        G.note=t('note.modelNoLegal');
        toast(t('toast.modelIllegal'));
      }
    }catch(err){
      G.note=t('note.endpointError',{err:describeFetchError(err)});
      toast(t('toast.endpointFail',{err:describeFetchError(err)}));
    }
  }

  if(idx===null||idx===undefined){
    G.note=G.note||t('note.engineAiming');
    renderStatus();
    await sleep(30);
    idx=aiPickShot(G.playerFleet,G.aiPending);
  }

  /* Brief pause after choosing keeps the shot reveal readable. */
  await sleep(340);

  if(idx<0 || G.playerFleet.shots[idx]){
    idx=aiPickShot(G.playerFleet,G.aiPending);
  }
  if(idx<0){ endGame(false); return; }

  const res=fireAt(G.playerFleet,idx);
  G.aiShots++;
  if(res.hit) G.aiHits++;
  if(res.hit && !res.sunk) G.aiPending.push(idx);
  if(res.sunk){
    /* A sinking clears every pending hit belonging to that ship. */
    G.aiPending=G.aiPending.filter(function(p){ return res.sunk.cells.indexOf(p)<0; });
  }
  G.moves.push({
    text:cellName(idx),
    noteKind: res.sunk ? 'sank' : (res.hit?'hit':'miss'),
    ship: res.sunk ? res.sunk : null
  });
  G.lastAI=idx;
  G.busy=false;
  G.turn='you';
  G.thought=note||G.thought;
  G.note='';
  renderAll();
  if(res.sunk) toast(t('toast.sankAI',{ship:shipName(res.sunk)}));
  if(allSunk(G.playerFleet)){ endGame(false); return; }
}

/** Finish the game: set phase/winner, fill the end dialog and focus it.
 * @param {boolean} playerWon
 */
function endGame(playerWon){
  G.phase='over';
  G.busy=false;
  G.won=playerWon;
  clearTimeout(aiTimer);
  renderAll();

  const shots=G.playerShots;
  const lost=G.playerFleet.ships.filter(function(s){ return s.sunk; }).length;
  const left=shipsAfloat(G.aiFleet).length;
  $('#endKicker').textContent=playerWon?t('end.kickerWin'):t('end.kickerLose');
  $('#endHeadline').textContent=playerWon?t('end.headlineWin'):t('end.headlineLose');
  $('#endBody').textContent=playerWon
    ? t('end.bodyWin',{shots:shots,lost:G.aiHits?t('end.lostPart',{n:lost}):''})
    : t('end.bodyLose',{shots:G.aiShots,left:left});
  $('#endDialog').hidden=false;
  $('#endClose').focus();
}

/* ------------------------------------------------------------------ *
 * Asking the model
 * ------------------------------------------------------------------ */
/** System prompt for the model opponent: rules, grid layout and the
 * * required {"move","thought"} JSON reply format.
 */
const AI_SYSTEM=[
  'You are the gunnery officer in a naval strike game.',
  'Two fleets of five ships (Carrier 5, Ironclad 4, Cruiser 3, Submarine 3, Destroyer 2) are hidden on 10x10 grids with columns A-J and rows 1-10 (A1 is the top-left square).',
  'You call one square per turn. A call on a ship is a hit; when every square of a ship is hit, that ship sinks. You are firing at the human fleet: you will be shown the squares you have already called and which of them hit.',
  'Choose one square you have not called yet. Reply with one JSON object and nothing else: {"move":"<square>","thought":"<12 words at most>"}'
].join('\n');

/** ASCII shot map for the prompt: X hit, o miss, . uncalled.
 * @returns {string} multi-line grid
 */
function intelGrid(fleet){
  const rows=['   '+LETTERS.split('').join(' ')];
  for(let r=0;r<N;r++){
    let line=(r+1<10?' ':'')+(r+1)+' ';
    for(let c=0;c<N;c++){
      const shot=fleet.shots[r*N+c];
      line+=(shot==='hit'?'X':(shot==='miss'?'o':'.'))+' ';
    }
    rows.push(line);
  }
  return rows.join('\n');
}

/** Build the user prompt: known shot map, afloat ships and uncalled count.
 * @returns {string}
 */
function aiPrompt(){
  const fleet=G.playerFleet;
  const afloat=shipsAfloat(fleet).map(function(s){ return s.name+' ('+s.len+')'; }).join(', ');
  const called=G.moves.filter(function(m,idx){ return idx%2===1; }).map(function(m){ return m.text; }).join(' ');
  return [
    'You are firing at the human fleet on a 10x10 grid.',
    '',
    'WHAT YOU KNOW — X is your hit, o is your miss, . is uncalled.',
    intelGrid(fleet),
    '',
    'HUMAN SHIPS STILL AFLOAT: '+(afloat||'none'),
    'YOUR CALLS SO FAR: '+(called||'(none)'),
    'SQUARES YOU HAVE NOT CALLED: '+(unfired(fleet).length)+' of 100.',
    '',
    'Concentrate on squares next to your hits. Reply with JSON only: {"move":"<square>","thought":"<12 words>"}'
  ].join('\n');
}

/** Extract {move, thought} from a reply that may be fenced or wrapped in
 * * prose; falls back to the first A-J+digit coordinate found.
 * @param {string} raw - raw model output
 * @returns {object} {move:string, thought:string}
 */
function parseMoveReply(raw){
  const s=String(raw||'').replace(/```(?:json)?/gi,'');
  let obj=null;
  /* Depth scan finds the first balanced JSON object inside prose or fences. */
  const start=s.indexOf('{');
  if(start>=0){
    let depth=0, end=-1;
    for(let i=start;i<s.length;i++){
      if(s[i]==='{') depth++;
      else if(s[i]==='}'){ depth--; if(!depth){ end=i; break; } }
    }
    if(end>start){ try{ obj=JSON.parse(s.slice(start,end+1)); }catch(e){ obj=null; } }
  }
  let move=obj && (obj.move||obj.square||obj.shot||obj.bestmove);
  const thought=obj && (obj.thought||obj.reason||obj.why||'');
  if(!move){
    const m=s.match(/[A-J]\s*\d{1,2}/i);
    if(m) move=m[0];
  }
  return {move:String(move||''),thought:String(thought||'').slice(0,180)};
}

/** Validate a model-proposed square against the live shot grid.
 * @returns {object|null} {i:gridIndex} or null when illegal
 */
function matchLegal(str){
  const i=cellIndex(str);
  if(i<0) return null;
  /* Re-check the live shot grid because the model may repeat an old call. */
  if(G.playerFleet.shots[i]) return null;
  return {i:i};
}

/** Ask the model for a shot, re-asking up to 3 times on illegal replies.
 * @returns {Promise<object|null>} {i, thought} or null when all refused
 */
async function requestModelShot(){
  const msgs=[
    {role:'system',content:AI_SYSTEM+AI_LANG_NOTE},
    {role:'user',content:aiPrompt()}
  ];
  const open=unfired(G.playerFleet);
  const example=open.length?cellName(open[0]):'A1';
  for(let attempt=1;attempt<=3;attempt++){
    const raw=await chat(msgs,{temperature:Number(S.cfg.temperature),maxTokens:160});
    const parsed=parseMoveReply(raw);
    const shot=matchLegal(parsed.move);
    if(shot) return {i:shot.i,thought:parsed.thought};

    G.note=t('note.attempt',{n:attempt,move:String(parsed.move||'no square').slice(0,18)});
    renderStatus();
    msgs.push({role:'assistant',content:String(raw).slice(0,400)});
    msgs.push({role:'user',content:'That square is not one you may call (already called, or off the board) and has been refused. Reply with one uncalled square such as "'+example+'". Reply with JSON only.'});
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * New game
 * ------------------------------------------------------------------ */
/** Mark one pick button pressed within a button row.
 * @param {string} rowSel - CSS selector of the row container
 * @param {Element} btn - the button to mark
 */
function setPick(rowSel,btn){
  $$(rowSel+' .pickBtn').forEach(function(b){ b.setAttribute('aria-pressed', b===btn?'true':'false'); });
}

/** Reset the game and open the first-shot sheet.
 */
function showStart(){
  resetToStart();
  setPick('#firstRow', $('#firstRow [data-first="'+G.first+'"]'));
  $('#startSheet').hidden=false;
  $('#beginBtn').focus();
}

/** Read the first-shot choice and close the start sheet.
 */
function startGame(){
  const pick=$('#firstRow [aria-pressed="true"]');
  G.first=(pick && pick.dataset.first)||'you';
  $('#startSheet').hidden=true;
  toast(G.first==='you'?t('toast.firstYou'):t('toast.firstAi'));
}

/** Reset all game state back to fleet setup.
 */
function resetToStart(){
  clearTimeout(aiTimer);
  G.phase='setup';
  G.playerFleet=newFleet();
  G.aiFleet=newFleet();
  G.horiz=true;
  G.current=0;
  G.edit=-1;
  G.turn='you';
  G.busy=false;
  G.playerShots=0;
  G.playerHits=0;
  G.aiShots=0;
  G.aiHits=0;
  G.aiPending=[];
  G.lastPlayer=-1;
  G.lastAI=-1;
  G.moves=[];
  G.note='';
  G.thought='';
  G.won=null;
  $('#endDialog').hidden=true;
  renderAll();
}

/* ------------------------------------------------------------------ *
 * Toast & settings
 * ------------------------------------------------------------------ */
let toastTimer=null;
/** Hide the toast and cancel its auto-hide timer.
 */
function hideToast(){
  clearTimeout(toastTimer);
  $('#toast').classList.remove('show');
}

/** Show a transient message that auto-hides.
 * @param {string} msg - text
 * @param {number} [ms=2600] - display duration
 */
function toast(msg,ms){
  const el=$('#toast');
  el.textContent=msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer=setTimeout(function(){ el.classList.remove('show'); },ms||2600);
}

/** Refresh status pill/labels for the current AI readiness state.
 */
function syncAiLabels(){
  const ready=modelReady();
  const name=ready ? String(S.cfg.model||'AI') : t('status.local');
  $('#statusText').textContent=name;
  $('#statusPill').classList.toggle('on',ready);
  $('#statusPill').hidden=!ready;
  $('#settingsBtn').hidden=!ready;
  $('#connectBtn').hidden=ready;
  $('#aiBadge').textContent=ready?t('ai.badgeModel'):t('ai.badgeLocal');
  $('#aiLine').textContent=ready
    ? t('ai.lineModel',{name:name})
    : t('ai.lineLocal');
}

/** Populate and show the AI settings sheet from current config.
 */
function openSettings(){
  $('#cfgUrl').value=S.cfg.baseUrl||'';
  $('#cfgKey').value=S.cfg.apiKey||'';
  $('#cfgModel').value=S.cfg.model||'';
  $('#cfgTemp').value=String(S.cfg.temperature);
  $('#cfgTempVal').textContent=Number(S.cfg.temperature).toFixed(2);
  $('#cfgResolved').textContent=resolveEndpoint(S.cfg.baseUrl)||'—';
  $('#testResult').textContent='';
  $('#testResult').className='testResult';
  $('#modelChips').hidden=true;
  $('#modelChips').innerHTML='';
  $('#cfgKey').type='password';
  $('#toggleKey').textContent=t('settings.show');
  $('#settingsSheet').hidden=false;
}
/** Hide the AI settings sheet.
 */
function closeSettings(){ $('#settingsSheet').hidden=true; }

/** Read the settings form into S.cfg, persist and refresh labels.
 */
function saveSettings(){
  S.cfg={
    baseUrl:$('#cfgUrl').value.trim()||DEFAULT_CFG.baseUrl,
    apiKey:$('#cfgKey').value,
    model:$('#cfgModel').value.trim()||DEFAULT_CFG.model,
    temperature:Number($('#cfgTemp').value)
  };
  saveCfg();
  syncAiLabels();
  closeSettings();
  toast(modelReady() ? t('toast.savedAI',{model:S.cfg.model}) : t('toast.savedLocal'));
}

/** Ping the configured endpoint with a 'ready' prompt and report the
 * * result in the settings sheet. Restores S.cfg afterwards.
 * @returns {Promise<void>}
 */
async function testConnection(){
  const btn=$('#testConn'), out=$('#testResult');
  const cfg={baseUrl:$('#cfgUrl').value.trim(),apiKey:$('#cfgKey').value,model:$('#cfgModel').value.trim(),temperature:0.2};
  if(!cfg.baseUrl || !cfg.model){
    out.textContent=t('settings.testNeedBoth');
    out.className='testResult bad';
    return;
  }
  const prev=Object.assign({},S.cfg);
  S.cfg=cfg;
  btn.disabled=true;
  out.textContent=t('settings.testing');
  out.className='testResult';
  try{
    await chat([{role:'user',content:'Reply with the single word: ready'}],{maxTokens:12,temperature:0});
    out.textContent=t('settings.connected');
    out.className='testResult ok';
  }catch(err){
    out.textContent=describeFetchError(err);
    out.className='testResult bad';
  }finally{
    S.cfg=prev;
    btn.disabled=false;
  }
}

/** Populate the model picker chips from the endpoint's /models list.
 * @returns {Promise<void>}
 */
async function fetchModels(){
  const btn=$('#fetchModels'), box=$('#modelChips');
  btn.disabled=true;
  try{
    const res=await fetch(modelsEndpoint(),{headers:authHeaders(S.cfg)});
    if(!res.ok) throw new Error(t('err.requestFailed',{status:res.status}));
    const data=await res.json();
    const ids=(data && data.data ? data.data : []).map(function(m){ return m && m.id; }).filter(Boolean).slice(0,60);
    if(!ids.length){ toast(t('toast.noModels')); return; }
    box.innerHTML=ids.map(function(id){ return '<button type="button" data-model="'+esc(id)+'">'+esc(id)+'</button>'; }).join('');
    box.hidden=false;
    $$('#modelChips button').forEach(function(b){ b.onclick=function(){ $('#cfgModel').value=b.dataset.model; }; });
  }catch(err){
    toast(describeFetchError(err));
  }finally{
    btn.disabled=false;
  }
}

/* ------------------------------------------------------------------ *
 * Wiring & boot
 * ------------------------------------------------------------------ */
/** Attach all DOM event handlers: grids, chips, sheets, keys.
 */
function wire(){
  $('#settingsBtn').onclick=openSettings;
  $('#connectBtn').onclick=openSettings;
  $('#statusPill').onclick=openSettings;
  $('#aiSettingsBtn').onclick=openSettings;
  $('#newBtn').onclick=showStart;
  $('#rotateBtn').onclick=rotate;
  $('#randomBtn').onclick=randomFleet;
  $('#clearBtn').onclick=clearFleet;
  $('#startBtn').onclick=startBattle;

  const own=$('#ownGrid');

  own.addEventListener('pointerdown',function(ev){
    if(G.phase!=='setup') return;
    if(ev.pointerType==='mouse' && ev.button!==0) return;
    const cell=ev.target.closest('.cell');
    if(!cell) return;
    const i=Number(cell.dataset.i);
    const idx=G.playerFleet.grid[i];
    if(idx===null) return;
    drag={idx:idx,x:ev.clientX,y:ev.clientY,target:i,horiz:shipHoriz(G.playerFleet,idx)};
    dragActive=false;
    dragMoved=false;
    try{ own.setPointerCapture(ev.pointerId); }catch(err){ /* older browsers */ }
  });

  own.addEventListener('pointermove',function(ev){
    if(!drag) return;
    if(!dragActive){
      if(Math.abs(ev.clientX-drag.x)+Math.abs(ev.clientY-drag.y)<7) return;
      dragActive=true;
      G.current=drag.idx;
      G.edit=drag.idx;
      renderChips();
      paintPreview(drag.target);
    }
    /* elementFromPoint tracks the ship even when the pointer leaves its cells. */
    const el=document.elementFromPoint(ev.clientX,ev.clientY);
    const cell=el&&el.closest?el.closest('#ownGrid .cell'):null;
    const ti=cell?Number(cell.dataset.i):-1;
    if(ti!==drag.target){
      drag.target=ti;
      paintPreview(ti);
    }
  });

  own.addEventListener('pointerup',function(ev){
    if(!drag) return;
    const d=drag, active=dragActive;
    drag=null;
    dragActive=false;
    clearPreview();
    if(!active) return;
    dragMoved=true;
    if(d.target>=0) dropShip(d.idx,d.target);
    else {
      G.edit=d.idx;
      renderAll();
      toast(t('toast.dropShip'));
    }
  });

  own.addEventListener('pointercancel',function(){
    drag=null;
    dragActive=false;
    clearPreview();
    renderAll();
  });

  own.addEventListener('click',function(ev){
    /* A completed drag also fires click; swallow that synthetic click once. */
    if(dragMoved){ dragMoved=false; return; }
    const cell=ev.target.closest('.cell');
    if(!cell) return;
    const i=Number(cell.dataset.i);
    if(G.phase==='setup'){ placeAt(i); return; }
    if(G.phase==='battle') toast(t('toast.ownFleet'));
  });

  $('#enemyGrid').addEventListener('click',function(ev){
    const cell=ev.target.closest('.cell');
    if(!cell) return;
    const i=Number(cell.dataset.i);
    if(G.phase==='setup'){ toast(t('toast.placeFirst')); return; }
    if(G.phase==='over'){ toast(t('toast.gameOver')); return; }
    if(G.turn!=='you'||G.busy){ toast(t('toast.waitAI')); return; }
    playerFire(i);
  });

  $('#fleetChips').addEventListener('click',function(ev){
    const chip=ev.target.closest('.chip');
    if(!chip) return;
    selectShip(Number(chip.dataset.ship));
  });

  $$('[data-close-settings]').forEach(function(b){ b.onclick=closeSettings; });
  $('#settingsForm').addEventListener('submit',function(ev){ ev.preventDefault(); saveSettings(); });
  $('#toggleKey').onclick=function(){
    const k=$('#cfgKey');
    k.type = k.type==='password' ? 'text' : 'password';
    $('#toggleKey').textContent = k.type==='password' ? t('settings.show') : t('settings.hide');
  };
  $('#cfgTemp').oninput=function(){ $('#cfgTempVal').textContent=Number($('#cfgTemp').value).toFixed(2); };
  $('#cfgUrl').oninput=function(){ $('#cfgResolved').textContent=resolveEndpoint($('#cfgUrl').value)||'—'; };
  $('#testConn').onclick=testConnection;
  $('#fetchModels').onclick=fetchModels;
  $('#endClose').onclick=function(){ $('#endDialog').hidden=true; };
  $('#endNew').onclick=function(){ $('#endDialog').hidden=true; showStart(); };
  $('#beginBtn').onclick=startGame;
  $$('#firstRow .pickBtn').forEach(function(b){
    b.onclick=function(){ setPick('#firstRow',b); };
  });
  $$('[data-close-end]').forEach(function(b){ b.onclick=function(){ $('#endDialog').hidden=true; }; });
  document.addEventListener('keydown',function(ev){
    if(ev.key!=='Escape') return;
    if(!$('#settingsSheet').hidden){ closeSettings(); return; }
    if(!$('#endDialog').hidden){ $('#endDialog').hidden=true; }
  });
}

loadCfg();
syncAiLabels();
wire();
showStart();


  /* ---------- Language selector ---------- */
  // Each language is a separate HTML file; picking one navigates to it.
  const langSelect = document.getElementById('langSelect');
  if (langSelect) {
    const langBtn = langSelect.querySelector('.lang-btn');
    const langMenu = langSelect.querySelector('.lang-menu');
    const langItems = [...langMenu.querySelectorAll('li')];
    const langFull = langBtn.querySelector('.lang-full');
    const langCode = langBtn.querySelector('.lang-code');
    const curFile = location.pathname.split('/').pop() || 'index.html';
    /** Highlight the current language in the menu and update the button
     * * label to its full name + code.
     */
    const markLang = () => {
      langItems.forEach(li => {
        const on = li.dataset.value === curFile;
        li.setAttribute('aria-selected', on ? 'true' : 'false');
        if (on) { langFull.textContent = li.dataset.full; langCode.textContent = li.dataset.code; }
      });
    };
    /** Close the language menu and reset the button's expanded state.
     */
    const closeLang = () => { langMenu.hidden = true; langBtn.setAttribute('aria-expanded', 'false'); };
    markLang();
    langBtn.addEventListener('click', e => {
      e.stopPropagation();
      const open = langMenu.hidden;
      langMenu.hidden = !open;
      langBtn.setAttribute('aria-expanded', String(open));
    });
    langItems.forEach(li => li.addEventListener('click', () => { location.href = li.dataset.value; }));
    document.addEventListener('click', e => { if (!langSelect.contains(e.target)) closeLang(); });
    document.addEventListener('keydown', e => { if (e.key === 'Escape') closeLang(); });
  }

  /* ---------- Share ---------- */
  /** Share the page via navigator.share, falling back to copying the URL.
   * * Side effect: writes clipboard; swallows user-cancelled share.
   */
  async function sharePage(){
    const data = { title: document.title, url: location.href };
    try {
      if (navigator.share) { await navigator.share(data); }
      else {
        await navigator.clipboard.writeText(location.href);
        toast(t('nav.copied'));
      }
    } catch (e) {}
  }
  const shareBtn = document.getElementById('shareBtn');
  if (shareBtn) shareBtn.addEventListener('click', sharePage);
  const footShare = document.getElementById('footShare');
  if (footShare) footShare.addEventListener('click', sharePage);

  /* ---------- Contact dialog ---------- */
  const contactSheet = document.getElementById('contactSheet');
  const contactForm = document.getElementById('contactForm');
  const contactStatus = document.getElementById('contactStatus');
  const cfSend = document.getElementById('cfSend');
  /** Hide the contact dialog.
   */
  function closeContact(){ if (contactSheet) contactSheet.hidden = true; }
  $$('[data-contact-open]').forEach(function(btn){
    btn.addEventListener('click', function(){
      if (!contactSheet) return;
      contactStatus.hidden = true; contactStatus.textContent = '';
      contactStatus.className = 'cStatus';
      contactSheet.hidden = false;
      const n = document.getElementById('cfName'); if (n) n.focus();
    });
  });
  $$('[data-close-contact]').forEach(function(el){ el.addEventListener('click', closeContact); });
  document.addEventListener('keydown', function(ev){
    if (ev.key === 'Escape' && contactSheet && !contactSheet.hidden) closeContact();
  });
  if (contactForm) contactForm.addEventListener('submit', async function(ev){
    ev.preventDefault();
    if (cfSend.disabled) return;
    /** Show a contact-form status line.
     * @param {string} msg - message text
     * @param {boolean} ok - true = success style, false = error style
     */
    function status(msg, ok){
      contactStatus.hidden = false;
      contactStatus.textContent = msg;
      contactStatus.className = 'cStatus ' + (ok ? 'ok' : 'err');
    }
    const name = document.getElementById('cfName').value.trim();
    const email = document.getElementById('cfEmail').value.trim();
    const message = document.getElementById('cfMessage').value.trim();
    if (!name) { status(t('contact.errName'), false); return; }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { status(t('contact.errEmail'), false); return; }
    if (message.length < 10) { status(t('contact.errMessage'), false); return; }
    cfSend.disabled = true;
    const sendLabel = cfSend.querySelector('span');
    const oldLabel = sendLabel ? sendLabel.textContent : '';
    if (sendLabel) sendLabel.textContent = t('contact.sending');
    try {
      const body = new URLSearchParams({
        name: name, email: email, message: message,
        website: contactForm.querySelector('[name="website"]').value || ''
      });
      const res = await fetch('https://jctansg.alwaysdata.net/contact/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body: body
      });
      const data = await res.json().catch(function(){ return {}; });
      if (res.ok && data.ok) {
        contactForm.reset();
        status(t('contact.success'), true);
        setTimeout(closeContact, 2200);
      } else {
        status(t('contact.error'), false);
      }
    } catch (e) {
      status(t('contact.error'), false);
    } finally {
      cfSend.disabled = false;
      if (sendLabel) sendLabel.textContent = oldLabel;
    }
  });
})();
