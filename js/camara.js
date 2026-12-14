// Lector del código impreso en la tarjeta: cámara + OCR (Tesseract.js) + código de barras/QR,
// con casillas editables para corregir lo que no se haya leído bien.
// Uso:  const codigo = await abrirLectorCodigo({ titulo: 'Código de la tarjeta' });  // null si se cancela
// Con { confirmarRegistrada: true }, si la lectura queda a 2 caracteres o menos de UNA tarjeta registrada,
// se usa el código registrado y el diálogo se cierra solo (para cobro y recarga).

const LARGO_CODIGO = 14;      // caracteres del código impreso (UID de 7 bytes en hexadecimal, p. ej. 043FCFEA5E1F90)
const CONFIANZA_MINIMA = 75;  // por debajo de esto la casilla se marca en amarillo para revisarla
const PREFIJO_CODIGO = '04';  // fabricante NXP: todas las tarjetas empiezan así. Poner '' si hay tarjetas de otra marca.
const FOTOS_MIN = 2, FOTOS_MAX = 4; // fotos que se toman por lectura; se para antes si todas coinciden
const DESENFOQUES = [1.5, 2.5, 3.5]; // px; une los puntos de la letra de matriz. Se prueba cada uno y gana el mejor.
const TESSERACT_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';

let _ocrWorker = null;

function _cargarScript(src) {
  return new Promise((ok, err) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = ok;
    s.onerror = () => err(new Error('No se pudo descargar el lector de texto (¿sin internet?)'));
    document.head.appendChild(s);
  });
}

async function _obtenerOCR(onEstado) {
  if (_ocrWorker) return _ocrWorker;
  if (!window.Tesseract) {
    onEstado('Descargando lector de texto (solo la primera vez, unos segundos)…');
    await _cargarScript(TESSERACT_URL);
  }
  onEstado('Preparando lector de texto…');
  const w = await Tesseract.createWorker('eng');
  await w.setParameters({
    tessedit_char_whitelist: '0123456789ABCDEF',
    tessedit_pageseg_mode: '7', // una sola línea de texto
  });
  _ocrWorker = w;
  return w;
}

// Umbral automático (Otsu) para separar texto de fondo.
function _umbralOtsu(hist, total) {
  let suma = 0;
  for (let i = 0; i < 256; i++) suma += i * hist[i];
  let sumaB = 0, pesoB = 0, mejor = 0, umbral = 128;
  for (let i = 0; i < 256; i++) {
    pesoB += hist[i];
    if (!pesoB) continue;
    const pesoF = total - pesoB;
    if (!pesoF) break;
    sumaB += i * hist[i];
    const mB = sumaB / pesoB, mF = (suma - sumaB) / pesoF;
    const v = pesoB * pesoF * (mB - mF) ** 2;
    if (v > mejor) { mejor = v; umbral = i; }
  }
  return umbral;
}

// Recorta la zona del recuadro guía y devuelve una imagen en blanco y negro por cada desenfoque.
// El desenfoque une los puntos de la letra de matriz; luego se binariza con texto negro sobre blanco.
function _variantesGuia(video) {
  const vw = video.videoWidth, vh = video.videoHeight;
  // Mismas proporciones que .visor .guia en estilos.css (x 5–95 %, y 42–58 %)
  const sx = vw * 0.05, sy = vh * 0.42, sw = vw * 0.90, sh = vh * 0.16;
  const ancho = 900, alto = Math.round(sh * ancho / sw);
  return DESENFOQUES.map(b => {
    const c = document.createElement('canvas');
    c.width = ancho; c.height = alto;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.filter = `grayscale(1) blur(${b}px)`;
    ctx.drawImage(video, sx, sy, sw, sh, 0, 0, ancho, alto);
    ctx.filter = 'none';
    const img = ctx.getImageData(0, 0, ancho, alto), d = img.data, n = d.length / 4;
    let min = 255, max = 0;
    for (let i = 0; i < d.length; i += 4) { if (d[i] < min) min = d[i]; if (d[i] > max) max = d[i]; }
    const rango = Math.max(1, max - min), hist = new Array(256).fill(0);
    for (let i = 0; i < d.length; i += 4) { d[i] = Math.round((d[i] - min) / rango * 255); hist[d[i]]++; }
    const u = _umbralOtsu(hist, n);
    let blancos = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] > u) blancos++;
    const fondoClaro = blancos > n / 2; // el fondo es lo que más ocupa
    for (let i = 0; i < d.length; i += 4) {
      const claro = d[i] > u;
      d[i] = d[i + 1] = d[i + 2] = (claro === fondoClaro) ? 255 : 0;
    }
    ctx.putImageData(img, 0, 0);
    return c;
  });
}

// ---------- Detección automática de encuadre ----------
// Analiza un cuadro pequeño del recuadro guía y dice si la línea de texto está completa y centrada.
// Devuelve { ok, pista, caja: { l, r, t, b } (0–1) }.
const ANCHO_ANALISIS = 320;
function _analizarEncuadre(video, canvas) {
  const vw = video.videoWidth, vh = video.videoHeight;
  const sx = vw * 0.05, sy = vh * 0.42, sw = vw * 0.90, sh = vh * 0.16;
  const w = ANCHO_ANALISIS, h = Math.max(8, Math.round(sh * w / sw));
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.filter = 'grayscale(1) blur(1.5px)';
  ctx.drawImage(video, sx, sy, sw, sh, 0, 0, w, h);
  ctx.filter = 'none';
  const d = ctx.getImageData(0, 0, w, h).data, n = w * h;
  const gris = new Uint8Array(n);
  let min = 255, max = 0;
  for (let i = 0; i < n; i++) { const v = d[i * 4]; gris[i] = v; if (v < min) min = v; if (v > max) max = v; }
  if (max - min < 40) return { ok: false, pista: 'Pon el número dentro del recuadro' };
  const hist = new Array(256).fill(0);
  for (let i = 0; i < n; i++) hist[gris[i]]++;
  const u = _umbralOtsu(hist, n);
  let claros = 0;
  for (let i = 0; i < n; i++) if (gris[i] > u) claros++;
  const fondoClaro = claros > n / 2;
  const tinta = new Uint8Array(n);
  let totalTinta = 0;
  for (let i = 0; i < n; i++) if ((gris[i] > u) !== fondoClaro) { tinta[i] = 1; totalTinta++; }
  const frac = totalTinta / n;
  if (frac < 0.01) return { ok: false, pista: 'Pon el número dentro del recuadro' };
  if (frac > 0.45) return { ok: false, pista: 'Aleja la tarjeta' };

  // Renglones con tinta: se busca la banda (racha de renglones) más alta = la línea de texto.
  const filas = new Array(h).fill(0);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) filas[y] += tinta[y * w + x];
  let mejor = null, ini = -1, hueco = 0;
  for (let y = 0; y <= h; y++) {
    const conTinta = y < h && filas[y] > w * 0.03;
    if (conTinta) { if (ini < 0) ini = y; hueco = 0; }
    else if (ini >= 0 && (++hueco > 2 || y === h)) {
      const fin = y - hueco;
      if (!mejor || fin - ini > mejor.b - mejor.t) mejor = { t: ini, b: fin };
      ini = -1; hueco = 0;
    }
  }
  if (!mejor || mejor.b - mejor.t < h * 0.2) return { ok: false, pista: 'Acerca la tarjeta' };
  const { t, b } = mejor;

  // Columnas con tinta dentro de la banda; se juntan las que están separadas por menos de una altura de letra.
  const altoBanda = b - t + 1, cols = new Array(w).fill(0);
  for (let y = t; y <= b; y++) for (let x = 0; x < w; x++) cols[x] += tinta[y * w + x];
  const grupos = [];
  let g = null;
  for (let x = 0; x < w; x++) {
    if (cols[x] < 2) continue;
    if (g && x - g.r <= altoBanda) g.r = x;
    else grupos.push(g = { l: x, r: x });
  }
  const linea = grupos.sort((a, c) => (c.r - c.l) - (a.r - a.l))[0];
  if (!linea) return { ok: false, pista: 'Pon el número dentro del recuadro' };
  const { l, r } = linea, ancho = (r - l) / w;
  const caja = { l: l / w, r: r / w, t: t / h, b: b / h };

  const cortadoIzq = l <= 2, cortadoDer = r >= w - 3, cortadoArr = t <= 0, cortadoAba = b >= h - 1;
  if ((cortadoIzq && cortadoDer) || (cortadoArr && cortadoAba) || ancho > 0.94) return { ok: false, pista: 'Aleja la tarjeta', caja };
  if (cortadoIzq) return { ok: false, pista: 'Mueve la tarjeta →', caja };
  if (cortadoDer) return { ok: false, pista: 'Mueve la tarjeta ←', caja };
  if (cortadoArr) return { ok: false, pista: 'Mueve la tarjeta ↓', caja };
  if (cortadoAba) return { ok: false, pista: 'Mueve la tarjeta ↑', caja };
  if (ancho < 0.35) return { ok: false, pista: 'Acerca la tarjeta', caja };
  const dx = (l + r) / 2 / w - 0.5, dy = (t + b) / 2 / h - 0.5;
  if (dx > 0.08) return { ok: false, pista: 'Mueve la tarjeta ←', caja };
  if (dx < -0.08) return { ok: false, pista: 'Mueve la tarjeta →', caja };
  if (dy > 0.2) return { ok: false, pista: 'Mueve la tarjeta ↑', caja };
  if (dy < -0.2) return { ok: false, pista: 'Mueve la tarjeta ↓', caja };
  return { ok: true, pista: 'Centrado ✔ no la muevas…', caja };
}

// Devuelve [{ c: '7', conf: 93 }, ...] con la línea que tenga más caracteres válidos.
function _digitosDeResultado(data) {
  const lineas = (data.lines || []).map(l =>
    (l.words || []).flatMap(w => w.symbols || [])
      .filter(s => /^[0-9A-F]$/.test(s.text))
      .map(s => ({ c: s.text, conf: s.confidence })));
  const mejor = lineas.sort((a, b) => b.length - a.length)[0];
  if (mejor?.length) return mejor;
  return normalizarCodigo(data.text).split('').map(c => ({ c, conf: data.confidence ?? 0 }));
}

// Las tarjetas NXP siempre empiezan con el código de fabricante 04: en una lectura completa se fija.
function _fijarPrefijo(digitos) {
  if (PREFIJO_CODIGO && digitos.length === LARGO_CODIGO)
    [...PREFIJO_CODIGO].forEach((c, i) => { digitos[i] = { c, conf: 100 }; });
  return digitos;
}

// Junta las lecturas que tienen exactamente LARGO_CODIGO caracteres y vota posición por posición.
// lecturas: [{ digitos, foto }]; cada foto aporta una lectura por desenfoque.
// - Con 2 fotos o más, un carácter es seguro solo si gana por mayoría Y sale en al menos 2 fotos distintas
//   (un error por reflejo o desenfoque rara vez se repite en otra foto).
// - Con una sola foto, se usa el acuerdo entre sus desenfoques (o la confianza del OCR si solo hay una lectura).
// Donde no hay acuerdo la casilla queda marcada como dudosa. Devuelve null si ninguna lectura tiene el largo correcto.
function _votar(lecturas) {
  const completas = lecturas.filter(l => l.digitos.length === LARGO_CODIGO);
  if (!completas.length) return null;
  const fotos = new Set(completas.map(l => l.foto)).size;
  return Array.from({ length: LARGO_CODIGO }, (_, i) => {
    const votos = {};
    for (const { digitos, foto } of completas) {
      const d = digitos[i], v = votos[d.c] ??= { c: d.c, n: 0, conf: 0, fotos: new Set() };
      v.n++;
      v.conf = Math.max(v.conf, d.conf);
      v.fotos.add(foto);
    }
    const ganador = Object.values(votos).sort((a, b) => b.n - a.n || b.conf - a.conf)[0];
    let conf;
    if (fotos >= 2) conf = ganador.n > completas.length / 2 && ganador.fotos.size >= 2 ? Math.max(ganador.conf, CONFIANZA_MINIMA) : 0;
    else {
      const unanime = ganador.n === completas.length;
      conf = unanime && completas.length > 1 ? Math.max(ganador.conf, CONFIANZA_MINIMA) : (unanime ? ganador.conf : 0);
    }
    return { c: ganador.c, conf };
  });
}

// Busca una tarjeta registrada a 2 caracteres o menos de la lectura (votada o de cualquier foto).
// Si distintas lecturas apuntan a tarjetas distintas, no se adivina: devuelve null.
function _registradaDe(lecturas, votada) {
  const textos = new Set([votada, ...lecturas.map(l => l.digitos)]
    .map(l => l.map(d => d.c).join(''))
    .filter(t => Math.abs(t.length - LARGO_CODIGO) <= 2));
  const hallazgos = [...textos].map(t => tarjetaParecida(t, 2)).filter(Boolean);
  if (!hallazgos.length || new Set(hallazgos.map(h => h.tarjeta.id)).size > 1) return null;
  return hallazgos.sort((a, b) => a.dist - b.dist)[0];
}

function _crearDialogo() {
  const dlg = document.createElement('dialog');
  dlg.className = 'dlg-codigo';
  dlg.innerHTML = `
    <h2 style="margin-top:0" data-r="titulo"></h2>
    <div class="visor" data-r="visor">
      <video playsinline muted autoplay data-r="video"></video>
      <div class="guia" data-r="guia"></div>
      <div class="pista" data-r="pista" hidden></div>
    </div>
    <div class="fila" data-r="controles">
      <button data-r="leer">📷 Leer número</button>
      <button class="sec" data-r="linterna" hidden style="flex:0 0 auto;width:auto">🔦</button>
    </div>
    <div class="status" data-r="estado"></div>
    <div class="sugerencia" data-r="sugerencia" hidden></div>
    <div class="lbl">Revisa cada casilla (0–9 y A–F). Las amarillas son las que no se leyeron con seguridad.
      Si falta un carácter, toca la casilla donde va y presiona “+ casilla”.</div>
    <div class="casillas" data-r="casillas"></div>
    <div class="fila">
      <button class="sec" data-r="menos">− casilla</button>
      <button class="sec" data-r="mas">+ casilla</button>
      <button class="sec" data-r="borrar">Borrar</button>
    </div>
    <div class="fila" style="margin-top:10px">
      <button class="sec" data-r="cancelar">Cancelar</button>
      <button class="verde" data-r="usar">Usar código</button>
    </div>`;
  document.body.appendChild(dlg);
  return dlg;
}

function abrirLectorCodigo({ titulo = 'Código de la tarjeta', confirmarRegistrada = false } = {}) {
  const dlg = _crearDialogo();
  const r = (n) => dlg.querySelector(`[data-r="${n}"]`);
  const estado = (t) => r('estado').textContent = t;
  r('titulo').textContent = titulo;

  let stream = null, track = null, timerBarras = null, linternaOn = false, ocupado = false, resultado = null;
  const lienzoAnalisis = document.createElement('canvas');
  // Lectura automática: cuando el número queda centrado y quieto unos instantes se lee solo.
  const CUADROS_ESTABLES = 3, INTENTOS_AUTO = 3;
  let timerEncuadre = null, ultimaCaja = null, estables = 0, intentosAuto = 0, autoActivo = true, pausaHasta = 0;

  // ---------- Casillas ----------
  function casillas() { return [...r('casillas').querySelectorAll('input')]; }
  function nuevaCasilla(valor = '', dudosa = false) {
    const i = document.createElement('input');
    i.inputMode = 'text';
    i.autocapitalize = 'characters';
    i.spellcheck = false;
    i.autocomplete = 'off'; // sin maxLength para poder pegar el código completo; se reparte en 'input'
    i.value = valor;
    if (dudosa) i.classList.add('duda');
    r('casillas').appendChild(i);
    return i;
  }
  function ponerDigitos(lista) {
    r('casillas').innerHTML = '';
    lista.forEach(d => nuevaCasilla(d.c, d.conf < CONFIANZA_MINIMA));
  }
  function leerCasillas() { return casillas().map(i => i.value).join(''); }

  r('casillas').addEventListener('input', (e) => {
    const i = e.target, todas = casillas(), pos = todas.indexOf(i);
    const digitos = normalizarCodigo(i.value);
    if (autoActivo) detenerAuto(); // la persona está escribiendo: que la cámara no le pise las casillas
    i.classList.remove('duda');
    if (digitos.length > 1) { // pegado o autocompletado: repartir en las siguientes
      let p = pos;
      for (const d of digitos) { (todas[p] || nuevaCasilla()).value = d; casillas()[p].classList.remove('duda'); p++; }
      casillas()[Math.min(p, casillas().length - 1)].focus();
      return;
    }
    i.value = digitos;
    if (digitos && todas[pos + 1]) { todas[pos + 1].focus(); todas[pos + 1].select(); }
  });
  r('casillas').addEventListener('keydown', (e) => {
    const todas = casillas(), pos = todas.indexOf(e.target);
    if (e.key === 'Backspace' && !e.target.value && pos > 0) { todas[pos - 1].value = ''; todas[pos - 1].focus(); e.preventDefault(); }
    if (e.key === 'ArrowLeft' && pos > 0) todas[pos - 1].focus();
    if (e.key === 'ArrowRight' && todas[pos + 1]) todas[pos + 1].focus();
  });
  // "+ casilla" inserta una vacía ANTES de la casilla que se tocó al último (para meter un carácter que se saltó);
  // "− casilla" quita la que se tocó. Sin casilla tocada, actúan al final.
  let ultimaTocada = null;
  r('casillas').addEventListener('focusin', (e) => { ultimaTocada = e.target; e.target.select?.(); });
  r('mas').onclick = () => {
    const nueva = nuevaCasilla();
    if (ultimaTocada?.isConnected) r('casillas').insertBefore(nueva, ultimaTocada);
    nueva.focus();
  };
  r('menos').onclick = () => {
    const t = casillas();
    if (t.length <= 1) return;
    const quitar = ultimaTocada?.isConnected ? ultimaTocada : t[t.length - 1];
    const sig = quitar.nextElementSibling || quitar.previousElementSibling;
    quitar.remove();
    ultimaTocada = null;
    sig?.focus();
  };
  r('borrar').onclick = () => { ponerDigitos(Array.from({ length: LARGO_CODIGO }, () => ({ c: '', conf: 100 }))); casillas()[0].focus(); };

  ponerDigitos(Array.from({ length: LARGO_CODIGO }, () => ({ c: '', conf: 100 })));

  // ---------- Cámara ----------
  async function iniciarCamara() {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('Este navegador no permite usar la cámara (se necesita HTTPS).');
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
      audio: false,
    });
    const video = r('video');
    video.srcObject = stream;
    // Que el visor no pase de 45% de la pantalla de alto (sin deformar, para que el recuadro coincida con el recorte).
    video.onloadedmetadata = () => {
      r('visor').style.width = `min(100%, ${(45 * video.videoWidth / video.videoHeight).toFixed(1)}vh)`;
    };
    track = stream.getVideoTracks()[0];
    const cap = track.getCapabilities?.() || {};
    try { await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }); } catch {}
    // Con zoom se puede tener la tarjeta más lejos, donde la cámara sí enfoca.
    if (cap.zoom) { try { await track.applyConstraints({ advanced: [{ zoom: Math.min(cap.zoom.max, 2) }] }); } catch {} }
    if (cap.torch) r('linterna').hidden = false;
    estado('Aleja la tarjeta hasta que el número se vea NÍTIDO (unos 15–20 cm) y ponlo dentro del recuadro: se lee solo al quedar centrado (o presiona “Leer número”).');
    iniciarBarras();
    iniciarEncuadre();
  }

  // Revisa varias veces por segundo si el número está centrado; al quedar quieto unos cuadros, lo lee.
  function iniciarEncuadre() {
    timerEncuadre = setInterval(() => {
      const video = r('video');
      if (!autoActivo || ocupado || video.readyState < 2 || !video.videoWidth) return;
      let a;
      try { a = _analizarEncuadre(video, lienzoAnalisis); } catch { return; }
      r('guia').classList.toggle('lista', a.ok);
      r('pista').hidden = false;
      r('pista').textContent = a.pista;
      const quieta = a.ok && ultimaCaja &&
        ['l', 'r', 't', 'b'].every(k => Math.abs(a.caja[k] - ultimaCaja[k]) < 0.04);
      estables = a.ok ? (quieta ? estables + 1 : 1) : 0;
      ultimaCaja = a.ok ? a.caja : null;
      if (estables >= CUADROS_ESTABLES && Date.now() >= pausaHasta) {
        estables = 0;
        intentosAuto++;
        leer(true);
      }
    }, 250);
  }

  function detenerAuto(motivo) {
    autoActivo = false;
    r('guia').classList.remove('lista');
    r('pista').hidden = !motivo;
    r('pista').textContent = motivo || '';
  }

  // Si la tarjeta trae código de barras o QR, se lee solo (Chrome Android lo soporta sin descargar nada).
  async function iniciarBarras() {
    if (!('BarcodeDetector' in window)) return;
    let detector;
    try {
      const formatos = await BarcodeDetector.getSupportedFormats();
      if (!formatos.length) return;
      detector = new BarcodeDetector({ formats: formatos });
    } catch { return; }
    timerBarras = setInterval(async () => {
      if (ocupado || r('video').readyState < 2) return;
      try {
        const res = await detector.detect(r('video'));
        const cod = res.map(b => normalizarCodigo(b.rawValue)).find(Boolean);
        if (cod) {
          clearInterval(timerBarras);
          detenerAuto('Leído ✔');
          ponerDigitos(cod.split('').map(c => ({ c, conf: 100 })));
          navigator.vibrate?.(120);
          estado('Leído del código de barras / QR ✔. Revisa y presiona “Usar código”.');
        }
      } catch {}
    }, 400);
  }

  function mostrarSugerencia({ tarjeta, codigo, dist }) {
    const s = r('sugerencia');
    s.innerHTML = `<div>${dist ? '¿Es esta tarjeta?' : 'Tarjeta registrada:'} <b>${escapar(tarjeta.nombre)}</b></div>
      <div class="mono">${escapar(codigo)}</div>
      <button class="verde" type="button">Sí, usar este código</button>`;
    s.querySelector('button').onclick = () => {
      ponerDigitos(codigo.split('').map(c => ({ c, conf: 100 })));
      s.hidden = true;
      estado('Código corregido con la tarjeta registrada. Presiona “Usar código”.');
    };
    s.hidden = false;
  }

  r('linterna').onclick = async () => {
    linternaOn = !linternaOn;
    try { await track.applyConstraints({ advanced: [{ torch: linternaOn }] }); } catch { linternaOn = false; }
  };

  r('leer').onclick = () => leer(false);

  // Antes de cada foto extra: en modo automático espera (hasta ~2 s) a que el número siga centrado;
  // si no vuelve, se queda con las fotos que ya tiene. Con el botón solo deja pasar un instante.
  async function esperarEncuadre(auto) {
    const pausa = (ms) => new Promise(ok => setTimeout(ok, ms));
    if (!auto) { await pausa(150); return true; }
    for (let k = 0; k < 13; k++) {
      if (!dlg.open) return false;
      let a;
      try { a = _analizarEncuadre(r('video'), lienzoAnalisis); } catch { return false; }
      r('guia').classList.toggle('lista', a.ok);
      r('pista').textContent = a.ok ? 'Leyendo… no la muevas' : a.pista;
      if (a.ok) return true;
      await pausa(150);
    }
    return false;
  }

  async function leer(auto) {
    if (ocupado) return;
    const video = r('video');
    if (!video.videoWidth) { estado('La cámara aún no está lista.'); return; }
    ocupado = true;
    r('leer').disabled = true;
    r('sugerencia').hidden = true;
    if (auto) { navigator.vibrate?.(40); r('pista').textContent = 'Leyendo…'; }
    let perfecta = false, reconocida = null;
    try {
      const primera = _variantesGuia(video); // se toma la primera foto antes de que la tarjeta se mueva
      const ocr = await _obtenerOCR(estado);
      // Se toman varias fotos (cada una con sus desenfoques) y se vota entre todas.
      // Se para antes si la lectura ya es segura en todas sus casillas o si coincide con una tarjeta registrada.
      const lecturas = [];
      let digitos = [];
      for (let foto = 0; foto < FOTOS_MAX; foto++) {
        if (foto > 0 && !(await esperarEncuadre(auto))) break;
        estado(`Leyendo número… foto ${foto + 1}${foto + 1 > FOTOS_MIN ? ' (no muevas la tarjeta)' : ''}`);
        for (const img of foto ? _variantesGuia(video) : primera) {
          const { data } = await ocr.recognize(img);
          const ds = _fijarPrefijo(_digitosDeResultado(data));
          const conf = ds.reduce((s, d) => s + d.conf, 0) / (ds.length || 1);
          lecturas.push({ digitos: ds, foto, puntos: -Math.abs(ds.length - LARGO_CODIGO) * 100 + conf });
        }
        // Si ninguna lectura tiene 14, se usa la de largo más cercano y mayor confianza.
        digitos = _votar(lecturas) || [...lecturas].sort((a, b) => b.puntos - a.puntos)[0].digitos;
        if (confirmarRegistrada && (reconocida = _registradaDe(lecturas, digitos))) break;
        if (foto + 1 >= FOTOS_MIN && digitos.length === LARGO_CODIGO && !digitos.some(d => d.conf < CONFIANZA_MINIMA)) break;
      }
      if (reconocida) {
        ponerDigitos(reconocida.codigo.split('').map(c => ({ c, conf: 100 })));
        navigator.vibrate?.([80, 60, 80]);
        estado(`Tarjeta reconocida: ${reconocida.tarjeta.nombre} ✔`);
      } else if (!digitos.length) {
        estado('No se encontró el número. Aleja un poco la tarjeta hasta que se vea nítida, usa la linterna, o escríbelo en las casillas.');
      } else {
        ponerDigitos(digitos);
        navigator.vibrate?.(120);
        const dudas = digitos.filter(d => d.conf < CONFIANZA_MINIMA).length;
        const falta = digitos.length < LARGO_CODIGO
          ? ` (faltan ${LARGO_CODIGO - digitos.length}: toca la casilla donde falta y presiona “+ casilla”)`
          : digitos.length > LARGO_CODIGO ? ` (sobran ${digitos.length - LARGO_CODIGO}: toca la que sobra y presiona “− casilla”)` : '';
        estado(`Se leyeron ${digitos.length} caracteres${falta}` + (dudas ? `; revisa los ${dudas} en amarillo.` : '. Revisa y presiona “Usar código”.'));
        // ¿Se parece a una tarjeta ya registrada? Se busca con todas las lecturas.
        const parecida = lecturas.map(l => tarjetaParecida(l.digitos.map(d => d.c).join(''))).filter(Boolean).sort((a, b) => a.dist - b.dist)[0];
        if (parecida) mostrarSugerencia(parecida);
        perfecta = digitos.length === LARGO_CODIGO && !dudas;
      }
    } catch (e) {
      estado('Error al leer: ' + e.message);
    } finally {
      ocupado = false;
      r('leer').disabled = false;
    }
    // Tarjeta registrada reconocida: se muestra un momento y se usa sola (Cancelar todavía la detiene).
    if (reconocida) {
      detenerAuto('Reconocida ✔');
      setTimeout(() => { if (dlg.open) { resultado = reconocida.codigo; dlg.close(); } }, 900);
      return;
    }
    // Si la lectura salió completa y segura, ya no se lee solo; si no, se reintenta (unas pocas veces).
    if (perfecta) detenerAuto('Leído ✔');
    else if (autoActivo && intentosAuto >= INTENTOS_AUTO) detenerAuto('Revisa las casillas o presiona “Leer número”');
    else { pausaHasta = Date.now() + 1500; ultimaCaja = null; estables = 0; }
  }

  // ---------- Cierre ----------
  function apagar() {
    clearInterval(timerBarras);
    clearInterval(timerEncuadre);
    stream?.getTracks().forEach(t => t.stop());
    dlg.remove();
  }

  return new Promise((resolve) => {
    r('cancelar').onclick = () => dlg.close();
    r('usar').onclick = () => {
      const vacias = casillas().filter(i => !i.value);
      if (vacias.length) { estado('Faltan casillas por llenar (o quita las que sobran con “− casilla”).'); vacias[0].focus(); return; }
      const n = casillas().length;
      if (n !== LARGO_CODIGO) { estado(`El código debe tener ${LARGO_CODIGO} caracteres y tiene ${n}. ${n < LARGO_CODIGO ? 'Toca donde falta uno y presiona “+ casilla”.' : 'Toca el que sobra y presiona “− casilla”.'}`); return; }
      resultado = leerCasillas();
      dlg.close();
    };
    dlg.addEventListener('close', () => { apagar(); resolve(resultado); });
    dlg.showModal();

    iniciarCamara().catch((e) => {
      r('visor').hidden = true;
      r('controles').hidden = true;
      estado((e.name === 'NotAllowedError' ? 'No se dio permiso para la cámara.' : 'No se pudo abrir la cámara: ' + e.message) + ' Escribe el código en las casillas.');
      casillas()[0]?.focus();
    });
  });
}
