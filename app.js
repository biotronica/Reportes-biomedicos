'use strict';

/* =========================================================
   CONFIGURACIÓN — edita estos dos valores antes de publicar
   ========================================================= */
const CONFIG = {
  // Client ID de OAuth de Google Cloud Console (tipo "Aplicación web").
  // Ver README.md para los pasos exactos de cómo obtenerlo.
  GOOGLE_CLIENT_ID: '155395780717-8upptag4bmknce6gujv5u2aukgd14u0f.apps.googleusercontent.com',
  // ID de la carpeta de Drive donde se guardarán los informes generados a mano alzada
  // (el PDF genérico). Déjalo vacío ('') para guardarlos en la raíz de "Mi unidad".
  DRIVE_FOLDER_ID: '',
  // Carpeta MANTENIMIENTOS (en la Unidad compartida) donde viven las carpetas de cada
  // cliente, ya organizadas con sus propias subcarpetas (ej. "Reportes"). Los informes
  // oficiales se guardan en la carpeta del cliente (o su subcarpeta "Reportes" si existe).
  MANTENIMIENTOS_FOLDER_ID: '1F4xPV_Ot0oJftSvz-GgLEmb6CfI5Mun4',
  // 'drive' para leer/crear archivos, 'spreadsheets' para editar solo el contenido de
  // las celdas de la copia (sin tocar su formato) vía la API de Sheets.
  DRIVE_SCOPE: 'https://www.googleapis.com/auth/drive https://www.googleapis.com/auth/spreadsheets'
};

/* ============== MODO PRUEBAS ==============
   Si la Plataforma Biomédica está en "modo pruebas", abre Reportes con ?pruebas=1. Entonces todo
   (carpetas de clientes, reportes, Base de Clientes e historial) va a la carpeta
   "MANTENIMIENTOS - PRUEBAS" y el progreso local se guarda aparte: los datos reales no se tocan. */
const PRUEBAS_FOLDER_ID = '1GLTPESsQc6Y1aHETQlzhKs92_TD9Bp12';
const MODO_PRUEBAS = (() => {
  try{
    if(new URLSearchParams(location.search).get('pruebas') === '1') sessionStorage.setItem('rep_pruebas', '1');
    return sessionStorage.getItem('rep_pruebas') === '1';
  }catch(e){ return false; }
})();
if(MODO_PRUEBAS){
  CONFIG.MANTENIMIENTOS_FOLDER_ID = PRUEBAS_FOLDER_ID;
  CONFIG.DRIVE_FOLDER_ID = PRUEBAS_FOLDER_ID;
  document.addEventListener('DOMContentLoaded', () => {
    const b = document.createElement('div');
    b.className = 'banner-pruebas';
    b.textContent = '🧪 MODO PRUEBAS — los reportes van a MANTENIMIENTOS - PRUEBAS (no son reales)';
    document.body.prepend(b);
    document.title = '🧪 PRUEBAS · ' + document.title;
  });
}

/* ============== MODO TENSIÓMETROS ==============
   La Plataforma tiene dos botones: "Reportes de mantenimiento" (?modo=mtto) y "Verificación de
   tensiómetros digitales" (?modo=tens). En modo tensiómetros cada equipo nuevo ya viene como
   "Tensiómetro Digital - Toma de medidas" y la visita se guarda aparte de la de mantenimiento. */
const MODO_TENS = (() => {
  try{
    const m = new URLSearchParams(location.search).get('modo');
    if(m === 'tens') sessionStorage.setItem('rep_modo_tens', '1');
    if(m === 'mtto') sessionStorage.removeItem('rep_modo_tens');
    return sessionStorage.getItem('rep_modo_tens') === '1';
  }catch(e){ return false; }
})();
if(MODO_TENS){
  document.addEventListener('DOMContentLoaded', () => { document.title = 'Verificación de tensiómetros · ' + document.title; });
}

/* ============== ESTADO ============== */
const STORAGE_KEY = (MODO_PRUEBAS ? 'reportes_intelmedica_state_pruebas' : 'reportes_intelmedica_state_v1') + (MODO_TENS ? '_tens' : '');

function todayISO(){ return new Date().toISOString().slice(0,10); }

function defaultCliente(){
  return { nombre:'', solicitante:'', personaCargo:'', contacto:'', fecha: todayISO() };
}

function defaultDraft(){
  return {
    id: uid(), tipo:'', marca:'', modelo:'', serie:'', codigo:'', ubicacion:'', informeNo:'',
    tipoMantenimiento:'', claseFalla:'', diagnostico:'',
    procedimientosAdicionales:'', limpiezaInterior:true, limpiezaExterior:true, fueraDeServicio:false,
    observaciones:'', repuestos:'', responsable:'', recibeSatisfaccion:''
  };
}

function uid(){ return 'eq_' + Math.random().toString(36).slice(2,10); }

function loadState(){
  try{
    const raw = localStorage.getItem(STORAGE_KEY);
    if(!raw) return null;
    const parsed = JSON.parse(raw);
    parsed.driveToken = null; // nunca se persiste el token
    // Cada vez que se abre la app debe quedar lista para un cliente nuevo, sin
    // arrastrar los datos de la última visita — por eso cliente y equipos NUNCA se
    // restauran aquí, aunque hayan quedado guardados. Lo demás (si algún día se agrega
    // algo que sí deba persistir entre sesiones) sí seguiría restaurándose normalmente.
    parsed.cliente = defaultCliente();
    parsed.equipos = [];
    parsed.draft = null;
    parsed.editingId = null;
    parsed.screen = 'cliente';
    parsed.actaEligiendoSaludo = false;
    // OJO: aquí NO se toca _localUpdatedAt. Si se pusiera en el momento actual, la
    // pantalla en blanco siempre parecería "más nueva" que el trabajo real guardado
    // hace un momento, y la sincronización automática (revisarSincronizacionRemota)
    // nunca detectaría que hay una visita en curso para continuar.
    return parsed;
  }catch(e){ return null; }
}

let state = loadState() || {
  screen: 'cliente',
  cliente: defaultCliente(),
  equipos: [],
  draft: null,
  editingId: null,
  driveToken: null,
  driveExpiry: 0
};

/* ============== BASE DE CLIENTES (protegida con PIN) ============== */
const CLIENTES_PIN_KEY = 'reportes_intelmedica_clientes_pin';
let clientesDesbloqueado = false; // solo dura la sesión actual, no se guarda
let clientesCache = null;         // { clientes:[...], historial:[...] }
let clienteSeleccionado = null;

// Panel de "¿dónde se guarda?" antes de generar un informe oficial — una entrada por
// equipo (id) mientras se decide/confirma la carpeta destino.
let confirmacionCarpeta = {}; // { [equipoId]: { cargando, opciones, elegida:{id,nombre}, buscando, filtro } }

function tienePinConfigurado(){
  return !!localStorage.getItem(CLIENTES_PIN_KEY);
}
function guardarPin(pin){
  try{ localStorage.setItem(CLIENTES_PIN_KEY, pin); }catch(e){}
}
function verificarPin(pin){
  return localStorage.getItem(CLIENTES_PIN_KEY) === pin;
}
function restablecerPin(){
  try{ localStorage.removeItem(CLIENTES_PIN_KEY); }catch(e){}
  clientesDesbloqueado = false;
}

let aplicandoEstadoRemoto = false;
let syncPushTimer = null;

function saveState(){
  const toSave = Object.assign({}, state, { driveToken:null });
  try{ localStorage.setItem(STORAGE_KEY, JSON.stringify(toSave)); }catch(e){ /* almacenamiento lleno, ignorar */ }
  if(!aplicandoEstadoRemoto){
    state._localUpdatedAt = Date.now();
    if(state.driveToken){
      clearTimeout(syncPushTimer);
      syncPushTimer = setTimeout(() => { empujarEstadoADrive().catch(()=>{}); }, 2500);
    }
  }
}

function getPath(path){
  return path.split('.').reduce((o,p)=> (o==null? o : o[p]), state);
}
// Campos que siempre se escriben en MAYÚSCULAS (al teclear, al dictar o al elegir de la base de clientes).
const CAMPOS_MAYUS = new Set(['cliente.nombre', 'cliente.solicitante']);
const aMayus = v => String(v == null ? '' : v).toLocaleUpperCase('es-CO');
// Tipo de sociedad con sus puntos: SA → S.A., SAS → S.A.S., LTDA → LTDA. (también "S A", "S.A", "Ltda").
// Se aplica al salir del campo del cliente (no mientras se escribe, para no estorbar palabras como "SAN").
function puntosSociedad(v){
  return aMayus(v)
    .replace(/(^|[\s,])S\s*\.?\s*A\s*\.?\s*S\s*\.?(?=[\s,]|$)/g, '$1S.A.S.')
    .replace(/(^|[\s,])S\s*\.?\s*A\s*\.?(?=[\s,]|$)/g, '$1S.A.')
    .replace(/(^|[\s,])LTDA\s*\.?(?=[\s,]|$)/g, '$1LTDA.')
    .replace(/\s+/g, ' ').trim();
}
function setPath(path, value){
  if(CAMPOS_MAYUS.has(path)) value = aMayus(value);
  if(path.startsWith('cliente.')) recordarClienteDeInformes();
  const parts = path.split('.');
  let obj = state;
  for(let i=0;i<parts.length-1;i++){ obj = obj[parts[i]]; }
  obj[parts[parts.length-1]] = value;
}

// Datos del cliente con que se generó cada informe. Si después se corrigen, la app avisa
// y permite actualizar esos informes (sin volver a llenar los equipos).
const CAMPOS_CLIENTE_INFORME = ['nombre', 'solicitante', 'personaCargo', 'contacto', 'fecha'];
function copiaClienteInforme(c){
  const o = {}; CAMPOS_CLIENTE_INFORME.forEach(k => { o[k] = String((c && c[k]) || '').trim(); }); return o;
}
// Informes generados antes de esta versión no tienen la copia: se toma la de ahora, justo antes del cambio.
function recordarClienteDeInformes(){
  (state.equipos || []).forEach(eq => {
    if(eq.informeOficialGenerado && !eq.informeCliente) eq.informeCliente = copiaClienteInforme(state.cliente);
  });
}
function informesConClienteDesactualizado(){
  const actual = copiaClienteInforme(state.cliente);
  return (state.equipos || []).filter(eq => eq.informeOficialGenerado && eq.informeCliente && TEMPLATE_FILE_IDS[eq.tipo] &&
    CAMPOS_CLIENTE_INFORME.some(k => eq.informeCliente[k] !== actual[k]));
}

/* ============== TOAST ============== */
let toastTimer = null;
function showToast(msg){
  const root = document.getElementById('toast-root');
  root.innerHTML = '<div class="toast">' + escapeHtml(msg) + '</div>';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(()=>{ root.innerHTML=''; }, 2800);
}

function escapeHtml(s){
  return String(s==null?'':s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

/* ============== DICTADO POR VOZ ============== */
let currentRecognition = null;
let currentRecognitionPath = null;

function getSpeechRecognitionCtor(){
  return window.SpeechRecognition || window.webkitSpeechRecognition || null;
}

function toggleDictation(path, targetId, btnEl){
  const Ctor = getSpeechRecognitionCtor();
  if(!Ctor){
    showToast('El dictado por voz no está disponible en este navegador.');
    return;
  }
  if(currentRecognition && currentRecognitionPath === path){
    currentRecognition.stop();
    return;
  }
  if(currentRecognition){ currentRecognition.stop(); }

  const rec = new Ctor();
  rec.lang = 'es-CO';
  rec.interimResults = false;
  rec.continuous = false;
  rec.maxAlternatives = 1;

  rec.onstart = () => { btnEl.classList.add('listening'); currentRecognitionPath = path; };
  rec.onerror = (e) => {
    clearTimeout(limiteDictado);
    btnEl.classList.remove('listening'); currentRecognitionPath = null; currentRecognition = null;
    showToast('Dictado: ' + (e && e.error ? e.error : 'error desconocido'));
  };
  rec.onend = () => {
    clearTimeout(limiteDictado);
    btnEl.classList.remove('listening'); currentRecognitionPath = null; currentRecognition = null;
  };
  rec.onresult = (e) => {
    clearTimeout(limiteDictado);
    const text = e.results[0][0].transcript;
    appendDictatedText(path, targetId, text);
    setTimeout(() => revisarCampoPuntuacion(document.getElementById(targetId)), 300);
  };
  currentRecognition = rec;
  // Si en 12 segundos no respondió nada (ni resultado ni error) — típico cuando el
  // servicio de dictado del teléfono se queda pegado — se detiene solo y avisa, en
  // vez de dejar el botón esperando para siempre.
  const limiteDictado = setTimeout(() => {
    if(currentRecognition === rec){
      try{ rec.abort(); }catch(e){}
      btnEl.classList.remove('listening'); currentRecognitionPath = null; currentRecognition = null;
      showToast('El dictado no respondió a tiempo — revisa tu conexión e intenta de nuevo.');
    }
  }, 12000);
  try{ rec.start(); }catch(e){ clearTimeout(limiteDictado); showToast('No se pudo iniciar el dictado.'); }
}

// Cuando se dicta un código o serie letra por letra/número por número (ej. "s z 5 2
// 2 0 3..."), el dictado los separa con espacios. Esto junta esas secuencias sueltas
// (2 o más caracteres seguidos de una sola letra/dígito) sin espacio, y en mayúscula
// las letras — sin tocar el resto del texto (palabras normales quedan igual).
// Cómo se pronuncia cada letra en español, tal como Siri la transcribe (por ejemplo,
// decir la letra "D" se transcribe como la palabra "de"). Solo se usan dentro de una
// secuencia de 2 o más — así "de" sola en una frase normal ("equipo de mantenimiento")
// no se toca, pero "de, e" dichas seguidas sí se reconocen como las letras D y E.
const NOMBRES_LETRAS_ES = {
  'a':'A', 'be':'B', 'ce':'C', 'de':'D', 'e':'E', 'efe':'F', 'ge':'G', 'hache':'H',
  'i':'I', 'jota':'J', 'ka':'K', 'ele':'L', 'eme':'M', 'ene':'N', 'eñe':'Ñ', 'o':'O',
  'pe':'P', 'cu':'Q', 'ere':'R', 'erre':'R', 'ese':'S', 'te':'T', 'u':'U', 've':'V',
  'uve':'V', 'equis':'X', 'zeta':'Z', 'ceta':'Z'
};

function limpiarDictadoAlfanumerico(texto){
  const palabras = texto.trim().split(/\s+/).filter(p => p.length > 0);
  const resultado = [];
  let i = 0;
  function comoLetraOCaracter(palabra){
    if(/^[0-9]+$/.test(palabra)) return palabra; // "90", "37", "9037": cualquier bloque de solo números
    if(palabra.length === 1 && /[a-zA-Z]/.test(palabra)) return palabra.toUpperCase();
    const clave = palabra.toLowerCase().replace(/[.,]/g, '');
    if(clave === 'guion' || clave === 'guión' || clave === 'raya') return '-';
    return NOMBRES_LETRAS_ES[clave] || null;
  }
  while(i < palabras.length){
    if(comoLetraOCaracter(palabras[i]) != null){
      let j = i, grupo = '';
      while(j < palabras.length && comoLetraOCaracter(palabras[j]) != null){
        grupo += comoLetraOCaracter(palabras[j]);
        j++;
      }
      // Se junta si son 2 o más seguidas, o si lo único que se dictó fue esa letra
      // sola (ahí no hay ambigüedad con una palabra normal de la frase).
      if(j - i >= 2 || palabras.length === 1){ resultado.push(grupo); i = j; }
      else { resultado.push(palabras[i]); i++; }
    }else{
      resultado.push(palabras[i]); i++;
    }
  }
  return resultado.join(' ');
}

function appendDictatedText(path, targetId, text){
  text = limpiarDictadoAlfanumerico(text);
  const current = (getPath(path) || '').toString();
  let updated = current.trim() ? (current.trim() + ' ' + text) : text;
  updated = updated.charAt(0).toUpperCase() + updated.slice(1);
  setPath(path, path === 'cliente.nombre' ? puntosSociedad(updated) : updated);
  const el = document.getElementById(targetId);
  if(el) el.value = getPath(path);
  saveState();
}

/* ============== NAVEGACIÓN ============== */
function goTo(screen){
  state.screen = screen;
  render();
  window.scrollTo(0,0);
}

/* ============== CONSECUTIVO DE INFORMES ============== */
// state.consecutivo = { ultimo: 9047, sufijo: '26' } -> el siguiente es "9048-26".
function parseInformeNo(txt){
  const m = /^\s*(\d+)\s*[-–—]\s*(\d+)\s*$/.exec(String(txt || ''));
  return m ? { numero: parseInt(m[1], 10), sufijo: m[2] } : null;
}
function ymVisita(){
  const f = (state.cliente && state.cliente.fecha) || todayISO();
  const m = /^(\d{4})-(\d{2})/.exec(f);
  return m ? m[1].slice(2) + m[2] : todayISO().slice(2, 4) + todayISO().slice(5, 7);
}
// Correctivo "C-261001" y Diagnóstico "D-261001": letra + AA + MM + consecutivo del mes (01, 02, ...).
function parseInformeCD(txt){
  const m = /^\s*([CD])-(\d{4})(\d{2,})\s*$/i.exec(String(txt || ''));
  return m ? { letra: m[1].toUpperCase(), ym: m[2], n: parseInt(m[3], 10) } : null;
}
// Números de informe ya usados según el Historial de la Base de Clientes (Drive). Se cargan al
// conectar y al revisar la sincronización, para no repetir un número que ya usó otro
// dispositivo o una visita anterior (p. ej. 9075-26 ya asignado en otro cliente).
let informesUsados = new Set();
try{ (JSON.parse(localStorage.getItem('rep_informes_usados') || '[]')).forEach(n => informesUsados.add(n)); }catch(e){}
const claveInforme = t => String(t || '').trim().toUpperCase().replace(/\s+/g, '');
function informeYaUsado(no, exceptoId){
  const k = claveInforme(no);
  if(!k) return false;
  if(informesUsados.has(k)) return true;
  return (state.equipos || []).some(e => e.id !== exceptoId && claveInforme(e.informeNo) === k);
}
async function actualizarInformesUsados(){
  if(!state.driveToken) return;
  try{
    const id = await obtenerOCrearBaseClientes();
    const filas = await leerRangoSheet(id, 'Historial!D2:D10000');
    const usados = new Set();
    filas.forEach(f => { const k = claveInforme(f[0]); if(k) usados.add(k); });
    const deHistorial = new Set(usados); // el "último" de cada técnico sale solo de informes reales
    await enviarAnuladosPendientes();
    try{ (await leerRangoSheet(id, 'Anulados!B2:B5000')).forEach(f => { const k = claveInforme(f[0]); if(k) usados.add(k); }); }catch(e){ /* aún no hay anulados */ }
    anuladosPendientes().forEach(a => usados.add(a.numero));
    informesUsados = usados;
    try{ localStorage.setItem('rep_informes_usados', JSON.stringify([...usados])); }catch(e){}
    // el mayor de cada línea (impares Ramiro / pares Evelyn) del año en curso pasa al consecutivo
    const c = Object.assign({}, state.consecutivo || {});
    c.max = Object.assign({}, c.max || {});
    const sufijo = c.sufijo || todayISO().slice(2, 4);
    deHistorial.forEach(k => { const p = parseInformeNo(k); if(p && p.sufijo === sufijo && p.numero > (c.max[p.numero % 2] || 0)) c.max[p.numero % 2] = p.numero; });
    if(c.ultimo){ const mx = c.max[c.ultimo % 2]; if(mx && mx > c.ultimo) c.ultimo = mx; }
    state.consecutivo = c;
    // si hay un equipo nuevo en edición con un número que ya está usado, se corrige solo
    const d = state.draft;
    if(d && !state.editingId && !d.numeroCambiado && informeYaUsado(d.informeNo, d.id)){
      d.informeNo = informeNoParaTipo(d.tipoMantenimiento);
      if(state.screen === 'formEquipo') render();
    }
    saveState();
  }catch(e){ /* sin conexión: se usa lo que ya se tenía */ }
}
// ===== Stickers anulados =====
// Un número anulado (sticker dañado, informe cambiado a diagnóstico, equipo eliminado…) queda
// anotado en la pestaña "Anulados" de la Base de Clientes. Cuenta como usado: el consecutivo
// nunca lo vuelve a dar y la Plataforma lo muestra como anulado (no como faltante).
const esNumeroSticker = t => !!(parseInformeNo(t) || parseInformeCD(t) || parseInformeT(t));
function anuladosPendientes(){ try{ return JSON.parse(localStorage.getItem('rep_anulados_pend') || '[]'); }catch(e){ return []; } }
function guardarAnuladosPendientes(a){ try{ localStorage.setItem('rep_anulados_pend', JSON.stringify(a)); }catch(e){} }
async function asegurarHojaAnulados(id){
  const res = await fetch('https://sheets.googleapis.com/v4/spreadsheets/' + id + '?fields=sheets.properties.title', { headers: driveHeaders() });
  if(!res.ok) throw new Error('HTTP ' + res.status);
  const titulos = ((await res.json()).sheets || []).map(x => x.properties.title);
  if(titulos.includes('Anulados')) return;
  await fetch('https://sheets.googleapis.com/v4/spreadsheets/' + id + ':batchUpdate', {
    method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, driveHeaders()),
    body: JSON.stringify({ requests: [{ addSheet: { properties: { title: 'Anulados' } } }] })
  });
  await fetch('https://sheets.googleapis.com/v4/spreadsheets/' + id + '/values/Anulados!A1:F1?valueInputOption=RAW', {
    method: 'PUT', headers: Object.assign({ 'Content-Type': 'application/json' }, driveHeaders()),
    body: JSON.stringify({ values: [['Fecha', 'Número', 'Motivo', 'Cliente', 'Equipo', 'Anulado por']] })
  });
}
async function enviarAnuladosPendientes(){
  const pend = anuladosPendientes();
  if(!pend.length || !state.driveToken) return;
  try{
    const id = await obtenerOCrearBaseClientes();
    await asegurarHojaAnulados(id);
    const r = await fetch('https://sheets.googleapis.com/v4/spreadsheets/' + id + '/values/Anulados!A:F:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS', {
      method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, driveHeaders()),
      body: JSON.stringify({ values: pend.map(a => [a.fecha, a.numero, a.motivo, a.cliente, a.equipo, a.quien]) })
    });
    if(r.ok) guardarAnuladosPendientes([]);
  }catch(e){ /* sin conexión: se envía en la próxima sincronización */ }
}
function anularSticker(numero, motivo, eq){
  const k = claveInforme(numero);
  if(!k || !esNumeroSticker(k)) return;
  informesUsados.add(k);
  try{ localStorage.setItem('rep_informes_usados', JSON.stringify([...informesUsados])); }catch(e){}
  const pend = anuladosPendientes().filter(a => a.numero !== k);
  pend.push({ fecha: todayISO(), numero: k, motivo: motivo || 'Anulado', cliente: (state.cliente && state.cliente.nombre) || '',
    equipo: eq ? [eq.tipo, eq.serie].filter(Boolean).join(' · ') : '', quien: (eq && eq.responsable) || '' });
  guardarAnuladosPendientes(pend);
  enviarAnuladosPendientes();
}

function anularStickerManual(){
  const num = prompt('Número del sticker que se anula (ej: 9081-26):', '');
  if(num === null) return;
  const k = claveInforme(num);
  if(!esNumeroSticker(k)){ showToast('Escribe el número con el formato 9081-26, C-261101 o D-261101.'); return; }
  if(state.equipos.some(e => claveInforme(e.informeNo) === k)){ showToast('Ese número lo tiene un equipo de este reporte: ábrelo y usa Cambiar número.'); return; }
  const motivo = prompt('Motivo de la anulación (ej: sticker dañado):', 'Sticker dañado');
  if(motivo === null) return;
  const quien = numeroReporteEsImpar(k) ? 'Ramiro' : 'Evelyn';
  anularSticker(k, motivo.trim() || 'Anulado', { tipo: '', serie: '', responsable: parseInformeCD(k) ? '' : quien });
  // si un equipo nuevo en edición tenía ese número, se le da el siguiente
  showToast('Sticker ' + k + ' anotado como anulado.' + (state.driveToken ? '' : ' Se envía a Drive al conectar.'));
  render();
}
function siguienteInformeCD(letra){
  const ym = ymVisita();
  const clave = letra + '-' + ym;
  // Octubre 2026: correctivo ya va en 02 (arranca en 03); diagnóstico arranca en 01.
  const SEMILLA = { 'C-2610': 2 };
  let n = Math.max((state.consecutivo && state.consecutivo.mensual && state.consecutivo.mensual[clave]) || 0, SEMILLA[clave] || 0);
  (state.equipos || []).forEach(e => { const p = parseInformeCD(e.informeNo); if(p && p.letra === letra && p.ym === ym && p.n > n) n = p.n; });
  informesUsados.forEach(k => { const p = parseInformeCD(k); if(p && p.letra === letra && p.ym === ym && p.n > n) n = p.n; });
  let sig = n + 1;
  while(informeYaUsado(letra + '-' + ym + String(sig).padStart(2, '0'))) sig++;
  return letra + '-' + ym + String(sig).padStart(2, '0');
}
// ===== Tensiómetro digital: toma de medidas (informes T) =====
// Formato propio (plantilla-tensiometro-medidas.xlsx): 6 lecturas contra el equipo patrón,
// evaluación automática según la tolerancia del fabricante y observaciones armadas solas.
// Consecutivo propio: T1002-26, T1003-26… Se guarda en MANTENIMIENTOS › TENSIOMETROS DIGITALES ›
// (MARCA u OTROS) › Cliente.
const TIPO_TENS = 'Tensiómetro Digital - Toma de medidas';
const esTipoTens = t => t === TIPO_TENS;
const TENS_TOL = 3;      // ± mmHg que especifica el fabricante
const TENS_MARGEN = 2;   // hasta 2 mmHg por encima de la tolerancia: consultar con el médico
const TENS_ULTIMO_CONOCIDO = 1001; // T1001-26 se hizo antes de la app
const TENS_RANGOS = [
  { nombre: 'Presión baja', texto: 'hipotensión' },
  { nombre: 'Presión normal', texto: 'presión normal' },
  { nombre: 'Presión alta', texto: 'hipertensión' }
];
const TENS_PATRON_TXT = 'Para la comparación se utiliza un equipo patrón marca Rigel medical modelo Uni-Sim.';
const TENS_OBS_MTTO = 'Se revisa tanto la tarjeta electrónica como sus partes asociadas y se encuentran en buen estado físico.';
function tensPatronGuardado(){
  try{ const g = JSON.parse(localStorage.getItem('rep_tens_patron') || 'null'); if(Array.isArray(g) && g.length === 3) return g; }catch(e){}
  return [['80','40','50'], ['120','80','80'], ['180','140','130']];
}
function tensMedidasDefault(){
  const pat = tensPatronGuardado();
  return [0,0,1,1,2,2].map(r => ({ rango: r, pSis: pat[r][0], pDia: pat[r][1], pPul: pat[r][2], sis: '', dia: '', pul: '' }));
}
const tensNum = v => { const t = String(v == null ? '' : v).trim().replace(',', '.'); return t === '' || isNaN(Number(t)) ? null : Number(t); };
function tensDif(m){
  const d = (a, b) => (tensNum(a) == null || tensNum(b) == null) ? null : Math.abs(tensNum(a) - tensNum(b));
  return { s: d(m.sis, m.pSis), d: d(m.dia, m.pDia), p: d(m.pul, m.pPul) };
}
// ok = dentro de ± 3 mmHg · medico = la supera en máximo 2 mmHg · no = la supera en más de 2 mmHg
function tensNivel(dif){
  if(dif == null) return null;
  if(dif <= TENS_TOL) return 'ok';
  if(dif <= TENS_TOL + TENS_MARGEN) return 'medico';
  return 'no';
}
const TENS_PESO = { ok: 0, medico: 1, no: 2 };
function tensEvaluar(meds){
  meds = meds || [];
  const rangos = TENS_RANGOS.map((r, i) => {
    const filas = meds.filter(m => m.rango === i);
    let maxS = null, maxD = null, faltan = false;
    filas.forEach(m => {
      const df = tensDif(m);
      if(df.s == null || df.d == null) faltan = true;
      if(df.s != null) maxS = Math.max(maxS == null ? 0 : maxS, df.s);
      if(df.d != null) maxD = Math.max(maxD == null ? 0 : maxD, df.d);
    });
    const max = (maxS == null && maxD == null) ? null : Math.max(maxS || 0, maxD || 0);
    return Object.assign({}, r, { maxS, maxD, max, nivel: tensNivel(max), faltan });
  });
  const conDatos = rangos.filter(r => r.nivel);
  let nivel = null;
  conDatos.forEach(r => { if(!nivel || TENS_PESO[r.nivel] > TENS_PESO[nivel]) nivel = r.nivel; });
  return { rangos, nivel, completo: rangos.every(r => !r.faltan) };
}
const TENS_VEREDICTO = {
  ok: '✅ Aceptable: dentro de ± 3 mmHg',
  medico: '⚠️ Supera la tolerancia en máximo 2 mmHg: consultar con el médico si permite su uso',
  no: '⛔ Supera la tolerancia en más de 2 mmHg: no se recomienda su uso'
};
function tensObservaciones(eq){
  const ev = tensEvaluar(eq.tensMedidas);
  const L = [];
  const mm = n => (Math.round(n * 10) / 10).toString().replace('.', ',') + ' mmHg';
  ev.rangos.forEach(r => {
    if(r.max == null) return;
    const cab = '* En ' + r.texto + ' presenta una diferencia comparada con nuestro equipo patrón';
    if(r.nivel === 'ok'){
      L.push(cab + ' de máximo ' + mm(r.maxS || 0) + ' en presión sistólica y ' + mm(r.maxD || 0) + ' en presión diastólica, dentro de la tolerancia. El manual especifica una tolerancia de ± ' + TENS_TOL + ' mmHg.');
    }else{
      L.push(cab + ' de hasta ' + mm(r.maxS || 0) + ' en presión sistólica y ' + mm(r.maxD || 0) + ' en presión diastólica, que supera la tolerancia de ± ' + TENS_TOL + ' mmHg especificada por el manual.');
    }
  });
  if(ev.nivel === 'ok') L.push('* Este equipo presenta un comportamiento aceptable ya que se encuentra en el rango especificado por fábrica.');
  else if(ev.nivel === 'medico') L.push('* Este equipo supera la tolerancia especificada por fábrica (± ' + TENS_TOL + ' mmHg) en máximo ' + TENS_MARGEN + ' mmHg. Se recomienda consultar con el médico si permite su uso.');
  else if(ev.nivel === 'no') L.push('* Este equipo presenta un comportamiento no aceptable: supera la tolerancia especificada por fábrica (± ' + TENS_TOL + ' mmHg) en más de ' + TENS_MARGEN + ' mmHg. No se recomienda su uso.');
  L.push('* ' + TENS_PATRON_TXT);
  String(eq.observaciones || '').split('\n').map(x => x.trim()).filter(Boolean)
    .forEach(x => L.push(/^[*•-]/.test(x) ? '* ' + x.replace(/^[*•-]\s*/, '') : '* ' + x));
  // Repuestos (el formato no tiene casilla propia): al final, con su rótulo
  const rep = textoRepuestos(eq);
  if(rep && !repuestosYaEnObservaciones(eq)) L.push('* ' + rep);
  return L.join('\n');
}
// Texto de las celdas de lectura, con los espacios del formato original para que quede
// alineado bajo "PRESIÓN (mmHg)" y "FREC. (Puls Min)".
// La celda va CENTRADA y su texto mide lo mismo que el encabezado "PRESIÓN (mmHg)          FREC. (Puls Min)":
// así la presión queda centrada bajo PRESIÓN y el pulso bajo FREC. (Arial 8).
const TENS_ENCABEZADO = 'PRESIÓN (mmHg)          FREC. (Puls Min)';
function anchoArial8(t){
  try{
    if(!anchoArial8.ctx){ anchoArial8.ctx = document.createElement('canvas').getContext('2d'); anchoArial8.ctx.font = '10.667px Arial, "Liberation Sans", Helvetica, sans-serif'; }
    return anchoArial8.ctx.measureText(t).width;
  }catch(e){ return String(t).length * 5.6; }
}
function tensCelda(sis, dia, pul){
  const pres = (sis || dia) ? String(sis || '') + '/' + String(dia || '') : '';
  const p = String(pul || '');
  if(!pres && !p) return '';
  const esp = anchoArial8(' ');
  const segP = anchoArial8('PRESIÓN (mmHg)'), segG = anchoArial8('          '), segF = anchoArial8('FREC. (Puls Min)');
  const total = segP + segG + segF;
  const cP = segP / 2, cF = segP + segG + segF / 2;
  let txt = '', x = 0;
  // espacios duros (\u00A0): Sheets no los recorta, así el centrado respeta también los del final
  const hasta = objetivo => { const n = Math.max(0, Math.round((objetivo - x) / esp)); txt += '\u00A0'.repeat(n); x += n * esp; };
  if(pres){ hasta(cP - anchoArial8(pres) / 2); txt += pres; x += anchoArial8(pres); }
  if(p){ hasta(Math.max(x + esp, cF - anchoArial8(p) / 2)); txt += p; x += anchoArial8(p); }
  hasta(total);
  return txt;
}
function parseInformeT(txt){
  const m = /^\s*T\s*(\d+)\s*[-–—]\s*(\d+)\s*$/i.exec(String(txt || ''));
  return m ? { n: parseInt(m[1], 10), sufijo: m[2] } : null;
}
function siguienteInformeT(){
  let n = Math.max(TENS_ULTIMO_CONOCIDO, (state.consecutivo && state.consecutivo.T) || 0);
  (state.equipos || []).forEach(e => { const p = parseInformeT(e.informeNo); if(p && p.n > n) n = p.n; });
  informesUsados.forEach(k => { const p = parseInformeT(k); if(p && p.n > n) n = p.n; });
  const yy = String(nombreAnioVisita()).slice(-2);
  let sig = n + 1;
  while(informeYaUsado('T' + sig + '-' + yy)) sig++;
  return 'T' + sig + '-' + yy;
}

// Número que corresponde según el tipo de mantenimiento elegido ('' si aún no hay o no aplica).
function informeNoParaTipo(tipo){
  if(tipo && state.draft && esTipoTens(state.draft.tipo)) return siguienteInformeT();
  if(tipo === 'Preventivo') return siguienteInformeNo();
  if(tipo === 'Correctivo') return siguienteInformeCD('C');
  if(tipo === 'Diagnóstico') return siguienteInformeCD('D');
  return '';
}
function siguienteInformeNo(){
  let c = state.consecutivo;
  if(!c || !c.ultimo){
    // sin consecutivo guardado: se toma el mayor número de los equipos de esta visita
    let mejor = null;
    (state.equipos || []).forEach(e => { const p = parseInformeNo(e.informeNo); if(p && (!mejor || p.numero > mejor.numero)) mejor = p; });
    if(!mejor) return '';
    c = { ultimo: mejor.numero, sufijo: mejor.sufijo };
  }
  // impares siguen con impares y pares con pares (de 2 en 2), saltando los ya usados
  let n = c.ultimo + 2;
  const mx = c.max && c.max[c.ultimo % 2];
  if(mx && mx + 2 > n) n = mx + 2;
  while(informeYaUsado(n + '-' + c.sufijo)) n += 2;
  return n + '-' + c.sufijo;
}
function registrarConsecutivo(informeNo){
  const pt = parseInformeT(informeNo);
  if(pt){
    state.consecutivo = Object.assign({}, state.consecutivo || {}, { T: Math.max((state.consecutivo && state.consecutivo.T) || 0, pt.n) });
    return;
  }
  const cd = parseInformeCD(informeNo);
  if(cd){
    const c = Object.assign({}, state.consecutivo || {});
    c.mensual = Object.assign({}, c.mensual || {});
    const clave = cd.letra + '-' + cd.ym;
    c.mensual[clave] = Math.max(c.mensual[clave] || 0, cd.n);
    state.consecutivo = c;
    return;
  }
  const p = parseInformeNo(informeNo);
  if(!p) return;
  const prev = state.consecutivo || {};
  const max = Object.assign({}, prev.max || {});
  max[p.numero % 2] = p.numero;
  state.consecutivo = { ultimo: p.numero, sufijo: p.sufijo, max, mensual: prev.mensual || {} };
}
// Une el consecutivo remoto (otro dispositivo): por cada paridad se toma el mayor, y la
// línea propia (par o impar, según el último número usado aquí) continúa desde su mayor.
function fusionarConsecutivoRemoto(remoto){
  if(!remoto) return;
  const local = state.consecutivo || {};
  // contadores mensuales de correctivos/diagnósticos: el mayor de cada mes
  const mensual = Object.assign({}, remoto.mensual || {});
  Object.keys(local.mensual || {}).forEach(k => { if(!(mensual[k] > local.mensual[k])) mensual[k] = local.mensual[k]; });
  if(!remoto.ultimo){ state.consecutivo = Object.assign({}, local, { mensual }); return; }
  if(!local.ultimo){ state.consecutivo = Object.assign({}, remoto, { mensual }); return; }
  const max = Object.assign({}, remoto.max || {}, local.max || {});
  [0, 1].forEach(par => {
    const r = remoto.max && remoto.max[par];
    if(r && (!max[par] || r > max[par])) max[par] = r;
  });
  const miParidad = local.ultimo % 2;
  state.consecutivo = { ultimo: Math.max(local.ultimo, max[miParidad] || 0), sufijo: local.sufijo, max, mensual };
}
function cambiarNumeroInforme(){
  const d = state.draft;
  if(!d) return;
  const tens = esTipoTens(d.tipo);
  const nuevo = prompt('Nuevo número de informe (ej: ' + (tens ? 'T1003-26' : '9100-26') + ').\nDesde este número seguirá el consecutivo.', d.informeNo || '');
  if(nuevo === null) return;
  const limpio = nuevo.trim();
  if(!limpio){ showToast('Escribe el número.'); return; }
  // Formatos válidos: 0000-26 (preventivo), C-261001 / D-261001 (correctivo / diagnóstico) y T1003-26 (tensiómetros)
  if(!parseInformeNo(limpio) && !parseInformeCD(limpio) && !parseInformeT(limpio) && !confirm('"' + limpio + '" no tiene el formato ' + (tens ? 'T1003-26' : '0000-26 ni C-261001') + ', así que no se podrá continuar el consecutivo desde él.\n\n¿Usarlo de todas formas?')) return;
  const anterior = d.informeNo;
  d.informeNo = limpio;
  d.numeroCambiado = true;
  if(anterior && anterior !== limpio && esNumeroSticker(anterior) && !(d._anular && d._anular.numero === anterior)){
    if(confirm('¿El sticker ' + anterior + ' queda ANULADO?\n\nAceptar = se anota como anulado y no se vuelve a usar.\nCancelar = el número ' + anterior + ' queda libre para otro equipo.')){
      d._anular = { numero: anterior, motivo: 'Cambio de número (ahora ' + limpio + ')' };
    }
  }
  saveState();
  render();
  if(anterior && anterior !== limpio && !d.obsConsecutivo){
    editarObservacionConsecutivo();
  }
}
function editarObservacionConsecutivo(){
  const d = state.draft;
  if(!d) return;
  const obs = prompt('Observación interna: ¿por qué se interrumpe el consecutivo?\n(Solo para uso interno, no va en el reporte.)', d.obsConsecutivo || '');
  if(obs === null) return;
  d.obsConsecutivo = obs.trim();
  saveState();
  render();
}

function startNewEquipo(){
  state.draft = defaultDraft();
  state.editingId = null;
  if(MODO_TENS){ pickEquipoTipo(TIPO_TENS); }
  goTo('formEquipo');
}

function editEquipo(id){
  const eq = state.equipos.find(e => e.id === id);
  if(!eq) return;
  state.draft = JSON.parse(JSON.stringify(eq));
  state.editingId = id;
  goTo('formEquipo');
}

function saveDraft(){
  const d = state.draft;
  if(!d.tipo){ showToast('Selecciona el tipo de equipo antes de guardar.'); return; }
  if(esTipoTens(d.tipo) && !esTecnicoConFirma(d.responsable)){ showToast('Escribe el responsable de la ejecución (Ramiro o Evelyn): su firma va en el informe.'); return; }
  if(!d.tipoMantenimiento){ showToast('Selecciona el tipo de mantenimiento antes de guardar.'); return; }
  if(!d.marca && !d.serie && !d.codigo){ showToast('Agrega al menos marca, serie o código interno.'); return; }
  if((d.tipoMantenimiento === 'Correctivo' || d.tipoMantenimiento === 'Diagnóstico') && !String(d.diagnostico || '').trim()){
    showToast('Escribe el diagnóstico: en ' + d.tipoMantenimiento.toLowerCase() + ' reemplaza la frase "Equipo programado para mantenimiento preventivo".'); return;
  }
  revisarPuntuacionAlGuardar(d);
  if((!state.editingId || d.numeroCambiado) && informeYaUsado(d.informeNo, d.id) &&
     !confirm('El informe No. ' + d.informeNo + ' ya está asignado a otro equipo.\n\nAceptar = guardarlo así de todas formas.\nCancelar = volver y cambiar el número.')) return;
  if(state.editingId){
    const idx = state.equipos.findIndex(e => e.id === state.editingId);
    if(idx>-1) state.equipos[idx] = d; else state.equipos.push(d);
  }else{
    state.equipos.push(d);
  }
  // El consecutivo sigue desde el número que quedó guardado (nuevo equipo o número cambiado).
  if(!state.editingId || d.numeroCambiado) registrarConsecutivo(d.informeNo);
  if(d._anular){
    if(claveInforme(d._anular.numero) !== claveInforme(d.informeNo)) anularSticker(d._anular.numero, d.obsConsecutivo || d._anular.motivo, d);
    delete d._anular;
  }
  d.numeroCambiado = false;
  state.draft = null;
  state.editingId = null;
  saveState();
  if(state.driveToken){ empujarEstadoADrive().catch(()=>{}); } // de inmediato, sin esperar el retraso normal
  goTo('equipos');
  showToast('Equipo guardado.');
}

function deleteEquipo(id){
  state.equipos = state.equipos.filter(e => e.id !== id);
  saveState();
  render();
}

function deleteDraftEquipo(){
  if(state.editingId){
    const eq = state.equipos.find(e => e.id === state.editingId);
    if(eq && esNumeroSticker(eq.informeNo) && confirm('El equipo tenía el informe No. ' + eq.informeNo + '.\n\n¿Ese sticker queda ANULADO?\nAceptar = se anota como anulado y no se vuelve a usar.\nCancelar = el número queda libre.')){
      anularSticker(eq.informeNo, 'Equipo eliminado del reporte', eq);
    }
    deleteEquipo(state.editingId);
  }
  state.draft = null;
  state.editingId = null;
  goTo('equipos');
}

/* ============== RENDER RAÍZ ============== */
const app = document.getElementById('app');

function render(){
  app.innerHTML = '';
  if(state.screen === 'cliente') app.appendChild(renderCliente());
  else if(state.screen === 'equipos') app.appendChild(renderEquipos());
  else if(state.screen === 'formEquipo') app.appendChild(renderFormEquipo());
  else if(state.screen === 'exportar') app.appendChild(renderExportar());
  else if(state.screen === 'clientes') app.appendChild(renderClientes());
  // Versión visible arriba en todas las pantallas, para confirmar que llegó la actualización
  const tb = app.querySelector('.topbar');
  if(tb){
    const v = document.createElement('div');
    v.className = 'app-version';
    v.textContent = (MODO_TENS ? '🩺 Verificación de tensiómetros digitales' : 'Reportes de mantenimiento') + ' · v' + APP_VERSION;
    v.style.cssText = 'font-size:11px;font-weight:600;opacity:.85;text-align:right;margin:-4px 0 4px;letter-spacing:.2px;';
    tb.insertBefore(v, tb.firstChild);
  }
  wireCommonHandlers();
  saveState();
}

/* Helpers de construcción de DOM a partir de HTML string */
function el(html){
  const t = document.createElement('template');
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
}

function stepPills(current){
  const steps = ['cliente','equipos','exportar'];
  const idx = steps.indexOf(current === 'formEquipo' ? 'equipos' : current);
  return steps.map((s,i)=>{
    const cls = i < idx ? 'done' : (i === idx ? 'active' : '');
    return '<div class="step-pill ' + cls + '"></div>';
  }).join('');
}

/* ============== PANTALLA 1: DATOS DEL CLIENTE ============== */
function renderCliente(){
  const c = state.cliente;
  const driveOn = !!state.driveToken && Date.now() < state.driveExpiry;
  const wrap = el(`
  <div>
    <div class="topbar">
      <div class="topbar-row">
        <div>
          <div class="topbar-title">Datos del cliente</div>
          <div class="topbar-sub">Se piden una sola vez por visita</div>
        </div>
      </div>
      <div class="step-pills">${stepPills('cliente')}</div>
    </div>
    <div class="content">
      <div class="drive-status">
        <div class="drive-dot ${driveOn?'on':''}"></div>
        <div style="flex:1;">${driveOn ? 'Conectado a Google Drive' : 'No conectado a Google Drive'}</div>
        ${driveOn ? '' : '<button class="btn btn-primary btn-sm" data-action="connectDrive">Conectar</button>'}
      </div>
      <div class="card">
        ${clienteSelectorHtml(c)}
        ${fieldMicHtml('cliente.solicitante', c.solicitante, 'Solicitante', false)}
        ${fieldMicHtml('cliente.personaCargo', c.personaCargo, 'Persona a cargo', false)}
        ${fieldMicHtml('cliente.contacto', c.contacto, 'Info. de contacto (teléfono / correo)', false)}
        <div class="field">
          <label>Fecha</label>
          <input type="date" data-path="cliente.fecha" value="${escapeHtml(c.fecha)}">
        </div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:14px;">
        <button type="button" class="btn btn-outline btn-sm" data-action="goTo" data-target="clientes">📇 Base de clientes</button>
        <button type="button" class="btn btn-outline btn-sm" data-action="abrirInformeGuardado">📂 Abrir informe guardado</button>
      </div>
      <div id="abrirInformeStatus" class="status-line"></div>
    </div>
    <div class="bottom-bar">
      <div class="bottom-bar-inner">
        <button class="btn btn-primary" data-action="continuarCliente">Continuar →</button>
      </div>
    </div>
  </div>`);
  return wrap;
}

// El nombre del cliente ahora se elige de una lista (los que ya están guardados en la
// base de clientes) en vez de escribirlo libre — evita duplicados por errores de tipeo.
// Solo se muestra un campo de texto cuando se elige explícitamente "+ Cliente nuevo".
function clienteSelectorHtml(c){
  if(!state.driveToken){
    return fieldMicHtml('cliente.nombre', c.nombre, 'Nombre del cliente', false) + '<div id="clienteSuggestions"></div>';
  }
  if(!clientesCache){
    cargarBaseClientes().then(render).catch(()=>{});
  }
  return fieldMicHtml('cliente.nombre', c.nombre, 'Cliente (escribe para buscar o crear uno nuevo)', false)
    + '<div id="clienteSuggestions"></div>';
}

function renderClienteSuggestions(query){
  const box = document.getElementById('clienteSuggestions');
  if(!box) return;
  if(!clientesCache && state.driveToken && !renderClienteSuggestions.cargando){
    renderClienteSuggestions.cargando = true;
    cargarBaseClientes().then(() => { renderClienteSuggestions.cargando = false; const el = document.getElementById('fld_cliente_nombre'); if(el && document.activeElement === el) renderClienteSuggestions(el.value); }).catch(() => { renderClienteSuggestions.cargando = false; });
  }
  const lista = clientesCache ? clientesCache.clientes : clientesGuardados().map(nombre => ({ nombre }));
  const q = normNombre(query || '');
  // Coincide desde la primera letra con el inicio de cualquier palabra del nombre (o en cualquier
  // parte si ya se escribieron 3 letras): "car" → "CARVAJAL EMPAQUES S.A.", "emp" → también.
  const vistos = new Set();
  const matches = lista.filter(x => {
    const n = normNombre(x.nombre);
    if(!q || vistos.has(n)) return false;
    const ok = n.startsWith(q) || n.split(' ').some(w => w.startsWith(q)) || (q.length >= 3 && n.includes(q));
    if(ok) vistos.add(n);
    return ok;
  }).sort((a, b) => (normNombre(a.nombre).startsWith(q) ? 0 : 1) - (normNombre(b.nombre).startsWith(q) ? 0 : 1));
  if(!q || !matches.length){ box.innerHTML = ''; box.className = ''; return; }
  box.className = 'equipo-suggestions';
  box.innerHTML = matches.slice(0, 20)
    .map(x => `<div class="equipo-suggestion" data-action="pickClienteExistente" data-value="${escapeHtml(x.nombre)}">${escapeHtml(x.nombre)}</div>`)
    .join('');
}

// Se llama cada vez que el nombre del cliente cambia de verdad (no solo se corrige un
// typo del mismo). Si ya hay equipos agregados para el cliente anterior, los borra de
// esta visita (nunca borra nada ya guardado en Drive). Devuelve false si el usuario
// cancela, para que quien llama pueda deshacer el cambio de nombre.
function confirmarCambioClienteSiHaceFalta(nombreAnterior, nombreNuevo){
  nombreAnterior = (nombreAnterior || '').trim();
  nombreNuevo = (nombreNuevo || '').trim();
  if(!state.equipos.length) return true;
  if(normNombre(nombreAnterior) === normNombre(nombreNuevo)) return true;
  if(!nombreAnterior) return true; // no había cliente antes, nada que borrar
  // Corregir el nombre del MISMO cliente no borra nada: se conservan los equipos y los
  // informes ya generados se pueden actualizar desde la lista de equipos.
  if(confirm('¿Está CORRIGIENDO el nombre de este mismo cliente?\n\n"' + nombreAnterior + '" → "' + nombreNuevo + '"\n\n' +
    'Aceptar = es una corrección: se conservan los ' + state.equipos.length + ' equipo(s) y luego puede actualizar los reportes.\n' +
    'Cancelar = es OTRO cliente.')) return 'correccion';
  if(!confirm('Ya tienes ' + state.equipos.length + ' equipo(s) agregado(s) para "' + nombreAnterior + '". Al cambiar de cliente se van a quitar de esta visita (no se borra nada de lo ya guardado en Drive). ¿Continuar?')){
    return false;
  }
  state.equipos = [];
  state.draft = null;
  state.editingId = null;
  return true;
}

// Responsables de ejecución: con 2 letras se sugiere el nombre completo. Se aceptan varios
// separados por coma o "y" (se completa el último).
const RESPONSABLES_BASE = ['Ramiro A. Díaz', 'Evelyn Ramos'];
function responsablesConocidos(){
  let extra = [];
  try{ extra = JSON.parse(localStorage.getItem('rep_responsables') || '[]'); }catch(e){}
  const out = [], vistos = new Set();
  [...RESPONSABLES_BASE, ...extra].forEach(n => { const k = normNombre(n); if(n && !vistos.has(k)){ vistos.add(k); out.push(n); } });
  return out;
}
function recordarResponsables(txt){
  const partes = String(txt || '').split(/\s*(?:,|\sy\s|\s-\s)\s*/i).map(x => x.trim()).filter(x => x.length >= 5);
  if(!partes.length) return;
  let extra = [];
  try{ extra = JSON.parse(localStorage.getItem('rep_responsables') || '[]'); }catch(e){}
  partes.forEach(p => { if(!responsablesConocidos().some(n => normNombre(n) === normNombre(p))) extra.push(p); });
  try{ localStorage.setItem('rep_responsables', JSON.stringify(extra.slice(-20))); }catch(e){}
}
function partesResponsable(txt){
  const m = /^(.*(?:,|\sy\s)\s*)?([^,]*)$/i.exec(String(txt || ''));
  return { antes: (m && m[1]) || '', ultimo: ((m && m[2]) || '').trim() };
}
function renderResponsableSuggestions(txt){
  const box = document.getElementById('responsableSuggestions');
  if(!box) return;
  const { ultimo } = partesResponsable(txt);
  const q = normNombre(ultimo);
  const matches = q.length < 2 ? [] : responsablesConocidos().filter(n => {
    const k = normNombre(n);
    return k !== q && (k.startsWith(q) || k.split(' ').some(w => w.startsWith(q)));
  });
  if(!matches.length){ box.innerHTML = ''; box.className = ''; return; }
  box.className = 'equipo-suggestions';
  box.innerHTML = matches.map(n => `<div class="equipo-suggestion" data-action="pickResponsable" data-value="${escapeHtml(n)}">${escapeHtml(n)}</div>`).join('');
}
function pickResponsable(nombre){
  if(!state.draft) return;
  const { antes } = partesResponsable(state.draft.responsable);
  state.draft.responsable = antes + nombre;
  const el = document.getElementById('fld_draft_responsable');
  if(el) el.value = state.draft.responsable;
  renderResponsableSuggestions('');
  saveState();
}
function pickClienteExistente(nombre){
  const decision = confirmarCambioClienteSiHaceFalta(state.cliente.nombre, nombre);
  if(!decision) return;
  if(decision === 'correccion'){
    setPath('cliente.nombre', puntosSociedad(nombre));
    renderClienteSuggestions('');
    manejarNombreClienteIngresado(nombre);
    saveState();
    render();
    showToast('Nombre corregido. Los equipos se conservan.');
    return;
  }
  recordarClienteDeInformes();
  state.cliente.nombre = puntosSociedad(nombre);
  state.cliente.solicitante = '';
  state.cliente.personaCargo = '';
  state.cliente.contacto = '';
  manejarNombreClienteIngresado(nombre);
  saveState();
  render();
}

function informeNoHtml(d){
  const t = d.tipoMantenimiento;
  const auto = (t === 'Correctivo' || t === 'Diagnóstico') || (t === 'Preventivo' && (!!d.informeNo)) || !!parseInformeT(d.informeNo);
  let input, etiqueta = '';
  if(!t){
    input = `<input type="text" id="fld_draft_informeNo" value="" readonly placeholder="Se asigna al elegir el tipo de mantenimiento" style="background:#EEF3F7;">`;
  }else if(auto){
    etiqueta = '(consecutivo automático)';
    input = `<input type="text" id="fld_draft_informeNo" data-path="draft.informeNo" value="${escapeHtml(d.informeNo)}" readonly style="font-weight:700;background:#EEF3F7;">`;
  }else{
    input = `<input type="text" id="fld_draft_informeNo" data-path="draft.informeNo" value="${escapeHtml(d.informeNo)}" placeholder="Informe No. (ej: 9048-26)">`;
  }
  return `
    <div class="field">
      <label>Informe No. ${etiqueta}</label>
      <div class="field-input-row">${input}</div>
      <div style="display:flex;gap:8px;margin-top:8px;">
        <button type="button" class="btn btn-outline btn-sm" style="flex:1;" data-action="cambiarNumeroInforme">✏️ Cambiar número</button>
        <button type="button" class="btn btn-outline btn-sm" style="flex:1;" data-action="editarObservacionConsecutivo">📝 Observación</button>
      </div>
      ${d.obsConsecutivo ? `<div class="status-line" style="text-align:left;">📝 Interno: ${escapeHtml(d.obsConsecutivo)}</div>` : ''}
    </div>`;
}

function fieldMicHtml(path, value, label, isTextarea, targetIdOverride){
  const targetId = targetIdOverride || ('fld_' + path.replace(/\./g,'_'));
  const inputHtml = isTextarea
    ? `<textarea id="${targetId}" data-path="${path}" placeholder="${escapeHtml(label)}">${escapeHtml(value)}</textarea>`
    : `<input type="text" id="${targetId}" data-path="${path}" value="${escapeHtml(value)}" placeholder="${escapeHtml(label)}"${CAMPOS_MAYUS.has(path) ? ' autocapitalize="characters" style="text-transform:uppercase"' : ''}>`;
  return `
    <div class="field">
      <label>${escapeHtml(label)}</label>
      <div class="field-input-row">
        ${inputHtml}
        <button type="button" class="mic-btn" data-mic-path="${path}" data-mic-target="${targetId}" title="Dictar">🎤</button>
      </div>
    </div>`;
}

/* ============== REVISIÓN DE PUNTUACIÓN ==============
   Al terminar de escribir (o dictar) en Diagnóstico, Procedimientos adicionales y
   Observaciones adicionales se revisa la puntuación y, si falta algo, se muestra la
   corrección debajo del campo para aplicarla con un toque. Nunca cambia palabras:
   solo signos, espacios y mayúsculas.
   - Quita espacios dobles y espacios antes de , . ; : ? ! )
   - Pone espacio después de , ; : ? ! y del punto entre palabras
   - Mayúscula al inicio de cada línea y después de . ? !
   - Punto final en cada línea (cada línea es un procedimiento u observación)
   - Coma entre acciones seguidas: "se limpia se verifica se cambia" →
     "se limpia, se verifica, se cambia" (no si va después de que, no, y, porque…)
==================================================== */
const CAMPOS_PUNTUACION = new Set(['draft.diagnostico', 'draft.procedimientosAdicionales', 'draft.observaciones']);
const NO_COMA_ANTES_DE_SE = new Set(('que no ya donde cuando porque lo la le les los las y e o u ni también tambien como si cual cuál quien ' +
  'nunca aún aun solo sólo mientras pues pero se me te nos el del al a de en con para por sin sobre entre hasta desde según segun cuyo cuya').split(' '));
const SUBORDINANTES = new Set(['que', 'donde', 'cuando', 'porque', 'si', 'como', 'mientras', 'aunque', 'cual', 'cuál', 'quien']);
const LETRA = 'A-Za-zÁÉÍÓÚÜÑáéíóúüñ';

function mayusInicial(s){
  return s.replace(new RegExp('^([^' + LETRA + '0-9]*)([a-záéíóúüñ])'), (m, a, b) => a + b.toUpperCase());
}

function comasEntreAcciones(oracion){
  const palabras = oracion.split(' ');
  let vistoSe = /^se$/i.test(palabras[0] || '');
  for(let i = 1; i < palabras.length - 1; i++){
    if(!/^se$/i.test(palabras[i])) continue;
    const ant = palabras[i - 1];
    const antLimpia = ant.toLowerCase().replace(/[^a-záéíóúüñ]/g, '');
    const cercanas = palabras.slice(Math.max(0, i - 3), i).map(p => p.toLowerCase().replace(/[^a-záéíóúüñ]/g, ''));
    if(vistoSe && !/[,;:.]$/.test(ant) && !NO_COMA_ANTES_DE_SE.has(antLimpia) && !cercanas.some(p => SUBORDINANTES.has(p))){
      palabras[i - 1] = ant + ',';
    }
    vistoSe = true;
  }
  return palabras.join(' ');
}

function revisarPuntuacionLinea(linea){
  let t = linea.replace(/[ \t\u00A0]+/g, ' ').trim();
  if(!t) return '';
  const pre = (t.match(/^([-*•]\s*|\d+[.)]\s+)/) || [''])[0];
  t = t.slice(pre.length).trim();
  if(!t) return pre.trim();
  // direcciones web y correos no se tocan
  const protegidos = [];
  t = t.replace(/\S*(?:www\.|https?:\/\/|@)\S*?(?=[,;:!?)]?(?:\s|$))/gi, m => { protegidos.push(m); return '\u0001' + (protegidos.length - 1) + '\u0001'; });
  t = t.replace(/\s+([,.;:!?)])/g, '$1')                 // sin espacio antes del signo
       .replace(/\(\s+/g, '(')
       .replace(/,{2,}/g, ',').replace(/;{2,}/g, ';')
       .replace(/([^.])\.\.(?!\.)/g, '$1.')               // ".." → "." (respeta "...")
       .replace(/[,;]+\./g, '.').replace(/\.,/g, '.')
       .replace(new RegExp('([,;:!?])(?=[' + LETRA + '¿¡(])', 'g'), '$1 ')
       .replace(new RegExp('([a-záéíóúüñ]{3,})\\.(?=[' + LETRA + ']{2})(?!(?:com|co|net|org|gov|edu)\\b)', 'g'), '$1. ');
  // oraciones: comas entre acciones y mayúscula inicial
  // (no se corta en siglas como S.A.S. ni en "S." sueltas)
  t = t.split(new RegExp('(?<=[' + LETRA + '0-9)]{2}[.]|[!?])\\s+')).map(o => mayusInicial(comasEntreAcciones(o))).join(' ');
  t = t.replace(/\u0001(\d+)\u0001/g, (m, k) => protegidos[+k]);
  t = t.replace(/[,;]\s*$/, '');
  if(new RegExp('[' + LETRA + '0-9)%"»”]$').test(t)) t += '.';
  return pre + t;
}

function revisarPuntuacion(texto){
  return String(texto || '').split('\n').map(revisarPuntuacionLinea)
    .join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// Diferencias carácter por carácter para resaltar lo que se agregó (verde) o quitó (rojo).
function diffPuntuacionHtml(a, b){
  const n = a.length, m = b.length;
  if(n * m > 4e6) return escapeHtml(b);
  const L = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for(let i = n - 1; i >= 0; i--) for(let j = m - 1; j >= 0; j--)
    L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  let i = 0, j = 0, html = '';
  const add = (c, cls) => { html += cls ? `<span class="${cls}">${c === ' ' ? '&nbsp;' : escapeHtml(c)}</span>` : (c === '\n' ? '<br>' : escapeHtml(c)); };
  while(i < n && j < m){
    if(a[i] === b[j]){ add(a[i]); i++; j++; }
    else if(L[i + 1][j] >= L[i][j + 1]){ if(a[i] !== '\n') add(a[i], 'pq-del'); i++; }
    else { add(b[j], 'pq-add'); j++; }
  }
  while(i < n){ if(a[i] !== '\n') add(a[i], 'pq-del'); i++; }
  while(j < m){ add(b[j], 'pq-add'); j++; }
  return html;
}

function revisarCampoPuntuacion(elm){
  if(!elm || !document.body.contains(elm) || !CAMPOS_PUNTUACION.has(elm.dataset.path)) return;
  const campo = elm.closest('.field') || elm.parentNode;
  const anterior = campo.querySelector('.pq-box');
  const actual = elm.value;
  const corregido = revisarPuntuacion(actual);
  if(!actual.trim() || corregido === actual.trim() || elm.dataset.pqIgnorado === actual){
    if(anterior) anterior.remove();
    return;
  }
  const box = document.createElement('div');
  box.className = 'pq-box';
  box.innerHTML = `<div class="pq-tit">✍️ Revisión de puntuación</div>
    <div class="pq-txt">${diffPuntuacionHtml(actual.trim(), corregido)}</div>
    <div class="pq-btns"><button type="button" class="pq-ok">✓ Aplicar</button><button type="button" class="pq-no">Dejar como está</button></div>`;
  box.querySelector('.pq-ok').addEventListener('click', () => {
    elm.value = corregido; setPath(elm.dataset.path, corregido); saveState(); box.remove();
    showToast('Puntuación corregida.');
  });
  box.querySelector('.pq-no').addEventListener('click', () => { elm.dataset.pqIgnorado = actual; box.remove(); });
  if(anterior) anterior.replaceWith(box); else campo.appendChild(box);
}

// Al guardar el equipo: si quedó algo sin revisar, se pregunta una sola vez.
function revisarPuntuacionAlGuardar(d){
  const nombres = { diagnostico: 'Diagnóstico', procedimientosAdicionales: 'Procedimientos adicionales', observaciones: 'Observaciones' };
  const cambios = [];
  Object.keys(nombres).forEach(k => {
    const v = String(d[k] || '');
    const el = document.querySelector('[data-path="draft.' + k + '"]');
    if(!v.trim() || (el && el.dataset.pqIgnorado === v)) return;
    const c = revisarPuntuacion(v);
    if(c !== v.trim()) cambios.push([k, c]);
  });
  if(!cambios.length) return;
  const resumen = cambios.map(([k, c]) => nombres[k] + ':\n' + (c.length > 300 ? c.slice(0, 300) + '…' : c)).join('\n\n');
  if(confirm('Revisión de puntuación — así quedaría:\n\n' + resumen + '\n\nAceptar = corregir y guardar.\nCancelar = guardar como está.')){
    cambios.forEach(([k, c]) => { d[k] = c; });
  }
}

/* ============== ABRIR INFORME GUARDADO ==============
   Trae de nuevo a la visita un informe que ya se generó (por su número: T1004-26, 9075-26,
   C-261101…) para corregirlo y volverlo a generar con el mismo número. Al generarlo otra
   vez, el PDF y el Excel anteriores van a la papelera y la fila del Historial se actualiza.
   Dónde se buscan los datos:
   1) Carpeta "Datos_Informes_NO_BORRAR" (dentro de MANTENIMIENTOS): desde esta versión cada
      informe generado deja ahí una copia de sus datos (<número>.json).
   2) Los archivos "Ultimo_Mantenimiento_<cliente>.json" (último mantenimiento de cada cliente).
==================================================== */
const DATOS_INFORMES_CARPETA = 'Datos_Informes_NO_BORRAR';
let datosInformesCarpetaId = null;
async function carpetaDatosInformes(){
  if(!datosInformesCarpetaId) datosInformesCarpetaId = await encontrarOCrearSubcarpeta(CONFIG.MANTENIMIENTOS_FOLDER_ID, DATOS_INFORMES_CARPETA);
  return datosInformesCarpetaId;
}
const nombreDatosInforme = no => claveInforme(no).replace(/[^A-Z0-9-]/g, '_') + '.json';
async function buscarArchivoDrive(q){
  const r = await fetch('https://www.googleapis.com/drive/v3/files?q=' + encodeURIComponent(q) + '&orderBy=modifiedTime desc&pageSize=200&fields=files(id,name)', { headers: driveHeaders() });
  if(!r.ok) throw new Error('No se pudo buscar en Drive (HTTP ' + r.status + ')');
  return (await r.json()).files || [];
}
async function leerJsonDrive(id){
  const r = await fetch('https://www.googleapis.com/drive/v3/files/' + id + '?alt=media', { headers: driveHeaders() });
  if(!r.ok) return null;
  try{ return await r.json(); }catch(e){ return null; }
}
// Se llama al terminar de generar cada informe (no bloquea nada si falla).
async function guardarDatosInforme(eq){
  if(!eq || !claveInforme(eq.informeNo) || !state.driveToken) return;
  const carpeta = await carpetaDatosInformes();
  const nombre = nombreDatosInforme(eq.informeNo);
  const payload = JSON.stringify({ informeNo: eq.informeNo, cliente: eq.informeCliente || copiaClienteInforme(state.cliente), equipo: eq, guardadoEn: Date.now() });
  const existente = (await buscarArchivoDrive("name = '" + nombre + "' and '" + carpeta + "' in parents and trashed = false"))[0];
  if(existente){
    await fetch('https://www.googleapis.com/upload/drive/v3/files/' + existente.id + '?uploadType=media', {
      method: 'PATCH', headers: Object.assign({ 'Content-Type': 'application/json' }, driveHeaders()), body: payload
    });
  }else{
    const form = new FormData();
    form.append('metadata', new Blob([JSON.stringify({ name: nombre, parents: [carpeta], mimeType: 'application/json' })], { type: 'application/json' }));
    form.append('file', new Blob([payload], { type: 'application/json' }));
    await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart', { method: 'POST', headers: driveHeaders(), body: form });
  }
}
async function buscarDatosInforme(numero, avance){
  const k = claveInforme(numero);
  avance('Buscando en los datos de informes…');
  try{
    const carpeta = await carpetaDatosInformes();
    const f = (await buscarArchivoDrive("name = '" + nombreDatosInforme(numero) + "' and '" + carpeta + "' in parents and trashed = false"))[0];
    if(f){ const d = await leerJsonDrive(f.id); if(d && d.equipo) return { cliente: d.cliente, equipo: d.equipo }; }
  }catch(e){ /* se sigue con los últimos mantenimientos */ }
  const archivos = await buscarArchivoDrive("name contains 'Ultimo_Mantenimiento_' and '" + CONFIG.MANTENIMIENTOS_FOLDER_ID + "' in parents and trashed = false");
  for(let i = 0; i < archivos.length; i++){
    avance('Buscando en los mantenimientos guardados… (' + (i + 1) + ' de ' + archivos.length + ')');
    const d = await leerJsonDrive(archivos[i].id);
    const eq = d && (d.equipos || []).find(e => claveInforme(e.informeNo) === k);
    if(eq) return { cliente: eq.informeCliente || { nombre: d.cliente || '' }, equipo: eq };
  }
  return null;
}
/* ===== Lista de informes guardados (para no tener que recordar el número) =====
   Lee el Historial de la Base de Clientes y muestra los informes más recientes primero,
   con un buscador por número, cliente, equipo, marca, modelo o serie. En el modo de
   tensiómetros solo salen los T; en Reportes de mantenimiento, todos los demás. */
const normBusq = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
async function listaInformesGuardados(){
  const id = await obtenerOCrearBaseClientes();
  const filas = await leerRangoSheet(id, 'Historial!A2:M10000');
  const vistos = new Map();
  filas.forEach((f, i) => {
    const no = String(f[3] || '').trim();
    const k = claveInforme(no);
    if(!k || !!parseInformeT(no) !== MODO_TENS) return;
    vistos.set(k, { i, fecha: f[0] || '', cliente: f[1] || '', equipo: f[2] || '', informeNo: no,
      marca: f[6] || '', modelo: f[7] || '', serie: f[8] || '', tipo: f[11] || '' });
  });
  return [...vistos.values()].sort((a, b) => String(b.fecha).localeCompare(String(a.fecha)) || b.i - a.i);
}
function cerrarListaInformes(){ const m = document.getElementById('listaInformesModal'); if(m) m.remove(); }
async function mostrarListaInformes(){
  if(!state.driveToken){ showToast('Primero conecte Google Drive.'); return; }
  cerrarListaInformes();
  const m = document.createElement('div');
  m.id = 'listaInformesModal';
  m.className = 'li-back';
  m.innerHTML = `<div class="li-box">
    <div class="li-head"><b>📂 Abrir informe guardado</b><button type="button" class="li-x" aria-label="Cerrar">✕</button></div>
    <input type="search" class="li-q" placeholder="Buscar: cliente, equipo, serie o número…" autocomplete="off">
    <div class="li-list"><div class="li-empty">Cargando informes…</div></div>
    <button type="button" class="btn btn-outline btn-sm li-num">Escribir el número</button>
  </div>`;
  document.body.appendChild(m);
  m.addEventListener('click', e => { if(e.target === m) cerrarListaInformes(); });
  m.querySelector('.li-x').addEventListener('click', cerrarListaInformes);
  m.querySelector('.li-num').addEventListener('click', () => { cerrarListaInformes(); abrirInformeGuardado(); });
  const lista = m.querySelector('.li-list'), q = m.querySelector('.li-q');
  let todos = [];
  const pintar = () => {
    const pal = normBusq(q.value).split(/\s+/).filter(Boolean);
    const res = todos.filter(x => { const t = normBusq([x.informeNo, x.cliente, x.equipo, x.marca, x.modelo, x.serie, x.fecha].join(' ')); return pal.every(p => t.includes(p)); });
    const ver = res.slice(0, 80);
    lista.innerHTML = ver.map((x, n) => `<button type="button" class="li-item" data-n="${escapeHtml(x.informeNo)}">
        <div class="li-l1"><b>${escapeHtml(x.informeNo)}</b><span>${escapeHtml(String(x.fecha).replace(/^(\d{4})-(\d{2})-(\d{2}).*$/, '$3/$2/$1'))}</span></div>
        <div class="li-l2">${escapeHtml(x.cliente)}</div>
        <div class="li-l3">${escapeHtml([x.equipo, x.marca, x.modelo].filter(Boolean).join(' · '))}${x.serie ? ' · S/N ' + escapeHtml(x.serie) : ''}</div>
      </button>`).join('') || `<div class="li-empty">${todos.length ? 'Sin resultados.' : 'No hay informes guardados.'}</div>`;
    if(res.length > ver.length) lista.insertAdjacentHTML('beforeend', `<div class="li-empty">Hay ${res.length - ver.length} más: escriba para buscar.</div>`);
  };
  q.addEventListener('input', pintar);
  lista.addEventListener('click', e => {
    const b = e.target.closest('.li-item'); if(!b) return;
    cerrarListaInformes(); abrirInformeGuardado(b.dataset.n);
  });
  try{ todos = await listaInformesGuardados(); pintar(); }
  catch(e){ lista.innerHTML = `<div class="li-empty">No se pudo leer la lista: ${escapeHtml(e && e.message ? e.message : 'intente de nuevo')}</div>`; }
}

async function abrirInformeGuardado(numeroElegido){
  if(!state.driveToken){ showToast('Primero conecte Google Drive.'); return; }
  const numero = String(numeroElegido || prompt('Número del informe que quiere abrir para corregir (por ejemplo T1004-26, 9075-26 o C-261101):') || '').trim().toUpperCase();
  if(!numero) return;
  const k = claveInforme(numero);
  const esT = !!parseInformeT(numero);
  if(esT && !MODO_TENS){ alert('El ' + numero + ' es un informe de tensiómetro.\n\nÁbralo desde la Plataforma con el botón 🩺 Verificación de tensiómetros digitales y use allí "Abrir informe guardado".'); return; }
  if(!esT && MODO_TENS){ alert('El ' + numero + ' no es un informe de tensiómetro (T).\n\nÁbralo desde la Plataforma con el botón 📝 Reportes de mantenimiento y use allí "Abrir informe guardado".'); return; }
  const yaEsta = state.equipos.find(e => claveInforme(e.informeNo) === k);
  if(yaEsta){ editEquipo(yaEsta.id); showToast('El ' + numero + ' ya está en la visita: corríjalo y vuelva a generarlo.'); return; }
  const st = document.getElementById('abrirInformeStatus');
  const avance = t => { if(st){ st.textContent = t; st.className = 'status-line'; } };
  try{
    const hallado = await buscarDatosInforme(numero, avance);
    if(!hallado){
      avance('');
      alert('No encontré los datos del informe ' + numero + ' en Drive.\n\nPasa cuando el cliente ya tuvo otra visita después de ese informe y el informe se hizo antes de esta versión de la app. En ese caso hay que volver a hacerlo con el mismo número (la app avisa que ya existe: confirme).');
      return;
    }
    const cli = Object.assign(defaultCliente(), hallado.cliente || {});
    const visitaOtra = state.equipos.length && normNombre(state.cliente.nombre) !== normNombre(cli.nombre);
    if(visitaOtra && !confirm('Ahora hay una visita abierta de "' + state.cliente.nombre + '" con ' + state.equipos.length + ' equipo(s).\n\n' +
        'Esa visita queda guardada en Drive (al escribir ese cliente otra vez la app ofrece continuarla).\n\n' +
        'Aceptar = abrir el informe ' + numero + ' de "' + cli.nombre + '".\nCancelar = no hacer nada.')) { avance(''); return; }
    if(visitaOtra || !state.equipos.length){ state.equipos = []; state.cliente = cli; }
    const eq = JSON.parse(JSON.stringify(hallado.equipo));
    if(!eq.informeCliente) eq.informeCliente = copiaClienteInforme(cli);
    state.equipos = state.equipos.filter(e => e.id !== eq.id).concat([eq]);
    saveState();
    avance('');
    editEquipo(eq.id);
    showToast('Informe ' + numero + ' abierto: corrija, guarde y vuelva a generarlo con el mismo número.');
  }catch(e){
    avance('');
    alert('No se pudo abrir el informe: ' + (e && e.message ? e.message : 'intente de nuevo'));
  }
}

function continuarCliente(){
  if(!state.cliente.nombre){
    showToast('Escribe al menos el nombre del cliente.');
    return;
  }
  goTo('equipos');
}

/* ============== PANTALLA 2: LISTA DE EQUIPOS ============== */
function renderEquipos(){
  const c = state.cliente;
  const equiposHtml = state.equipos.length
    ? state.equipos.map(eq => `
      <div class="equipo-card" data-action="editEquipo" data-id="${eq.id}">
        <div class="equipo-icon">${escapeHtml((eq.tipo||'?').slice(0,1).toUpperCase())}</div>
        <div class="equipo-info">
          <div class="equipo-nombre">${escapeHtml(eq.tipo || 'Equipo sin tipo')}</div>
          <div class="equipo-meta">${escapeHtml(eq.marca||'—')} ${escapeHtml(eq.modelo||'')} · ${escapeHtml(eq.ubicacion||'sin ubicación')}</div>
          <div class="equipo-meta equipo-ids">N.º <b>${escapeHtml(eq.informeNo||'—')}</b> · S/N ${escapeHtml(eq.serie||'—')} · Cód. ${escapeHtml(eq.codigo||'—')}</div>
        </div>
        <div class="equipo-chevron">›</div>
      </div>`).join('')
    : `<div class="empty-state">
         <div class="empty-state-icon">🩺</div>
         Aún no has agregado equipos.<br>Toca "Agregar equipo" para comenzar.
       </div>`;

  const wrap = el(`
  <div>
    <div class="topbar">
      <div class="topbar-row">
        <button class="topbar-back" data-action="goTo" data-target="cliente">‹</button>
        <div>
          <div class="topbar-title">${escapeHtml(c.nombre || 'Equipos intervenidos')}</div>
          <div class="topbar-sub">${state.equipos.length} equipo${state.equipos.length===1?'':'s'} agregado${state.equipos.length===1?'':'s'}</div>
        </div>
      </div>
      <div class="step-pills">${stepPills('equipos')}</div>
    </div>
    <div class="content">
      ${equiposHtml}
      <button type="button" class="btn btn-outline btn-sm" style="width:100%;margin-top:8px;" data-action="anularStickerManual">🚫 Anular un sticker (dañado, mal pegado…)</button>
    </div>
    <div class="bottom-bar">
      <div class="bottom-bar-inner" style="flex-direction:column;">
        <button class="btn btn-teal" data-action="startNewEquipo">+ Agregar equipo</button>
        ${state.equipos.length ? '<button class="btn btn-outline" data-action="goTo" data-target="exportar" style="margin-top:10px;">Generar informes →</button>' : ''}
      </div>
    </div>
  </div>`);
  return wrap;
}

/* ============== PANTALLA 3: FORMULARIO DE EQUIPO ============== */
function renderFormEquipo(){
  const d = state.draft;

  const wrap = el(`
  <div>
    <div class="topbar">
      <div class="topbar-row">
        <button class="topbar-back" data-action="cancelForm">‹</button>
        <div>
          <div class="topbar-title">${state.editingId ? 'Editar equipo' : 'Nuevo equipo'}</div>
          <div class="topbar-sub">${escapeHtml(state.cliente.nombre)}</div>
        </div>
      </div>
    </div>
    <div class="content">

      <div class="card">
        <div class="card-title">🔧 Tipo de equipo</div>
        <div class="field equipo-search">
          <label>Buscar en el catálogo</label>
          <input type="text" id="equipoSearchInput" placeholder="Ej: CPAP, báscula, desfibrilador..." value="${escapeHtml(d.tipo)}" autocomplete="off">
          <div id="equipoSuggestions"></div>
        </div>
      </div>

      <div class="card">
        <div class="card-title">🏷️ Identificación del equipo</div>
        ${informeNoHtml(d)}
        ${fieldMicHtml('draft.marca', d.marca, 'Marca', false)}
        ${fieldMicHtml('draft.modelo', d.modelo, 'Modelo', false)}
        ${fieldMicHtml('draft.serie', d.serie, 'Número de serie', false)}
        ${fieldMicHtml('draft.codigo', d.codigo, 'Código interno', false)}
        ${fieldMicHtml('draft.ubicacion', d.ubicacion, 'Ubicación', false)}
      </div>

      <div class="card">
        <div class="card-title">🛠️ Tipo de mantenimiento</div>
        <div class="choice-row">
          ${['Correctivo','Preventivo','Predictivo','Diagnóstico'].map(o=>
            `<button type="button" class="choice-btn ${d.tipoMantenimiento===o?'selected':''}" data-action="setChoice" data-path="draft.tipoMantenimiento" data-value="${o}">${o}</button>`
          ).join('')}
        </div>
        <div style="height:12px;"></div>
        <label style="display:block;font-size:13px;font-weight:600;color:var(--text-muted);margin-bottom:6px;">Clase de falla</label>
        <div class="choice-row">
          ${['Mecánica','Eléctrica','Electrónica','Otro','N/A'].map(o=>
            `<button type="button" class="choice-btn ${d.claseFalla===o?'selected':''}" data-action="setChoice" data-path="draft.claseFalla" data-value="${o}">${o}</button>`
          ).join('')}
        </div>
      </div>

      ${esTipoTens(d.tipo) ? tensCardHtml(d) : ''}

      <div class="card">
        <div class="card-title">🩻 Diagnóstico</div>
        ${(d.tipoMantenimiento === 'Correctivo' || d.tipoMantenimiento === 'Diagnóstico') ? '<div class="status-line" style="text-align:left;margin:0 0 8px;">En correctivo y diagnóstico, lo que escribas aquí <b>reemplaza</b> la frase "Equipo programado para mantenimiento preventivo" del informe.</div>' : ''}
        ${fieldMicHtml('draft.diagnostico', d.diagnostico, 'Diagnóstico del equipo', true)}
      </div>

      <div class="card" ${esTipoTens(d.tipo) ? 'style="display:none"' : ''}>
        <div class="card-title">✅ Procedimientos adicionales</div>
        <div class="status-line">${(d.tipoMantenimiento === 'Correctivo' || d.tipoMantenimiento === 'Diagnóstico') ? 'En correctivo y diagnóstico NO se imprimen los procedimientos estándar: en el informe solo aparece lo que escribas aquí (uno por línea).' : 'La plantilla oficial ya incluye los procedimientos estándar de este equipo. Escribe aquí solo si hiciste algo adicional a lo ya incluido (uno por línea).'}</div>
        ${fieldMicHtml('draft.procedimientosAdicionales', d.procedimientosAdicionales, 'Procedimientos adicionales (opcional)', true)}
      </div>

      <div class="card">
        <div class="card-title">🧼 Estado del equipo</div>
        <label style="display:block;font-size:13px;font-weight:600;color:var(--text-muted);margin-bottom:6px;">Limpieza e inspección interior</label>
        <div class="choice-row">
          <button type="button" class="choice-btn ${d.limpiezaInterior?'selected':''}" data-action="setChoice" data-path="draft.limpiezaInterior" data-value="true" data-bool="1">Sí</button>
          <button type="button" class="choice-btn ${!d.limpiezaInterior?'selected':''}" data-action="setChoice" data-path="draft.limpiezaInterior" data-value="false" data-bool="1">No</button>
        </div>
        <div style="height:12px;"></div>
        <label style="display:block;font-size:13px;font-weight:600;color:var(--text-muted);margin-bottom:6px;">Limpieza e inspección exterior</label>
        <div class="choice-row">
          <button type="button" class="choice-btn ${d.limpiezaExterior?'selected':''}" data-action="setChoice" data-path="draft.limpiezaExterior" data-value="true" data-bool="1">Sí</button>
          <button type="button" class="choice-btn ${!d.limpiezaExterior?'selected':''}" data-action="setChoice" data-path="draft.limpiezaExterior" data-value="false" data-bool="1">No</button>
        </div>
        <div style="height:12px;"></div>
        <label style="display:block;font-size:13px;font-weight:600;color:var(--text-muted);margin-bottom:6px;">¿Equipo fuera de servicio?</label>
        <div class="choice-row">
          <button type="button" class="choice-btn ${d.fueraDeServicio?'selected danger':''}" data-action="setChoice" data-path="draft.fueraDeServicio" data-value="true" data-bool="1">Sí</button>
          <button type="button" class="choice-btn ${!d.fueraDeServicio?'selected':''}" data-action="setChoice" data-path="draft.fueraDeServicio" data-value="false" data-bool="1">No</button>
        </div>
      </div>

      <div class="card">
        <div class="card-title">📝 ${esTipoTens(d.tipo) ? 'Observación del mantenimiento preventivo' : 'Observaciones adicionales'}</div>
        ${esTipoTens(d.tipo) ? '<div class="status-line" style="text-align:left;margin:0 0 8px;">Va al final de las observaciones, después de los comentarios de las mediciones (que la app arma sola).</div>' : ''}
        ${fieldMicHtml('draft.observaciones', d.observaciones, esTipoTens(d.tipo) ? 'Observación del mantenimiento' : 'Observaciones adicionales (opcional)', true)}
      </div>

      <div class="card">
        <div class="card-title">⚙️ Repuestos utilizados (opcional)</div>
        ${fieldMicHtml('draft.repuestos', d.repuestos, 'Repuestos, costo y justificación', true)}
      </div>

      <div class="card">
        <div class="card-title">✍️ Responsables</div>
        ${fieldMicHtml('draft.responsable', d.responsable, 'Responsable(s) de ejecución', false)}
        <div id="responsableSuggestions"></div>
        ${fieldMicHtml('draft.recibeSatisfaccion', d.recibeSatisfaccion, 'Recibe a satisfacción', false)}
      </div>

      ${state.editingId ? '<button type="button" class="btn btn-danger-ghost" data-action="deleteDraftEquipo">Eliminar este equipo</button>' : ''}
    </div>
    <div class="bottom-bar">
      <div class="bottom-bar-inner">
        <button class="btn btn-primary" data-action="saveDraft">Guardar equipo</button>
      </div>
    </div>
  </div>`);
  return wrap;
}

function renderEquipoSuggestions(query){
  const box = document.getElementById('equipoSuggestions');
  if(!box) return;
  // Sin tildes ni mayúsculas ("maquina" encuentra "Máquina"). Primero los que EMPIEZAN con lo
  // escrito; luego los que tienen una palabra que empieza así. Nunca coincidencias a mitad de palabra.
  const sinTilde = t => String(t||'').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  const q = sinTilde(query).replace(/\s+/g, ' ');
  const empieza = [], palabra = [];
  EQUIPOS_LISTA.forEach(name => {
    const n = sinTilde(name);
    if(n.startsWith(q)) empieza.push(name);
    // con 3 letras o más también busca dentro del nombre, al inicio de otra palabra ("anest" → Máquina de anestesia)
    else if(q.length >= 3 && (' ' + n.replace(/[^a-z0-9ñ]+/g, ' ')).includes(' ' + q)) palabra.push(name);
  });
  const orden = (a, b) => a.localeCompare(b, 'es');
  const matches = empieza.sort(orden).concat(palabra.sort(orden));
  if(!q || matches.length === 0){
    box.innerHTML = '';
    box.className = '';
    return;
  }
  box.className = 'equipo-suggestions';
  box.innerHTML = matches.slice(0,12).map(name =>
    `<div class="equipo-suggestion" data-action="pickEquipoTipo" data-value="${escapeHtml(name)}">${escapeHtml(name)}</div>`
  ).join('');
}

function pickEquipoTipo(name){
  const d = state.draft;
  const antes = d.tipo;
  d.tipo = name;
  if(esTipoTens(name)){
    if(!d.tensMedidas) d.tensMedidas = tensMedidasDefault();
    if(!d.tipoMantenimiento) d.tipoMantenimiento = 'Preventivo';
    if(!d.observaciones) d.observaciones = TENS_OBS_MTTO;
    if(!state.editingId){ d.limpiezaInterior = false; d.limpiezaExterior = true; }
    if((!state.editingId || !d.informeNo) && !parseInformeT(d.informeNo)) d.informeNo = siguienteInformeT();
  }else if(esTipoTens(antes) && parseInformeT(d.informeNo) && !state.editingId){
    d.informeNo = informeNoParaTipo(d.tipoMantenimiento);
    if(d.observaciones === TENS_OBS_MTTO) d.observaciones = '';
  }
  saveState();
  render();
}
function tensCardHtml(d){
  const meds = d.tensMedidas || (d.tensMedidas = tensMedidasDefault());
  const inp = (i, k, ph, w) => `<input type="text" inputmode="numeric" class="tens-in" data-path="draft.tensMedidas.${i}.${k}" value="${escapeHtml(meds[i][k])}" placeholder="${ph}" style="width:${w}px;padding:6px 4px;text-align:center;font-size:15px;">`;
  const filas = TENS_RANGOS.map((r, ri) => {
    const idx = [ri * 2, ri * 2 + 1];
    return `<div style="margin:10px 0 4px;font-weight:700;font-size:13px;color:var(--primary,#0a1f8f);">${r.nombre}</div>
      <div style="display:flex;gap:4px;align-items:flex-end;font-size:12px;color:var(--text-muted);margin-bottom:2px;">
        <span style="width:62px;"></span><span style="width:46px;text-align:center;">Sist.</span><span style="width:6px;"></span><span style="width:46px;text-align:center;">Diast.</span><span style="width:6px;"></span><span style="width:46px;text-align:center;">Pulso</span></div>
      <div style="display:flex;gap:4px;align-items:center;margin-bottom:6px;">
        <span style="width:62px;font-size:12px;font-weight:600;">Patrón</span>${inp(idx[0],'pSis','',46)}<span style="width:6px;text-align:center;">/</span>${inp(idx[0],'pDia','',46)}<span style="width:6px;text-align:center;">·</span>${inp(idx[0],'pPul','',46)}
      </div>
      ${idx.map((i, k) => `<div style="display:flex;gap:4px;align-items:center;margin-bottom:4px;">
        <span style="width:62px;font-size:12px;font-weight:600;">M${k + 1}</span>${inp(i,'sis','',46)}<span style="width:6px;text-align:center;">/</span>${inp(i,'dia','',46)}<span style="width:6px;text-align:center;">·</span>${inp(i,'pul','',46)}
        <span class="tens-dif" data-i="${i}" style="font-size:12px;margin-left:4px;"></span></div>`).join('')}`;
  }).join('');
  return `
      <div class="card">
        <div class="card-title">📏 Toma de medidas (equipo patrón vs. tensiómetro)</div>
        <div class="status-line" style="text-align:left;margin:0 0 6px;">Tolerancia del fabricante: <b>± ${TENS_TOL} mmHg</b>. Hasta ${TENS_MARGEN} mmHg por encima: consultar con el médico. Más: no se recomienda su uso. El valor del patrón de cada rango se usa para sus dos lecturas.</div>
        ${filas}
        <div id="tensVeredicto" style="margin-top:10px;padding:10px;border-radius:10px;font-size:14px;font-weight:600;"></div>
        <details style="margin-top:8px;"><summary style="font-size:13px;cursor:pointer;">Ver observaciones que van al informe</summary>
          <div id="tensObsPreview" style="white-space:pre-wrap;font-size:12px;margin-top:6px;color:var(--text-muted);"></div></details>
      </div>`;
}
// Copia el patrón de la primera lectura a la segunda del mismo rango y refresca la evaluación.
function actualizarTensEval(){
  const d = state.draft;
  if(!d || !esTipoTens(d.tipo) || !d.tensMedidas) return;
  d.tensMedidas.forEach((m, i) => {
    if(i % 2 === 1){ const a = d.tensMedidas[i - 1]; m.pSis = a.pSis; m.pDia = a.pDia; m.pPul = a.pPul; }
  });
  const colores = { ok: '#1b7f3b', medico: '#b26a00', no: '#c62828' };
  document.querySelectorAll('.tens-dif').forEach(el => {
    const m = d.tensMedidas[+el.dataset.i]; const df = tensDif(m);
    if(df.s == null && df.d == null){ el.textContent = ''; return; }
    const nv = tensNivel(Math.max(df.s || 0, df.d || 0));
    el.textContent = 'Δ ' + (df.s == null ? '–' : df.s) + '/' + (df.d == null ? '–' : df.d);
    el.style.color = colores[nv]; el.style.fontWeight = '700';
  });
  const ev = tensEvaluar(d.tensMedidas);
  const box = document.getElementById('tensVeredicto');
  if(box){
    const fondo = { ok: '#e7f6ec', medico: '#fff4e0', no: '#fdecec' };
    box.textContent = ev.nivel ? TENS_VEREDICTO[ev.nivel] + (ev.completo ? '' : ' (faltan lecturas)') : 'Escriba las lecturas del tensiómetro.';
    box.style.background = ev.nivel ? fondo[ev.nivel] : '#EEF3F7';
    box.style.color = ev.nivel ? colores[ev.nivel] : 'inherit';
  }
  const pv = document.getElementById('tensObsPreview');
  if(pv) pv.textContent = tensObservaciones(d);
  try{ localStorage.setItem('rep_tens_patron', JSON.stringify([0,2,4].map(i => [d.tensMedidas[i].pSis, d.tensMedidas[i].pDia, d.tensMedidas[i].pPul]))); }catch(e){}
}

function cancelForm(){
  state.draft = null;
  state.editingId = null;
  goTo('equipos');
}

/* ============== PANTALLA 4: EXPORTAR / DRIVE ============== */
function renderExportar(){
  const driveOn = !!state.driveToken && Date.now() < state.driveExpiry;
  const rows = state.equipos.map(eq => {
    const tieneTemplate = !!TEMPLATE_FILE_IDS[eq.tipo];
    const yaGenerado = eq.informeOficialGenerado;
    return `
    <div class="card">
      <div class="card-title" style="display:flex;align-items:center;gap:8px;justify-content:space-between;">
        <span>${escapeHtml(eq.tipo)}</span>
        ${yaGenerado ? `<span class="badge-listo" title="Generado el ${escapeHtml(eq.informeOficialFecha||'')}">✓ Ya generado</span>` : ''}
      </div>
      <div class="status-line" style="text-align:left;margin:0 0 4px;">${escapeHtml(eq.marca||'—')} ${escapeHtml(eq.modelo||'')} · Serie ${escapeHtml(eq.serie||'—')}</div>
      <div class="status-line" style="text-align:left;margin:0 0 10px;">📁 Se guarda en: <b>${escapeHtml(rutaInformeTexto(eq))}</b></div>
      <div class="pdf-actions">
        ${tieneTemplate ? `<button class="btn ${yaGenerado?'btn-outline':'btn-primary'} btn-sm" style="width:100%;" data-action="prepararGuardado" data-id="${eq.id}" ${driveOn?'':'disabled style="opacity:.5"'}>📄 ${yaGenerado ? 'Generar de nuevo (formato real)' : 'Generar informe oficial (formato real)'}</button>` : `<div class="status-line">Sin plantilla oficial para este equipo.</div>`}
      </div>
      ${panelConfirmacionHtml(eq)}
      <div class="status-line" id="status_${eq.id}"></div>
    </div>
  `;}).join('');

  const wrap = el(`
  <div>
    <div class="topbar">
      <div class="topbar-row">
        <button class="topbar-back" data-action="goTo" data-target="equipos">‹</button>
        <div>
          <div class="topbar-title">Generar informes</div>
          <div class="topbar-sub">${escapeHtml(state.cliente.nombre)}</div>
        </div>
      </div>
      <div class="step-pills">${stepPills('exportar')}</div>
    </div>
    <div class="content">
      <div class="drive-status">
        <div class="drive-dot ${driveOn?'on':''}"></div>
        <div style="flex:1;">${driveOn ? 'Conectado a Google Drive' : 'No conectado a Google Drive'}</div>
        ${driveOn ? '' : '<button class="btn btn-primary btn-sm" data-action="connectDrive">Conectar</button>'}
      </div>
      ${avisoClienteCorregidoHtml()}
      ${botonMasivoHtml()}
      ${rows}
      ${botonActaEntregaHtml()}
      <button class="btn btn-ghost" data-action="iniciarOtroCliente" style="margin-top:6px;">+ Iniciar informe para otro cliente</button>
    </div>
  </div>`);
  return wrap;
}

const ID_MASIVO = '__todos__';

function equiposPendientes(){
  return state.equipos.filter(eq => TEMPLATE_FILE_IDS[eq.tipo] && !eq.informeOficialGenerado);
}
// "Generar todos" incluye también los ya generados: se generan de nuevo y los
// archivos anteriores (PDF y Excel) se envían a la papelera de Drive.
function equiposParaGenerarTodos(){
  return state.equipos.filter(eq => TEMPLATE_FILE_IDS[eq.tipo]);
}

// Aviso cuando se corrigieron los datos del cliente después de generar informes.
function avisoClienteCorregidoHtml(){
  const lista = informesConClienteDesactualizado();
  if(!lista.length) return '';
  const driveOn = !!state.driveToken && Date.now() < state.driveExpiry;
  return `
    <div class="card" style="background:#fff4e0;border:1px solid #f0b44c;">
      <div class="card-title">✏️ Datos del cliente corregidos</div>
      <div class="status-line" style="text-align:left;margin:0 0 10px;">
        ${lista.length} reporte(s) ya generado(s) tienen los datos anteriores del cliente. Actualícelos para que queden con los datos corregidos
        (no hay que volver a llenar los equipos; los archivos anteriores se envían a la papelera de Drive).
        Si ya generó el acta de entrega, vuelva a generarla también.
      </div>
      <button class="btn btn-primary btn-sm" style="width:100%;" data-action="actualizarInformesCliente" ${driveOn ? '' : 'disabled style="opacity:.5"'}>🔄 Actualizar ${lista.length} reporte(s)</button>
      ${driveOn ? '' : '<div class="status-line">Conecte Google Drive para actualizarlos.</div>'}
      <div class="status-line" id="status_actualizarCliente"></div>
    </div>`;
}

// Si el nombre del cliente se corrigió, la carpeta de Drive con el nombre anterior se
// renombra (solo si todavía no existe una con el nombre corregido), para que los reportes
// sigan en la misma carpeta de siempre.
async function renombrarCarpetaClienteSiHaceFalta(nombreAnterior, nombreNuevo, raizId){
  if(!nombreAnterior || !nombreNuevo || normNombre(nombreAnterior) === normNombre(nombreNuevo)) return;
  const raiz = raizId || CONFIG.MANTENIMIENTOS_FOLDER_ID;
  const q = "mimeType = 'application/vnd.google-apps.folder' and '" + raiz + "' in parents and trashed = false";
  const res = await fetch('https://www.googleapis.com/drive/v3/files?q=' + encodeURIComponent(q) + '&pageSize=1000&fields=files(id,name)', { headers: driveHeaders() });
  if(!res.ok) return;
  const carpetas = (await res.json()).files || [];
  if(carpetas.some(f => normNombre(f.name) === normNombre(nombreNuevo))) return;
  const vieja = carpetas.find(f => normNombre(f.name) === normNombre(nombreAnterior));
  if(!vieja) return;
  await fetch('https://www.googleapis.com/drive/v3/files/' + vieja.id, {
    method: 'PATCH', headers: Object.assign({ 'Content-Type': 'application/json' }, driveHeaders()), body: JSON.stringify({ name: nombreNuevo.trim() })
  });
}

async function actualizarInformesCliente(){
  if(!state.driveToken){ showToast('Primero conecta tu cuenta de Google Drive.'); return; }
  const lista = informesConClienteDesactualizado();
  if(!lista.length) return;
  const setStatus = (msg, cls) => { const e = document.getElementById('status_actualizarCliente'); if(e){ e.textContent = msg; e.className = 'status-line ' + (cls || ''); } };
  try{
    setStatus('Revisando la carpeta del cliente…');
    const nombresAnteriores = [...new Set(lista.map(eq => eq.informeCliente.nombre).filter(Boolean))];
    for(const anterior of nombresAnteriores){
      await renombrarCarpetaClienteSiHaceFalta(anterior, state.cliente.nombre);
      for(const eq of lista.filter(e => esTipoTens(e.tipo) && e.informeCliente.nombre === anterior)){
        await renombrarCarpetaClienteSiHaceFalta(anterior, state.cliente.nombre, await carpetaTensMarca(eq.marca)).catch(() => {});
      }
    }
  }catch(e){ /* si no se pudo renombrar, los reportes igual se guardan en la carpeta del nombre corregido */ }
  let ok = 0; const fallidos = [];
  for(let i = 0; i < lista.length; i++){
    const eq = lista[i];
    setStatus(`Actualizando ${i + 1} de ${lista.length}: ${eq.tipo} ${eq.informeNo || ''}…`);
    try{
      const marcaAntes = eq.informeOficialMarca;
      await generarInformeOficial(eq.id, await carpetaClienteDe(eq));
      if(eq.informeOficialMarca !== marcaAntes) ok++; else fallidos.push(eq.tipo);
    }catch(err){ fallidos.push(eq.tipo); }
  }
  render();
  const msg = fallidos.length ? `✓ ${ok} actualizado(s). ✗ ${fallidos.length} con error: ${fallidos.join(', ')}` : `✓ ${ok} reporte(s) actualizado(s) con los datos corregidos del cliente.`;
  showToast(fallidos.length ? 'Algunos reportes no se pudieron actualizar.' : 'Reportes actualizados.');
  setTimeout(() => setStatus(msg, fallidos.length ? 'err' : 'ok'), 50);
}

function botonMasivoHtml(){
  const pendientes = equiposPendientes();
  const todos = equiposParaGenerarTodos();
  const yaGenerados = todos.length - pendientes.length;
  if(state.equipos.length < 2) return ''; // no tiene sentido con 0 o 1 equipo
  const driveOn = !!state.driveToken && Date.now() < state.driveExpiry;
  const panel = panelConfirmacionHtml({ id: ID_MASIVO }, true);
  return `
    <div class="card" style="background:#eef5ff;">
      <div class="card-title">📄 Generar todos los informes oficiales</div>
      <div class="status-line" style="text-align:left;margin:0 0 10px;">
        ${pendientes.length ? `Quedan ${pendientes.length} equipo(s) pendiente(s) por generar.` : 'Ya generaste el informe oficial de todos los equipos con plantilla.'}
        ${yaGenerados ? `<br>Los ${yaGenerados} ya generado(s) se vuelven a generar y sus archivos anteriores se envían a la papelera de Drive.` : ''}
      </div>
      <button class="btn btn-primary btn-sm" style="width:100%;" data-action="prepararGuardadoMasivo" ${(driveOn && todos.length) ? '' : 'disabled style="opacity:.5"'}>📄 ${yaGenerados ? 'Generar todos de nuevo' : 'Generar todos'} (${todos.length})</button>
      ${panel}
      <div class="status-line" id="status_${ID_MASIVO}"></div>
    </div>`;
}

/* ============== ACTA DE ENTREGA (Word, usando la plantilla real de Intelmedica) ============== */
function botonActaEntregaHtml(){
  if(!state.equipos.length) return '';
  if(state.actaEligiendoSaludo){
    return `
    <div class="card" style="background:#f3eefc;">
      <div class="card-title">📄 Acta de entrega</div>
      <div class="status-line" style="text-align:left;margin:0 0 10px;">
        ¿Cómo se debe encabezar el acta para <b>${escapeHtml(state.cliente.nombre || 'este cliente')}</b>?
      </div>
      <button class="btn btn-outline btn-sm" style="width:100%;margin-bottom:6px;" data-action="generarActaEntrega" data-saludo="empresa">🏢 Empresa (Señores)</button>
      <button class="btn btn-outline btn-sm" style="width:100%;margin-bottom:6px;" data-action="generarActaEntrega" data-saludo="hombre">🧑 Hombre (Señor)</button>
      <button class="btn btn-outline btn-sm" style="width:100%;margin-bottom:6px;" data-action="generarActaEntrega" data-saludo="mujer">👩 Mujer (Señora)</button>
      <button class="btn btn-outline btn-sm" style="width:100%;margin-bottom:6px;" data-action="generarActaEntrega" data-saludo="doctor">🩺 Doctor (Dr.)</button>
      <button class="btn btn-outline btn-sm" style="width:100%;margin-bottom:6px;" data-action="generarActaEntrega" data-saludo="doctora">🩺 Doctora (Dra.)</button>
      <button class="btn btn-ghost btn-sm" style="width:100%;" data-action="cancelarActaEntrega">Cancelar</button>
    </div>`;
  }
  return `
    <div class="card" style="background:#f3eefc;">
      <div class="card-title">📄 Acta de entrega</div>
      <div class="status-line" style="text-align:left;margin:0 0 10px;">
        Genera el acta (Word) con la tabla de los ${state.equipos.length} equipo(s) de esta visita, agrupados por tipo.
      </div>
      <button class="btn btn-primary btn-sm" style="width:100%;" data-action="pedirSaludoActa">📄 Generar acta de entrega (Word)</button>
      <div class="status-line" id="status_acta"></div>
    </div>`;
}

function pedirSaludoActa(){
  state.actaEligiendoSaludo = true;
  render();
}

function cancelarActaEntrega(){
  state.actaEligiendoSaludo = false;
  render();
}

// Agrupa los equipos por tipo, ordena los grupos alfabéticamente (ascendente) y
// numera los ítems de forma continua a lo largo de toda la tabla.
// 'correctivo' (incluye diagnóstico) o 'preventivo' (preventivo y predictivo).
function grupoMantenimientoActa(eq){
  if(eq.tipoMantenimiento === 'Diagnóstico') return 'diagnostico';
  if(eq.tipoMantenimiento === 'Correctivo') return 'correctivo';
  return 'preventivo';
}
// Texto de la "Ref." y de la frase de cada relación del acta, según el tipo de reporte entregado.
const TEXTOS_ACTA = {
  preventivo:  { ref: 'mantenimiento preventivo', frase: 'reportes de mantenimiento de los siguientes equipos' },
  correctivo:  { ref: 'mantenimiento correctivo', frase: 'reportes de mantenimiento correctivo de los siguientes equipos' },
  diagnostico: { ref: 'diagnóstico', frase: 'reportes de diagnóstico de los siguientes equipos' }
};
// Con un solo equipo la frase va en singular: "…del reporte de mantenimiento del siguiente equipo:".
function fraseActaSingular(frase){
  return frase.replace(/^reportes /, 'reporte ').replace(/de los siguientes equipos$/, 'del siguiente equipo');
}
// Una relación por servicio: preventivo primero, luego correctivo. Cada tabla numera desde 1.
function seccionesActa(){
  const out = [];
  ['preventivo', 'correctivo', 'diagnostico'].forEach(g => {
    const filas = equiposAgrupadosParaActa(g);
    const uno = filas.length === 1;
    if(filas.length) out.push({ grupo: g, texto: TEXTOS_ACTA[g].ref, frase: uno ? fraseActaSingular(TEXTOS_ACTA[g].frase) : TEXTOS_ACTA[g].frase, singular: uno, filas });
  });
  if(!out.length) out.push({ grupo: 'preventivo', texto: TEXTOS_ACTA.preventivo.ref, frase: TEXTOS_ACTA.preventivo.frase, filas: [] });
  return out;
}

function equiposAgrupadosParaActa(grupo){
  const grupos = {};
  state.equipos.forEach(eq => {
    if(grupo && grupoMantenimientoActa(eq) !== grupo) return;
    // en el acta los tensiómetros con toma de medidas salen solo como "Tensiómetro digital"
    const clave = esTipoTens(eq.tipo) ? 'Tensiómetro digital' : (eq.tipo || 'Sin tipo');
    if(!grupos[clave]) grupos[clave] = [];
    grupos[clave].push(eq);
  });
  const tiposOrdenados = Object.keys(grupos).sort((a, b) => a.localeCompare(b, 'es', { sensitivity: 'base' }));
  const filas = [];
  let item = 1;
  tiposOrdenados.forEach(tipo => {
    grupos[tipo].forEach(eq => {
      filas.push({ item: item++, informeNo: eq.informeNo || '', tipo, serie: eq.serie || '', codigo: eq.codigo || '' });
    });
  });
  return filas;
}

// El acta de entrega lleva la fecha del día en que se genera (hora de Colombia), no la de la visita.
function fechaActaHoy(){ const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
function fechaLarga(fechaIso){
  const meses = ['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(fechaIso || '');
  if(!m) return fechaIso || '';
  return `${parseInt(m[3],10)} de ${meses[parseInt(m[2],10)-1]} de ${m[1]}`;
}

function celdaActaXml(texto, esEncabezado, anchoTwips, centrado){
  const negrilla = esEncabezado ? '<w:b/>' : '';
  const sombreado = esEncabezado ? '<w:shd w:val="clear" w:color="auto" w:fill="D9D9D9"/>' : '';
  const alineacion = (esEncabezado || centrado) ? '<w:jc w:val="center"/>' : '';
  const vAlign = esEncabezado ? '<w:vAlign w:val="center"/>' : '';
  const lineas = String(texto == null ? '' : texto).split('\n');
  const contenido = lineas.map((linea, i) =>
    (i > 0 ? '<w:br/>' : '') + '<w:t xml:space="preserve">' + escapeXml(linea) + '</w:t>'
  ).join('');
  return '<w:tc><w:tcPr><w:tcW w:w="' + anchoTwips + '" w:type="dxa"/>' + sombreado + vAlign + '</w:tcPr>'
    + '<w:p><w:pPr><w:spacing w:after="0"/>' + alineacion + '<w:rPr><w:sz w:val="20"/></w:rPr></w:pPr>'
    + '<w:r><w:rPr>' + negrilla + '<w:sz w:val="20"/></w:rPr>' + contenido + '</w:r></w:p></w:tc>';
}

// Ancho de columna estimado según el texto más largo que le vaya a caber (encabezado
// incluido) — así "Ítem" queda apenas un poco más ancha que la palabra, y las demás
// se ajustan a su frase más larga, en vez de repartir el ancho en partes iguales.
function anchoColumnaActa(textos){
  const lineas = textos.flatMap(t => String(t || '').split('\n'));
  const masLargo = lineas.reduce((max, t) => Math.max(max, t.length), 0);
  const TWIPS_POR_CARACTER = 122; // aproximado para el tamaño de letra usado (10pt)
  const RELLENO = 140; // margen interno de la celda a cada lado
  return Math.round(masLargo * TWIPS_POR_CARACTER) + RELLENO;
}

function escapeXml(s){
  return String(s == null ? '' : s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}

// Versión en PDF del acta (misma información que el Word: logo, saludo, tabla
// agrupada/ordenada, firma) — se genera aparte con jsPDF, no convirtiendo el .docx.
function generarActaPdfBlob(saludoTexto){
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ unit: 'mm', format: 'letter' });
  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();
  const marginX = 25;
  const Y_INICIO = 36, Y_LIMITE = 250, Y_FIN_FIRMA = 206;
  let y = Y_INICIO;

  // Fondo membretado: la misma imagen de página completa que usa el Word (logo + ondas).
  function pintarFondo(){
    doc.addImage(FONDO_ACTA_B64, 'JPEG', 0, 0, pageW, pageH, 'fondoActa', 'FAST');
  }
  pintarFondo();

  // Si el acta cabe en una sola página (y hay una sola relación), el espacio libre se reparte
  // en partes iguales entre los bloques. Con dos relaciones el contenido fluye seguido.
  const secciones = seccionesActa();
  const nFilasActa = secciones.reduce((t, sec) => t + sec.filas.length, 0);
  const altoBloque = 10 + 8 + 10 + 8 + 9 + 11 + 7 * nFilasActa + 12 + 4 + 20 + 5 + 5;
  let gap = 0;
  if(secciones.length === 1 && altoBloque < Y_FIN_FIRMA - Y_INICIO){
    gap = Math.min(30, (Y_FIN_FIRMA - Y_INICIO - altoBloque) / 4); // la firma termina más arriba, no pegada al pie
  }

  doc.setFontSize(11);
  doc.setFont(undefined, 'italic');
  doc.text('Santiago de Cali, ' + fechaLarga(fechaActaHoy()), marginX, y);
  y += 10 + gap;
  doc.text(saludoTexto, marginX, y);
  y += 8;
  doc.setFont(undefined, 'bold');
  doc.text(state.cliente.nombre || '', marginX, y);
  y += 8;

  const encabezados = ['Ítem', 'Numero\nreporte', 'Equipo', 'Serie', 'Inventario'];
  const claves = ['item', 'informeNo', 'tipo', 'serie', 'codigo'];
  const CENTRADAS = ['item', 'informeNo', 'tipo', 'codigo'];
  const MM_POR_CARACTER = 2.1, RELLENO_MM = 4;
  const alturaFila = 7;
  const alturaFilaEncabezado = 11;

  secciones.forEach((sec, idxSec) => {
    // Cada relación: referencia, frase, tabla (con el mismo orden y anchos que el Word).
    if(idxSec > 0){
      y += 8;
      if(y + 45 > Y_LIMITE){ doc.addPage(); pintarFondo(); y = Y_INICIO; }
    }
    doc.setFontSize(11);
    doc.setFont(undefined, 'bold');
    doc.text('Ref. Reportes de ' + sec.texto, marginX, y);
    y += 8 + gap;
    doc.setFont(undefined, 'italic');
    const intro = doc.splitTextToSize('A continuación, se relaciona la entrega ' + (sec.singular ? 'del ' : 'de ') + sec.frase + ':', pageW - marginX*2);
    doc.text(intro, marginX, y);
    y += intro.length * 5 + 4 + gap;
    doc.setFont(undefined, 'normal');

    const filasDatos = sec.filas;
    const anchosMm = claves.map((clave, i) => {
      const lineas = [encabezados[i], ...filasDatos.map(f => String(f[clave] || ''))].flatMap(t => String(t).split('\n'));
      const masLargo = lineas.reduce((m, t) => Math.max(m, t.length), 0);
      return masLargo * MM_POR_CARACTER + RELLENO_MM;
    });
    const anchoTablaTotal = anchosMm.reduce((a,b) => a+b, 0);
    const xInicial = marginX + Math.max(0, (pageW - marginX*2 - anchoTablaTotal) / 2);

    function filaTabla(valores, esEncabezado, esRepeticion){
      let x = xInicial;
      const alto = esEncabezado ? alturaFilaEncabezado : alturaFila;
      if(!esEncabezado && !esRepeticion && y + alto > Y_LIMITE){
        doc.addPage();
        pintarFondo();
        y = Y_INICIO;
        filaTabla(encabezados, true, true);
      }
      doc.setFont(undefined, esEncabezado ? 'bold' : 'normal');
      doc.setFontSize(9);
      if(esEncabezado){ doc.setFillColor(217,217,217); doc.rect(xInicial, y, anchoTablaTotal, alto, 'F'); }
      anchosMm.forEach((ancho, i) => {
        const lineas = String(valores[i] == null ? '' : valores[i]).split('\n');
        const centrar = esEncabezado || CENTRADAS.includes(claves[i]);
        const tx = centrar ? x + ancho/2 : x + 1.5;
        const yTextoInicial = esEncabezado
          ? (lineas.length > 1 ? y + 4.3 : y + alto/2 + 1.5)
          : y + alto - 2.3;
        lineas.forEach((linea, li) => {
          doc.text(linea, tx, yTextoInicial + li * 4, centrar ? { align: 'center' } : undefined);
        });
        doc.rect(x, y, ancho, alto);
        x += ancho;
      });
      y += alto;
    }

    filaTabla(encabezados, true);
    filasDatos.forEach(f => filaTabla(claves.map(c => f[c]), false));
    y += 12 + gap;
  });

  if(y + 30 > Y_LIMITE + 6){ doc.addPage(); pintarFondo(); y = Y_INICIO; }
  doc.setFont(undefined, 'italic');
  doc.setFontSize(11);
  doc.text('Cordialmente,', marginX, y);
  y += 4;
  if(PRIV.firmaRamiro) doc.addImage(PRIV.firmaRamiro, 'PNG', marginX, y, 25, 15);
  y += 20;
  doc.text('Ramiro Díaz', marginX, y);
  y += 5;
  doc.text('Coordinador de Electromedicina', marginX, y);

  return doc.output('blob');
}

// Anota en la Base de Clientes (Historial, columna N "Acta") la fecha del acta de cada informe incluido,
// para que la Plataforma sepa cuáles informes ya fueron entregados con acta.
async function marcarActaEnHistorial(informes, fecha){
  const claves = new Set(informes.map(claveInforme).filter(Boolean));
  if(!claves.size) return;
  const id = await obtenerOCrearBaseClientes();
  const col = await leerRangoSheet(id, 'Historial!D2:D10000');
  const data = [{ range: 'Historial!N1', values: [['Acta']] }];
  col.forEach((f, i) => { if(claves.has(claveInforme(f[0]))) data.push({ range: 'Historial!N' + (i + 2), values: [[fecha]] }); });
  await fetch('https://sheets.googleapis.com/v4/spreadsheets/' + id + '/values:batchUpdate', {
    method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, driveHeaders()),
    body: JSON.stringify({ valueInputOption: 'RAW', data })
  });
}
async function generarActaEntrega(saludoElegido){
  state.actaEligiendoSaludo = false;
  render();
  const elStatus = document.getElementById('status_acta');
  const setStatus = (msg, cls) => { if(elStatus){ elStatus.textContent = msg; elStatus.className = 'status-line ' + (cls||''); } };
  try{
    setStatus('Generando…');

    const bytesPlantilla = await plantillaPrivadaBytes('plantilla-acta.docx');
    const zip = await JSZip.loadAsync(bytesPlantilla);
    let xml = await zip.file('word/document.xml').async('string');

    // 1) Fecha, justo después de "Santiago de Cali,"
    const viejoFecha = '<w:t>Santiago de Cali</w:t></w:r><w:r w:rsidR="00446343"><w:rPr><w:i/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr><w:t>,</w:t></w:r><w:r w:rsidR="00A631EF"><w:rPr><w:i/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr><w:t xml:space="preserve"> </w:t></w:r>';
    const nuevoFecha = '<w:t>Santiago de Cali</w:t></w:r><w:r w:rsidR="00446343"><w:rPr><w:i/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr><w:t>, ' + escapeXml(fechaLarga(fechaActaHoy())) + '</w:t></w:r>';
    if(xml.includes(viejoFecha)) xml = xml.replace(viejoFecha, nuevoFecha);

    // 2) Saludo, según lo elegido
    const SALUDOS = { empresa: 'Señores', hombre: 'Señor', mujer: 'Señora', doctor: 'Doctor', doctora: 'Doctora' };
    const saludoTexto = SALUDOS[saludoElegido] || 'Señores';
    xml = xml.replace('<w:t>Señor</w:t>', '<w:t>' + escapeXml(saludoTexto) + '</w:t>');

    // 3) Nombre del cliente en vez de la raya
    xml = xml.replace('<w:t>_______________________________</w:t>', '<w:t>' + escapeXml(state.cliente.nombre || '') + '</w:t>');

    // 4) Tabla de equipos, reemplazando los renglones en blanco que trae la plantilla
    //    para no correr la firma a una segunda página.
    const marcadorInicio = 'siguientes equipos</w:t></w:r><w:r w:rsidR="009C602E"><w:rPr><w:i/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr><w:t>:</w:t></w:r></w:p>';
    const idxInicio = xml.indexOf(marcadorInicio);
    const idxCordialmente = xml.indexOf('<w:t>Cordialmente,</w:t>');
    if(idxInicio !== -1 && idxCordialmente !== -1){
      const idxInicioTabla = idxInicio + marcadorInicio.length;
      const idxFinParrafo = xml.lastIndexOf('<w:p ', idxCordialmente);

      const encabezados = ['Ítem', 'Numero\nreporte', 'Equipo', 'Serie', 'Inventario'];
      const claves = ['item', 'informeNo', 'tipo', 'serie', 'codigo'];
      const CENTRADAS = ['item', 'informeNo', 'tipo', 'codigo'];
      const ANCHO_UTIL_PAGINA = 9404; // ancho de página carta menos los márgenes izquierdo/derecho de esta plantilla
      const borde = '<w:top w:val="single" w:sz="4" w:color="999999"/><w:left w:val="single" w:sz="4" w:color="999999"/><w:bottom w:val="single" w:sz="4" w:color="999999"/><w:right w:val="single" w:sz="4" w:color="999999"/><w:insideH w:val="single" w:sz="4" w:color="999999"/><w:insideV w:val="single" w:sz="4" w:color="999999"/>';

      const construirTabla = (filasDatos) => {
        const anchos = claves.map((clave, i) => anchoColumnaActa([encabezados[i], ...filasDatos.map(f => f[clave])]));
        const filaEncabezadoXml = '<w:tr><w:trPr><w:tblHeader/></w:trPr>' + encabezados.map((t, i) => celdaActaXml(t, true, anchos[i])).join('') + '</w:tr>';
        const filasDatosXml = filasDatos.map(f => '<w:tr>' + claves.map((clave, i) => celdaActaXml(f[clave], false, anchos[i], CENTRADAS.includes(clave))).join('') + '</w:tr>').join('');
        const anchoTotal = anchos.reduce((acc, v) => acc + v, 0);
        const margenParaCentrar = Math.max(0, Math.round((ANCHO_UTIL_PAGINA - anchoTotal) / 2));
        return '<w:tbl><w:tblPr><w:tblW w:w="' + anchoTotal + '" w:type="dxa"/><w:tblInd w:w="' + margenParaCentrar + '" w:type="dxa"/><w:tblBorders>' + borde + '</w:tblBorders><w:tblLook w:val="04A0"/></w:tblPr>'
          + '<w:tblGrid>' + anchos.map(g => '<w:gridCol w:w="' + g + '"/>').join('') + '</w:tblGrid>'
          + filaEncabezadoXml + filasDatosXml + '</w:tbl>'
          + '<w:p><w:pPr><w:spacing w:after="0"/></w:pPr></w:p>';
      };

      // Una relación por servicio (preventivo / correctivo). La primera usa los párrafos de la
      // plantilla; la segunda, si existe, es una copia de "Ref." + frase + su propia tabla.
      const secciones = seccionesActa();
      const inicioPar = (idx) => Math.max(xml.lastIndexOf('<w:p ', idx), xml.lastIndexOf('<w:p>', idx));
      const finPar = (idx) => xml.indexOf('</w:p>', idx) + 6;
      const kRef = xml.indexOf('<w:t xml:space="preserve">Ref. </w:t>');
      const kIntro = xml.indexOf('<w:t xml:space="preserve">A </w:t>');
      let refXml = '', introXml = '';
      if(kRef > 0 && kIntro > 0){
        refXml = xml.slice(inicioPar(kRef), finPar(kRef));
        introXml = xml.slice(inicioPar(kIntro), finPar(kIntro));
      }
      const limpiarIds = (x) => x.replace(/ w14:paraId="[^"]*"/g, '').replace(/ w14:textId="[^"]*"/g, '');
      const REF_ORIG = '<w:t>mantenimiento preventivo</w:t>';
      const FRASE_ORIG = '<w:t>reportes de mantenimiento de los siguientes equipos</w:t>';
      const textoRef = (sec) => refXml.replace(REF_ORIG, '<w:t>' + escapeXml(sec.texto) + '</w:t>');
      const ENTREGA_DE = '<w:t xml:space="preserve"> se relaciona la entrega de </w:t>';
      const ENTREGA_DEL = '<w:t xml:space="preserve"> se relaciona la entrega del </w:t>';
      const textoIntro = (sec) => { let x = introXml.replace(FRASE_ORIG, '<w:t>' + escapeXml(sec.frase) + '</w:t>'); if(sec.singular) x = x.replace(ENTREGA_DE, ENTREGA_DEL); return x; };

      let idxRefCambiado = false;
      let seccionesXml = construirTabla(secciones[0].filas);
      if(secciones.length > 1 && refXml && introXml){
        const sep = '<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="400" w:lineRule="exact"/></w:pPr></w:p>';
        const conInterlineado = (x) => x.replace('<w:pPr>', '<w:pPr><w:spacing w:before="0" w:after="0" w:line="360" w:lineRule="auto"/>');
        secciones.slice(1).forEach(sec => {
          seccionesXml += sep + limpiarIds(conInterlineado(textoRef(sec))) + limpiarIds(textoIntro(sec)) + construirTabla(sec.filas);
        });
      }
      // La primera relación usa los párrafos de la plantilla: su Ref. y su frase se ajustan al tipo.
      if(secciones[0].grupo !== 'preventivo'){
        xml = xml.replace(REF_ORIG, '<w:t>' + escapeXml(secciones[0].texto) + '</w:t>');
        idxRefCambiado = true;
      }
      if(secciones[0].frase !== TEXTOS_ACTA.preventivo.frase){
        xml = xml.replace(FRASE_ORIG, '<w:t>' + escapeXml(secciones[0].frase) + '</w:t>');
      }
      if(secciones[0].singular) xml = xml.replace(ENTREGA_DE, ENTREGA_DEL);
      // el marcador del inicio de la tabla cambia si la frase quedó en singular
      const colaMarcador = marcadorInicio.slice('siguientes equipos'.length);
      const marcadorInicioUsado = escapeXml(secciones[0].frase).replace(/^.*(siguientes? equipos?)$/, '$1') + colaMarcador;

      // (índices recalculados por si el reemplazo anterior cambió la longitud)
      const idxInicio2 = xml.indexOf(marcadorInicioUsado);
      const idxCordialmente2 = xml.indexOf('<w:t>Cordialmente,</w:t>');
      const idxInicioTabla2 = idxInicio2 + marcadorInicioUsado.length;
      const idxFinParrafo2 = xml.lastIndexOf('<w:p ', idxCordialmente2);
      xml = xml.slice(0, idxInicioTabla2) + seccionesXml + xml.slice(idxFinParrafo2);
      var hayDosSecciones = secciones.length > 1;
    }

    // Margen superior de toda la página por debajo de las ondas del membrete: así la fecha
    // queda arriba sin entrar al marco y las páginas siguientes (tabla continuada) también.
    xml = xml.replace('w:top="567"', 'w:top="2040"');
    // El primer párrafo de la plantilla es una línea vacía; se reduce casi a cero.
    xml = xml.replace(/(<w:body><w:p [^>]*><w:pPr>)(<w:rPr>)/, '$1<w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/>$2');

    // Interlineado de 1.5 entre "Señores", el nombre del cliente y la referencia.
    try{
      const inicioP = (idx) => Math.max(xml.lastIndexOf('<w:p ', idx), xml.lastIndexOf('<w:p>', idx));
      [ '<w:t>' + escapeXml(saludoTexto) + '</w:t>', '<w:t>' + escapeXml(state.cliente.nombre || '') + '</w:t>', '<w:t xml:space="preserve">Ref. </w:t>' ].forEach(ancla => {
        const a = xml.indexOf(ancla);
        if(a < 0) return;
        const k = inicioP(a);
        const pp = xml.indexOf('<w:pPr>', k);
        if(pp > 0 && pp < a) xml = xml.slice(0, pp + 7) + '<w:spacing w:before="0" w:after="0" w:line="360" w:lineRule="auto"/>' + xml.slice(pp + 7);
      });
    }catch(e){}

    // Distribución pareja: si hay pocos equipos, se reparte el espacio libre entre los bloques
    // (fecha, saludo+cliente+referencia, frase, tabla, firma) con párrafos espaciadores.
    // La firma queda en el último tercio de la hoja, no pegada al pie.
    try{
      const nF = equiposAgrupadosParaActa().length;
      const altoMm = 6 + 9 + 9 + 9 + 7 + 11 + 7 * nF + 36;
      const gapMm = Math.min(30, (166 - altoMm) / 4) * 0.85; // 0.85 = margen para no pasar a 2 páginas
      if(gapMm > 4 && !(typeof hayDosSecciones !== 'undefined' && hayDosSecciones)){
        const tw = Math.round(gapMm * 56.7);
        const esp = '<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="' + tw + '" w:lineRule="exact"/><w:rPr><w:sz w:val="2"/></w:rPr></w:pPr></w:p>';
        const inicioParrafo = (idx) => Math.max(xml.lastIndexOf('<w:p ', idx), xml.lastIndexOf('<w:p>', idx));
        // de atrás hacia adelante para no mover los índices pendientes
        const anclas = [
          xml.indexOf('<w:t>Cordialmente,</w:t>'),
          xml.indexOf('<w:t xml:space="preserve">A </w:t>'),
          xml.indexOf('<w:t>' + escapeXml(saludoTexto) + '</w:t>')
        ];
        anclas.forEach(a => {
          if(a > 0){ const k = inicioParrafo(a); if(k > 0) xml = xml.slice(0, k) + esp + xml.slice(k); }
        });
        // antes de la tabla (justo después del párrafo introductorio)
        const kt = xml.indexOf('<w:tbl>');
        if(kt > 0) xml = xml.slice(0, kt) + esp + xml.slice(kt);
      }
    }catch(e){}

    zip.file('word/document.xml', xml);
    const blob = await zip.generateAsync({
      type: 'blob',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    });

    const nombreArchivoActa = sanitizeFilename('ACTA ' + fechaLarga(fechaActaHoy())) + '.docx';

    if(state.driveToken){
      let paso = 'buscando la carpeta del cliente';
      try{
        setStatus('Subiendo a Drive…');
        const folderId = await carpetaClienteParaActa();
        paso = 'creando/abriendo "Entrega documentos"';
        const carpetaEntregaDocsId = await encontrarOCrearSubcarpeta(folderId, 'Entrega documentos');
        const carpetaEntregaAnioId = await encontrarOCrearSubcarpeta(carpetaEntregaDocsId, String(new Date().getFullYear()));
        paso = 'subiendo el archivo Word';
        await subirArchivoBinario(blob, nombreArchivoActa, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', carpetaEntregaAnioId);
        paso = 'generando y subiendo el PDF del acta';
        const SALUDOS_PDF = { empresa: 'Señores', hombre: 'Señor', mujer: 'Señora', doctor: 'Doctor', doctora: 'Doctora' };
        await exigirPrivadas();
        const pdfBlobActa = generarActaPdfBlob(SALUDOS_PDF[saludoElegido] || 'Señores');
        const carpetaEntregaPdfId = await encontrarOCrearSubcarpeta(carpetaEntregaAnioId, 'PDF');
        const nombreArchivoActaPdf = nombreArchivoActa.replace(/\.docx$/, '.pdf');
        await subirArchivoBinario(pdfBlobActa, nombreArchivoActaPdf, 'application/pdf', carpetaEntregaPdfId);
        try{ await marcarActaEnHistorial(seccionesActa().flatMap(sec => sec.filas.map(f => f.informeNo)), fechaActaHoy()); }catch(e){ /* no bloquea el acta */ }
        setStatus('✓ Subida a Drive (Word y PDF). Descargando…', 'ok');
      }catch(err){
        setStatus('No se pudo subir a Drive — falló ' + paso + ': ' + err.message + '. Descargando de todas formas…', 'err');
      }
    }

    // La descarga al dispositivo se dispara al final: en iPhone, el propio acto de
    // descargar puede interrumpir las peticiones de red que sigan justo después,
    // así que primero se asegura la copia en Drive y solo al final se descarga.
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = nombreArchivoActa;
    document.body.appendChild(a); a.click(); a.remove();
    URL.revokeObjectURL(url);
    if(state.driveToken){
      showToast('Acta subida a Drive y descargada.');
    }else{
      showToast('Acta descargada.');
    }
  }catch(err){
    setStatus('Error al generar el acta: ' + (err && err.message ? err.message : 'intenta de nuevo'), 'err');
  }
}



function renderClientes(){
  if(!state.driveToken){
    return el(`
    <div>
      <div class="topbar">
        <div class="topbar-row">
          <button class="topbar-back" data-action="goTo" data-target="cliente">‹</button>
          <div><div class="topbar-title">Base de clientes</div></div>
        </div>
      </div>
      <div class="content">
        <div class="card">
          <div class="status-line">Conecta Google Drive primero para ver la base de clientes.</div>
          <button class="btn btn-primary btn-sm" style="width:100%;margin-top:10px;" data-action="connectDrive">Conectar</button>
        </div>
      </div>
    </div>`);
  }
  if(!clientesDesbloqueado) return renderClientesPin();
  return renderClientesLista();
}

function renderClientesPin(){
  const existe = tienePinConfigurado();
  const wrap = el(`
  <div>
    <div class="topbar">
      <div class="topbar-row">
        <button class="topbar-back" data-action="goTo" data-target="cliente">‹</button>
        <div><div class="topbar-title">Base de clientes</div><div class="topbar-sub">${existe ? 'Protegida con clave' : 'Crear clave de acceso'}</div></div>
      </div>
    </div>
    <div class="content">
      <div class="card">
        <div class="card-title">🔒 ${existe ? 'Ingresa la clave' : 'Crea una clave de 4 dígitos'}</div>
        <div class="field">
          <input type="password" inputmode="numeric" maxlength="8" id="pinInput" placeholder="••••" style="text-align:center;font-size:22px;letter-spacing:6px;">
        </div>
        <button class="btn btn-primary" style="width:100%;" data-action="${existe ? 'intentarPin' : 'crearPin'}">${existe ? 'Entrar' : 'Guardar clave'}</button>
        ${existe ? '<button class="btn btn-ghost btn-sm" style="width:100%;margin-top:8px;" data-action="confirmarResetPin">¿Olvidaste la clave? Restablecer</button>' : ''}
      </div>
    </div>
  </div>`);
  return wrap;
}

function crearPin(){
  const val = (document.getElementById('pinInput').value || '').trim();
  if(val.length < 4){ showToast('Usa al menos 4 dígitos.'); return; }
  guardarPin(val);
  clientesDesbloqueado = true;
  showToast('Clave creada.');
  render();
  cargarBaseClientes().then(render).catch(()=>{});
}

function intentarPin(){
  const val = (document.getElementById('pinInput').value || '').trim();
  if(!verificarPin(val)){ showToast('Clave incorrecta.'); return; }
  clientesDesbloqueado = true;
  render();
  cargarBaseClientes().then(render).catch(err => showToast('No se pudo cargar la base de clientes.'));
}

function confirmarResetPin(){
  if(confirm('Esto borra la clave actual y vas a poder crear una nueva. ¿Continuar?')){
    restablecerPin();
    render();
  }
}

function renderClientesLista(){
  if(clienteSeleccionado) return renderClienteDetalle();

  if(!clientesCache){
    // primera vez que se entra en esta sesión: dispara la carga y muestra un estado
    cargarBaseClientes().then(render).catch(()=> showToast('No se pudo cargar la base de clientes.'));
    return el(`
    <div>
      <div class="topbar"><div class="topbar-row"><button class="topbar-back" data-action="goTo" data-target="cliente">‹</button><div><div class="topbar-title">Base de clientes</div></div></div></div>
      <div class="content"><div class="card"><div class="status-line">Cargando…</div></div></div>
    </div>`);
  }

  const filtro = normNombre(state._filtroClientes || '');
  const filas = filasClientesHtml(filtro);

  return el(`
  <div>
    <div class="topbar">
      <div class="topbar-row">
        <button class="topbar-back" data-action="goTo" data-target="cliente">‹</button>
        <div><div class="topbar-title">Base de clientes</div><div class="topbar-sub">${clientesCache.clientes.length} cliente(s)</div></div>
      </div>
    </div>
    <div class="content">
      <button type="button" class="btn btn-outline btn-sm" style="width:100%;margin-bottom:12px;" data-action="iniciarImportacion">🔄 Importar desde carpetas existentes en Drive</button>
      <div id="importarStatus" class="status-line"></div>
      <div class="field">
        <input type="text" id="clienteFiltroInput" placeholder="Buscar cliente…" value="${escapeHtml(state._filtroClientes||'')}">
      </div>
      <div id="listaClientesBox">${filas}</div>
    </div>
  </div>`);
}

function filasClientesHtml(filtro){
  const lista = clientesCache.clientes
    .filter(c => !filtro || normNombre(c.nombre).includes(filtro))
    .sort((a,b) => a.nombre.localeCompare(b.nombre, 'es'));
  return lista.length
    ? lista.map(c => `
      <div class="equipo-card" data-action="verCliente" data-nombre="${escapeHtml(c.nombre)}">
        <div class="equipo-icon">${escapeHtml((c.nombre||'?').slice(0,1).toUpperCase())}</div>
        <div class="equipo-info">
          <div class="equipo-nombre">${escapeHtml(c.nombre)}</div>
          <div class="status-line" style="text-align:left;margin:0;">${escapeHtml(c.personaCargo||c.solicitante||'—')} · última visita ${escapeHtml(c.ultimaVisita||'—')}</div>
        </div>
      </div>`).join('')
    : '<div class="status-line">No hay clientes guardados todavía — se guardan solos cuando generas un informe oficial.</div>';
}

function verCliente(nombre){
  clienteSeleccionado = nombre;
  render();
}

function renderClienteDetalle(){
  const c = clientesCache.clientes.find(x => x.nombre === clienteSeleccionado) || { nombre: clienteSeleccionado };
  const visitas = clientesCache.historial
    .filter(h => normNombre(h.cliente) === normNombre(clienteSeleccionado))
    .sort((a,b) => (b.fecha||'').localeCompare(a.fecha||''));

  const filasHistorial = visitas.length
    ? visitas.map(h => `
      <div class="equipo-card" style="cursor:default;">
        <div class="equipo-icon">${escapeHtml((h.equipo||'?').slice(0,1).toUpperCase())}</div>
        <div class="equipo-info">
          <div class="equipo-nombre">${escapeHtml(h.equipo)} ${h.informeNo ? '· No. '+escapeHtml(h.informeNo) : ''}</div>
          <div class="status-line" style="text-align:left;margin:0;">${escapeHtml(h.fecha)}
            ${h.pdfUrl ? ` · <a href="${h.pdfUrl}" target="_blank">PDF</a>` : ''}
            ${h.excelUrl ? ` · <a href="${h.excelUrl}" target="_blank">Excel</a>` : ''}
          </div>
        </div>
      </div>`).join('')
    : '<div class="status-line">Sin informes registrados todavía.</div>';

  return el(`
  <div>
    <div class="topbar">
      <div class="topbar-row">
        <button class="topbar-back" data-action="cerrarClienteDetalle">‹</button>
        <div><div class="topbar-title">${escapeHtml(c.nombre)}</div><div class="topbar-sub">Ficha del cliente</div></div>
      </div>
    </div>
    <div class="content">
      <div class="card">
        <div class="card-title">🏥 Datos de contacto</div>
        <div class="status-line" style="text-align:left;margin:0 0 6px;">Solicitante: ${escapeHtml(c.solicitante||'—')}</div>
        <div class="status-line" style="text-align:left;margin:0 0 6px;">Persona a cargo: ${escapeHtml(c.personaCargo||'—')}</div>
        <div class="status-line" style="text-align:left;margin:0;">Contacto: ${escapeHtml(c.contacto||'—')}</div>
      </div>
      <div class="card">
        <div class="card-title">🧾 Historial de informes (${visitas.length})</div>
        ${filasHistorial}
      </div>
      <button class="btn btn-primary" style="width:100%;" data-action="usarClienteExistente" data-nombre="${escapeHtml(c.nombre)}">Usar estos datos para una visita nueva</button>
    </div>
  </div>`);
}

function cerrarClienteDetalle(){
  clienteSeleccionado = null;
  render();
}

async function iniciarImportacion(){
  if(!state.driveToken){ showToast('Conecta Google Drive primero.'); return; }
  const statusEl = document.getElementById('importarStatus');
  const setStatus = (msg, cls) => { if(statusEl){ statusEl.textContent = msg; statusEl.className = 'status-line ' + (cls||''); } };
  const boton = document.querySelector('[data-action="iniciarImportacion"]');
  if(boton) boton.disabled = true;

  try{
    setStatus('Revisando carpetas en Drive…');
    const resultado = await importarDesdeCarpetasExistentes((hecho, total, nombreCarpeta) => {
      setStatus(`Revisando (${hecho}/${total}): ${nombreCarpeta}`);
    });
    setStatus(`✓ Listo — ${resultado.carpetasRevisadas} carpetas revisadas, ${resultado.clientesNuevos} cliente(s) nuevo(s), ${resultado.informesNuevos} informe(s) agregado(s) al historial.`, 'ok');
    showToast('Importación terminada.');
    await cargarBaseClientes();
    render();
  }catch(err){
    setStatus('Error al importar: ' + (err && err.message ? err.message : 'intenta de nuevo'), 'err');
  }finally{
    if(boton) boton.disabled = false;
  }
}

function iniciarOtroCliente(){
  if(state.equipos.length){
    if(!confirm('Ya tienes ' + state.equipos.length + ' equipo(s) agregado(s) para "' + (state.cliente.nombre||'este cliente') + '". Al iniciar con otro cliente se van a quitar de esta visita (no se borra nada de lo ya guardado en Drive). ¿Continuar?')) return;
  }
  state.cliente = defaultCliente();
  state.equipos = [];
  state.draft = null;
  state.editingId = null;
  saveState();
  goTo('cliente');
}

function usarClienteExistente(nombre){
  const c = clientesCache.clientes.find(x => x.nombre === nombre);
  if(!c) return;
  if(state.equipos.length && !confirm('Ya tienes ' + state.equipos.length + ' equipo(s) en esta visita de "' + (state.cliente.nombre || 'este cliente') + '". Al empezar una visita nueva se quitan de aquí (no se borra nada de lo ya guardado en Drive).\n\nSi solo quiere corregir los datos del cliente, cancele y corríjalos en "Datos del cliente".\n\n¿Empezar visita nueva?')) return;
  state.cliente = { nombre: c.nombre, solicitante: c.solicitante, personaCargo: c.personaCargo, contacto: c.contacto, fecha: todayISO() };
  state.equipos = [];
  clienteSeleccionado = null;
  goTo('cliente');
  showToast('Datos del cliente cargados.');
}

/* ============== GENERACIÓN DE PDF ============== */
function sanitizeFilename(s){
  return (s||'informe')
    .normalize('NFD').replace(/[\u0300-\u036f]/g,'')
    .replace(/[^a-zA-Z0-9]+/g,'_')
    .replace(/^_+|_+$/g,'')
    .slice(0,60);
}

function nombreArchivo(equipo){
  const numero = sanitizeFilename(equipo.informeNo || 'SN');
  const tipo = sanitizeFilename(esTipoTens(equipo.tipo) ? 'Tensiometro Digital' : equipo.tipo);
  const marca = sanitizeFilename(equipo.marca || 'SM');
  const serie = sanitizeFilename(equipo.serie || 'SN');
  return `${numero}_${tipo}_${marca}_${serie}.pdf`;
}

function generarPDFDoc(equipo, cliente){
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ unit:'mm', format:'letter' });
  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();
  const marginX = 15;
  let y = 18;

  function checkPageBreak(needed){
    if(y + needed > pageH - 16){
      doc.addPage();
      y = 18;
    }
  }
  function sectionHeader(title){
    checkPageBreak(11);
    doc.setFillColor(11,37,64);
    doc.rect(marginX, y-4.5, pageW-marginX*2, 7, 'F');
    doc.setTextColor(255,255,255);
    doc.setFontSize(10);
    doc.setFont(undefined,'bold');
    doc.text(title, marginX+3, y);
    doc.setTextColor(20,20,20);
    doc.setFont(undefined,'normal');
    y += 9;
  }
  function fieldLine(label, value){
    checkPageBreak(7);
    doc.setFontSize(9.5);
    doc.setFont(undefined,'bold');
    doc.text(label, marginX, y);
    const labelW = doc.getTextWidth(label) + 2;
    doc.setFont(undefined,'normal');
    const text = value && String(value).trim() ? String(value) : '—';
    const lines = doc.splitTextToSize(text, pageW - marginX*2 - labelW);
    doc.text(lines, marginX+labelW, y);
    y += Math.max(6, lines.length*4.6) + 1;
  }
  function paragraph(label, value){
    checkPageBreak(10);
    doc.setFontSize(9.5);
    doc.setFont(undefined,'bold');
    doc.text(label, marginX, y);
    y += 5;
    doc.setFont(undefined,'normal');
    const text = value && String(value).trim() ? String(value) : '—';
    const lines = doc.splitTextToSize(text, pageW - marginX*2);
    checkPageBreak(lines.length*4.6);
    doc.text(lines, marginX, y);
    y += lines.length*4.6 + 4;
  }
  function checkboxLine(label, checked){
    checkPageBreak(7);
    doc.setDrawColor(60);
    doc.setLineWidth(0.35);
    doc.rect(marginX, y-3.2, 4, 4);
    if(checked){
      doc.setFontSize(9);
      doc.setFont(undefined,'bold');
      doc.text('X', marginX+0.7, y-0.1);
    }
    doc.setFontSize(9.5);
    doc.setFont(undefined,'normal');
    const lines = doc.splitTextToSize(label, pageW - marginX*2 - 8);
    doc.text(lines, marginX+7, y);
    y += Math.max(6, lines.length*4.6);
  }

  // Encabezado
  doc.setFontSize(15);
  doc.setFont(undefined,'bold');
  doc.text('INFORME DE MANTENIMIENTO', marginX, y);
  doc.setFontSize(8.5);
  doc.setFont(undefined,'normal');
  doc.text('Código: F-01-P-SM01', pageW-marginX, y-9, {align:'right'});
  doc.text('Fecha: ' + (cliente.fecha||todayISO()), pageW-marginX, y-4.5, {align:'right'});
  if(equipo.informeNo) doc.text('Informe No.: ' + equipo.informeNo, pageW-marginX, y, {align:'right'});
  y += 5;
  doc.setDrawColor(210);
  doc.line(marginX, y, pageW-marginX, y);
  y += 9;

  sectionHeader('DATOS DEL CLIENTE');
  fieldLine('Cliente / Institución:', cliente.nombre);
  fieldLine('Solicitante:', cliente.solicitante);
  fieldLine('Persona a cargo:', cliente.personaCargo);
  fieldLine('Info. de contacto:', cliente.contacto);
  y += 2;

  sectionHeader('DATOS DEL EQUIPO');
  fieldLine('Equipo:', equipo.tipo);
  fieldLine('Ubicación:', equipo.ubicacion);
  fieldLine('Marca:', equipo.marca);
  fieldLine('Serie:', equipo.serie);
  fieldLine('Modelo:', equipo.modelo);
  fieldLine('Código interno:', equipo.codigo);
  y += 2;

  sectionHeader('MANTENIMIENTO');
  fieldLine('Tipo de mantenimiento:', equipo.tipoMantenimiento);
  fieldLine('Clase de falla:', equipo.claseFalla);
  paragraph('Diagnóstico del equipo:', equipo.diagnostico);
  checkboxLine('Equipo fuera de servicio', equipo.fueraDeServicio);
  checkboxLine('Limpieza e inspección interior realizada', equipo.limpiezaInterior);
  checkboxLine('Limpieza e inspección exterior realizada', equipo.limpiezaExterior);
  y += 3;

  sectionHeader('DESCRIPCIÓN DE LOS PROCEDIMIENTOS REALIZADOS');
  const procedimientosEstandar = EQUIPOS_DATA[equipo.tipo] || [];
  if(procedimientosEstandar.length){
    procedimientosEstandar.forEach(texto => checkboxLine(texto, true));
  }
  const adicionales = (equipo.procedimientosAdicionales || '').split('\n').map(l => l.trim()).filter(Boolean);
  adicionales.forEach(texto => checkboxLine(texto, true));
  if(!procedimientosEstandar.length && !adicionales.length){
    doc.setFontSize(9.5);
    doc.text('— Sin procedimientos registrados —', marginX, y);
    y += 6;
  }
  y += 3;

  sectionHeader('OBSERVACIONES');
  paragraph('', equipo.observaciones);

  if(equipo.repuestos && equipo.repuestos.trim()){
    sectionHeader('REPUESTOS UTILIZADOS');
    paragraph('', equipo.repuestos);
  }

  sectionHeader('RESPONSABLES');
  fieldLine('Responsable(s) ejecución:', equipo.responsable);
  fieldLine('Recibe a satisfacción:', equipo.recibeSatisfaccion);
  y += 10;
  checkPageBreak(14);
  doc.setDrawColor(150);
  doc.line(marginX, y, marginX+70, y);
  doc.line(pageW-marginX-70, y, pageW-marginX, y);
  y += 4;
  doc.setFontSize(8);
  doc.text('Firma responsable ejecución', marginX, y);
  doc.text('Firma recibe a satisfacción', pageW-marginX-70, y);

  // Pie de página en todas las páginas
  const totalPages = doc.internal.getNumberOfPages();
  for(let i=1;i<=totalPages;i++){
    doc.setPage(i);
    doc.setFontSize(7.5);
    doc.setTextColor(140);
    doc.text('Intelmedica · Área de Gestión de la Calidad · Generado el ' + new Date().toLocaleString('es-CO'), marginX, pageH-8);
    doc.text('Página ' + i + ' de ' + totalPages, pageW-marginX, pageH-8, {align:'right'});
    doc.setTextColor(20);
  }

  return doc;
}

function verPdf(id){
  const eq = state.equipos.find(e => e.id === id);
  if(!eq) return;
  const doc = generarPDFDoc(eq, state.cliente);
  const blobUrl = doc.output('bloburl');
  window.open(blobUrl, '_blank');
}

function descargarPdf(id){
  const eq = state.equipos.find(e => e.id === id);
  if(!eq) return;
  const doc = generarPDFDoc(eq, state.cliente);
  doc.save(nombreArchivo(eq));
}

function subirDrive(id){
  const eq = state.equipos.find(e => e.id === id);
  if(!eq) return;
  const statusEl = document.getElementById('status_' + id);
  if(!state.driveToken){
    showToast('Primero conecta tu cuenta de Google Drive.');
    return;
  }
  const doc = generarPDFDoc(eq, state.cliente);
  const blob = doc.output('blob');
  const filename = nombreArchivo(eq);
  if(statusEl){ statusEl.textContent = 'Subiendo a Drive…'; statusEl.className='status-line'; }

  const metadata = { name: filename, mimeType: 'application/pdf' };
  if(CONFIG.DRIVE_FOLDER_ID) metadata.parents = [CONFIG.DRIVE_FOLDER_ID];
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(metadata)], {type:'application/json'}));
  form.append('file', blob);

  fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart', {
    method:'POST',
    headers: { Authorization: 'Bearer ' + state.driveToken },
    body: form
  }).then(r => {
    if(!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }).then(() => {
    if(statusEl){ statusEl.textContent = '✓ Subido a Drive correctamente'; statusEl.className='status-line ok'; }
    showToast('Informe subido a Drive.');
  }).catch(err => {
    if(statusEl){ statusEl.textContent = 'Error al subir. Intenta reconectar Drive.'; statusEl.className='status-line err'; }
    showToast('No se pudo subir a Drive.');
  });
}

/* ============== PLANTILLA OFICIAL (copia intacta -> Sheets API solo valores -> PDF) ==============
   Antes esta sección leía el xlsx con una librería en el navegador y lo reescribía —
   eso perdía colores, bordes y estilos porque esa librería no los conserva al guardar.
   Ahora: 1) se sube la plantilla SIN TOCAR a Drive pidiéndole a Google que la convierta
   a Hoja de cálculo (su propio conversor sí conserva el diseño real), y 2) se editan
   las celdas por la API de Sheets pidiendo explícitamente que solo cambie el VALOR de
   cada celda, nunca su formato. */

function driveHeaders(){
  if(!state.driveToken) throw new Error('NO_DRIVE');
  return { Authorization: 'Bearer ' + state.driveToken };
}

async function descargarPlantillaBytes(fileId){
  if(String(fileId).startsWith('LOCAL:')){
    // Plantilla que viaja con la app (ej. tensiómetro con toma de medidas)
    const nombreLocal = String(fileId).slice(6);
    if(PLANT_IDS[nombreLocal]) return plantillaPrivadaBytes(nombreLocal);   // lleva firma/sello: va en Drive privado
    const r = await fetch(nombreLocal + '?v=' + APP_VERSION, { cache: 'no-store' });
    if(!r.ok) throw new Error('No se pudo cargar la plantilla (HTTP ' + r.status + ')');
    return r.arrayBuffer();
  }
  const res = await fetch('https://www.googleapis.com/drive/v3/files/' + fileId + '?alt=media', {
    headers: driveHeaders()
  });
  if(!res.ok) throw new Error('No se pudo descargar la plantilla (HTTP ' + res.status + ')');
  return res.arrayBuffer();
}

// Sube los bytes ORIGINALES de la plantilla (sin modificar) pidiendo a Drive que los
// convierta a Hoja de cálculo de Google — así el diseño lo reconstruye el propio
// conversor de Google, con toda su fidelidad, no una librería externa.
async function subirPlantillaComoSheet(bytesOriginales, filename, parentId){
  const blob = new Blob([bytesOriginales], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  const metadata = { name: filename, mimeType: 'application/vnd.google-apps.spreadsheet', parents: [parentId] };
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  form.append('file', blob);
  const res = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart', {
    method: 'POST', headers: driveHeaders(), body: form
  });
  if(!res.ok) throw new Error('No se pudo subir el informe (HTTP ' + res.status + ')');
  return res.json();
}

function normText(s){
  return String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
}

// Trae el contenido de la hoja "PRIMERA" (valores + celdas combinadas) ya subida a
// Sheets, en una forma simple de recorrer: filas[r][c] = texto de esa celda.
// Se hace en dos consultas simples (en vez de una combinada con includeGridData) porque
// son más predecibles y fáciles de depurar si algo sale distinto a lo esperado.
async function obtenerGridPrimera(spreadsheetId){
  const valuesUrl = 'https://sheets.googleapis.com/v4/spreadsheets/' + spreadsheetId
    + '/values/PRIMERA?valueRenderOption=FORMATTED_VALUE';
  const valuesRes = await fetch(valuesUrl, { headers: driveHeaders() });
  if(!valuesRes.ok) throw new Error('No se pudieron leer los datos de la hoja PRIMERA (HTTP ' + valuesRes.status + ')');
  const valuesData = await valuesRes.json();
  const filas = (valuesData.values || []).map(fila =>
    (Array.isArray(fila) ? fila : []).map(v => (v == null ? '' : String(v)))
  );

  const metaUrl = 'https://sheets.googleapis.com/v4/spreadsheets/' + spreadsheetId
    + '?fields=sheets(properties(sheetId,title),merges,data(rowMetadata(pixelSize),columnMetadata(pixelSize)))';
  const metaRes = await fetch(metaUrl, { headers: driveHeaders() });
  if(!metaRes.ok) throw new Error('No se pudo leer la información de la hoja (HTTP ' + metaRes.status + ')');
  const metaData = await metaRes.json();
  const hoja = (metaData.sheets || []).find(s => s.properties && s.properties.title === 'PRIMERA');
  if(!hoja) throw new Error('La plantilla no tiene una hoja llamada "PRIMERA".');
  const merges = (hoja.merges || []).map(m => ({
    s: { r: m.startRowIndex || 0, c: m.startColumnIndex || 0 },
    e: { r: m.endRowIndex || 0, c: m.endColumnIndex || 0 }
  }));
  // Ancho de cada columna y alto de cada fila (px), para saber cuánto texto cabe en una fila o un cuadro.
  const datos = (hoja.data && hoja.data[0]) || {};
  const anchosCol = (datos.columnMetadata || []).map(m => (m && m.pixelSize) || 0);
  const altosFila = (datos.rowMetadata || []).map(m => (m && m.pixelSize) || 0);
  return { sheetId: hoja.properties.sheetId, filas, merges, anchosCol, altosFila };
}

// Celda combinada que contiene (r,c), o null.
function mergeQueContiene(grid, r, c){
  return (grid.merges || []).find(m => r >= m.s.r && r < m.e.r && c >= m.s.c && c < m.e.c) || null;
}
// Ancho útil (px) para escribir texto en la fila r desde la columna c: el de su celda
// combinada, o si no está combinada, hasta la columna S (fin del renglón impreso del formato).
// Devuelve null si la hoja no trajo medidas (entonces se usa el ancho fijo de respaldo).
let factorAnchoFila = 1.04;
// Calibrado con el informe 9079-26 real: en el PDF de Google caben ~6 % más letras que lo que mide
// la app, y en Excel ~5 % menos. Con estos factores el renglón llena la línea en ambos sin salirse.
const FACTOR_ANCHO_PDF = 1.04, FACTOR_ANCHO_EXCEL = 0.92;
function anchoUtilFila(grid, r, c){
  const anchos = grid.anchosCol || [];
  if(!anchos.length) return null;
  const m = mergeQueContiene(grid, r, c);
  const desde = m ? m.s.c : c, hasta = m ? m.e.c : 19;
  let total = 0;
  for(let i = desde; i < hasta; i++) total += anchos[i] || 0;
  // El PDF (Google) y el Excel (en el PC) dibujan la letra distinto: Excel la hace ~13 % más
  // ancha. Por eso el PDF se arma con el ancho medido y la copia en Excel con uno menor.
  return total > 100 ? Math.round((total - 14) * factorAnchoFila) : null;
}

function findCellsWithText(grid, text){
  const target = normText(text);
  const out = [];
  (grid.filas || []).forEach((fila, r) => {
    (Array.isArray(fila) ? fila : []).forEach((val, c) => {
      if(normText(val) === target) out.push({ r, c });
    });
  });
  return out;
}

// Registra un cambio de valor para (r,c) y lo refleja también en la grilla en memoria.
function marcarCambio(grid, cambios, r, c, value, formato){
  const texto = String(value == null ? '' : value);
  cambios.push({ r, c, value: texto, formato: formato || null });
  if(!grid.filas[r]) grid.filas[r] = [];
  grid.filas[r][c] = texto;
}

// Busca, entre las celdas combinadas de la hoja, la más cercana a la derecha de (r,c)
// dentro de la misma fila. Estas plantillas suelen dejar el campo de respuesta como una
// celda combinada que empieza 1, 2 o más columnas después de la etiqueta.
function celdaRespuestaEnFila(grid, r, c){
  const DISTANCIA_MAXIMA = 6;
  let mejor = null;
  for(const m of grid.merges){
    if(m.s.r === r && m.s.c > c && (m.s.c - c) <= DISTANCIA_MAXIMA){
      if(!mejor || m.s.c < mejor.s.c) mejor = m;
    }
  }
  if(mejor) return { r: mejor.s.r, c: mejor.s.c };
  return { r, c: c + 1 };
}

function setRightOf(grid, cambios, labelText, value, formato){
  const m = findCellsWithText(grid, labelText)[0];
  if(!m) return false;
  const destino = celdaRespuestaEnFila(grid, m.r, m.c);
  marcarCambio(grid, cambios, destino.r, destino.c, value, formato);
  return true;
}

function setBelow(grid, cambios, labelText, value){
  const m = findCellsWithText(grid, labelText)[0];
  if(!m) return false;
  marcarCambio(grid, cambios, m.r + 1, m.c, value);
  return true;
}

// Estas posiciones son exactas para la plantilla V7 (misma para los 74 equipos, porque
// todos comparten el mismo encabezado). Coordenadas 0-indexadas (fila, columna)
// verificadas una por una contra el archivo real con una prueba visual — por eso ya no
// se buscan por texto ni por un cálculo aproximado: así no quedan fuera de su cuadro ni
// en la celda equivocada.
const CASILLAS_V7 = {
  Correctivo: [13, 2], Preventivo: [16, 2],
  Predictivo: [13, 11], Diagnóstico: [16, 11],
  Mecánica: [13, 18], Eléctrica: [16, 18],
  Electrónica: [13, 25], OtroFalla: [16, 25],
  FueraServicioSI: [28, 22], FueraServicioNO: [28, 25],
  InteriorSI: [34, 7], InteriorNO: [34, 11],
  ExteriorSI: [34, 22], ExteriorNO: [34, 25]
};

// Igual de exactos: dónde va cada dato de texto (no checkbox) en la plantilla V7.
const CAMPOS_V7 = {
  fecha: [5, 4], solicitante: [6, 4], personaCargo: [7, 4], contacto: [8, 4],
  informeNo: [5, 19],
  ubicacion: [20, 16], marca: [21, 2], serie: [21, 16], modelo: [22, 2], codigo: [22, 16],
  diagnostico: [26, 1],
  observaciones: [50, 1],
  responsable: [60, 2], recibeSatisfaccion: [60, 19]
};

function marcarCasilla(grid, cambios, clave){
  const pos = CASILLAS_V7[clave];
  if(!pos) return;
  marcarCambio(grid, cambios, pos[0], pos[1], 'X');
}

function marcarCampo(grid, cambios, clave, valor, formato){
  if(valor == null || valor === '') return;
  const pos = CAMPOS_V7[clave];
  if(!pos) return;
  marcarCambio(grid, cambios, pos[0], pos[1], valor, formato);
}

// Para "Diagnóstico del equipo" y "Observaciones": la plantilla ya trae una frase
// por defecto ("Equipo programado para mantenimiento preventivo", "Equipo en buen
// estado físico y funcional."). Si el técnico escribe algo adicional, se agrega
// DEBAJO de esa frase (no la reemplaza) — así nunca se pierde el texto original.
// En correctivo y diagnóstico la frase por defecto del diagnóstico ("Equipo programado
// para mantenimiento preventivo") no aplica: se borra y en su lugar va lo que escribió el técnico.
function reemplazarCampo(grid, cambios, clave, valor){
  const pos = CAMPOS_V7[clave];
  if(!pos) return;
  const texto = valor == null ? '' : String(valor);
  marcarCambio(grid, cambios, pos[0], pos[1], texto, clave === 'diagnostico' && texto ? formatoCuadroDiagnostico(grid, pos[0], pos[1], texto) : null);
}

function agregarCampoDebajo(grid, cambios, clave, valorAdicional){
  if(valorAdicional == null || valorAdicional === '') return;
  const pos = CAMPOS_V7[clave];
  if(!pos) return;
  const existente = (grid.filas[pos[0]] && grid.filas[pos[0]][pos[1]]) || '';
  const valorFinal = existente ? existente + '\n' + valorAdicional : valorAdicional;
  marcarCambio(grid, cambios, pos[0], pos[1], valorFinal, clave === 'diagnostico' ? formatoCuadroDiagnostico(grid, pos[0], pos[1], valorFinal) : null);
}

// "Diagnóstico del equipo" es un cuadro: el texto se ajusta (varias líneas dentro del
// cuadro) en vez de salirse por la derecha. Si aun así no cabe, se baja la letra hasta 7.
function formatoCuadroDiagnostico(grid, r, c, texto){
  const formato = { wrapStrategy: 'WRAP', verticalAlignment: 'MIDDLE', horizontalAlignment: 'LEFT' };
  const m = mergeQueContiene(grid, r, c);
  const anchos = grid.anchosCol || [], altos = grid.altosFila || [];
  if(!m || !anchos.length || !altos.length) return formato;
  let ancho = 0, alto = 0;
  for(let i = m.s.c; i < m.e.c; i++) ancho += anchos[i] || 0;
  for(let i = m.s.r; i < m.e.r; i++) alto += altos[i] || 0;
  if(ancho < 50 || alto < 10) return formato;
  for(const pt of [10, 9, 8, 7]){
    // dividirEnFilasConSangria mide en Arial 10: a letra más pequeña cabe proporcionalmente más
    const lineas = dividirEnFilasConSangria(texto, (ancho - 10) * 10 / pt).length;
    if(lineas * pt * 1.333 * 1.25 <= alto - 4 || pt === 7){
      if(pt < 10) formato.fontSize = pt;
      break;
    }
  }
  return formato;
}

// Para "Descripción de los procedimientos realizados" y ahora también para
// "Observaciones": si una línea de texto no cabe completa en el ancho de la fila, se
// corta ahí y sigue en la fila de abajo — igual que si se estuviera escribiendo a
// mano en las líneas impresas del formato.
// Ancho útil de la fila B:S de la plantilla (Arial 10): ~107,7 unidades de Excel ≈ 750 px.
// Se deja un margen para que la última palabra nunca quede cortada en el borde.
const ANCHO_FILA_PX = 725;
const SANGRIA_CONTINUACION = '  ';
const ANCHO_FILA_TENS_PX = 900; // medido en el informe real: la fila B:Z mide ~908 px de texto // las filas que continúan un mismo renglón van con sangría
let _ctxMedida = null;
function anchoTextoPx(t){
  try{
    if(!_ctxMedida){ _ctxMedida = document.createElement('canvas').getContext('2d'); _ctxMedida.font = '13.333px Arial, "Liberation Sans", Helvetica, sans-serif'; }
    return _ctxMedida.measureText(t).width;
  }catch(e){ return String(t).length * 7; }
}
// Parte cada renglón escrito por el técnico para que llene la fila hasta el final y
// siga en la fila de abajo con sangría. Una palabra más larga que la fila se corta.
function dividirEnFilasConSangria(texto, anchoMax){
  const ANCHO = anchoMax || ANCHO_FILA_PX;
  const filas = [];
  String(texto || '').split('\n').forEach(parrafo => {
    const palabras = parrafo.trim().split(/\s+/).filter(Boolean);
    if(!palabras.length) return;
    // Si el renglón empieza con viñeta ("* ", "- ", "• "), la fila que continúa empieza justo
    // debajo de la primera letra del texto (sangría francesa); si no, sangría fija.
    let sangria = SANGRIA_CONTINUACION;
    if(palabras.length > 1 && /^[*•-]$/.test(palabras[0])){
      const n = Math.max(1, Math.round(anchoTextoPx(palabras[0] + ' ') / anchoTextoPx(' ')));
      sangria = ' '.repeat(n);
    }
    let actual = '';
    palabras.forEach(palabra => {
      let propuesta = actual ? actual + ' ' + palabra : palabra;
      if(anchoTextoPx(propuesta) <= ANCHO){ actual = propuesta; return; }
      if(actual){ filas.push(actual); propuesta = sangria + palabra; }
      // palabra demasiado larga para una fila: se corta por caracteres
      while(anchoTextoPx(propuesta) > ANCHO){
        let n = propuesta.length - 1;
        while(n > sangria.length + 1 && anchoTextoPx(propuesta.slice(0, n)) > ANCHO) n--;
        filas.push(propuesta.slice(0, n));
        propuesta = sangria + propuesta.slice(n);
      }
      actual = propuesta;
    });
    if(actual) filas.push(actual);
  });
  return filas;
}

function dividirEnFilas(texto, maxCaracteresPorFila){
  const lineasFinal = [];
  const parrafos = String(texto || '').split('\n');
  for(const parrafo of parrafos){
    const palabras = parrafo.trim().split(/\s+/).filter(Boolean);
    if(!palabras.length) continue; // renglón en blanco que haya dejado el técnico: se omite
    let lineaActual = '';
    for(const palabra of palabras){
      const propuesta = lineaActual ? lineaActual + ' ' + palabra : palabra;
      if(propuesta.length > maxCaracteresPorFila && lineaActual){
        lineasFinal.push(lineaActual);
        lineaActual = palabra;
      }else{
        lineaActual = propuesta;
      }
    }
    if(lineaActual) lineasFinal.push(lineaActual);
  }
  return lineasFinal;
}

// La fila fija de "Observaciones" (con "Equipo en buen estado físico y funcional.")
// nunca se toca. Lo que el técnico agregue se reparte en las filas que siguen,
// partiendo el texto por fila si hace falta — hay 5 filas disponibles después de la
// fija antes de llegar a la zona de firmas.
const FILAS_OBSERVACIONES_DISPONIBLES = 5;
const MAX_CARACTERES_FILA_OBSERVACIONES = 100;

// Si las observaciones (con los repuestos al final) no caben en las filas del formato, se avisa
// en vez de cortarlas sin decir nada. Solo en la pasada del PDF, para no avisar dos veces.
function avisarSiObservacionesNoCaben(filas, capacidad){
  if(filas <= capacidad) return;
  if(typeof factorAnchoFila !== 'undefined' && typeof FACTOR_ANCHO_EXCEL !== 'undefined' && factorAnchoFila === FACTOR_ANCHO_EXCEL) return;
  console.warn('Observaciones: ' + filas + ' filas y solo caben ' + capacidad);
  try{ showToast('Las observaciones y repuestos no caben completos en el formato (' + filas + ' renglones, caben ' + capacidad + '): acórtelos.'); }catch(e){}
}

function agregarObservacionesAdicionales(grid, cambios, textoAdicional, mantenerFija){
  if(textoAdicional == null || textoAdicional === '') return;
  const [filaFija, col] = CAMPOS_V7.observaciones;
  const ancho = anchoUtilFila(grid, filaFija + 1, col) || undefined;
  if(mantenerFija === false){
    // Se reemplaza por completo: el texto nuevo empieza desde la fila fija, y se
    // borra cualquier resto que hubiera quedado de la frase original en las filas
    // siguientes (por si el texto nuevo ocupa menos filas que antes).
    const todas = dividirEnFilasConSangria(textoAdicional, ancho);
    avisarSiObservacionesNoCaben(todas.length, FILAS_OBSERVACIONES_DISPONIBLES + 1);
    const lineas = todas.slice(0, FILAS_OBSERVACIONES_DISPONIBLES + 1);
    for(let i = 0; i <= FILAS_OBSERVACIONES_DISPONIBLES; i++){
      marcarCambio(grid, cambios, filaFija + i, col, lineas[i] || '', lineas[i] ? { horizontalAlignment: 'LEFT' } : null);
    }
    return;
  }
  const todas = dividirEnFilasConSangria(textoAdicional, ancho);
  avisarSiObservacionesNoCaben(todas.length, FILAS_OBSERVACIONES_DISPONIBLES);
  const lineas = todas.slice(0, FILAS_OBSERVACIONES_DISPONIBLES);
  lineas.forEach((linea, i) => marcarCambio(grid, cambios, filaFija + 1 + i, col, linea, { horizontalAlignment: 'LEFT' }));
}

// Ubica el final del checklist YA IMPRESO en la plantilla (bajo "Descripción de los
// procedimientos realizados:") y agrega ahí, en las filas siguientes, cualquier
// procedimiento adicional que el técnico haya escrito (uno por línea). No toca ni
// reescribe los procedimientos que ya vienen impresos en la plantilla.
function agregarProcedimientosAdicionales(grid, cambios, textoAdicional, reemplazarEstandar){
  const label = findCellsWithText(grid, 'Descripción de los procedimientos realizados:')[0];
  if(!label) return;
  // Cada renglón se llena hasta el final de la fila impresa (ancho medido en la hoja real).
  const lineas = dividirEnFilasConSangria(textoAdicional, anchoUtilFila(grid, label.r + 1, label.c) || undefined);

  if(reemplazarEstandar){
    // Correctivo / Diagnóstico: se borran los procedimientos estándar impresos en la plantilla
    // y solo se escribe lo que el técnico puso en "procedimientos adicionales".
    const obs = findCellsWithText(grid, 'OBSERVACIONES')[0];
    const finCaja = obs ? obs.r : label.r + 1 + 12;
    const primera = label.r + 1;
    for(let r = primera; r < finCaja; r++){
      if(grid.filas[r] && normText(grid.filas[r][label.c])) marcarCambio(grid, cambios, r, label.c, '');
    }
    const capacidad = Math.max(1, finCaja - primera);
    const salida = lineas.length <= capacidad ? lineas : lineas.slice(0, capacidad - 1).concat(lineas.slice(capacidad - 1).join(' '));
    salida.forEach((linea, i) => { if(linea) marcarCambio(grid, cambios, primera + i, label.c, linea); });
    return;
  }

  if(!lineas.length) return;
  const LIMITE_FILAS = 60; // resguardo para no recorrer la hoja entera si algo no calza
  let r = label.r + 1;
  let vueltas = 0;
  while((grid.filas[r] && normText(grid.filas[r][label.c])) && vueltas < LIMITE_FILAS){
    r++; vueltas++;
  }
  // Nunca se escribe encima del título OBSERVACIONES
  const obsTit = findCellsWithText(grid, 'OBSERVACIONES')[0];
  if(obsTit && obsTit.r > r){
    const capacidad = obsTit.r - r;
    if(lineas.length > capacidad){ console.warn('Procedimientos: ' + lineas.length + ' filas y solo caben ' + capacidad); try{ showToast('Los procedimientos adicionales no caben completos en el formato: acórtelos o páselos a Observaciones.'); }catch(e){} }
    lineas.slice(0, capacidad).forEach((linea, i) => marcarCambio(grid, cambios, r + i, label.c, linea, { horizontalAlignment: 'LEFT' }));
    return;
  }
  lineas.forEach((linea, i) => marcarCambio(grid, cambios, r + i, label.c, linea));
}

// El formato oficial F-01-P-SM01 no tiene casilla de Repuestos: lo que se escriba en
// "Repuestos utilizados" se agrega al final de las Observaciones con el rótulo "Repuestos:",
// para que salga en el PDF y en la copia en Excel. Si Repuestos está vacío no cambia nada, y
// si ese mismo texto ya está escrito en Observaciones no se repite.
function normalizarParaComparar(t){
  return String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9ñ]+/g, ' ').trim();
}
function textoRepuestos(eq){
  const lineas = String((eq && eq.repuestos) || '').split('\n').map(x => x.trim()).filter(Boolean);
  if(!lineas.length) return '';
  // si el técnico ya empezó con "Repuestos:" no se pone el rótulo dos veces
  lineas[0] = lineas[0].replace(/^repuestos?\s*(utilizados)?\s*[:.-]\s*/i, '');
  // varios renglones (o una lista con viñetas) van seguidos, separados por punto y coma,
  // para no gastar filas del formato
  const items = lineas.map(x => x.replace(/^[*•-]\s*/, '').trim()).filter(Boolean);
  if(!items.length) return '';
  return 'Repuestos: ' + items.map((x, i) => i < items.length - 1 ? x.replace(/[.;,]+$/, '') : x).join('; ');
}
function repuestosYaEnObservaciones(eq){
  const rep = normalizarParaComparar(String((eq && eq.repuestos) || '').replace(/^\s*repuestos?\s*(utilizados)?\s*[:.-]\s*/i, ''));
  if(!rep) return true;
  return normalizarParaComparar(eq && eq.observaciones).includes(rep);
}
function observacionesConRepuestos(eq){
  const obs = String((eq && eq.observaciones) || '').replace(/\s+$/, '');
  const rep = textoRepuestos(eq);
  if(!rep || repuestosYaEnObservaciones(eq)) return obs;
  return obs ? obs + '\n' + rep : rep;
}

// Calcula la lista de cambios (celda + valor nuevo) a partir de los datos capturados.
// No toca nada de formato salvo donde se pide explícitamente (ver "formato" abajo).
// Informe T de tensiómetro digital: misma cabecera que la V7, pero con la tabla de medidas,
// 11 filas de observaciones (filas 51–61) y responsables en la fila 66. Se escriben TODAS
// las celdas variables (también las vacías) porque la plantilla trae un informe de ejemplo.
function calcularCambiosTens(grid, equipo, cliente){
  const cambios = [];
  const IZQ_ABAJO = { horizontalAlignment: 'LEFT', verticalAlignment: 'BOTTOM' };
  const poner = (r, c, v, f) => marcarCambio(grid, cambios, r, c, v == null ? '' : String(v), f);
  poner(5, 4, cliente.fecha || '', IZQ_ABAJO);
  poner(6, 4, cliente.solicitante); poner(7, 4, cliente.personaCargo); poner(8, 4, cliente.contacto, IZQ_ABAJO);
  poner(5, 19, equipo.informeNo);
  poner(20, 16, equipo.ubicacion || 'NI'); poner(21, 2, equipo.marca); poner(21, 16, equipo.serie || 'NI');
  poner(22, 2, equipo.modelo); poner(22, 16, equipo.codigo || 'NI');
  Object.keys(CASILLAS_V7).forEach(k => { const [r, c] = CASILLAS_V7[k]; poner(r, c, ''); });
  if(CASILLAS_V7[equipo.tipoMantenimiento]) marcarCasilla(grid, cambios, equipo.tipoMantenimiento);
  if(equipo.claseFalla === 'Otro') marcarCasilla(grid, cambios, 'OtroFalla');
  else if(CASILLAS_V7[equipo.claseFalla]) marcarCasilla(grid, cambios, equipo.claseFalla);
  marcarCasilla(grid, cambios, equipo.fueraDeServicio ? 'FueraServicioSI' : 'FueraServicioNO');
  marcarCasilla(grid, cambios, equipo.limpiezaInterior ? 'InteriorSI' : 'InteriorNO');
  marcarCasilla(grid, cambios, equipo.limpiezaExterior ? 'ExteriorSI' : 'ExteriorNO');
  agregarCampoDebajo(grid, cambios, 'diagnostico', equipo.diagnostico);
  const meds = equipo.tensMedidas || tensMedidasDefault();
  const CENTRO = { horizontalAlignment: 'CENTER' };
  poner(41, 1, 'EQUIPO PATRÓN', CENTRO);
  poner(41, 9, 'EQUIPO BAJO MEDIDA', CENTRO);
  poner(42, 1, TENS_ENCABEZADO, CENTRO);
  poner(42, 9, TENS_ENCABEZADO, CENTRO);
  meds.slice(0, 6).forEach((m, i) => {
    poner(43 + i, 1, tensCelda(m.pSis, m.pDia, m.pPul), CENTRO);
    poner(43 + i, 9, tensCelda(m.sis, m.dia, m.pul), CENTRO);
  });
  // Filas B:Z del formato T (más anchas que en la V7). Medido sobre un informe real exportado por Google.
  const lineas = dividirEnFilasConSangria(tensObservaciones(equipo), ANCHO_FILA_TENS_PX);
  if(lineas.length > 11){ try{ showToast('Las observaciones no caben completas en el formato: acorte la observación del mantenimiento.'); }catch(e){} }
  for(let i = 0; i < 11; i++) poner(50 + i, 1, lineas[i] || '', lineas[i] ? { horizontalAlignment: 'LEFT' } : null);
  poner(65, 2, equipo.responsable);
  poner(65, 19, equipo.recibeSatisfaccion);
  // fila en blanco entre la tabla de medidas y OBSERVACIONES (se inserta al final, después de escribir)
  // la plantilla no trae el borde izquierdo del marco en A51:A55 (filas de observaciones)
  cambios.push({ bordeIzquierdo: { filaDesde: 50, filaHasta: 55, col: 0 } });
  cambios.push({ insertarFilaAntesDe: 49, alto: 10 });
  return cambios;
}

function calcularCambiosPlantilla(grid, equipo, cliente){
  if(esTipoTens(equipo.tipo)) return calcularCambiosTens(grid, equipo, cliente);
  const cambios = [];
  const IZQ_ABAJO = { horizontalAlignment: 'LEFT', verticalAlignment: 'BOTTOM' };

  marcarCampo(grid, cambios, 'fecha', cliente.fecha, IZQ_ABAJO);
  marcarCampo(grid, cambios, 'solicitante', cliente.solicitante);
  marcarCampo(grid, cambios, 'personaCargo', cliente.personaCargo);
  marcarCampo(grid, cambios, 'contacto', cliente.contacto, IZQ_ABAJO);
  marcarCampo(grid, cambios, 'informeNo', equipo.informeNo);

  marcarCampo(grid, cambios, 'ubicacion', equipo.ubicacion);
  marcarCampo(grid, cambios, 'marca', equipo.marca);
  marcarCampo(grid, cambios, 'serie', equipo.serie);
  marcarCampo(grid, cambios, 'modelo', equipo.modelo);
  marcarCampo(grid, cambios, 'codigo', equipo.codigo);
  if(equipo.tipoMantenimiento === 'Correctivo' || equipo.tipoMantenimiento === 'Diagnóstico'){
    reemplazarCampo(grid, cambios, 'diagnostico', equipo.diagnostico);
  }else{
    agregarCampoDebajo(grid, cambios, 'diagnostico', equipo.diagnostico);
  }

  if(CASILLAS_V7[equipo.tipoMantenimiento]) marcarCasilla(grid, cambios, equipo.tipoMantenimiento);
  if(equipo.claseFalla === 'Otro') marcarCasilla(grid, cambios, 'OtroFalla');
  else if(CASILLAS_V7[equipo.claseFalla]) marcarCasilla(grid, cambios, equipo.claseFalla);

  marcarCasilla(grid, cambios, equipo.fueraDeServicio ? 'FueraServicioSI' : 'FueraServicioNO');
  marcarCasilla(grid, cambios, equipo.limpiezaInterior ? 'InteriorSI' : 'InteriorNO');
  marcarCasilla(grid, cambios, equipo.limpiezaExterior ? 'ExteriorSI' : 'ExteriorNO');

  agregarProcedimientosAdicionales(grid, cambios, equipo.procedimientosAdicionales, equipo.tipoMantenimiento === 'Correctivo' || equipo.tipoMantenimiento === 'Diagnóstico');

  agregarObservacionesAdicionales(grid, cambios, observacionesConRepuestos(equipo), equipo._mantenerObservacionFija);
  marcarCampo(grid, cambios, 'responsable', equipo.responsable);
  marcarCampo(grid, cambios, 'recibeSatisfaccion', equipo.recibeSatisfaccion);

  return cambios;
}

// Aplica los cambios por la API de Sheets, pidiendo explícitamente "fields: userEnteredValue"
// para que solo se toque el contenido de cada celda — el formato original queda intacto.
async function aplicarCambiosEnSheet(spreadsheetId, sheetId, cambios){
  if(!cambios.length) return;
  const inserciones = cambios.filter(c => c.insertarFilaAntesDe != null);
  const bordes = cambios.filter(c => c.bordeIzquierdo);
  cambios = cambios.filter(c => c.insertarFilaAntesDe == null && !c.bordeIzquierdo);
  const requests = cambios.map(cambio => {
    const celda = { userEnteredValue: { stringValue: cambio.value } };
    let fields = 'userEnteredValue';
    if(cambio.formato){
      celda.userEnteredFormat = {};
      ['horizontalAlignment','verticalAlignment','wrapStrategy'].forEach(k => {
        if(cambio.formato[k]){ celda.userEnteredFormat[k] = cambio.formato[k]; fields += ',userEnteredFormat.' + k; }
      });
      if(cambio.formato.fontSize){ celda.userEnteredFormat.textFormat = { fontSize: cambio.formato.fontSize }; fields += ',userEnteredFormat.textFormat.fontSize'; }
    }
    return {
      updateCells: {
        range: {
          sheetId,
          startRowIndex: cambio.r, endRowIndex: cambio.r + 1,
          startColumnIndex: cambio.c, endColumnIndex: cambio.c + 1
        },
        rows: [{ values: [celda] }],
        fields
      }
    };
  });
  bordes.forEach(b => {
    const x = b.bordeIzquierdo;
    requests.push({ updateBorders: { range: { sheetId, startRowIndex: x.filaDesde, endRowIndex: x.filaHasta, startColumnIndex: x.col, endColumnIndex: x.col + 1 },
      left: { style: 'SOLID', width: 1, color: { red: 0, green: 0, blue: 0 } } } });
  });
  // filas nuevas al final, de abajo hacia arriba, para no correr las celdas ya escritas
  inserciones.sort((a, b) => b.insertarFilaAntesDe - a.insertarFilaAntesDe).forEach(f => {
    const rango = { sheetId, dimension: 'ROWS', startIndex: f.insertarFilaAntesDe, endIndex: f.insertarFilaAntesDe + 1 };
    // hereda el formato de la fila de arriba (marco del formulario en A y AA:AB) y se limpia B:Z
    requests.push({ insertDimension: { range: rango, inheritFromBefore: true } });
    requests.push({ updateDimensionProperties: { range: rango, properties: { pixelSize: f.alto || 10 }, fields: 'pixelSize' } });
    requests.push({ repeatCell: { range: { sheetId, startRowIndex: f.insertarFilaAntesDe, endRowIndex: f.insertarFilaAntesDe + 1, startColumnIndex: 1, endColumnIndex: 26 }, cell: { userEnteredFormat: {} }, fields: 'userEnteredFormat' } });
  });
  const res = await fetch('https://sheets.googleapis.com/v4/spreadsheets/' + spreadsheetId + ':batchUpdate', {
    method: 'POST',
    headers: Object.assign({ 'Content-Type': 'application/json' }, driveHeaders()),
    body: JSON.stringify({ requests })
  });
  if(!res.ok) throw new Error('No se pudieron escribir los datos en la hoja (HTTP ' + res.status + ')');
}

// Normaliza texto para comparar nombres de cliente sin que importen tildes,
// mayúsculas/minúsculas ni espacios de más (ej. "Clínica CES" = "clinica ces").
function normNombre(s){
  return String(s || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[.,]/g, '')                 // "S.A." = "SA", "LTDA." = "LTDA"
    .trim().toLowerCase().replace(/\s+/g, ' ');
}

// Busca dentro de MANTENIMIENTOS una carpeta cuyo nombre coincida con el del cliente
// (sin importar mayúsculas/minúsculas, tildes ni espacios de más, ya que tus carpetas
// existentes no siguen un mismo formato — "UCIS DE COLOMBIA", "Clinica CES", etc.). Si
// no existe ninguna con ese nombre, crea una nueva para ese cliente.
async function encontrarOCrearCarpetaCliente(nombreCliente, raizId){
  const raiz = raizId || CONFIG.MANTENIMIENTOS_FOLDER_ID;
  const nombre = (nombreCliente || '').trim();
  if(!nombre) return raiz;

  const q = "mimeType = 'application/vnd.google-apps.folder' and '" + raiz + "' in parents and trashed = false";
  const res = await fetch('https://www.googleapis.com/drive/v3/files?q=' + encodeURIComponent(q) + '&pageSize=1000&fields=files(id,name)', {
    headers: driveHeaders()
  });
  if(!res.ok) throw new Error('No se pudo buscar la carpeta del cliente (HTTP ' + res.status + ')');
  const data = await res.json();
  const objetivo = normNombre(nombre);
  const exacta = (data.files || []).find(f => normNombre(f.name) === objetivo);
  if(exacta) return exacta.id;

  const createRes = await fetch('https://www.googleapis.com/drive/v3/files', {
    method: 'POST',
    headers: Object.assign({ 'Content-Type': 'application/json' }, driveHeaders()),
    body: JSON.stringify({
      name: nombre,
      mimeType: 'application/vnd.google-apps.folder',
      parents: [raiz]
    })
  });
  if(!createRes.ok) throw new Error('No se pudo crear la carpeta del cliente (HTTP ' + createRes.status + ')');
  const created = await createRes.json();
  await crearSubcarpetasBase(created.id);
  return created.id;
}

// Tensiómetros (informes T): MANTENIMIENTOS › TENSIOMETROS DIGITALES › MARCA › Cliente.
// La marca se busca entre las carpetas que ya existen; si no coincide con ninguna, va a "OTROS".
async function carpetaTensMarca(marca){
  const raiz = await encontrarOCrearSubcarpeta(CONFIG.MANTENIMIENTOS_FOLDER_ID, 'TENSIOMETROS DIGITALES');
  const q = "mimeType = 'application/vnd.google-apps.folder' and '" + raiz + "' in parents and trashed = false";
  const res = await fetch('https://www.googleapis.com/drive/v3/files?q=' + encodeURIComponent(q) + '&pageSize=1000&fields=files(id,name)', { headers: driveHeaders() });
  if(!res.ok) throw new Error('No se pudo leer TENSIOMETROS DIGITALES (HTTP ' + res.status + ')');
  const carpetas = ((await res.json()).files || []).filter(f => normNombre(f.name) !== 'otros');
  const m = normNombre(marca);
  const palabras = m.split(' ').filter(w => w.length >= 3);
  const f = m && (carpetas.find(c => normNombre(c.name) === m)
    || carpetas.find(c => palabras.includes(normNombre(c.name)))
    || carpetas.find(c => normNombre(c.name).split(' ').includes(palabras[0])));
  return f ? f.id : encontrarOCrearSubcarpeta(raiz, 'OTROS');
}
async function carpetaClienteDe(eq){
  if(eq && esTipoTens(eq.tipo)) return encontrarOCrearCarpetaCliente(state.cliente.nombre, await carpetaTensMarca(eq.marca));
  return encontrarOCrearCarpetaCliente(state.cliente.nombre);
}

// Si la carpeta del cliente ya tiene una subcarpeta "Reportes" (como suele pasar en las
// carpetas organizadas de siempre, junto a "Entrega documentos" / "Hojas de vida"), los
// informes se guardan ahí en vez de sueltos en la raíz de la carpeta del cliente.
async function usarSubcarpetaReportesSiExiste(carpetaClienteId){
  const q = "name contains 'Reporte' and mimeType = 'application/vnd.google-apps.folder' and '" + carpetaClienteId + "' in parents and trashed = false";
  const res = await fetch('https://www.googleapis.com/drive/v3/files?q=' + encodeURIComponent(q) + '&fields=files(id,name)', {
    headers: driveHeaders()
  });
  if(!res.ok) return carpetaClienteId; // si falla la búsqueda, no bloquea: se usa la raíz
  const data = await res.json();
  const reportes = (data.files || [])[0];
  return reportes ? reportes.id : carpetaClienteId;
}

// A diferencia de "Reportes" (que solo se usa si ya existe), esta SIEMPRE deja el
// archivo dentro de la subcarpeta indicada — si no existe todavía dentro de la
// carpeta elegida, se crea sola, sin preguntar.
const cacheSubcarpetas = {};
// Toma el primer número que aparezca en el "Informe No." (por ejemplo, de "9015-26"
// toma 9015) para decidir si es par o impar — el guion y lo que venga después
// (como el año) no cuenta para esto. Si no hay ningún número, se asume impar.
function numeroReporteEsImpar(informeNo){
  const m = /\d+/.exec(String(informeNo || ''));
  if(!m) return true;
  return parseInt(m[0], 10) % 2 !== 0;
}

// Nombre del mes (en español, con mayúscula inicial) según la fecha de la visita —
// así los reportes quedan organizados por el mes en que se hizo el mantenimiento,
// no por el día exacto en que se generó el archivo.
const APP_VERSION = '2026.12.13-a';
function carpetaTecnicoDe(eq){
  return parseInformeCD(eq.informeNo)
    ? (/evelyn/i.test(eq.responsable || '') ? 'Evelyn' : 'Ramiro')
    : (numeroReporteEsImpar(eq.informeNo) ? 'Ramiro' : 'Evelyn');
}
function rutaInformeTexto(eq){
  if(esTipoTens(eq.tipo)) return 'TENSIOMETROS DIGITALES › ' + (String(eq.marca || '').toUpperCase() || 'MARCA') + ' (u OTROS)' + ' › Cliente › Reportes › ' + nombreAnioVisita() + ' › ' + nombreMesVisita();
  return 'Reportes › ' + nombreAnioVisita() + ' › ' + nombreMesVisita() + ' › ' + carpetaTecnicoDe(eq);
}
function nombreAnioVisita(){
  const m = /^(\d{4})-/.exec(state.cliente.fecha || '');
  return m ? m[1] : String(new Date().getFullYear());
}

function nombreMesVisita(){
  const meses = ['Enero','Febrero','Marzo','Abril','Mayo','Junio','Julio','Agosto','Septiembre','Octubre','Noviembre','Diciembre'];
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(state.cliente.fecha || '');
  if(!m) return meses[new Date().getMonth()];
  return meses[parseInt(m[2],10) - 1];
}

async function encontrarOCrearSubcarpeta(carpetaPadreId, nombreSubcarpeta){
  const clave = carpetaPadreId + '|' + nombreSubcarpeta;
  if(cacheSubcarpetas[clave]) return cacheSubcarpetas[clave];

  const q = "name = '" + nombreSubcarpeta + "' and mimeType = 'application/vnd.google-apps.folder' and '" + carpetaPadreId + "' in parents and trashed = false";
  const res = await fetch('https://www.googleapis.com/drive/v3/files?q=' + encodeURIComponent(q) + '&fields=files(id,name)', {
    headers: driveHeaders()
  });
  if(!res.ok) throw new Error('No se pudo buscar la subcarpeta "' + nombreSubcarpeta + '" (HTTP ' + res.status + ')');
  const data = await res.json();
  let existente = (data.files || [])[0];
  if(!existente){
    // Respaldo: mismo nombre sin importar mayúsculas, tildes o espacios de más
    // (ej. "Entrega Documentos" = "Entrega documentos").
    const q2 = "mimeType = 'application/vnd.google-apps.folder' and '" + carpetaPadreId + "' in parents and trashed = false";
    const res2 = await fetch('https://www.googleapis.com/drive/v3/files?q=' + encodeURIComponent(q2) + '&pageSize=1000&fields=files(id,name)', { headers: driveHeaders() });
    if(res2.ok){
      const d2 = await res2.json();
      existente = (d2.files || []).find(f => normNombre(f.name) === normNombre(nombreSubcarpeta));
    }
  }
  if(existente){
    cacheSubcarpetas[clave] = existente.id;
    return existente.id;
  }

  const createRes = await fetch('https://www.googleapis.com/drive/v3/files', {
    method: 'POST',
    headers: Object.assign({ 'Content-Type': 'application/json' }, driveHeaders()),
    body: JSON.stringify({
      name: nombreSubcarpeta,
      mimeType: 'application/vnd.google-apps.folder',
      parents: [carpetaPadreId]
    })
  });
  if(!createRes.ok) throw new Error('No se pudo crear la subcarpeta "' + nombreSubcarpeta + '" (HTTP ' + createRes.status + ')');
  const creada = await createRes.json();
  cacheSubcarpetas[clave] = creada.id;
  return creada.id;
}

async function exportarComoPdf(sheetsFileId, sheetId, nombreResponsable, formatoT){
  // Se usa el exportador directo de Sheets (no el de Drive) porque permite indicar con
  // "gid" cuál hoja exportar — así el PDF trae solo "PRIMERA", no ANEXO ni las otras
  // pestañas que también tiene el archivo. El tamaño carta y el ajuste a una página se
  // piden explícitos aquí (no basta con haberlo configurado en el Excel: al exportar,
  // Google no siempre respeta esa configuración guardada).
  const params = new URLSearchParams({
    format: 'pdf',
    gid: sheetId,
    size: 'letter',
    portrait: 'true',
    fitw: 'true',
    fith: 'true',
    scale: '4',
    top_margin: '0.25',
    bottom_margin: '0.25',
    left_margin: '0.25',
    right_margin: '0.25',
    gridlines: 'false',
    printtitle: 'false',
    sheetnames: 'false',
    pagenumbers: 'false'
  });
  // El formato T es más alto: al ajustarse a la página queda más angosto, así que se centra
  if(formatoT) params.set('horizontal_alignment', 'CENTER');
  const url = 'https://docs.google.com/spreadsheets/d/' + sheetsFileId + '/export?' + params.toString();
  const res = await fetch(url, { headers: driveHeaders() });
  if(!res.ok) throw new Error('No se pudo exportar a PDF (HTTP ' + res.status + ')');
  const bytesOriginales = await res.arrayBuffer();
  return await pegarLogoFirmaSello(bytesOriginales, nombreResponsable, formatoT);
}

/* ============== FIRMAS Y SELLO (privados) ==============
   Las firmas manuscritas y el sello ya NO van en el código, porque el repositorio de GitHub es público.
   Están en una carpeta privada del Drive de la empresa. La app las baja la primera vez que se conecta a
   Google y las guarda en este dispositivo para poder usarlas después, también sin internet. */
const PRIV_IDS = { firmaRamiro: '1yS-mTAkM786xQISPUrCo4doz4TccJBZ0', firmaEvelyn: '1gRg1HHag5ThNUfhGxQKsBbbzVKgzbapM', sello: '1Qugqlrsl9QyAFweOE4iPNoA54Abofykm' };
const PRIV_KEY = 'rep_priv_img_v1';
let PRIV = (() => { try{ return JSON.parse(localStorage.getItem(PRIV_KEY)) || {}; }catch(e){ return {}; } })();
const privListas = () => Object.keys(PRIV_IDS).every(k => typeof PRIV[k] === 'string' && PRIV[k].startsWith('data:image/'));
let privCargando = null;
function cargarPrivadas(forzar){
  if(privListas() && !forzar) return Promise.resolve(true);
  if(!state.driveToken) return Promise.resolve(false);
  if(privCargando) return privCargando;
  privCargando = (async () => {
    try{
      for(const k of Object.keys(PRIV_IDS)){
        if(PRIV[k] && !forzar) continue;
        const r = await fetch('https://www.googleapis.com/drive/v3/files/' + PRIV_IDS[k] + '?alt=media&supportsAllDrives=true', { headers: { Authorization: 'Bearer ' + state.driveToken } });
        if(!r.ok) throw new Error('HTTP ' + r.status);
        const blob = await r.blob();
        PRIV[k] = await new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result).replace(/^data:[^;]*;/, 'data:image/png;')); fr.onerror = rej; fr.readAsDataURL(blob); });
      }
      try{ localStorage.setItem(PRIV_KEY, JSON.stringify(PRIV)); }catch(e){}
    }catch(e){ console.warn('firmas privadas', e); }
    privCargando = null;
    return privListas();
  })();
  return privCargando;
}
// Plantillas que llevan firma o sello dentro (acta y tensiómetro con toma de medidas): tampoco viajan ya
// con la app. Se bajan de la misma carpeta privada y quedan guardadas en el dispositivo (Cache 'rep-priv-…').
const PLANT_IDS = { 'plantilla-acta.docx': '1HhL6ma1F6x_-kFsiTzALgFUb4y_54ijT', 'plantilla-tensiometro-medidas.xlsx': '1O-HMacljWVWJeVTH9J2GzSzWEuU1r8Cl' };
const PLANT_CACHE = 'rep-priv-plantillas-v1';
async function plantillaPrivadaBytes(nombre, soloPrecarga){
  const clave = 'https://privado.local/' + nombre;
  let cache = null;
  try{ cache = await caches.open(PLANT_CACHE); const g = await cache.match(clave); if(g){ return soloPrecarga ? null : g.arrayBuffer(); } }catch(e){}
  if(!state.driveToken){ if(soloPrecarga) return null; throw new Error('conéctese a Google Drive una vez para bajar la plantilla (' + nombre + ')'); }
  const r = await fetch('https://www.googleapis.com/drive/v3/files/' + PLANT_IDS[nombre] + '?alt=media&supportsAllDrives=true', { headers: { Authorization: 'Bearer ' + state.driveToken } });
  if(!r.ok){ if(soloPrecarga) return null; throw new Error('no se pudo bajar la plantilla ' + nombre + ' desde Drive (HTTP ' + r.status + ')'); }
  const bytes = await r.arrayBuffer();
  try{ if(cache) await cache.put(clave, new Response(bytes.slice(0))); }catch(e){}
  return bytes;
}
function precargarPrivado(){
  cargarPrivadas();
  Object.keys(PLANT_IDS).forEach(n => { plantillaPrivadaBytes(n, true).catch(() => {}); });
}
async function exigirPrivadas(){
  if(await cargarPrivadas()) return;
  throw new Error('no se pudieron bajar las firmas y el sello desde Drive. Conéctese con la cuenta de la empresa e intente de nuevo');
}

function base64ADatos(dataUri){
  const base64 = dataUri.split(',')[1];
  const binario = atob(base64);
  const bytes = new Uint8Array(binario.length);
  for(let i = 0; i < binario.length; i++) bytes[i] = binario.charCodeAt(i);
  return bytes;
}

// Los dos técnicos que hacen el mantenimiento y sus firmas ya preparadas. Se
// reconocen por nombre (sin importar tildes/mayúsculas) contra lo que se haya
// escrito en "Responsable(s) ejecución"; si no coincide con ninguno, no se pega
// ninguna firma ahí (para no poner una firma que no corresponde).
const FIRMAS_TECNICOS = [
  { nombre: 'ramiro a. diaz', b64: () => PRIV.firmaRamiro },
  { nombre: 'ramiro diaz', b64: () => PRIV.firmaRamiro },
  { nombre: 'ramiro', b64: () => PRIV.firmaRamiro },
  { nombre: 'evelyn ramos', b64: () => PRIV.firmaEvelyn },
  { nombre: 'evelyn', b64: () => PRIV.firmaEvelyn }
];

function buscarFirmaTecnico(nombre){
  const clave = normNombre(nombre || '');
  if(!clave) return null;
  const encontrado = FIRMAS_TECNICOS.find(t => clave.includes(t.nombre) || t.nombre.includes(clave));
  return encontrado ? encontrado.b64() : null;
}
// ¿El nombre corresponde a un técnico con firma? (no depende de que la imagen ya se haya bajado)
function esTecnicoConFirma(nombre){
  const clave = normNombre(nombre || '');
  return !!clave && FIRMAS_TECNICOS.some(t => clave.includes(t.nombre) || t.nombre.includes(clave));
}

// La conversión de Excel a Google Sheets (necesaria para poder llenar los datos)
// termina dañando cómo se ven el logo, la firma y el sello, y a veces también el
// tamaño de la página — sin importar qué tan bien esté armado el Excel original. En
// vez de seguir peleando con esa conversión, se deja que Google solo se encargue del
// texto (que sí hace bien), se fuerza el tamaño carta directamente en el PDF, y el
// logo/firma/sello se pegan aparte, como imágenes ya preparadas, directo encima.
async function pegarLogoFirmaSello(bytesOriginalesPdf, nombreResponsable, formatoT){
  const { PDFDocument } = PDFLib;
  const pdfDoc = await PDFDocument.load(bytesOriginalesPdf);
  const pagina = pdfDoc.getPages()[0];

  // Las posiciones de abajo están calculadas para una página carta perfecta
  // (612x792 puntos). Si Google entrega la página en otro tamaño, en vez de usar
  // page.scale() (que puede descuadrar dónde caen los dibujos agregados después),
  // se reescala cada posición a mano — así siempre coinciden, sin sorpresas.
  const ANCHO_CARTA = 612, ALTO_CARTA = 792; // 8.5x11" en puntos
  const { width: anchoActual, height: altoActual } = pagina.getSize();
  const sx = anchoActual / ANCHO_CARTA;
  const sy = altoActual / ALTO_CARTA;
  let pos = (x, y, w, h) => ({ x: x * sx, y: y * sy, width: w * sx, height: h * sy });
  if(formatoT){
    // El formato T tiene 70 filas (la V7, 65): al ajustarse a la página queda al 92,3 %.
    // Lo de arriba (logo) se ancla al borde superior y las firmas al inferior.
    const k = 0.7759 / 0.8406, M = 18, TOP = 774;
    const base = pos;
    pos = (x, y, w, h) => {
      // contenido centrado en la hoja: ancho 622,5 pt × escala 0,770 (70 filas + la fila en blanco) → margen extra de 48 pt
      const DX = (576 - 622.5 * 0.7700) / 2;
      // el logo (arriba) se corre 28 pt a la izquierda para quedar centrado en su casilla (medido en un informe real)
      const nx = M + DX + (x - M) * k - (y > 400 ? 28 : 0), nw = w * k, nh = h * k;
      // las firmas y el sello bajan 30 pt para quedar sobre la línea "Firma(s)" (medido en un informe real)
      const ny = y > 400 ? TOP - (TOP - (y + h)) * k - nh : M + (y - M) * k - 30;
      return base(nx, ny, nw, nh);
    };
  }

  const logoImg = await pdfDoc.embedJpg(base64ADatos(LOGO_INTELMEDICA_B64));
  pagina.drawImage(logoImg, pos(43, 737, 134, 34));

  await exigirPrivadas();
  const selloImg = await pdfDoc.embedPng(base64ADatos(PRIV.sello));
  pagina.drawImage(selloImg, pos(208, 66, 88, 31));

  const firmaCoordinadorImg = await pdfDoc.embedPng(base64ADatos(PRIV.firmaRamiro));
  pagina.drawImage(firmaCoordinadorImg, pos(310, 65, 62, 38));

  // Firma de quien ejecutó el mantenimiento, bajo "Responsable(s) ejecución" — misma
  // fila que la del coordinador, corrida a la columna de la izquierda (la distancia
  // entre ambas columnas se midió directo sobre un informe real).
  const firmaResponsableB64 = buscarFirmaTecnico(nombreResponsable);
  if(firmaResponsableB64){
    const firmaResponsableImg = await pdfDoc.embedPng(base64ADatos(firmaResponsableB64));
    pagina.drawImage(firmaResponsableImg, pos(131.6, 65, 62, 38));
  }

  const bytesFinal = await pdfDoc.save();
  return new Blob([bytesFinal], { type: 'application/pdf' });
}

const MIME_XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

async function exportarComoXlsx(sheetsFileId){
  const res = await fetch('https://www.googleapis.com/drive/v3/files/' + sheetsFileId + '/export?mimeType=' + encodeURIComponent(MIME_XLSX), {
    headers: driveHeaders()
  });
  if(!res.ok) throw new Error('No se pudo exportar a Excel (HTTP ' + res.status + ')');
  return res.blob();
}

async function subirArchivoBinario(blob, filename, mimeType, parentId){
  const metadata = { name: filename, parents: [parentId] };
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  form.append('file', blob, filename);
  const res = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart', {
    method: 'POST', headers: driveHeaders(), body: form
  });
  if(!res.ok) throw new Error('No se pudo subir el archivo Excel (HTTP ' + res.status + ')');
  return res.json();
}

// Archivos del informe anterior de este equipo: los que quedaron guardados la última vez
// (ids recordados) y, para informes generados antes de esta versión, los que tengan el
// mismo nombre en las mismas carpetas. Nunca incluye los archivos recién creados.
async function archivosInformeAnterior(eq, nombre, carpetaPdfId, carpetaMesId, excluir){
  const ids = new Map();
  const prev = eq.informeArchivos || {};
  [prev.pdfId, prev.xlsxId].filter(Boolean).forEach(id => ids.set(id, { id }));
  const buscar = async (archivo, carpeta) => {
    const q = "name = '" + archivo.replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "' and '" + carpeta + "' in parents and trashed = false";
    const res = await fetch('https://www.googleapis.com/drive/v3/files?q=' + encodeURIComponent(q) + '&fields=files(id,name)&supportsAllDrives=true&includeItemsFromAllDrives=true', { headers: driveHeaders() });
    if(!res.ok) return;
    ((await res.json()).files || []).forEach(f => ids.set(f.id, f));
  };
  if(eq.informeOficialGenerado){
    await buscar(nombre + '.pdf', carpetaPdfId);
    await buscar(nombre + '.xlsx', carpetaMesId);
  }
  excluir.forEach(id => ids.delete(id));
  return [...ids.values()];
}

async function enviarAPapelera(fileId){
  const res = await fetch('https://www.googleapis.com/drive/v3/files/' + fileId + '?supportsAllDrives=true', {
    method: 'PATCH', headers: Object.assign({ 'Content-Type': 'application/json' }, driveHeaders()), body: JSON.stringify({ trashed: true })
  });
  return res.ok;
}

async function eliminarArchivo(fileId){
  try{
    await fetch('https://www.googleapis.com/drive/v3/files/' + fileId, { method: 'DELETE', headers: driveHeaders() });
  }catch(e){ /* si falla la limpieza no es grave, el informe ya quedó guardado */ }
}

/* ============== SINCRONIZACIÓN ENTRE DISPOSITIVOS (vía Google Drive) ==============
   Antes cada celular/PC guardaba su progreso solo en su propio navegador (localStorage),
   así que un informe empezado en el iPhone no se veía en el PC. Ahora, cuando hay Drive
   conectado, el progreso (cliente actual + equipos agregados) se guarda también en un
   archivo en Drive, y cada dispositivo revisa ese archivo al conectar para ofrecer traer
   lo más reciente. */
// Tensiómetros y mantenimiento son visitas distintas: cada modo tiene su propio archivo de
// sincronización, para que la visita de uno nunca aparezca (ni se mezcle) en el otro.
const SESION_SYNC_NOMBRE = MODO_TENS ? 'Sesion_App_TENS_NO_BORRAR.json' : 'Sesion_App_NO_BORRAR.json';
let sesionSyncIdCache = null;

async function obtenerOCrearArchivoSesion(){
  if(sesionSyncIdCache) return sesionSyncIdCache;
  const q = "name = '" + SESION_SYNC_NOMBRE + "' and '" + CONFIG.MANTENIMIENTOS_FOLDER_ID + "' in parents and trashed = false";
  const res = await fetch('https://www.googleapis.com/drive/v3/files?q=' + encodeURIComponent(q) + '&orderBy=modifiedTime desc&fields=files(id,name)', { headers: driveHeaders() });
  if(!res.ok) throw new Error('No se pudo buscar el archivo de sincronización (HTTP ' + res.status + ')');
  const data = await res.json();
  if(data.files && data.files.length){
    // Si por alguna razón llegara a haber más de uno con el mismo nombre, se usa
    // siempre el modificado más recientemente (gracias al orderBy de arriba) — así
    // nunca se lee ni se escribe por error en una copia vieja.
    sesionSyncIdCache = data.files[0].id;
    return sesionSyncIdCache;
  }

  const metadata = { name: SESION_SYNC_NOMBRE, parents: [CONFIG.MANTENIMIENTOS_FOLDER_ID] };
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  form.append('file', new Blob([JSON.stringify({ cliente: defaultCliente(), equipos: [], actualizadoEn: 0 })], { type: 'application/json' }));
  const createRes = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart', {
    method: 'POST', headers: driveHeaders(), body: form
  });
  if(!createRes.ok) throw new Error('No se pudo crear el archivo de sincronización (HTTP ' + createRes.status + ')');
  const created = await createRes.json();
  sesionSyncIdCache = created.id;
  return sesionSyncIdCache;
}

async function empujarEstadoADrive(){
  if(!state.driveToken) return;
  const id = await obtenerOCrearArchivoSesion();
  const payload = { cliente: state.cliente, equipos: state.equipos, consecutivo: state.consecutivo || null, actualizadoEn: Date.now() };
  await fetch('https://www.googleapis.com/upload/drive/v3/files/' + id + '?uploadType=media', {
    method: 'PATCH',
    headers: Object.assign({ 'Content-Type': 'application/json' }, driveHeaders()),
    body: JSON.stringify(payload)
  });
  state._localUpdatedAt = payload.actualizadoEn;

  // Además de la sesión "actual" (para continuar en otro dispositivo), se guarda un
  // registro del último mantenimiento DE ESTE CLIENTE en particular — así, cuando se
  // vuelva a entrar a ese mismo cliente más adelante, se puede ofrecer continuar con
  // lo que faltó (informes o acta pendientes) en vez de empezar de cero.
  if(state.cliente.nombre && state.equipos.length){
    try{ await guardarUltimoMantenimientoCliente(state.cliente.nombre, state.equipos); }catch(e){ /* no bloquea el guardado principal */ }
  }
}

function nombreArchivoMantenimientoCliente(nombreCliente){
  return 'Ultimo_Mantenimiento_' + normNombre(nombreCliente).replace(/[^a-z0-9]+/g, '_') + '.json';
}

async function guardarUltimoMantenimientoCliente(nombreCliente, equipos){
  const nombreArchivo = nombreArchivoMantenimientoCliente(nombreCliente);
  const q = "name = '" + nombreArchivo + "' and '" + CONFIG.MANTENIMIENTOS_FOLDER_ID + "' in parents and trashed = false";
  const res = await fetch('https://www.googleapis.com/drive/v3/files?q=' + encodeURIComponent(q) + '&orderBy=modifiedTime desc&fields=files(id)', { headers: driveHeaders() });
  if(!res.ok) throw new Error('No se pudo buscar el registro de último mantenimiento (HTTP ' + res.status + ')');
  const data = await res.json();
  const payload = JSON.stringify({ cliente: nombreCliente, equipos, actualizadoEn: Date.now() });
  const existente = (data.files || [])[0];

  if(existente){
    await fetch('https://www.googleapis.com/upload/drive/v3/files/' + existente.id + '?uploadType=media', {
      method: 'PATCH',
      headers: Object.assign({ 'Content-Type': 'application/json' }, driveHeaders()),
      body: payload
    });
  }else{
    const metadata = { name: nombreArchivo, parents: [CONFIG.MANTENIMIENTOS_FOLDER_ID] };
    const form = new FormData();
    form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
    form.append('file', new Blob([payload], { type: 'application/json' }));
    await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart', {
      method: 'POST', headers: driveHeaders(), body: form
    });
  }
}

// Devuelve el último mantenimiento guardado para este cliente (o null si nunca se ha
// guardado uno, o si no hay Drive conectado).
async function cargarUltimoMantenimientoCliente(nombreCliente){
  if(!state.driveToken) return null;
  const nombreArchivo = nombreArchivoMantenimientoCliente(nombreCliente);
  const q = "name = '" + nombreArchivo + "' and '" + CONFIG.MANTENIMIENTOS_FOLDER_ID + "' in parents and trashed = false";
  const res = await fetch('https://www.googleapis.com/drive/v3/files?q=' + encodeURIComponent(q) + '&orderBy=modifiedTime desc&fields=files(id)', { headers: driveHeaders() });
  if(!res.ok) return null;
  const data = await res.json();
  const archivo = (data.files || [])[0];
  if(!archivo) return null;
  const contenidoRes = await fetch('https://www.googleapis.com/drive/v3/files/' + archivo.id + '?alt=media', { headers: driveHeaders() });
  if(!contenidoRes.ok) return null;
  try{ return await contenidoRes.json(); }catch(e){ return null; }
}

// Al entrar a un cliente que ya tiene un mantenimiento guardado, se pregunta si se
// quiere seguir con ese (para completar lo que falte: informes o acta pendientes) o
// si es una visita nueva. Si se elige continuar, se traen los equipos de esa vez —
// cada uno conserva la insignia de "Ya generado" según cómo haya quedado entonces.
async function ofrecerContinuarUltimoMantenimiento(nombreCliente){
  const ultimo = await cargarUltimoMantenimientoCliente(nombreCliente);
  if(!ultimo || !ultimo.equipos || !ultimo.equipos.length) return;
  const continuar = confirm(
    'Ya hay un mantenimiento guardado para "' + nombreCliente + '" (' + ultimo.equipos.length + ' equipo(s)).\n\n' +
    'Aceptar = continuar ese mismo mantenimiento (para completar informes o el acta que hayan quedado pendientes).\n' +
    'Cancelar = es una visita nueva (empieza sin esos equipos).'
  );
  if(continuar){
    state.equipos = ultimo.equipos;
    state.draft = null;
    state.editingId = null;
    saveState();
    render();
    showToast('Se cargó el último mantenimiento de este cliente.');
  }
}

async function traerEstadoDeDrive(){
  const id = await obtenerOCrearArchivoSesion();
  const res = await fetch('https://www.googleapis.com/drive/v3/files/' + id + '?alt=media', { headers: driveHeaders() });
  if(!res.ok) throw new Error('No se pudo leer el estado remoto (HTTP ' + res.status + ')');
  return res.json();
}

// Se llama justo después de conectar Drive: si hay una visita más reciente guardada
// desde otro dispositivo, se ofrece traerla (nunca se reemplaza sin preguntar).
async function revisarSincronizacionRemota(){
  if(!state.driveToken) return;
  try{
    const remoto = await traerEstadoDeDrive();
    const remotoTs = remoto.actualizadoEn || 0;
    const localTs = state._localUpdatedAt || 0;
    // El consecutivo de informes se comparte entre dispositivos: 
    if(remoto.consecutivo){
      fusionarConsecutivoRemoto(remoto.consecutivo);
      saveState();
    }
    await actualizarInformesUsados();
    const remotoTieneAlgo = (remoto.cliente && remoto.cliente.nombre) || (remoto.equipos && remoto.equipos.length);
    // Si hay una visita en curso más reciente (de este dispositivo o de otro), se
    // pregunta al entrar si se quiere continuar con esos equipos o empezar una
    // visita nueva — la pantalla ya arrancó en blanco, así que "no" simplemente la
    // deja así.
    if(remotoTieneAlgo && remotoTs > localTs + 5000){
      const cantidad = (remoto.equipos && remoto.equipos.length) || 0;
      const continuar = confirm(
        'Hay una visita en curso para "' + (remoto.cliente && remoto.cliente.nombre ? remoto.cliente.nombre : 'un cliente') + '" (' + cantidad + ' equipo(s)).\n\n' +
        'Aceptar = continuar con el ingreso de esos equipos.\n' +
        'Cancelar = iniciar una visita nueva.'
      );
      if(continuar){
        aplicandoEstadoRemoto = true;
        state.cliente = remoto.cliente || defaultCliente();
        state.equipos = remoto.equipos || [];
        state.draft = null;
        state.editingId = null;
        state._localUpdatedAt = remotoTs;
        aplicandoEstadoRemoto = false;
        saveState();
        goTo('cliente');
        showToast('Se continuó la visita en curso.');
      }
    }
  }catch(e){ /* si falla la revisión, no se interrumpe el uso normal de la app */ }
}

/* ============== BASE DE CLIENTES (Google Sheets: Clientes + Historial) ============== */
const BASE_CLIENTES_NOMBRE = 'Base de Clientes - Intelmedica';
let baseClientesIdCache = null;

async function obtenerOCrearBaseClientes(){
  if(baseClientesIdCache) return baseClientesIdCache;

  const q = "name = '" + BASE_CLIENTES_NOMBRE + "' and mimeType = 'application/vnd.google-apps.spreadsheet' and '" + CONFIG.MANTENIMIENTOS_FOLDER_ID + "' in parents and trashed = false";
  const res = await fetch('https://www.googleapis.com/drive/v3/files?q=' + encodeURIComponent(q) + '&fields=files(id,name)', { headers: driveHeaders() });
  if(!res.ok) throw new Error('No se pudo buscar la base de clientes (HTTP ' + res.status + ')');
  const data = await res.json();
  if(data.files && data.files.length){
    baseClientesIdCache = data.files[0].id;
    return baseClientesIdCache;
  }

  // No existe todavía: se crea con sus dos pestañas y encabezados.
  const createRes = await fetch('https://sheets.googleapis.com/v4/spreadsheets', {
    method: 'POST',
    headers: Object.assign({ 'Content-Type': 'application/json' }, driveHeaders()),
    body: JSON.stringify({
      properties: { title: BASE_CLIENTES_NOMBRE },
      sheets: [{ properties: { title: 'Clientes' } }, { properties: { title: 'Historial' } }]
    })
  });
  if(!createRes.ok) throw new Error('No se pudo crear la base de clientes (HTTP ' + createRes.status + ')');
  const created = await createRes.json();
  const id = created.spreadsheetId;

  await fetch('https://sheets.googleapis.com/v4/spreadsheets/' + id + '/values/Clientes!A1:E1?valueInputOption=RAW', {
    method: 'PUT',
    headers: Object.assign({ 'Content-Type': 'application/json' }, driveHeaders()),
    body: JSON.stringify({ values: [['Nombre', 'Solicitante', 'Persona a Cargo', 'Contacto', 'Última visita']] })
  });
  await fetch('https://sheets.googleapis.com/v4/spreadsheets/' + id + '/values/Historial!A1:F1?valueInputOption=RAW', {
    method: 'PUT',
    headers: Object.assign({ 'Content-Type': 'application/json' }, driveHeaders()),
    body: JSON.stringify({ values: [['Fecha', 'Cliente', 'Equipo', 'Informe No.', 'Excel', 'PDF']] })
  });

  // Mover el archivo recién creado (queda en la raíz de "Mi unidad" por defecto) a MANTENIMIENTOS.
  await fetch('https://www.googleapis.com/drive/v3/files/' + id + '?addParents=' + CONFIG.MANTENIMIENTOS_FOLDER_ID, {
    method: 'PATCH', headers: driveHeaders()
  });

  baseClientesIdCache = id;
  return id;
}

async function leerRangoSheet(spreadsheetId, rango){
  const res = await fetch('https://sheets.googleapis.com/v4/spreadsheets/' + spreadsheetId + '/values/' + encodeURIComponent(rango), {
    headers: driveHeaders()
  });
  if(!res.ok) throw new Error('No se pudo leer la base de clientes (HTTP ' + res.status + ')');
  const data = await res.json();
  return data.values || [];
}

// nombres de clientes guardados en el dispositivo, para sugerir aunque aún no haya conexión
function clientesGuardados(){ try{ return JSON.parse(localStorage.getItem('rep_clientes_nombres') || '[]'); }catch(e){ return []; } }
async function cargarBaseClientes(){
  const id = await obtenerOCrearBaseClientes();
  const [clientesRaw, historialRaw] = await Promise.all([
    leerRangoSheet(id, 'Clientes!A2:E10000'),
    leerRangoSheet(id, 'Historial!A2:F10000')
  ]);
  const clientes = clientesRaw
    .filter(f => f[0])
    .map(f => ({ nombre: f[0]||'', solicitante: f[1]||'', personaCargo: f[2]||'', contacto: f[3]||'', ultimaVisita: f[4]||'' }));
  const historial = historialRaw
    .filter(f => f[0])
    .map(f => ({ fecha: f[0]||'', cliente: f[1]||'', equipo: f[2]||'', informeNo: f[3]||'', excelUrl: f[4]||'', pdfUrl: f[5]||'' }));
  clientesCache = { clientes, historial };
  try{ localStorage.setItem('rep_clientes_nombres', JSON.stringify(clientes.map(x => x.nombre))); }catch(e){}
  historial.forEach(h => { const k = claveInforme(h.informeNo); if(k) informesUsados.add(k); });
  return clientesCache;
}

// Guarda (o actualiza) el cliente y agrega una fila al historial. Se llama automáticamente
// cada vez que se genera un informe oficial — no requiere ninguna acción del técnico.
// Interpreta "Informe_<Tipo>_<Cliente>_2026-07-28.pdf" sabiendo ya el nombre del
// cliente (viene de la carpeta), para sacar el tipo de equipo y la fecha.
// Reconoce dos formatos de nombre:
//  - viejo: "Informe_<Tipo>_<Cliente>_<Fecha>.pdf"  (trae la fecha en el nombre)
//  - nuevo: "<InformeNo>_<Tipo>_<Serie>.pdf"          (sin fecha; se usa la de Drive)
function parsearNombreInforme(filename, clienteNombre){
  const extMatch = filename.match(/\.(pdf|xlsx)$/i);
  if(!extMatch) return null;
  const ext = extMatch[1].toLowerCase();
  const base = filename.slice(0, -(ext.length + 1));

  const mViejo = base.match(/^Informe_(.+)_(\d{4}-\d{2}-\d{2})$/i);
  if(mViejo){
    const clienteSan = sanitizeFilename(clienteNombre);
    let tipoSan = mViejo[1];
    if(tipoSan.toLowerCase().endsWith('_' + clienteSan.toLowerCase())){
      tipoSan = tipoSan.slice(0, tipoSan.length - clienteSan.length - 1);
    }
    const tipoReal = EQUIPOS_LISTA.find(n => sanitizeFilename(n).toLowerCase() === tipoSan.toLowerCase()) || tipoSan.replace(/_/g, ' ');
    return { tipo: tipoReal, fecha: mViejo[2], informeNo: '', ext };
  }

  for(const nombreEquipo of EQUIPOS_LISTA){
    const marcador = '_' + sanitizeFilename(nombreEquipo).toLowerCase() + '_';
    const idx = base.toLowerCase().indexOf(marcador);
    if(idx > 0){
      return { tipo: nombreEquipo, fecha: null, informeNo: base.slice(0, idx), ext };
    }
  }
  return null;
}

async function listarSubcarpetas(folderId){
  const q = "mimeType = 'application/vnd.google-apps.folder' and '" + folderId + "' in parents and trashed = false";
  const res = await fetch('https://www.googleapis.com/drive/v3/files?q=' + encodeURIComponent(q) + '&pageSize=1000&fields=files(id,name)', { headers: driveHeaders() });
  if(!res.ok) throw new Error('No se pudieron listar las carpetas (HTTP ' + res.status + ')');
  const data = await res.json();
  return data.files || [];
}
async function listarCarpetasDeMantenimientos(){
  return listarSubcarpetas(CONFIG.MANTENIMIENTOS_FOLDER_ID);
}

async function listarArchivosInforme(carpetaId){
  const q = "'" + carpetaId + "' in parents and trashed = false and (mimeType = 'application/pdf' or mimeType = '" + MIME_XLSX + "')";
  const res = await fetch('https://www.googleapis.com/drive/v3/files?q=' + encodeURIComponent(q) + '&pageSize=1000&fields=files(id,name,mimeType,modifiedTime)', { headers: driveHeaders() });
  if(!res.ok) return [];
  const data = await res.json();
  return data.files || [];
}

// Recorre todas las carpetas dentro de MANTENIMIENTOS, entra a la subcarpeta "Reportes"
// si existe, y arma el historial + la lista de clientes a partir de los nombres de
// archivo que ya sigue la app ("Informe_<Tipo>_<Cliente>_<Fecha>.pdf/.xlsx"). Los
// archivos que no siguen ese formato (informes viejos hechos a mano, etc.) se ignoran.
async function importarDesdeCarpetasExistentes(onProgreso){
  const carpetas = await listarCarpetasDeMantenimientos();
  const id = await obtenerOCrearBaseClientes();
  const clientesExistentes = await leerRangoSheet(id, 'Clientes!A2:E10000');
  const historialExistente = await leerRangoSheet(id, 'Historial!A2:F10000');
  const yaImportado = new Set(historialExistente.map(f => (f[4]||'') + '|' + (f[5]||'')));
  const nombresClientes = new Map(clientesExistentes.map(f => [normNombre(f[0]||''), f[0]]));

  const nuevosClientes = [];
  const nuevasFilas = [];
  let procesadas = 0;

  for(const carpeta of carpetas){
    procesadas++;
    if(onProgreso) onProgreso(procesadas, carpetas.length, carpeta.name);

    const carpetaReportes = await usarSubcarpetaReportesSiExiste(carpeta.id);
    const archivos = await listarArchivosInforme(carpetaReportes);
    if(!archivos.length) continue;

    // agrupar pdf+xlsx que corresponden al mismo informe (mismo nombre base)
    const grupos = {};
    for(const arch of archivos){
      const base = arch.name.replace(/\.(pdf|xlsx)$/i, '');
      if(!grupos[base]) grupos[base] = {};
      if(/\.pdf$/i.test(arch.name)) grupos[base].pdf = arch;
      else grupos[base].xlsx = arch;
    }

    let clienteTieneInformes = false;
    for(const base in grupos){
      const g = grupos[base];
      const cualquiera = g.pdf || g.xlsx;
      const parsed = parsearNombreInforme(cualquiera.name, carpeta.name);
      if(!parsed) continue; // no sigue el formato conocido, se ignora

      const excelUrl = g.xlsx ? 'https://drive.google.com/file/d/' + g.xlsx.id + '/view' : '';
      const pdfUrl = g.pdf ? 'https://drive.google.com/file/d/' + g.pdf.id + '/view' : '';
      const clave = excelUrl + '|' + pdfUrl;
      if(yaImportado.has(clave)) continue;

      const fecha = parsed.fecha || (cualquiera.modifiedTime ? cualquiera.modifiedTime.slice(0,10) : '');
      nuevasFilas.push([fecha, carpeta.name, parsed.tipo, parsed.informeNo || '', excelUrl, pdfUrl]);
      clienteTieneInformes = true;
    }

    if(clienteTieneInformes && !nombresClientes.has(normNombre(carpeta.name))){
      nuevosClientes.push([carpeta.name, '', '', '', '']);
      nombresClientes.set(normNombre(carpeta.name), carpeta.name);
    }
  }

  if(nuevosClientes.length){
    await fetch('https://sheets.googleapis.com/v4/spreadsheets/' + id + '/values/Clientes!A:E:append?valueInputOption=RAW', {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json' }, driveHeaders()),
      body: JSON.stringify({ values: nuevosClientes })
    });
  }
  if(nuevasFilas.length){
    // la API de Sheets acepta como máximo unas pocas miles de filas por solicitud;
    // se manda en bloques de 500 por seguridad.
    for(let i = 0; i < nuevasFilas.length; i += 500){
      await fetch('https://sheets.googleapis.com/v4/spreadsheets/' + id + '/values/Historial!A:F:append?valueInputOption=RAW', {
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json' }, driveHeaders()),
        body: JSON.stringify({ values: nuevasFilas.slice(i, i+500) })
      });
    }
  }

  clientesCache = null;
  return { carpetasRevisadas: carpetas.length, clientesNuevos: nuevosClientes.length, informesNuevos: nuevasFilas.length };
}

// Crea o actualiza (según exista o no) la fila del cliente en la pestaña "Clientes".
// Se usa tanto al ir llenando el formulario como al generar un informe.
const decisionesDatosOtroCliente = {};
async function upsertClienteEnBase(cliente){
  const id = await obtenerOCrearBaseClientes();
  const filas = await leerRangoSheet(id, 'Clientes!A2:E10000');
  const objetivo = normNombre(cliente.nombre);
  const idx = filas.findIndex(f => normNombre(f[0]||'') === objetivo);
  const filaValores = [cliente.nombre, cliente.solicitante||'', cliente.personaCargo||'', cliente.contacto||'', cliente.fecha||todayISO()];

  // Antes de guardar: si estos datos de contacto ya están guardados para OTRO cliente, lo más
  // probable es que se hayan quedado escritos del cliente anterior. Se pregunta antes de
  // guardarlos (una vez por pareja de clientes en esta sesión).
  const soloDigitos = v => String(v || '').replace(/\D/g, '');
  const tel = soloDigitos(cliente.contacto);
  const otro = filas.find(f => normNombre(f[0]||'') && normNombre(f[0]||'') !== objetivo && (
    (tel.length >= 7 && soloDigitos(f[3]) === tel) ||
    (cliente.solicitante && cliente.personaCargo && normNombre(f[1]||'') === normNombre(cliente.solicitante) && normNombre(f[2]||'') === normNombre(cliente.personaCargo))));
  if(otro){
    const clave = objetivo + '|' + normNombre(otro[0]) + '|' + tel + '|' + normNombre(cliente.solicitante);
    if(!(clave in decisionesDatosOtroCliente)){
      decisionesDatosOtroCliente[clave] = confirm('Ojo: estos datos ya están guardados para otro cliente, "' + otro[0] + '":\n\n' +
        'Solicitante: ' + (cliente.solicitante || '—') + '\nPersona a cargo: ' + (cliente.personaCargo || '—') + '\nContacto: ' + (cliente.contacto || '—') + '\n\n' +
        '¿Son de verdad los datos de "' + cliente.nombre + '"?\n\nAceptar = sí, guardarlos para ' + cliente.nombre + '.\nCancelar = no (corríjalos en Datos del cliente).');
    }
    if(!decisionesDatosOtroCliente[clave]) return;
  }

  if(idx >= 0){
    await fetch('https://sheets.googleapis.com/v4/spreadsheets/' + id + '/values/Clientes!A' + (idx+2) + ':E' + (idx+2) + '?valueInputOption=RAW', {
      method: 'PUT',
      headers: Object.assign({ 'Content-Type': 'application/json' }, driveHeaders()),
      body: JSON.stringify({ values: [filaValores] })
    });
  }else{
    await fetch('https://sheets.googleapis.com/v4/spreadsheets/' + id + '/values/Clientes!A:E:append?valueInputOption=RAW', {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json' }, driveHeaders()),
      body: JSON.stringify({ values: [filaValores] })
    });
  }
  clientesCache = null; // se vuelve a cargar la próxima vez que haga falta
}

// Columnas G-M del Historial: datos del equipo que usa la Plataforma Biomédica
// (https://biotronica.github.io/plataforma-biomedica/) para armar el historial por
// equipo, reconocerlo por su serie y calcular el próximo mantenimiento.
// No quitar: sin ellas la plataforma no sabe a qué equipo corresponde cada informe.
const HISTORIAL_COLUMNAS_EXTRA = ['Marca', 'Modelo', 'Serie', 'Código', 'Ubicación', 'Tipo mantenimiento', 'Responsable'];
let encabezadosExtraListos = false;

async function asegurarEncabezadosHistorial(id){
  if(encabezadosExtraListos) return;
  try{
    const actuales = await leerRangoSheet(id, 'Historial!G1:M1');
    if(!(actuales[0] && actuales[0][2] === 'Serie')){
      await fetch('https://sheets.googleapis.com/v4/spreadsheets/' + id + '/values/Historial!G1:M1?valueInputOption=RAW', {
        method: 'PUT',
        headers: Object.assign({ 'Content-Type': 'application/json' }, driveHeaders()),
        body: JSON.stringify({ values: [HISTORIAL_COLUMNAS_EXTRA] })
      });
    }
    encabezadosExtraListos = true;
  }catch(e){ /* no bloquea el registro */ }
}

async function registrarVisitaCliente(cliente, equipo, links, urlsAnteriores){
  await upsertClienteEnBase(cliente);
  const id = await obtenerOCrearBaseClientes();
  await asegurarEncabezadosHistorial(id);
  const fila = [
    cliente.fecha, cliente.nombre, equipo.tipo, equipo.informeNo || '', links.excelUrl || '', links.pdfUrl || '',
    equipo.marca || '', equipo.modelo || '', equipo.serie || '', equipo.codigo || '', equipo.ubicacion || '',
    equipo.tipoMantenimiento || '', equipo.responsable || ''
  ];

  // Si el informe se generó de nuevo, se actualiza su fila (la que apuntaba a los
  // archivos anteriores) en lugar de agregar una repetida.
  if(urlsAnteriores && urlsAnteriores.length){
    const enlaces = await leerRangoSheet(id, 'Historial!E2:F10000');
    const idx = enlaces.findIndex(f => urlsAnteriores.includes(f[0]) || urlsAnteriores.includes(f[1]));
    if(idx >= 0){
      await fetch('https://sheets.googleapis.com/v4/spreadsheets/' + id + '/values/' + encodeURIComponent('Historial!A' + (idx + 2) + ':M' + (idx + 2)) + '?valueInputOption=RAW', {
        method: 'PUT',
        headers: Object.assign({ 'Content-Type': 'application/json' }, driveHeaders()),
        body: JSON.stringify({ values: [fila] })
      });
      clientesCache = null;
      return;
    }
  }

  await fetch('https://sheets.googleapis.com/v4/spreadsheets/' + id + '/values/Historial!A:M:append?valueInputOption=RAW', {
    method: 'POST',
    headers: Object.assign({ 'Content-Type': 'application/json' }, driveHeaders()),
    body: JSON.stringify({ values: [fila] })
  });

  clientesCache = null; // se recarga la próxima vez que se abra la base de clientes
}

async function obtenerNombreCarpeta(folderId){
  const res = await fetch('https://www.googleapis.com/drive/v3/files/' + folderId + '?fields=name', { headers: driveHeaders() });
  if(!res.ok) return '(carpeta)';
  const data = await res.json();
  return data.name || '(carpeta)';
}

// Paso 1: al tocar "Generar informe oficial" no se sube nada todavía — primero se
// resuelve la carpeta que la app usaría (por nombre de cliente / subcarpeta
// "Reportes") y se muestra para que el técnico la confirme o elija otra.
async function prepararGuardadoMasivo(){
  if(!state.driveToken){ showToast('Primero conecta tu cuenta de Google Drive.'); return; }
  const pendientes = equiposParaGenerarTodos();
  if(!pendientes.length){ showToast('No hay equipos con plantilla oficial para generar.'); return; }
  const repetidos = pendientes.filter(eq => eq.informeOficialGenerado).length;
  if(repetidos && !confirm(repetidos + ' equipo(s) ya tienen informe generado. Se van a generar de nuevo y los PDF y Excel anteriores se enviarán a la papelera de Drive.\n\n¿Continuar?')) return;
  const sinNumero = pendientes.filter(eq => !eq.informeNo);
  if(sinNumero.length){
    if(!confirm(sinNumero.length + ' de ' + pendientes.length + ' equipo(s) no tienen "Informe No." — esos van a quedar sin ese número. ¿Continuar de todas formas?')) return;
  }
  for(const eq of pendientes){
    if(observacionesConRepuestos(eq) && !esTipoTens(eq.tipo)){
      eq._mantenerObservacionFija = confirm(
        eq.tipo + ': ¿la observación "Equipo en buen estado físico y funcional." se debe mantener además de lo que escribiste?\n\n' +
        'Aceptar = se mantiene esa frase y se agrega lo tuyo debajo (equipo quedó bien).\n' +
        'Cancelar = se reemplaza por completo con lo que escribiste (equipo NO quedó listo).'
      );
    }
  }
  confirmacionCarpeta[ID_MASIVO] = { cargando: true, opciones: null, elegida: null, buscando: false, filtro: '', navPila: null };
  render();
  try{
    const folderId = await encontrarOCrearCarpetaCliente(state.cliente.nombre);
    const nombre = await obtenerNombreCarpeta(folderId);
    confirmacionCarpeta[ID_MASIVO] = { cargando: false, opciones: null, elegida: { id: folderId, nombre }, buscando: false, filtro: '', navPila: null };
  }catch(err){
    confirmacionCarpeta[ID_MASIVO] = { cargando: false, opciones: null, elegida: null, buscando: false, filtro: '', navPila: null, error: err.message };
  }
  render();
}

async function confirmarGuardadoMasivo(){
  const est = confirmacionCarpeta[ID_MASIVO];
  if(!est || !est.elegida) return;
  const folderId = est.elegida.id;
  delete confirmacionCarpeta[ID_MASIVO];
  render();

  const setStatus = (msg, cls) => {
    const el2 = document.getElementById('status_' + ID_MASIVO);
    if(el2){ el2.textContent = msg; el2.className = 'status-line ' + (cls||''); }
  };

  const pendientes = equiposParaGenerarTodos();
  let ok = 0, fallidos = [];
  for(let i = 0; i < pendientes.length; i++){
    const eq = pendientes[i];
    setStatus(`Generando ${i+1} de ${pendientes.length}: ${eq.tipo}…`);
    try{
      const fechaAntes = eq.informeOficialMarca;
      // los tensiómetros con toma de medidas van a su carpeta por marca, no a la del cliente
      await generarInformeOficial(eq.id, esTipoTens(eq.tipo) ? await carpetaClienteDe(eq) : folderId);
      if(eq.informeOficialGenerado && eq.informeOficialMarca !== fechaAntes) ok++;
      else fallidos.push(eq.tipo);
    }catch(err){
      fallidos.push(eq.tipo);
    }
  }

  render();
  if(fallidos.length){
    setStatus(`✓ ${ok} generado(s). ✗ ${fallidos.length} con error: ${fallidos.join(', ')}`, 'err');
  }else{
    setStatus(`✓ Los ${ok} informe(s) se generaron y guardaron en Drive.`, 'ok');
  }
  showToast('Generación masiva terminada.');
}

async function prepararGuardado(id){
  if(!state.driveToken){ showToast('Primero conecta tu cuenta de Google Drive.'); return; }
  const eq = state.equipos.find(e => e.id === id);
  if(eq && !eq.informeNo){
    if(!confirm('No escribiste el "Informe No." para este equipo — el archivo y el documento van a quedar sin ese número. ¿Continuar de todas formas?')) return;
  }
  if(eq && observacionesConRepuestos(eq) && !esTipoTens(eq.tipo)){
    eq._mantenerObservacionFija = confirm(
      '¿La observación "Equipo en buen estado físico y funcional." se debe mantener además de lo que escribiste?\n\n' +
      'Aceptar = se mantiene esa frase y se agrega lo tuyo debajo (equipo quedó bien).\n' +
      'Cancelar = se reemplaza por completo con lo que escribiste (equipo NO quedó listo).'
    );
  }
  confirmacionCarpeta[id] = { cargando: true, opciones: null, elegida: null, buscando: false, filtro: '', navPila: null };
  render();
  try{
    const folderId = await carpetaClienteDe(eq);
    const nombre = await obtenerNombreCarpeta(folderId);
    confirmacionCarpeta[id] = { cargando: false, opciones: null, elegida: { id: folderId, nombre }, buscando: false, filtro: '', navPila: null };
  }catch(err){
    confirmacionCarpeta[id] = { cargando: false, opciones: null, elegida: null, buscando: false, filtro: '', navPila: null, error: err.message };
  }
  render();
}

function cancelarGuardado(id){
  delete confirmacionCarpeta[id];
  render();
}

// Abre el explorador de carpetas empezando siempre en MANTENIMIENTOS, y deja navegar
// hacia adentro (subcarpetas de subcarpetas) — así se puede llegar, por ejemplo, a
// "Cliente → Reportes → 2026" si existiera.
async function mostrarSelectorCarpetas(id){
  const est = confirmacionCarpeta[id];
  if(!est) return;
  est.buscando = true;
  est.filtro = '';
  est.navPila = [{ id: CONFIG.MANTENIMIENTOS_FOLDER_ID, nombre: 'MANTENIMIENTOS' }];
  render();
  await cargarNivelCarpetas(id);
}

async function entrarACarpeta(id, folderId, nombre){
  const est = confirmacionCarpeta[id];
  if(!est) return;
  est.navPila.push({ id: folderId, nombre });
  est.filtro = '';
  render();
  await cargarNivelCarpetas(id);
}

async function subirNivelCarpeta(id){
  const est = confirmacionCarpeta[id];
  if(!est || est.navPila.length <= 1) return;
  est.navPila.pop();
  est.filtro = '';
  render();
  await cargarNivelCarpetas(id);
}

async function cargarNivelCarpetas(id){
  const est = confirmacionCarpeta[id];
  if(!est) return;
  const actual = est.navPila[est.navPila.length - 1];
  est.opciones = null;
  render();
  try{
    est.opciones = await listarSubcarpetas(actual.id);
  }catch(err){
    showToast('No se pudieron listar las carpetas.');
    est.opciones = [];
  }
  render();
}

function usarCarpetaActual(id){
  const est = confirmacionCarpeta[id];
  if(!est || !est.navPila) return;
  const actual = est.navPila[est.navPila.length - 1];
  elegirCarpetaGuardado(id, actual.id, actual.nombre);
}

// Toda carpeta de cliente nueva lleva "Reportes" y "Entrega documentos".
async function crearSubcarpetasBase(carpetaClienteId){
  for(const n of ['Reportes','Entrega documentos']){
    try{ await encontrarOCrearSubcarpeta(carpetaClienteId, n); }catch(e){}
  }
}

// Crea explícitamente un cliente nuevo: una carpeta nueva directamente dentro de MANTENIMIENTOS.
async function crearCarpetaClienteNueva(id){
  const est = confirmacionCarpeta[id];
  if(!est) return;
  const sugerido = (state.cliente && state.cliente.nombre) || '';
  const entrada = prompt('Nombre del cliente nuevo.\nSe creará una carpeta con este nombre dentro de MANTENIMIENTOS:', sugerido);
  if(entrada === null) return;
  const nombre = entrada.trim();
  if(!nombre){ showToast('Escribe el nombre del cliente.'); return; }
  showToast('Creando carpeta…');
  try{
    const q = "mimeType = 'application/vnd.google-apps.folder' and '" + CONFIG.MANTENIMIENTOS_FOLDER_ID + "' in parents and trashed = false";
    const res = await fetch('https://www.googleapis.com/drive/v3/files?q=' + encodeURIComponent(q) + '&pageSize=1000&fields=files(id,name)', { headers: driveHeaders() });
    if(!res.ok) throw new Error('No se pudo revisar MANTENIMIENTOS (HTTP ' + res.status + ')');
    const data = await res.json();
    const existente = (data.files || []).find(f => normNombre(f.name) === normNombre(nombre));
    if(existente){
      if(!confirm('Ya existe una carpeta llamada "' + existente.name + '" en MANTENIMIENTOS.\n\nAceptar = usar esa carpeta.\nCancelar = no crear nada.')) return;
      elegirCarpetaGuardado(id, existente.id, existente.name);
      return;
    }
    const createRes = await fetch('https://www.googleapis.com/drive/v3/files', {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json' }, driveHeaders()),
      body: JSON.stringify({ name: nombre, mimeType: 'application/vnd.google-apps.folder', parents: [CONFIG.MANTENIMIENTOS_FOLDER_ID] })
    });
    if(!createRes.ok) throw new Error('No se pudo crear la carpeta (HTTP ' + createRes.status + ')');
    const creada = await createRes.json();
    await crearSubcarpetasBase(creada.id);
    elegirCarpetaGuardado(id, creada.id, nombre);
    showToast('Carpeta "' + nombre + '" creada en MANTENIMIENTOS.');
  }catch(err){
    showToast('Error: ' + err.message);
  }
}

function elegirCarpetaGuardado(id, folderId, nombre){
  const est = confirmacionCarpeta[id];
  if(!est) return;
  est.elegida = { id: folderId, nombre };
  est.buscando = false;
  est.navPila = null;
  render();
}

function confirmarGuardado(id){
  const est = confirmacionCarpeta[id];
  if(!est || !est.elegida) return;
  const folderId = est.elegida.id;
  delete confirmacionCarpeta[id];
  render();
  generarInformeOficial(id, folderId);
}

function panelConfirmacionHtml(eq, esMasivo){
  const est = confirmacionCarpeta[eq.id];
  if(!est) return '';

  if(est.cargando){
    return `<div class="status-line">Buscando la carpeta del cliente…</div>`;
  }
  if(est.error){
    return `<div class="status-line err">Error: ${escapeHtml(est.error)}</div>
      <button class="btn btn-outline btn-sm" style="width:100%;" data-action="cancelarGuardado" data-id="${eq.id}">Cerrar</button>`;
  }

  let listaHtml = '';
  if(est.buscando){
    const migas = est.navPila.map(n => escapeHtml(n.nombre)).join(' › ');
    const puedeSubir = est.navPila.length > 1;
    listaHtml = `
      <div class="status-line" style="text-align:left;margin:8px 0 4px;">📂 ${migas}</div>
      <div style="display:flex;gap:6px;margin-bottom:8px;">
        ${puedeSubir ? `<button class="btn btn-outline btn-sm" data-action="subirNivelCarpeta" data-id="${eq.id}">‹ Atrás</button>` : ''}
        <button class="btn btn-outline btn-sm" style="flex:1;" data-action="usarCarpetaActual" data-id="${eq.id}">📌 Guardar en esta carpeta</button>
      </div>
      <button class="btn btn-teal btn-sm" style="width:100%;margin-bottom:8px;" data-action="crearCarpetaClienteNueva" data-id="${eq.id}">➕ Crear cliente nuevo (carpeta nueva)</button>
      <div class="field"><input type="text" id="carpetaFiltro_${eq.id}" placeholder="Buscar dentro de esta carpeta…" value="${escapeHtml(est.filtro||'')}"></div>
      <div id="carpetaListaBox_${eq.id}">${filasCarpetasHtml(eq.id, est.filtro||'')}</div>`;
  }

  return `
    <div class="card" style="background:#f4f7fb;">
      <div class="card-title">📁 ¿Dónde se guarda${esMasivo ? ' — todos los pendientes' : ''}?</div>
      <div class="status-line" style="text-align:left;margin:0 0 10px;">Se guardará en: <b>${escapeHtml(est.elegida.nombre)}</b></div>
      ${listaHtml}
      ${est.buscando ? '' : `
      <button class="btn btn-primary btn-sm" style="width:100%;" data-action="${esMasivo ? 'confirmarGuardadoMasivo' : 'confirmarGuardado'}" data-id="${eq.id}">Guardar aquí</button>
      <button class="btn btn-outline btn-sm" style="width:100%;margin-top:6px;" data-action="mostrarSelectorCarpetas" data-id="${eq.id}">Elegir otra carpeta</button>
      <button class="btn btn-teal btn-sm" style="width:100%;margin-top:6px;" data-action="crearCarpetaClienteNueva" data-id="${eq.id}">➕ Crear cliente nuevo (carpeta nueva)</button>`}
      <button class="btn btn-ghost btn-sm" style="width:100%;margin-top:6px;" data-action="cancelarGuardado" data-id="${eq.id}">Cancelar</button>
    </div>`;
}

function filasCarpetasHtml(equipoId, filtro){
  const est = confirmacionCarpeta[equipoId];
  if(!est || !est.opciones) return '<div class="status-line">Cargando carpetas…</div>';
  const f = normNombre(filtro);
  const lista = est.opciones
    .filter(c => !f || normNombre(c.name).includes(f))
    .sort((a,b) => a.name.localeCompare(b.name, 'es'));
  if(!lista.length) return '<div class="status-line">Esta carpeta no tiene subcarpetas.</div>';
  return lista.map(c => `
    <div class="equipo-card">
      <div class="equipo-icon" data-action="entrarACarpeta" data-id="${equipoId}" data-folderid="${c.id}" data-foldername="${escapeHtml(c.name)}" style="cursor:pointer;">📁</div>
      <div class="equipo-info" data-action="entrarACarpeta" data-id="${equipoId}" data-folderid="${c.id}" data-foldername="${escapeHtml(c.name)}" style="cursor:pointer;">
        <div class="equipo-nombre">${escapeHtml(c.name)}</div>
        <div class="status-line" style="text-align:left;margin:0;">Toca para entrar</div>
      </div>
      <button class="btn btn-outline btn-sm" data-action="elegirCarpetaGuardado" data-id="${equipoId}" data-folderid="${c.id}" data-foldername="${escapeHtml(c.name)}">Usar</button>
    </div>`).join('');
}

// La carpeta del cliente donde se guardaron los informes se recuerda para esta visita:
// el acta de entrega se guarda en esa misma carpeta, sin volver a preguntar dónde.
function recordarCarpetaCliente(folderId){
  state.carpetaCliente = { nombre: normNombre(state.cliente.nombre), id: folderId };
  try{ localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.assign({}, state, { driveToken: null }))); }catch(e){}
}
async function carpetaClienteParaActa(){
  const rec = state.carpetaCliente;
  if(rec && rec.id && rec.nombre === normNombre(state.cliente.nombre)) return rec.id;
  return encontrarOCrearCarpetaCliente(state.cliente.nombre);
}

async function generarInformeOficial(id, folderId){
  const eq = state.equipos.find(e => e.id === id);
  if(!eq) return;
  recordarCarpetaCliente(folderId);
  const templateId = TEMPLATE_FILE_IDS[eq.tipo];
  const statusEl = document.getElementById('status_' + id);
  const setStatus = (msg, cls) => { if(statusEl){ statusEl.textContent = msg; statusEl.className = 'status-line ' + (cls || ''); } };

  if(!templateId){
    showToast('Este tipo de equipo no tiene una plantilla oficial asociada todavía.');
    return;
  }
  if(!state.driveToken){
    showToast('Primero conecta tu cuenta de Google Drive.');
    return;
  }

  try{
    setStatus('Descargando plantilla oficial…');
    const bytesOriginales = await descargarPlantillaBytes(templateId);

    setStatus('Copiando plantilla con su diseño original…');
    const nombre = nombreArchivo(eq).replace(/\.pdf$/, '');
    const sheetFile = await subirPlantillaComoSheet(bytesOriginales, nombre, folderId);

    setStatus('Llenando datos…');
    const grid = await obtenerGridPrimera(sheetFile.id);
    const gridOriginal = JSON.parse(JSON.stringify(grid)); // plantilla sin llenar, para la copia en Excel
    factorAnchoFila = FACTOR_ANCHO_PDF;
    const cambios = calcularCambiosPlantilla(grid, eq, state.cliente);
    await aplicarCambiosEnSheet(sheetFile.id, grid.sheetId, cambios);

    setStatus('Generando PDF…');
    const pdfBlob = await exportarComoPdf(sheetFile.id, grid.sheetId, eq.responsable, esTipoTens(eq.tipo));
    const url = URL.createObjectURL(pdfBlob);
    window.open(url, '_blank');

    // Impares -> "Ramiro", pares -> "Evelyn" (según el número de informe). Si no se
    // escribió número, se usa "Ramiro" por defecto (ya se avisó antes de llegar aquí).
    const carpetaReportesId = await encontrarOCrearSubcarpeta(folderId, 'Reportes');
    // Preventivos: impar -> Ramiro, par -> Evelyn. Correctivo/Diagnóstico (C-/D-) no llevan
    // consecutivo por persona: la carpeta sale del responsable de ejecución (Ramiro por defecto).
    const nombreSubcarpetaTecnico = carpetaTecnicoDe(eq);
    // Orden de carpetas: Reportes › Año › Mes › Ramiro|Evelyn (según la fecha de la visita).
    // Si ya existen, simplemente se depositan ahí. El Excel queda en la carpeta del técnico
    // y el PDF en su subcarpeta "PDF".
    const carpetaAnioId = await encontrarOCrearSubcarpeta(carpetaReportesId, nombreAnioVisita());
    const carpetaMesVisitaId = await encontrarOCrearSubcarpeta(carpetaAnioId, nombreMesVisita());
    // Informes T (tensiómetros): una sola carpeta para Ramiro y Evelyn, sin subcarpeta de técnico.
    const carpetaMesId = esTipoTens(eq.tipo) ? carpetaMesVisitaId : await encontrarOCrearSubcarpeta(carpetaMesVisitaId, nombreSubcarpetaTecnico);

    const carpetaPdfId = await encontrarOCrearSubcarpeta(carpetaMesId, 'PDF');
    const pdfFile = await subirArchivoBinario(pdfBlob, nombre + '.pdf', 'application/pdf', carpetaPdfId);

    // Los informes individuales solo van dentro de Reportes/Año/Mes/Ramiro|Evelyn — la
    // carpeta "Entrega documentos" es exclusivamente para el acta de entrega.

    setStatus('Guardando copia en Excel…');
    // La copia en Excel se reparte en renglones un poco más cortos (Excel dibuja la letra más
    // ancha que el PDF): así ningún renglón se sale de la línea al abrirlo en el PC.
    if(!esTipoTens(eq.tipo)){
      try{
        factorAnchoFila = FACTOR_ANCHO_EXCEL;
        const cambiosExcel = calcularCambiosPlantilla(gridOriginal, eq, state.cliente);
        factorAnchoFila = FACTOR_ANCHO_PDF;
        const enExcel = new Set(cambiosExcel.filter(c => c.r != null).map(c => c.r + ',' + c.c));
        const sobrantes = cambios.filter(c => c.r != null && c.insertarFilaAntesDe == null && !c.bordeIzquierdo && !enExcel.has(c.r + ',' + c.c))
          .map(c => ({ r: c.r, c: c.c, value: '', formato: null }));
        const distintos = cambiosExcel.filter(c => c.r != null && c.insertarFilaAntesDe == null && !c.bordeIzquierdo &&
          !cambios.some(p => p.r === c.r && p.c === c.c && p.value === c.value));
        if(distintos.length || sobrantes.length) await aplicarCambiosEnSheet(sheetFile.id, grid.sheetId, distintos.concat(sobrantes));
      }catch(e){ factorAnchoFila = FACTOR_ANCHO_PDF; /* si falla, el Excel queda igual que el PDF */ }
    }
    const xlsxBlob = await exportarComoXlsx(sheetFile.id);
    const xlsxFile = await subirArchivoBinario(xlsxBlob, nombre + '.xlsx', MIME_XLSX, carpetaMesId);

    // La copia de Google Sheets ya no hace falta: el Excel y el PDF quedan como
    // los archivos finales en la carpeta del cliente.
    await eliminarArchivo(sheetFile.id);

    // Si este equipo ya tenía un informe generado, el PDF y el Excel anteriores se
    // envían a la papelera de Drive (se pueden recuperar durante 30 días).
    let anteriores = [];
    try{
      setStatus('Reemplazando el informe anterior…');
      anteriores = await archivosInformeAnterior(eq, nombre, carpetaPdfId, carpetaMesId, [pdfFile.id, xlsxFile.id]);
      for(const f of anteriores) await enviarAPapelera(f.id);
    }catch(e){ /* si no se pudo limpiar, el informe nuevo igual quedó guardado */ }

    // Se registra la visita en la base de clientes; si esto falla no se pierde el
    // informe (ya quedó guardado arriba), solo no se refleja en la base.
    try{
      await registrarVisitaCliente(state.cliente, eq, {
        excelUrl: 'https://drive.google.com/file/d/' + xlsxFile.id + '/view',
        pdfUrl: 'https://drive.google.com/file/d/' + pdfFile.id + '/view'
      }, anteriores.map(f => 'https://drive.google.com/file/d/' + f.id + '/view'));
    }catch(e){ /* no bloquea el flujo principal */ }

    eq.informeArchivos = { pdfId: pdfFile.id, xlsxId: xlsxFile.id, carpetaPdfId, carpetaMesId };
    eq.informeOficialGenerado = true;
    eq.informeCliente = copiaClienteInforme(state.cliente);
    eq.informeOficialFecha = todayISO();
    eq.informeOficialMarca = Date.now();
    saveState();
    render();
    guardarDatosInforme(eq).catch(() => {}); // copia de los datos para "Abrir informe guardado"

    setStatus('✓ Informe oficial generado (Excel + PDF) y guardado en Drive', 'ok');
    showToast('Informe oficial listo.');
  }catch(err){
    if(err && err.message === 'NO_DRIVE'){
      setStatus('Conecta Google Drive primero.', 'err');
    }else{
      setStatus('Error: ' + (err && err.message ? err.message : 'no se pudo generar'), 'err');
    }
  }
}
/* ============== GOOGLE SIGN-IN / DRIVE ============== */
let tokenClient = null;
function initGoogle(){
  if(!window.google || !google.accounts || !google.accounts.oauth2){
    setTimeout(initGoogle, 400);
    return;
  }
  tokenClient = google.accounts.oauth2.initTokenClient({
    client_id: CONFIG.GOOGLE_CLIENT_ID,
    scope: CONFIG.DRIVE_SCOPE,
    callback: (resp) => {
      if(resp.error){ showToast('No se pudo conectar con Google Drive.'); return; }
      // Solo cuentas autorizadas (la lista la mantiene la Plataforma en su pestaña "Accesos")
      const tokNuevo = resp.access_token;
      cuentaAutorizada(tokNuevo).then(ok => {
        if(!ok){
          try{ google.accounts.oauth2.revoke(tokNuevo, () => {}); }catch(e){}
          showToast('Esta cuenta de Google no está autorizada para usar Reportes.');
          return;
        }
        state.driveToken = tokNuevo;
        state.driveExpiry = Date.now() + ((resp.expires_in||3500)*1000);
        try{ sessionStorage.setItem('rep_tok', JSON.stringify({ tok: state.driveToken, exp: state.driveExpiry })); }catch(e){}
        render();
        showToast('Conectado a Google Drive.');
        precargarPrivado();
        revisarSincronizacionRemota();
      });
    }
  });
}
// Al salir del campo "Nombre del cliente": si ya existe en la base, ofrece llenar el
// resto de los datos con lo que ya se tiene guardado; si no existe, empieza a
// registrarlo de una vez (sin esperar a que se genere un informe).
let upsertClienteTimer = null;
function programarUpsertCliente(){
  if(!state.driveToken || !state.cliente.nombre) return;
  clearTimeout(upsertClienteTimer);
  upsertClienteTimer = setTimeout(() => { upsertClienteEnBase(state.cliente).catch(()=>{}); }, 800);
}

async function manejarNombreClienteIngresado(nombre, nombreAnterior){
  nombre = (nombre || '').trim();
  if(!nombre || !state.driveToken) return;
  try{
    if(!clientesCache) await cargarBaseClientes();
    const existente = clientesCache.clientes.find(c => normNombre(c.nombre) === normNombre(nombre));
    const CAMPOS = [['solicitante', 'Solicitante'], ['personaCargo', 'Persona a cargo'], ['contacto', 'Contacto']];
    // Se cambió a otro cliente escribiendo el nombre: los datos que quedaron escritos son del
    // cliente anterior. Si coinciden con los guardados para ese cliente anterior, se quitan.
    const anterior = nombreAnterior && normNombre(nombreAnterior) !== normNombre(nombre)
      ? clientesCache.clientes.find(c => normNombre(c.nombre) === normNombre(nombreAnterior)) : null;
    if(anterior && !state.equipos.length){
      let quitados = false;
      CAMPOS.forEach(([k]) => {
        if(state.cliente[k] && anterior[k] && normNombre(state.cliente[k]) === normNombre(anterior[k]) &&
           !(existente && normNombre(existente[k] || '') === normNombre(anterior[k]))){ state.cliente[k] = ''; quitados = true; }
      });
      if(quitados){ saveState(); render(); }
    }
    if(existente && nombreAnterior && normNombre(nombreAnterior) !== normNombre(nombre) && !state.equipos.length){
      // Se pasó a otro cliente que ya está en la base: se cargan SUS datos (aunque vengan vacíos),
      // para que no quede nada escrito del cliente anterior.
      CAMPOS.forEach(([k]) => { state.cliente[k] = k === 'solicitante' ? aMayus(existente[k] || '') : (existente[k] || ''); });
      saveState(); render();
      showToast('Datos de "' + existente.nombre + '" cargados desde la base.');
      await ofrecerContinuarUltimoMantenimiento(nombre);
    }else if(existente){
      // Datos escritos que no coinciden con los guardados para este cliente: se pregunta cuáles dejar.
      const distintos = CAMPOS.filter(([k]) => existente[k] && state.cliente[k] && normNombre(state.cliente[k]) !== normNombre(existente[k]));
      if(distintos.length && confirm('Algunos datos escritos no coinciden con los guardados para "' + existente.nombre + '":\n\n' +
          distintos.map(([k, et]) => et + ': "' + state.cliente[k] + '" → guardado: "' + existente[k] + '"').join('\n') +
          '\n\nAceptar = usar los datos guardados de este cliente.\nCancelar = dejar los que están escritos (se actualiza la base).')){
        distintos.forEach(([k]) => { state.cliente[k] = k === 'solicitante' ? aMayus(existente[k]) : existente[k]; });
        saveState(); render();
      }else if(distintos.length){ programarUpsertCliente(); }
      let cambiado = false;
      if(!state.cliente.solicitante && existente.solicitante){ state.cliente.solicitante = aMayus(existente.solicitante); cambiado = true; }
      if(!state.cliente.personaCargo && existente.personaCargo){ state.cliente.personaCargo = existente.personaCargo; cambiado = true; }
      if(!state.cliente.contacto && existente.contacto){ state.cliente.contacto = existente.contacto; cambiado = true; }
      if(cambiado){
        saveState();
        render();
        showToast('Datos del cliente autocompletados desde la base.');
      }
      if(!state.equipos.length){
        await ofrecerContinuarUltimoMantenimiento(nombre);
      }
    }else{
      programarUpsertCliente();
    }
  }catch(e){ /* si falla la consulta no se interrumpe el llenado normal */ }
}

async function sincronizarAhora(){
  if(!state.driveToken){ showToast('Conecta Google Drive primero.'); return; }
  showToast('Sincronizando…');
  await revisarSincronizacionRemota();
  await empujarEstadoADrive().catch(()=>{});
  showToast('Sincronizado.');
}

function connectDrive(){
  if(!tokenClient){ showToast('Google Sign-In aún está cargando, intenta de nuevo en unos segundos.'); return; }
  tokenClient.requestAccessToken();
}

/* ============== EVENT DELEGATION ============== */
function wireCommonHandlers(){
  // Inputs de texto / textarea / date con data-path: guardan en el estado al escribir
  app.querySelectorAll('[data-path]').forEach(elm => {
    if(elm.tagName === 'INPUT' || elm.tagName === 'TEXTAREA'){
      elm.addEventListener('input', () => {
        if(CAMPOS_MAYUS.has(elm.dataset.path) && elm.value !== aMayus(elm.value)){
          const a = elm.selectionStart, b = elm.selectionEnd;
          elm.value = aMayus(elm.value);
          try{ elm.setSelectionRange(a, b); }catch(e){}
        }
        setPath(elm.dataset.path, elm.value);
      });
      elm.addEventListener('blur', () => {
        if(elm.dataset.path === 'cliente.nombre'){
          const v = puntosSociedad(elm.value);
          if(v !== elm.value){ elm.value = v; setPath('cliente.nombre', v); }
        }
        // se espera un momento: si el toque fue en otro botón (Guardar, 🎤), no se mueve la pantalla debajo del dedo
        if(CAMPOS_PUNTUACION.has(elm.dataset.path)) setTimeout(() => { if(document.activeElement !== elm && !currentRecognition) revisarCampoPuntuacion(elm); }, 400);
        saveState();
      });
    }
  });

  // Toma de medidas del tensiómetro: evaluación en vivo
  if(app.querySelector('.tens-in')){
    app.querySelectorAll('.tens-in').forEach(elm => elm.addEventListener('input', () => {
      const m = /^draft\.tensMedidas\.(\d+)\.(p\w+)$/.exec(elm.dataset.path);
      if(m && +m[1] % 2 === 0){ // el patrón de la 1.ª lectura se copia a la 2.ª
        const otro = app.querySelector('[data-path="draft.tensMedidas.' + (+m[1] + 1) + '.' + m[2] + '"]');
        if(otro) otro.value = elm.value;
      }
      actualizarTensEval();
    }));
    actualizarTensEval();
  }

  // Botones de dictado
  app.querySelectorAll('[data-mic-path]').forEach(btn => {
    btn.addEventListener('click', () => {
      toggleDictation(btn.dataset.micPath, btn.dataset.micTarget, btn);
    });
  });

  // Nombre del cliente: al salir del campo, busca en la base de clientes. Si existe,
  // ofrece llenar el resto de los datos; si no existe, la va alimentando de una vez
  // (sin esperar a que se genere un informe).
  const responsableInput = document.getElementById('fld_draft_responsable');
  if(responsableInput){
    responsableInput.addEventListener('input', () => renderResponsableSuggestions(responsableInput.value));
    responsableInput.addEventListener('focus', () => renderResponsableSuggestions(responsableInput.value));
    responsableInput.addEventListener('blur', () => setTimeout(() => { recordarResponsables(responsableInput.value); const b = document.getElementById('responsableSuggestions'); if(b){ b.innerHTML = ''; b.className = ''; } }, 250));
  }
  const nombreClienteInput = document.getElementById('fld_cliente_nombre');
  if(nombreClienteInput){
    let nombreAlEnfocar = nombreClienteInput.value;
    nombreClienteInput.addEventListener('focus', () => {
      nombreAlEnfocar = nombreClienteInput.value;
      if(nombreClienteInput.value) renderClienteSuggestions(nombreClienteInput.value);
    });
    nombreClienteInput.addEventListener('input', () => {
      renderClienteSuggestions(nombreClienteInput.value);
    });
    nombreClienteInput.addEventListener('blur', () => {
      if(!confirmarCambioClienteSiHaceFalta(nombreAlEnfocar, nombreClienteInput.value)){
        state.cliente.nombre = nombreAlEnfocar; // se canceló: se deja el nombre como estaba
        saveState();
        render();
        return;
      }
      manejarNombreClienteIngresado(nombreClienteInput.value, nombreAlEnfocar);
    });
  }
  ['fld_cliente_solicitante', 'fld_cliente_personaCargo', 'fld_cliente_contacto'].forEach(id => {
    const input = document.getElementById(id);
    if(input) input.addEventListener('blur', programarUpsertCliente);
  });

  // Buscador de tipo de equipo
  const searchInput = document.getElementById('equipoSearchInput');
  if(searchInput){
    searchInput.addEventListener('input', () => {
      renderEquipoSuggestions(searchInput.value);
    });
    searchInput.addEventListener('focus', () => {
      if(searchInput.value) renderEquipoSuggestions(searchInput.value);
    });
  }

  // Buscador de la base de clientes (actualiza solo la lista, sin perder el foco)
  const clienteFiltroInput = document.getElementById('clienteFiltroInput');
  if(clienteFiltroInput){
    clienteFiltroInput.addEventListener('input', () => {
      state._filtroClientes = clienteFiltroInput.value;
      const box = document.getElementById('listaClientesBox');
      if(box) box.innerHTML = filasClientesHtml(normNombre(clienteFiltroInput.value));
    });
  }

  // Buscador de carpetas dentro del panel "¿Dónde se guarda?" (uno por equipo visible)
  Object.keys(confirmacionCarpeta).forEach(eqId => {
    const input = document.getElementById('carpetaFiltro_' + eqId);
    if(input){
      input.addEventListener('input', () => {
        const est = confirmacionCarpeta[eqId];
        if(!est) return;
        est.filtro = input.value;
        const box = document.getElementById('carpetaListaBox_' + eqId);
        if(box) box.innerHTML = filasCarpetasHtml(eqId, input.value);
      });
    }
  });

  // Delegación de clicks por data-action
  app.addEventListener('click', onAppClick);
}

function onAppClick(e){
  const target = e.target.closest('[data-action]');
  if(!target) return;
  const action = target.dataset.action;
  const id = target.dataset.id;
  const value = target.dataset.value;
  const path = target.dataset.path;
  const isBool = target.dataset.bool;

  switch(action){
    case 'continuarCliente': continuarCliente(); break;
    case 'goTo': goTo(target.dataset.target); break;
    case 'abrirInformeGuardado': mostrarListaInformes(); break;
    case 'startNewEquipo': startNewEquipo(); break;
    case 'iniciarOtroCliente': iniciarOtroCliente(); break;
    case 'editEquipo': editEquipo(id); break;
    case 'saveDraft': saveDraft(); break;
    case 'cambiarNumeroInforme': cambiarNumeroInforme(); break;
    case 'editarObservacionConsecutivo': editarObservacionConsecutivo(); break;
    case 'cancelForm': cancelForm(); break;
    case 'deleteDraftEquipo': deleteDraftEquipo(); break;
    case 'anularStickerManual': anularStickerManual(); break;
    case 'crearPin': crearPin(); break;
    case 'intentarPin': intentarPin(); break;
    case 'confirmarResetPin': confirmarResetPin(); break;
    case 'verCliente': verCliente(target.dataset.nombre); break;
    case 'cerrarClienteDetalle': cerrarClienteDetalle(); break;
    case 'usarClienteExistente': usarClienteExistente(target.dataset.nombre); break;
    case 'iniciarImportacion': iniciarImportacion(); break;
    case 'setChoice': {
      const v = isBool ? (value === 'true') : value;
      setPath(path, v);
      if(path === 'draft.tipoMantenimiento' && state.draft && !state.editingId && !state.draft.numeroCambiado){
        state.draft.informeNo = informeNoParaTipo(v);
        saveState();
      }else if(path === 'draft.tipoMantenimiento' && state.draft && state.editingId){
        // Equipo ya guardado que cambia de tipo (ej: preventivo cancelado -> diagnóstico):
        // si el número actual no corresponde al nuevo tipo, se ofrece el consecutivo correcto.
        const d = state.draft, actual = String(d.informeNo || '').trim().toUpperCase();
        const letra = v === 'Correctivo' ? 'C' : v === 'Diagnóstico' ? 'D' : '';
        const correcto = esTipoTens(d.tipo) ? !!parseInformeT(actual) : (letra ? actual.startsWith(letra + '-') : !!parseInformeNo(actual));
        if(!correcto){
          const nuevo = informeNoParaTipo(v);
          if(nuevo && confirm('Este equipo tenía el informe No. ' + (actual || '(sin número)') + '.\n\nComo ahora es ' + v.toLowerCase() + ', le corresponde el No. ' + nuevo + '.\n\nAceptar = usar ' + nuevo + '\nCancelar = dejar el número anterior')){
            const anterior = d.informeNo;
            d.informeNo = nuevo;
            d.numeroCambiado = true;
            if(anterior && !d.obsConsecutivo) d.obsConsecutivo = 'Reemplaza al informe ' + anterior + ' (se cambió a ' + v.toLowerCase() + ')';
            if(anterior && esNumeroSticker(anterior)) d._anular = { numero: anterior, motivo: 'Se cambió a ' + v.toLowerCase() + ' (ahora ' + nuevo + ')' };
          }
          saveState();
        }
      }
      render();
      break;
    }
    case 'pickEquipoTipo': pickEquipoTipo(value); break;
    case 'pickClienteExistente': pickClienteExistente(value); break;
    case 'pickResponsable': pickResponsable(value); break;
    case 'verPdf': verPdf(id); break;
    case 'descargarPdf': descargarPdf(id); break;
    case 'subirDrive': subirDrive(id); break;
    case 'prepararGuardado': prepararGuardado(id); break;
    case 'prepararGuardadoMasivo': prepararGuardadoMasivo(); break;
    case 'actualizarInformesCliente': actualizarInformesCliente(); break;
    case 'pedirSaludoActa': pedirSaludoActa(); break;
    case 'cancelarActaEntrega': cancelarActaEntrega(); break;
    case 'generarActaEntrega': generarActaEntrega(target.dataset.saludo); break;
    case 'confirmarGuardadoMasivo': confirmarGuardadoMasivo(); break;
    case 'cancelarGuardado': cancelarGuardado(id); break;
    case 'mostrarSelectorCarpetas': mostrarSelectorCarpetas(id); break;
    case 'entrarACarpeta': entrarACarpeta(id, target.dataset.folderid, target.dataset.foldername); break;
    case 'subirNivelCarpeta': subirNivelCarpeta(id); break;
    case 'usarCarpetaActual': usarCarpetaActual(id); break;
    case 'crearCarpetaClienteNueva': crearCarpetaClienteNueva(id); break;
    case 'elegirCarpetaGuardado': elegirCarpetaGuardado(id, target.dataset.folderid, target.dataset.foldername); break;
    case 'confirmarGuardado': confirmarGuardado(id); break;
    case 'connectDrive': connectDrive(); break;
    case 'sincronizarAhora': sincronizarAhora(); break;
  }
}

/* ============== ARRANQUE ============== */
if('serviceWorker' in navigator){
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch(()=>{});
  });
}
// Conexión a Drive heredada de la Plataforma Biomédica: al abrir Reportes desde la Plataforma
// llega el permiso en el #fragmento de la dirección, así no hay que volver a conectar aquí.
// Se guarda solo en esta pestaña (sessionStorage) y se borra de la dirección enseguida.
// Comprueba la cuenta contra la lista que guardó la Plataforma en este dispositivo.
// Si la Plataforma aún no la ha guardado (dispositivo nuevo), se deja pasar: el acceso
// real a los datos lo sigue controlando lo que esté compartido en Drive.
async function cuentaAutorizada(tok){
  let lista = null;
  try{ lista = JSON.parse(localStorage.getItem('intel_accesos') || 'null'); }catch(e){}
  if(!Array.isArray(lista) || !lista.length) return true;
  try{
    const r = await fetch('https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)', { headers: { Authorization: 'Bearer ' + tok } });
    const correo = String(((await r.json()).user || {}).emailAddress || '').toLowerCase();
    return lista.includes(correo);
  }catch(e){ return false; }
}
function tomarConexionDePlataforma(){
  try{
    const h = new URLSearchParams((location.hash || '').replace(/^#/, ''));
    const tok = h.get('tok'), exp = Number(h.get('exp'));
    if(tok && exp > Date.now()){
      sessionStorage.setItem('rep_tok', JSON.stringify({ tok, exp }));
      history.replaceState(null, '', location.pathname + location.search);
    }
    const g = JSON.parse(sessionStorage.getItem('rep_tok') || 'null');
    if(g && g.tok && g.exp > Date.now() + 60000){
      state.driveToken = g.tok;
      state.driveExpiry = g.exp;
      return true;
    }
  }catch(e){}
  return false;
}
const conexionHeredada = tomarConexionDePlataforma();
initGoogle();
render();
if(conexionHeredada){ setTimeout(() => { precargarPrivado(); revisarSincronizacionRemota().catch(()=>{}); }, 300); }
