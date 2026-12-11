// Lector del código impreso en la tarjeta: cámara + OCR (Tesseract.js) + código de barras/QR,
// con casillas editables para corregir lo que no se haya leído bien.
// Uso:  const codigo = await abrirLectorCodigo({ titulo: 'Código de la tarjeta' });  // null si se cancela

const LARGO_CODIGO = 14;      // caracteres del código impreso (UID de 7 bytes en hexadecimal, p. ej. 043FCFEA5E1F90)
const CONFIANZA_MINIMA = 75;  // por debajo de esto la casilla se marca en amarillo para revisarla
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

// Junta las lecturas que tienen exactamente LARGO_CODIGO caracteres y vota posición por posición.
// Donde las lecturas no coinciden (p. ej. una vio 8 y otra B) la casilla queda marcada como dudosa.
// Devuelve null si ninguna lectura tiene el largo correcto.
function _votar(listas) {
  const completas = listas.filter(l => l.length === LARGO_CODIGO);
  if (!completas.length) return null;
  return Array.from({ length: LARGO_CODIGO }, (_, i) => {
    const votos = {};
    for (const l of completas) {
      const v = votos[l[i].c] ??= { c: l[i].c, n: 0, conf: 0 };
      v.n++;
      v.conf = Math.max(v.conf, l[i].conf);
    }
    const ganador = Object.values(votos).sort((a, b) => b.n - a.n || b.conf - a.conf)[0];
    const unanime = ganador.n === completas.length;
    // con una sola lectura completa no hay con qué comparar: se usa la confianza del OCR
    return { c: ganador.c, conf: unanime && completas.length > 1 ? Math.max(ganador.conf, CONFIANZA_MINIMA) : (unanime ? ganador.conf : 0) };
  });
}

function _crearDialogo() {
  const dlg = document.createElement('dialog');
  dlg.className = 'dlg-codigo';
  dlg.innerHTML = `
    <h2 style="margin-top:0" data-r="titulo"></h2>
    <div class="visor" data-r="visor">
      <video playsinline muted autoplay data-r="video"></video>
      <div class="guia"></div>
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

function abrirLectorCodigo({ titulo = 'Código de la tarjeta' } = {}) {
  const dlg = _crearDialogo();
  const r = (n) => dlg.querySelector(`[data-r="${n}"]`);
  const estado = (t) => r('estado').textContent = t;
  r('titulo').textContent = titulo;

  let stream = null, track = null, timerBarras = null, linternaOn = false, ocupado = false;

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
    estado('Aleja la tarjeta hasta que el número se vea NÍTIDO (unos 15–20 cm), ponlo dentro del recuadro y presiona “Leer número”.');
    iniciarBarras();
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

  r('leer').onclick = async () => {
    if (ocupado) return;
    const video = r('video');
    if (!video.videoWidth) { estado('La cámara aún no está lista.'); return; }
    ocupado = true;
    r('leer').disabled = true;
    r('sugerencia').hidden = true;
    try {
      const imagenes = _variantesGuia(video); // se toma la foto antes de que la tarjeta se mueva
      const ocr = await _obtenerOCR(estado);
      estado('Leyendo número…');
      // Se prueba cada variante y gana la de largo más cercano al esperado y mayor confianza.
      const lecturas = [];
      for (const img of imagenes) {
        const { data } = await ocr.recognize(img);
        const digitos = _digitosDeResultado(data);
        const conf = digitos.reduce((s, d) => s + d.conf, 0) / (digitos.length || 1);
        lecturas.push({ digitos, puntos: -Math.abs(digitos.length - LARGO_CODIGO) * 100 + conf });
      }
      lecturas.sort((a, b) => b.puntos - a.puntos);
      const digitos = _votar(lecturas.map(l => l.digitos)) || lecturas[0].digitos;
      if (!digitos.length) {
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
      }
    } catch (e) {
      estado('Error al leer: ' + e.message);
    } finally {
      ocupado = false;
      r('leer').disabled = false;
    }
  };

  // ---------- Cierre ----------
  function apagar() {
    clearInterval(timerBarras);
    stream?.getTracks().forEach(t => t.stop());
    dlg.remove();
  }

  return new Promise((resolve) => {
    let resultado = null;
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
