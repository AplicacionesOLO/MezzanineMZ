// ===== Datos en vivo desde el WMS (tiempo real) =====
// El agente de sincronización (dentro de la red de OLO) lee el WMS cada segundo y envía al servidor solo lo que cambió;
// el servidor lo reenvía al instante por /api/stream (SSE) y esta página lo aplica sin recargar.
// Fila de acción: [id, tipo, situación, usuario, creación, atención, finalización, ubic. origen MZ, ubic. destino MZ,
//                  artículo, unidades solicitadas (origen), unidades confirmadas (destino), expedición, confirmación, referencia 1]
const LIVE={api:String(window.MZ_API||'').replace(/\/$/,''),seq:null,baseId:null,gen:null,days:31,rows:new Map(),zp:null,pk:null,users:null,
  lastMsg:0,st:null,loading:false,timer:null,accAt:0,zpSig:null,pkSig:null,dirty:{users:false,pk:false,zp:false,acc:false,panel:false}};
const liveHM=s=>s?String(s).slice(11,19):'—';
const liveFmt=s=>{try{return new Date(s).toLocaleString('es',{day:'2-digit',month:'2-digit',year:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit'});}catch(e){return String(s);}};
function liveSig(a){let h=2166136261;const s=JSON.stringify(a);for(let i=0;i<s.length;i++){h^=s.charCodeAt(i);h=Math.imul(h,16777619);}return (h>>>0).toString(36)+':'+s.length;}
// Acciones que alimentan el simulador, la animación y el mapa de calor: picking (y extracciones) desde el MZ, finalizadas
const liveIsAcc=r=>!!r&&(r[1]==='PICK'||r[1]==='EXES')&&!!r[7]&&(r[2]==='TERM'||r[2]==='PROB')&&!!r[5]&&r[3]!=null;
// PROB con Referencia 1 "Se preparó de menos": la línea sí se preparó (parcial) y cuenta como pick normal; solo las demás PROB (INCIDENCIA_0) son incidencia
const liveProb=r=>r[2]==='PROB'&&!/prepar\w*\s*de\s*menos/i.test(String(r[14]||'').normalize('NFD').replace(/[\u0300-\u036f]/g,''));
const liveQty=r=>r[11]!=null?+r[11]:(+r[10]||0); // unidades confirmadas; si no hay, las solicitadas

// ---- Barra de estado (siempre visible) ----
function liveBar(){
  const el=document.getElementById('liveBar');if(!el)return;
  const age=LIVE.lastMsg?(Date.now()-LIVE.lastMsg)/1000:null;let cls,txt;
  if(!LIVE.gen&&!(LIVE.st&&LIVE.st.ok)){cls='wait';txt=LIVE.st&&!LIVE.st.ok?'El servidor todavía no recibe datos del WMS':'Conectando con el WMS…';}
  else if(age!=null&&age<=10&&!(LIVE.st&&LIVE.st.live===false&&age>3)){cls='ok';txt='EN VIVO · Lectura del WMS '+liveHM(LIVE.gen);}
  else{cls='bad';const g=LIVE.gen||(LIVE.st&&LIVE.st.gen);txt='SIN CONEXIÓN CON EL WMS · Los datos son de las '+liveHM(g)+(g?' del '+String(g).slice(8,10)+'/'+String(g).slice(5,7):'')+'. Revise el agente de sincronización.';}
  el.className='lvbar '+cls;el.innerHTML='<span class="dot"></span><span>'+esc(txt)+'</span>';
  const st=document.getElementById('liveState');
  if(st){st.innerHTML=(cls==='ok'?'<span class="dv ok">En vivo</span>':cls==='bad'?'<span class="dv bad">Sin conexión con el WMS</span>':'<span class="dv run">Conectando…</span>')+
    (LIVE.gen?' <small>Última lectura: '+esc(liveFmt(LIVE.gen))+'</small>':'')+
    (LIVE.zp?'<br><small>'+nf(LIVE.zp.length)+' artículos en la ZP · '+nf(LIVE.rows.size)+' acciones del MZ ('+LIVE.days+' días, todas las situaciones) · '+nf(LIVE.pk.length)+' SKUs con picks en 90 días</small>':'');}
}
setInterval(liveBar,1000);

// ---- Panel "Trabajo en el mezzanine" ----
function livePanel(){
  const el=document.getElementById('lvWork');if(!el||!LIVE.gen)return;
  const today=LIVE.gen.slice(0,10), hourAgo=(()=>{const d=new Date(LIVE.gen);d.setHours(d.getHours()-1);const p=n=>String(n).padStart(2,'0');return d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate())+'T'+p(d.getHours())+':'+p(d.getMinutes())+':'+p(d.getSeconds());})();
  const K={term:0,prob:0,qc:0,qs:0,aten:0,atenQ:0,disp:0,dispQ:0,dispOld:null,bloq:0,hour:0,last:null}, U={}, O={};
  const usr=id=>U[id]||(U[id]={aten:0,done:0,prob:0,loc:'',since:null,last:null});
  for(const r of LIVE.rows.values()){
    const t=r[1], st=r[2];
    if(t==='PICK'&&r[7]){
      if(st==='ATEN'){K.aten++;K.atenQ+=+r[10]||0;if(r[3]!=null){const u=usr(r[3]);u.aten++;if(!u.since||(r[5]&&r[5]<u.since))u.since=r[5];if(r[5]&&(!u.locT||r[5]>=u.locT)){u.locT=r[5];u.loc=r[7];}}}
      else if(st==='DISP'){K.disp++;K.dispQ+=+r[10]||0;if(r[4]&&(!K.dispOld||r[4]<K.dispOld))K.dispOld=r[4];}
      else if(st==='BLOQ')K.bloq++;
      else if((st==='TERM'||st==='PROB')&&r[6]&&r[6].startsWith(today)){
        const pb=liveProb(r);if(pb)K.prob++;else K.term++;K.qc+=liveQty(r);K.qs+=+r[10]||0;if(r[6]>=hourAgo)K.hour++;if(!K.last||r[6]>K.last)K.last=r[6];
        if(r[3]!=null){const u=usr(r[3]);u.done++;if(pb)u.prob++;if(!u.last||r[6]>u.last)u.last=r[6];}}
    }else if(t!=='PICK'){
      const hoy=(r[4]&&r[4].startsWith(today))||(r[6]&&r[6].startsWith(today))||st==='DISP'||st==='ATEN'||st==='BLOQ';
      if(hoy){const o=O[t]||(O[t]={});o[st]=(o[st]||0)+1;}
    }
  }
  const tile=(v,l,s)=>'<div><b>'+v+'</b><span>'+l+'</span>'+(s?'<small>'+s+'</small>':'')+'</div>';
  const users=Object.entries(U).sort((a,b)=>(b[1].aten-a[1].aten)||(b[1].done-a[1].done));
  el.innerHTML='<div class="lvg">'+
    tile(nf(K.term+K.prob),'Líneas finalizadas hoy',nf(K.prob)+' con incidencia (PROB INCIDENCIA_0)')+
    tile(nf(K.aten),'En curso ahora',nf(K.atenQ)+' unid. · '+users.filter(u=>u[1].aten).length+' pickers')+
    tile(nf(K.disp),'Pendientes (DISP)',nf(K.dispQ)+' unid.'+(K.dispOld?' · la más antigua '+liveHM(K.dispOld):''))+
    tile(nf(K.qc),'Unidades confirmadas hoy','de '+nf(K.qs)+' solicitadas')+
    tile(nf(K.hour),'Líneas en la última hora','última a las '+liveHM(K.last))+
    (K.bloq?tile(nf(K.bloq),'Bloqueadas (BLOQ)',''):'')+'</div>'+
    (users.length?'<div style="overflow-x:auto"><table class="tb"><thead><tr><th>Picker</th><th>En curso</th><th>Ubicación</th><th>Hechas hoy</th><th>Última</th></tr></thead><tbody>'+
      users.map(([id,u])=>'<tr><td title="'+esc(id)+'">'+esc(uName(id,true))+'</td><td>'+(u.aten?'<b>'+nf(u.aten)+'</b>':'—')+'</td><td>'+esc(u.aten?u.loc:'')+'</td><td>'+nf(u.done)+(u.prob?' <small>('+u.prob+' PROB)</small>':'')+'</td><td>'+liveHM(u.last)+'</td></tr>').join('')+'</tbody></table></div>':'')+
    (Object.keys(O).length?'<p class="note" style="margin:6px 0 0">Otros trabajos en el MZ hoy y abiertos: '+Object.entries(O).sort().map(([t,o])=>'<b>'+esc(t)+'</b> '+Object.entries(o).sort((a,b)=>b[1]-a[1]).map(([s,n])=>esc(s)+' '+nf(n)).join(', ')).join(' · ')+'.</p>':'');
}

// ---- Aplicar los datos al modelo ----
function liveSchedule(){if(!LIVE.timer)LIVE.timer=setTimeout(liveFlush,0);}
function liveFlush(){
  LIVE.timer=null;const D=LIVE.dirty;
  try{
    if(D.users){D.users=false;for(const k in UDIR)delete UDIR[k];LIVE.users.forEach(r=>{UDIR[r[0]]=[r[1]||'',r[2]||''];});}
    let pkChanged=false;
    if(D.pk){D.pk=false;const sig=liveSig(LIVE.pk);if(sig!==LIVE.pkSig){LIVE.pkSig=sig;pkChanged=true;
      // Clase ABC por expediciones de 90 días: A hasta el 50 % acumulado, B hasta el 80 %, C el resto
      for(const k in PK)delete PK[k];
      const tot=LIVE.pk.reduce((a,r)=>a+(r[1]||0),0);let cum=0;
      LIVE.pk.slice().sort((a,b)=>(b[1]-a[1])||String(a[0]).localeCompare(String(b[0]))).forEach(r=>{const f=tot?cum/tot:1;PK[r[0]]=[r[1]||0,f<0.5?'A':f<0.8?'B':'C',r[2]||0,r[3]||0];cum+=r[1]||0;});}}
    if(D.zp){D.zp=false;const sig=liveSig(LIVE.zp);
      if(sig!==LIVE.zpSig){LIVE.zpSig=sig;
        const obj={};LIVE.zp.forEach(r=>{(obj[r[0]]=obj[r[0]]||[]).push([String(r[1]),r[2]||'',r[3]==null?'':String(r[3]),r[4]==null?'':String(r[4])]);});
        setART(obj);ZPV=[];zpvAdd('2000-01-01','ZP en vivo del WMS',artMapOf(obj));
        HIST=[{f:LIVE.gen.slice(8,10)+'-'+LIVE.gen.slice(5,7)+'-'+LIVE.gen.slice(2,4),n:'ZP en vivo del WMS'}];renderHistory();zpvChanged();
        document.getElementById('zpCur').textContent='en vivo del WMS ('+nf(LIVE.zp.length)+' artículos en '+nf(Object.keys(obj).length)+' ubicaciones)';
        pkChanged=false;}}
    if(pkChanged){try{initZona();}catch(e){}try{applyHeat();}catch(e){}}
    if(D.acc){
      // El simulador y la animación se recalculan como máximo una vez por segundo
      const wait=1000-(performance.now()-LIVE.accAt);
      if(wait>0){if(!LIVE.accTimer)LIVE.accTimer=setTimeout(()=>{LIVE.accTimer=null;liveSchedule();},wait);}
      else{D.acc=false;LIVE.accAt=performance.now();
        const recs=[];for(const r of LIVE.rows.values()){if(!liveIsAcc(r))continue;const ta=new Date(r[5]);if(isNaN(ta))continue;const tf=r[6]?new Date(r[6]):ta;
          recs.push({id:String(r[0]),cid:r[13]!=null?String(r[13]):'',u:String(r[3]).trim(),ta:ta,tf:isNaN(tf)?ta:tf,loc:r[7],art:String(r[9]),q:liveQty(r),p:liveProb(r)?1:0,ex:r[12]||''});}
        if(recs.length){const a=accBuild(recs);a.name='Acciones del WMS en vivo (últimos '+LIVE.days+' días)';ACC=a;accChanged();}}
    }
    if(D.panel){D.panel=false;livePanel();}
  }catch(e){console.error('Error aplicando datos del WMS',e);zpMsg('Error al aplicar los datos del WMS: '+(e&&e.message||e));}
  liveBar();
}
function liveApplySnapshot(s){
  LIVE.rows=new Map(s.rows.map(r=>[String(r[0]),r]));LIVE.zp=s.zp;LIVE.pk=s.pk;LIVE.users=s.users;
  LIVE.seq=s.seq;LIVE.baseId=s.baseId;LIVE.gen=s.gen;LIVE.days=s.days||31;
  Object.assign(LIVE.dirty,{users:true,pk:true,zp:true,acc:true,panel:true});liveSchedule();
  zpMsg('Datos del WMS cargados ('+liveFmt(s.gen)+'). Cada cambio llega al instante.');
}
function liveApplyDelta(d){
  if(LIVE.loading){(LIVE.queue=LIVE.queue||[]).push(d);return;}   // llega mientras se descarga la foto: se aplica después
  if(LIVE.seq!=null&&d.seq<=LIVE.seq)return;                      // ya incluido en la foto
  if(LIVE.seq==null||d.seq!==LIVE.seq+1){liveLoad();return;}      // se perdió un cambio: recargar todo
  LIVE.seq=d.seq;LIVE.gen=d.gen;LIVE.lastMsg=Date.now();
  (d.up||[]).forEach(r=>{const id=String(r[0]), old=LIVE.rows.get(id);if(liveIsAcc(old)||liveIsAcc(r))LIVE.dirty.acc=true;LIVE.rows.set(id,r);});
  (d.rm||[]).forEach(id=>{const old=LIVE.rows.get(String(id));if(liveIsAcc(old))LIVE.dirty.acc=true;LIVE.rows.delete(String(id));});
  if(d.zp){LIVE.zp=d.zp;LIVE.dirty.zp=true;}
  if(d.pk){LIVE.pk=d.pk;LIVE.dirty.pk=true;}
  if(d.users){LIVE.users=d.users;LIVE.dirty.users=true;}
  LIVE.dirty.panel=true;liveSchedule();
}
async function liveLoad(){
  if(LIVE.loading){LIVE.reload=true;return;}LIVE.loading=true;
  try{
    const r=await fetch(LIVE.api+'/api/snapshot',{cache:'no-store'});
    if(r.status===503){zpMsg('El servidor todavía no recibe datos del WMS; se muestran los datos de respaldo incluidos en la página.');return;}
    if(!r.ok)throw new Error('HTTP '+r.status);
    liveApplySnapshot(await r.json());LIVE.lastMsg=Date.now();
  }catch(e){zpMsg('No se pudo leer el WMS ('+(e&&e.message||e)+'); se reintenta solo.');setTimeout(liveLoad,5000);}
  finally{
    LIVE.loading=false;
    const q=(LIVE.queue||[]).sort((a,b)=>a.seq-b.seq);LIVE.queue=[];
    if(LIVE.reload){LIVE.reload=false;liveLoad();}
    else q.forEach(liveApplyDelta);   // cambios que llegaron durante la descarga, en orden
  }
}
function liveConnect(){
  const onStatus=st=>{LIVE.st=st;if(st&&st.ok&&!LIVE.loading&&st.seq!==LIVE.seq)liveLoad();liveBar();};
  if(window.EventSource){
    const es=new EventSource(LIVE.api+'/api/stream');
    const on=(fn)=>ev=>{try{fn(JSON.parse(ev.data));}catch(e){console.error(e);}};
    es.addEventListener('status',on(onStatus));
    es.addEventListener('reload',on(st=>{LIVE.st=st;liveLoad();}));
    es.addEventListener('delta',on(liveApplyDelta));
    es.addEventListener('tick',on(t=>{LIVE.lastMsg=Date.now();if(LIVE.loading)return;LIVE.gen=t.gen;if(LIVE.seq!=null&&t.seq!==LIVE.seq)liveLoad();}));
    es.onopen=()=>{if(LIVE.seq!=null&&!LIVE.loading)liveLoad();};   // al reconectar, ponerse al día
  }
  // Respaldo si un proxy corta el SSE
  setInterval(async()=>{if(LIVE.lastMsg&&Date.now()-LIVE.lastMsg<10000)return;try{const r=await fetch(LIVE.api+'/api/status',{cache:'no-store'});if(r.ok){const st=await r.json();LIVE.st=st;if(st.ok&&st.seq!==LIVE.seq)liveLoad();liveBar();}}catch(e){}},5000);
}
if(location.protocol==='file:'&&!LIVE.api){const el=document.getElementById('liveBar');if(el){el.className='lvbar bad';el.textContent='Abierta como archivo local: sin conexión al WMS';}}
else liveConnect();
