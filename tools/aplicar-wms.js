// Convierte el HTML del artefacto de claude.ai en public/index.html: quita la carga de Excel (ZP, acciones, Drive) y conecta al WMS en vivo.
// Uso: node tools/aplicar-wms.js <artefacto.html> public/index.html
const fs = require('fs');
const [src, dst] = process.argv.slice(2);
let h = fs.readFileSync(src, 'utf8');

function rep(a, b, label) {
  const n = h.split(a).length - 1;
  if (n !== 1) throw new Error('Reemplazo "' + label + '": se encontró ' + n + ' veces');
  h = h.replace(a, () => b);
}
function cut(start, end, b, label) { // reemplaza desde start hasta end (incluido)
  const i = h.indexOf(start); if (i < 0 || h.indexOf(start, i + 1) >= 0) throw new Error('Inicio "' + label + '" no único');
  const j = h.indexOf(end, i); if (j < 0) throw new Error('Fin "' + label + '" no encontrado');
  h = h.slice(0, i) + b + h.slice(j + end.length);
}

// ---------- HTML ----------
// Quitar el envoltorio duplicado (<html>…<body> de la plataforma de artefactos) que traía el archivo original
{const i=h.indexOf('<!DOCTYPE html>');if(i>0&&h.slice(0,i).includes('<body>'))h=h.slice(i);h=h.replace(/<\/html>\s*<\/body><\/html>\s*$/,'</html>\n');}

// Barra de estado en vivo (siempre visible) y panel de trabajo en el mezzanine
rep('<div class="chips" id="dataChips"></div>',
    '<div class="chips" id="dataChips"></div>\n        <div id="liveBar" class="lvbar wait" role="status" aria-live="polite"><span class="dot"></span><span>Conectando con el WMS…</span></div>', 'barra en vivo');
rep('<header class="ptitle"><h2>Explorar</h2><p>Busca artículos y ubicaciones y elige qué se ve en el modelo.</p></header>\n',
    '<header class="ptitle"><h2>Explorar</h2><p>Busca artículos y ubicaciones y elige qué se ve en el modelo.</p></header>\n' +
    '      <div class="card"><div>\n        <h2>Trabajo en el mezzanine <small class="lvnow">en vivo</small></h2>\n' +
    '        <div id="lvWork"><p class="note" style="margin:0">Esperando datos del WMS…</p></div>\n      </div></div>\n', 'panel trabajo');
rep('\n</style>\n</head>', '\n.lvbar{display:flex;align-items:center;gap:8px;margin:8px 0 0;padding:6px 10px;border-radius:8px;font-size:12.5px;font-weight:600;line-height:1.3}' +
  '.lvbar.ok{background:rgba(0,150,136,.12);color:#00796b}.lvbar.bad{background:#E05A2B;color:#fff}.lvbar.wait{background:rgba(239,159,39,.16);color:#9a5b00}' +
  '.lvbar .dot{flex:none;width:8px;height:8px;border-radius:50%;background:currentColor}.lvbar.ok .dot{animation:lvp 1s infinite}@keyframes lvp{50%{opacity:.2}}' +
  '.lvnow{font-size:11px;font-weight:600;color:#009688;margin-left:4px}' +
  '.lvg{display:grid;grid-template-columns:repeat(auto-fit,minmax(118px,1fr));gap:8px;margin:4px 0 10px}' +
  '.lvg>div{border:1px solid rgba(128,128,128,.28);border-radius:8px;padding:7px 9px;min-width:0}' +
  '.lvg b{display:block;font-size:20px;line-height:1.15;font-variant-numeric:tabular-nums}.lvg span{display:block;font-size:12px;font-weight:600}.lvg small{display:block;font-size:11px;opacity:.7}' +
  '\n</style>\n</head>', 'estilos en vivo');
rep('<li><b>Acciones del periodo</b><span id="accStep"></span><label class="upl sm"><input type="file" id="accFile" accept=".xlsx,.xls"><span>Agregar días</span></label></li>',
    '<li><b>Acciones del periodo</b><span id="accStep"></span><span class="dv ok" style="font-size:12px">En vivo del WMS</span></li>', 'paso acciones');

cut('      <div class="card"><div>\n        <h2>Carpeta de Drive</h2>', '        <div id="drvList"></div>\n      </div></div>\n', '', 'tarjeta Drive');

cut('      <h2>Actualizar ZP</h2>', '<p class="note" id="zpMsg" aria-live="polite" style="margin:6px 0 0">Mismo formato que la ZP del sistema. El modelo, el mapa de calor y la revisión de zonas se recalculan solos.</p>',
  '      <h2>Datos en vivo del WMS</h2>\n' +
  '      <p class="note" style="margin:0 0 8px">La ZP, los picks de 90 días, los usuarios y las acciones de picking se leen del WMS (eFlow) y se actualizan solos; no hace falta cargar archivos.</p>\n' +
  '      <div class="dvs" id="liveState"><span class="dv run">Conectando…</span></div>\n' +
  '      <p class="note" style="margin:0 0 6px">ZP actual: <span id="zpCur">carga inicial (respaldo)</span></p>\n' +
  '      <p class="note" id="zpVig" style="margin:8px 0 0"></p>\n' +
  '      <p class="note" id="zpMsg" aria-live="polite" style="margin:6px 0 0"></p>', 'tarjeta ZP');

rep('<p class="note" style="margin:0">Las secuencias de picking y las acciones del periodo se cargan en <button class="lnk" data-go="simulacion">Simulación</button>.</p>',
    '<p class="note" style="margin:0">Las acciones del periodo llegan solas del WMS. Las secuencias de picking se eligen en <button class="lnk" data-go="simulacion">Simulación</button>.</p>', 'nota datos');

// ---------- JS: acciones ----------
// parseAcc (lector del Excel) pasa a ser accBuild (arma viajes a partir de registros), que usa la conexión en vivo
cut('function parseAcc(wb){', "  if(!recs.length)throw new Error('El archivo no tiene acciones TERM o PROB en ubicaciones MZ.');",
  "// Arma los viajes del simulador a partir de las acciones (registros {id,cid,u,ta,tf,loc,art,q,p,ex})\nfunction accBuild(recs){\n  if(!recs.length)throw new Error('No hay acciones TERM o PROB en ubicaciones MZ.');", 'parseAcc');
rep("trips,n:recs.length,prob:recs.reduce((s,r)=>s+r.p,0),ign,noSt:ixSt<0,dupIn:recs._dup||0,dropIds};",
    "trips,n:recs.length,prob:recs.reduce((s,r)=>s+r.p,0),dupIn:recs._dup||0};", 'return accBuild');
cut("document.getElementById('accFile').addEventListener('change',async e=>{", "    if(simP.classList.contains('open'))simRender();\n  }catch(err){msg('No se pudo cargar: '+(err&&err.message?err.message:err));}\n});\n", '', 'listener accFile');

// ---------- JS: Drive ----------
cut('// ===== Carpeta de Google Drive: carga automática de acciones =====', "drvEl('drvAuto').addEventListener('change',e=>{DRV.auto=e.target.checked;drvWatch();});\n", '', 'bloque Drive');
rep('try{drvRender();}catch(e){}', '', 'drvRender final');

// ---------- JS: carga de ZP por Excel ----------
cut("try{document.getElementById('zpDesde').value=", "  }catch(err){zpMsg('No se pudo cargar: '+(err&&err.message?err.message:err));}\n});\n", '', 'listener zpFile');

// ---------- JS: lo guardado en claude.ai ya no pisa los datos del WMS ----------
cut("    try{const am=await DB.doc('sim/acc-meta').get();", '    drvInit();\n', '', 'acc desde claude db');
cut("    const hs=await DB.doc('zp/history').get();", "    else{renderHistory();await zpvLoad();zpvChanged();}\n", '', 'zp desde claude db');
rep("  }catch(err){zpMsg('No se pudo leer la última ZP guardada; se muestra la carga inicial.');}", '  }catch(err){}', 'catch claude db');

// ---------- JS: conexión en vivo ----------
const LIVE_JS = fs.readFileSync(require('path').join(__dirname, 'live.js'), 'utf8');
rep('// Al abrir: usar la última ZP guardada, si existe\n', LIVE_JS + '// Al abrir: configuración guardada en claude.ai (estructura, escenarios, secuencias), si existe\n', 'insertar live');

// Comprobaciones: no debe quedar ninguna carga de Excel de datos ni Drive
for (const bad of ['accFile', 'zpFile', 'drvInit', 'DRV.', 'parseAcc', 'zpDesde']) if (h.includes(bad)) throw new Error('Quedó una referencia a ' + bad);
fs.writeFileSync(dst, h);
console.log('OK', dst, h.length, 'bytes');
