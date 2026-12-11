// Almacenamiento compartido de la simulación (localStorage del navegador).
const COBRO = 10; // pesos que cobra la terminal por cada pase

const K_TARJETAS = 'nfc_tarjetas';
const K_MOVS = 'nfc_movimientos';

function leerJSON(k, def) {
  try { return JSON.parse(localStorage.getItem(k)) ?? def; } catch { return def; }
}
function guardarJSON(k, v) { localStorage.setItem(k, JSON.stringify(v)); }

function normalizarUID(uid) {
  return String(uid || '').replace(/[^0-9a-f]/gi, '').toUpperCase();
}
// Código impreso en la tarjeta. En estas tarjetas es el mismo UID del chip en hexadecimal (0-9, A-F),
// p. ej. 043FCFEA5E1F90, así que una tarjeta registrada por NFC también se encuentra por su código.
function normalizarCodigo(c) {
  return String(c || '').replace(/[^0-9a-f]/gi, '').toUpperCase();
}
function formatoUID(uid) {
  return normalizarUID(uid).match(/.{1,2}/g)?.join(':') || '';
}
function formatoCodigo(c) {
  return normalizarCodigo(c);
}

// Distancia de edición (cuántos caracteres hay que cambiar, quitar o poner).
function distancia(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}

// La tarjeta registrada más parecida a un código mal leído (solo si hay una sola así de cerca).
// Devuelve { tarjeta, codigo, dist } o null.
function tarjetaParecida(codigo, maxDist = 3) {
  codigo = normalizarCodigo(codigo);
  if (!codigo) return null;
  const candidatos = [];
  for (const t of Object.values(obtenerTarjetas())) {
    for (const c of new Set([t.uid, t.codigo].filter(Boolean))) {
      const dist = distancia(codigo, c);
      if (dist <= maxDist) candidatos.push({ tarjeta: t, codigo: c, dist });
    }
  }
  candidatos.sort((a, b) => a.dist - b.dist);
  if (!candidatos.length) return null;
  if (candidatos[1] && candidatos[1].dist === candidatos[0].dist && candidatos[1].tarjeta.id !== candidatos[0].tarjeta.id) return null; // empate: no adivinar
  return candidatos[0];
}
function pesos(n) {
  return Number(n).toLocaleString('es-MX', { style: 'currency', currency: 'MXN' });
}
function escapar(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Cada tarjeta: { id, uid (NFC, opcional), codigo (impreso, opcional), nombre, saldo, creada }
// id = uid si se registró por NFC; si no, el código impreso.
function obtenerTarjetas() {
  const t = leerJSON(K_TARJETAS, {});
  for (const [k, v] of Object.entries(t)) { v.id ??= k; v.codigo ??= ''; } // tarjetas guardadas antes de este cambio
  return t;
}

// Encuentra la clave de una tarjeta a partir de su UID NFC, su id o su código impreso.
function buscarClave(t, valor) {
  const u = normalizarUID(valor);
  if (u && t[u]) return u;
  const c = normalizarCodigo(valor);
  if (c) return Object.keys(t).find(k => t[k].codigo === c) || null;
  return null;
}
function obtenerTarjeta(valor) {
  const t = obtenerTarjetas();
  const k = buscarClave(t, valor);
  return k ? t[k] : null;
}

function registrarTarjeta(uid, nombre, codigo = '') {
  uid = normalizarUID(uid);
  codigo = normalizarCodigo(codigo);
  if (!uid && !codigo) throw new Error('Escanea la tarjeta o lee su código impreso');
  const t = obtenerTarjetas();
  if (uid && buscarClave(t, uid)) throw new Error('Esa tarjeta ya está registrada');
  if (codigo && buscarClave(t, codigo)) throw new Error('Ese código ya está registrado en otra tarjeta');
  const id = uid || codigo;
  t[id] = { id, uid, codigo, nombre: nombre || 'Sin nombre', saldo: 0, creada: new Date().toISOString() };
  guardarJSON(K_TARJETAS, t);
  return t[id];
}

// Agrega o cambia el código impreso de una tarjeta ya registrada.
function asignarCodigo(id, codigo) {
  codigo = normalizarCodigo(codigo);
  if (!codigo) throw new Error('Código vacío');
  const t = obtenerTarjetas();
  const k = buscarClave(t, id);
  if (!k) throw new Error('Tarjeta no registrada');
  const otra = buscarClave(t, codigo);
  if (otra && otra !== k) throw new Error('Ese código ya está registrado en otra tarjeta');
  t[k].codigo = codigo;
  guardarJSON(K_TARJETAS, t);
  return t[k];
}

function eliminarTarjeta(id) {
  const t = obtenerTarjetas();
  const k = buscarClave(t, id);
  if (k) delete t[k];
  guardarJSON(K_TARJETAS, t);
}

function agregarMovimiento(m) {
  const movs = leerJSON(K_MOVS, []);
  movs.unshift({ ...m, fecha: new Date().toISOString() });
  guardarJSON(K_MOVS, movs.slice(0, 500));
}
function obtenerMovimientos(id) {
  const movs = leerJSON(K_MOVS, []);
  return id ? movs.filter(m => m.uid === id) : movs;
}

function recargar(id, monto) {
  monto = Number(monto);
  if (!(monto > 0)) throw new Error('Monto inválido');
  const t = obtenerTarjetas();
  const tj = t[buscarClave(t, id)];
  if (!tj) throw new Error('Tarjeta no registrada');
  tj.saldo = Math.round((tj.saldo + monto) * 100) / 100;
  guardarJSON(K_TARJETAS, t);
  agregarMovimiento({ uid: tj.id, nombre: tj.nombre, tipo: 'recarga', monto, saldo: tj.saldo });
  return tj;
}

// Cobra a una tarjeta identificada por UID NFC o por código impreso.
// Devuelve { ok, motivo, tarjeta }
function cobrar(valor, monto = COBRO) {
  const t = obtenerTarjetas();
  const tj = t[buscarClave(t, valor)];
  if (!tj) {
    agregarMovimiento({ uid: String(valor), nombre: '—', tipo: 'rechazo', motivo: 'No registrada', monto: 0, saldo: null });
    return { ok: false, motivo: 'Tarjeta no registrada', tarjeta: null };
  }
  if (tj.saldo < monto) {
    agregarMovimiento({ uid: tj.id, nombre: tj.nombre, tipo: 'rechazo', motivo: 'Saldo insuficiente', monto: 0, saldo: tj.saldo });
    return { ok: false, motivo: 'Saldo insuficiente', tarjeta: tj };
  }
  tj.saldo = Math.round((tj.saldo - monto) * 100) / 100;
  guardarJSON(K_TARJETAS, t);
  agregarMovimiento({ uid: tj.id, nombre: tj.nombre, tipo: 'cobro', monto, saldo: tj.saldo });
  return { ok: true, motivo: '', tarjeta: tj };
}

// Lee una tarjeta una sola vez y devuelve su UID. Lanza error si no hay Web NFC.
async function leerUIDUnaVez(onEstado) {
  if (!('NDEFReader' in window)) throw new Error('Este teléfono o navegador no tiene NFC web. Usa “Leer código impreso”.');
  const ctrl = new AbortController();
  const reader = new NDEFReader();
  await reader.scan({ signal: ctrl.signal });
  onEstado?.('Acerca la tarjeta a la parte trasera del teléfono…');
  return new Promise((resolve, reject) => {
    reader.onreading = (e) => { ctrl.abort(); e.serialNumber ? resolve(normalizarUID(e.serialNumber)) : reject(new Error('La tarjeta no entregó UID')); };
    reader.onreadingerror = () => onEstado?.('No se pudo leer la tarjeta, intenta de nuevo.');
  });
}
