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
function formatoUID(uid) {
  return normalizarUID(uid).match(/.{1,2}/g)?.join(':') || '';
}
function pesos(n) {
  return Number(n).toLocaleString('es-MX', { style: 'currency', currency: 'MXN' });
}
function escapar(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function obtenerTarjetas() { return leerJSON(K_TARJETAS, {}); }
function obtenerTarjeta(uid) { return obtenerTarjetas()[normalizarUID(uid)] || null; }

function registrarTarjeta(uid, nombre) {
  uid = normalizarUID(uid);
  if (!uid) throw new Error('UID vacío');
  const t = obtenerTarjetas();
  if (t[uid]) throw new Error('Esa tarjeta ya está registrada');
  t[uid] = { uid, nombre: nombre || 'Sin nombre', saldo: 0, creada: new Date().toISOString() };
  guardarJSON(K_TARJETAS, t);
  return t[uid];
}

function eliminarTarjeta(uid) {
  const t = obtenerTarjetas();
  delete t[normalizarUID(uid)];
  guardarJSON(K_TARJETAS, t);
}

function agregarMovimiento(m) {
  const movs = leerJSON(K_MOVS, []);
  movs.unshift({ ...m, fecha: new Date().toISOString() });
  guardarJSON(K_MOVS, movs.slice(0, 500));
}
function obtenerMovimientos(uid) {
  const movs = leerJSON(K_MOVS, []);
  return uid ? movs.filter(m => m.uid === normalizarUID(uid)) : movs;
}

function recargar(uid, monto) {
  monto = Number(monto);
  if (!(monto > 0)) throw new Error('Monto inválido');
  const t = obtenerTarjetas();
  const tj = t[normalizarUID(uid)];
  if (!tj) throw new Error('Tarjeta no registrada');
  tj.saldo = Math.round((tj.saldo + monto) * 100) / 100;
  guardarJSON(K_TARJETAS, t);
  agregarMovimiento({ uid: tj.uid, nombre: tj.nombre, tipo: 'recarga', monto, saldo: tj.saldo });
  return tj;
}

// Devuelve { ok, motivo, tarjeta }
function cobrar(uid, monto = COBRO) {
  const t = obtenerTarjetas();
  const tj = t[normalizarUID(uid)];
  if (!tj) {
    agregarMovimiento({ uid: normalizarUID(uid), nombre: '—', tipo: 'rechazo', motivo: 'No registrada', monto: 0, saldo: null });
    return { ok: false, motivo: 'Tarjeta no registrada', tarjeta: null };
  }
  if (tj.saldo < monto) {
    agregarMovimiento({ uid: tj.uid, nombre: tj.nombre, tipo: 'rechazo', motivo: 'Saldo insuficiente', monto: 0, saldo: tj.saldo });
    return { ok: false, motivo: 'Saldo insuficiente', tarjeta: tj };
  }
  tj.saldo = Math.round((tj.saldo - monto) * 100) / 100;
  guardarJSON(K_TARJETAS, t);
  agregarMovimiento({ uid: tj.uid, nombre: tj.nombre, tipo: 'cobro', monto, saldo: tj.saldo });
  return { ok: true, motivo: '', tarjeta: tj };
}

// Lee una tarjeta una sola vez y devuelve su UID. Lanza error si no hay Web NFC.
async function leerUIDUnaVez(onEstado) {
  if (!('NDEFReader' in window)) throw new Error('Este navegador no soporta Web NFC (usa Chrome en Android con HTTPS).');
  const ctrl = new AbortController();
  const reader = new NDEFReader();
  await reader.scan({ signal: ctrl.signal });
  onEstado?.('Acerca la tarjeta a la parte trasera del teléfono…');
  return new Promise((resolve, reject) => {
    reader.onreading = (e) => { ctrl.abort(); e.serialNumber ? resolve(normalizarUID(e.serialNumber)) : reject(new Error('La tarjeta no entregó UID')); };
    reader.onreadingerror = () => onEstado?.('No se pudo leer la tarjeta, intenta de nuevo.');
  });
}
