'use strict';

/*
  Come funziona
  - Il microfono viene letto come campioni grezzi (PCM a 16 bit, mono), senza MediaRecorder:
    così non serve decodificare tutto l'audio in memoria per girarlo.
  - Ogni pochi secondi i campioni finiscono in un Blob. L'audio originale è la fila dei Blob,
    quello al contrario è la stessa fila letta dal fondo, con ogni pezzo invertito.
  - Non c'è un limite di durata: conta solo lo spazio del dispositivo (circa 6 MB al minuto).
*/

const $ = (id) => document.getElementById(id);
const el = {
  wordmark: $('wordmark'), intro: $('intro'), stage: $('stage'), label: $('label'), time: $('time'),
  wave: $('wave'), canvas: $('canvas'), message: $('message'),
  controlsRecord: $('controlsRecord'), recBtn: $('recBtn'), recLabel: $('recLabel'),
  controlsReview: $('controlsReview'), reverseBtn: $('reverseBtn'), reverseLabel: $('reverseLabel'),
  newBtn: $('newBtn'), playBtn: $('playBtn'), saveBtn: $('saveBtn'),
  takes: $('takes'), takesList: $('takesList'),
};

const FRAME = 2048;          // campioni per blocco: un picco dell'onda per blocco
const SECONDS_PER_BLOB = 5;

const audio = new Audio();
audio.preload = 'auto';
audio.setAttribute('playsinline', '');

let state = 'idle';          // idle | starting | recording | stopping | review
let direction = 'forward';   // forward | reverse
let takes = [];
let current = null;
let takeCounter = 0;
let rec = null;              // registrazione in corso
let wakeLock = null;

/* ---------- Utilità ---------- */

function formatTime(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

function say(text) { el.message.textContent = text || ''; }

// Su iPhone decide se l'audio esce dalla cassa principale anche con la suoneria spenta.
function setAudioSession(type) {
  try { if (navigator.audioSession) navigator.audioSession.type = type; } catch (e) { /* non supportato */ }
}

async function keepScreenOn() {
  try {
    if (!navigator.wakeLock) return;
    const lock = await navigator.wakeLock.request('screen');
    if (rec) wakeLock = lock; else lock.release();
  } catch (e) { /* non essenziale */ }
}

function letScreenSleep() {
  if (wakeLock) wakeLock.release().catch(() => {});
  wakeLock = null;
}

/* ---------- WAV ---------- */

function wavHeader(samples, sampleRate) {
  const bytes = samples * 2;
  const v = new DataView(new ArrayBuffer(44));
  const text = (at, s) => { for (let i = 0; i < s.length; i++) v.setUint8(at + i, s.charCodeAt(i)); };
  text(0, 'RIFF');
  v.setUint32(4, Math.min(36 + bytes, 0xffffffff), true);
  text(8, 'WAVEfmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);              // PCM
  v.setUint16(22, 1, true);              // mono
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  text(36, 'data');
  v.setUint32(40, Math.min(bytes, 0xffffffff), true);
  return v.buffer;
}

function makeWav(parts, take) {
  const blob = new Blob([wavHeader(take.samples, take.sampleRate), ...parts], { type: 'audio/wav' });
  return { blob, url: URL.createObjectURL(blob) };
}

// Un pezzo alla volta, così anche un audio lungo non riempie la memoria.
async function buildReverse(take) {
  const parts = [];
  for (let i = take.parts.length - 1; i >= 0; i--) {
    const samples = new Int16Array(await take.parts[i].arrayBuffer());
    parts.push(new Blob([samples.reverse()]));
  }
  return makeWav(parts, take);
}

function getReverse(take) {
  if (!take.reversePromise) {
    take.reversePromise = buildReverse(take).then((r) => {
      if (take.deleted) URL.revokeObjectURL(r.url);
      take.reverse = r;
      return r;
    }, (err) => { take.reversePromise = null; throw err; });
  }
  return take.reversePromise;
}

/* ---------- Registrazione ---------- */

const WORKLET = `
class Capture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Int16Array(${FRAME});
    this.n = 0;
    this.live = true;
    this.port.onmessage = () => {
      this.live = false;
      const rest = this.buf.slice(0, this.n);
      this.port.postMessage({ samples: rest, last: true }, [rest.buffer]);
    };
  }
  process(inputs) {
    const ch = inputs[0];
    if (this.live && ch && ch.length) {
      for (let i = 0; i < ch[0].length; i++) {
        let x = 0;
        for (let c = 0; c < ch.length; c++) x += ch[c][i];
        x = Math.max(-1, Math.min(1, x / ch.length));
        this.buf[this.n++] = x < 0 ? x * 32768 : x * 32767;
        if (this.n === this.buf.length) {
          this.port.postMessage({ samples: this.buf }, [this.buf.buffer]);
          this.buf = new Int16Array(${FRAME});
          this.n = 0;
        }
      }
    }
    return this.live;
  }
}
registerProcessor('capture', Capture);`;

function addSamples(r, samples) {
  if (!samples.length) return;
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const a = Math.abs(samples[i]);
    if (a > peak) peak = a;
  }
  r.peaks.push(peak / 32768);
  r.pending.push(samples);
  r.pendingCount += samples.length;
  r.samples += samples.length;
  if (r.pendingCount >= r.ctx.sampleRate * SECONDS_PER_BLOB) flushPending(r);
}

function flushPending(r) {
  if (!r.pendingCount) return;
  r.parts.push(new Blob(r.pending));
  r.pending = [];
  r.pendingCount = 0;
}

async function connectCapture(r) {
  const source = r.ctx.createMediaStreamSource(r.stream);
  if (r.ctx.audioWorklet && window.AudioWorkletNode) {
    const url = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }));
    try {
      await r.ctx.audioWorklet.addModule(url);
      const node = new AudioWorkletNode(r.ctx, 'capture');
      let onLast;
      const last = new Promise((resolve) => { onLast = resolve; });
      node.port.onmessage = (e) => {
        if (r.closed) return;
        addSamples(r, e.data.samples);
        if (e.data.last) onLast();
      };
      source.connect(node);
      node.connect(r.ctx.destination);   // l'uscita è muta: serve solo a tenerlo attivo
      r.node = node;
      r.finish = () => {
        node.port.postMessage('stop');
        return Promise.race([last, new Promise((ok) => setTimeout(ok, 400))]);
      };
      return;
    } catch (e) {
      /* si passa al metodo compatibile qui sotto */
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  const node = r.ctx.createScriptProcessor(FRAME, 1, 1);
  node.onaudioprocess = (e) => {
    if (r.closed) return;
    const input = e.inputBuffer.getChannelData(0);
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const x = Math.max(-1, Math.min(1, input[i]));
      out[i] = x < 0 ? x * 32768 : x * 32767;
    }
    addSamples(r, out);
  };
  source.connect(node);
  node.connect(r.ctx.destination);
  r.node = node;                         // il riferimento evita che venga eliminato
  r.finish = () => Promise.resolve();
}

function releaseMic(r) {
  r.closed = true;
  clearTimeout(r.watchdog);
  if (r.stream) r.stream.getTracks().forEach((t) => { t.onended = null; t.stop(); });
  if (r.ctx) {
    r.ctx.onstatechange = null;
    r.ctx.close().catch(() => {});
  }
  letScreenSleep();
  setAudioSession('playback');
}

function micError(err) {
  switch (err && err.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'Il microfono è bloccato. Consentilo per questo sito nelle impostazioni del browser, poi ricarica la pagina.';
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'Nessun microfono trovato. Collegane uno e riprova.';
    case 'NotReadableError':
    case 'AbortError':
      return 'Il microfono è occupato. Chiudi le chiamate o le app che lo usano e riprova.';
    default:
      return 'La registrazione non è partita. Ricarica la pagina e riprova.';
  }
}

async function startRecording() {
  if (state !== 'idle' && state !== 'review') return;
  audio.pause();
  say('');

  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !Ctx) {
    say(window.isSecureContext === false
      ? 'Il microfono funziona solo su un indirizzo https. Apri il sito con https:// davanti.'
      : 'Questo browser non può usare il microfono. Apri la pagina in Safari o Chrome.');
    return;
  }

  const before = state;
  state = 'starting';
  render();
  setAudioSession('play-and-record');

  const r = {
    parts: [], pending: [], pendingCount: 0, peaks: [], samples: 0,
    stream: null, ctx: null, node: null, closed: false, watchdog: 0,
  };
  try {
    r.stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: true },
    });
    // Creato dopo il permesso: su iPhone prende così la frequenza giusta del microfono.
    r.ctx = new Ctx();
    r.ctx.resume().catch(() => {});
    await connectCapture(r);
  } catch (err) {
    releaseMic(r);
    state = before;
    render();
    say(micError(err));
    return;
  }

  rec = r;
  state = 'recording';
  direction = 'forward';
  render();
  keepScreenOn();

  // Chiamata in arrivo, Siri, cuffie scollegate...
  r.stream.getTracks().forEach((t) => {
    t.onended = () => stopRecording('Il microfono si è interrotto. Ho tenuto quello che avevi registrato.');
  });
  r.ctx.onstatechange = () => {
    if (rec !== r || state !== 'recording') return;
    if (r.ctx.state === 'running') say('');
    else {
      say('Registrazione in pausa. Tocca lo schermo per riprendere.');
      if (!document.hidden) r.ctx.resume().catch(() => {});
    }
  };
  r.watchdog = setTimeout(() => {
    if (rec === r && !r.samples) say('Non arriva audio dal microfono. Tocca lo schermo, oppure ferma e riprova.');
  }, 3000);
}

async function stopRecording(note) {
  if (state !== 'recording' || !rec) return;
  const r = rec;
  state = 'stopping';
  render();
  await r.finish();
  const sampleRate = r.ctx.sampleRate;
  releaseMic(r);
  rec = null;
  flushPending(r);

  if (!r.samples) {
    state = current ? 'review' : 'idle';
    render();
    say('Non ho registrato nessun suono. Riprova.');
    return;
  }

  const take = {
    number: ++takeCounter, parts: r.parts, peaks: r.peaks, samples: r.samples, sampleRate,
    duration: r.samples / sampleRate, forward: null, reverse: null, reversePromise: null, deleted: false,
  };
  take.forward = makeWav(take.parts, take);
  takes.unshift(take);
  openTake(take);
  say(typeof note === 'string' ? note : '');
}

function resumeIfPaused() {
  if (state === 'recording' && rec && rec.ctx.state !== 'running') rec.ctx.resume().catch(() => {});
}
document.addEventListener('pointerdown', resumeIfPaused);
document.addEventListener('visibilitychange', () => {
  if (document.hidden || state !== 'recording') return;
  resumeIfPaused();
  keepScreenOn();
});

/* ---------- Ascolto ---------- */

function openTake(take) {
  audio.pause();
  current = take;
  state = 'review';
  direction = 'forward';
  bars = null;
  audio.src = take.forward.url;
  say('');
  render();
}

function play() {
  const p = audio.play();
  if (p) {
    p.catch((err) => {
      // AbortError: un altro comando è arrivato prima. NotAllowedError: basta toccare Ascolta.
      if (err.name !== 'AbortError' && err.name !== 'NotAllowedError') {
        say('Non riesco a riprodurre questo audio. Prova a salvarlo o a registrarne un altro.');
      }
    });
  }
}

async function toggleDirection() {
  const take = current;
  if (state !== 'review' || !take) return;
  audio.pause();
  say('');

  if (direction === 'reverse') {
    direction = 'forward';
    audio.src = take.forward.url;
  } else {
    if (!take.reverse) {
      el.reverseBtn.disabled = true;
      const slow = setTimeout(() => say('Sto girando l\'audio…'), 250);
      try {
        await getReverse(take);
      } catch (e) {
        if (current === take && state === 'review') {
          say('Memoria insufficiente per girare questo audio. Elimina qualche registrazione e riprova.');
        }
        return;
      } finally {
        clearTimeout(slow);
        el.reverseBtn.disabled = false;
      }
      if (current !== take || state !== 'review') return;   // nel frattempo si è passati ad altro
      say('');
    }
    direction = 'reverse';
    audio.src = take.reverse.url;
  }
  render();
  play();
}

function progress() {
  if (!current) return 0;
  return Math.min(1, audio.currentTime / current.duration) || 0;
}

function seekTo(fraction) {
  if (!current) return;
  // Un soffio prima della fine, per non far scattare subito "ended".
  audio.currentTime = Math.max(0, Math.min(current.duration - 0.05, fraction * current.duration));
  tick();
}

audio.addEventListener('ended', () => { audio.currentTime = 0; updatePlayButton(); tick(); });
audio.addEventListener('play', () => { updatePlayButton(); loop(); });
audio.addEventListener('pause', () => { updatePlayButton(); tick(); });
audio.addEventListener('seeked', () => tick());

function updatePlayButton() {
  const on = !audio.paused && !audio.ended;
  el.playBtn.classList.toggle('is-playing', on);
  el.playBtn.setAttribute('aria-label', on ? 'Pausa' : 'Ascolta');
}

/* Tocca o trascina sull'onda per spostarti */
let dragging = false;
function seekFromPointer(e) {
  const box = el.wave.getBoundingClientRect();
  seekTo((e.clientX - box.left - WAVE_PAD) / (box.width - WAVE_PAD * 2));
}
el.wave.addEventListener('pointerdown', (e) => {
  if (state !== 'review') return;
  dragging = true;
  try { el.wave.setPointerCapture(e.pointerId); } catch (err) { /* non essenziale */ }
  seekFromPointer(e);
});
el.wave.addEventListener('pointermove', (e) => { if (dragging && state === 'review') seekFromPointer(e); });
['pointerup', 'pointercancel'].forEach((t) => el.wave.addEventListener(t, () => { dragging = false; }));
el.wave.addEventListener('keydown', (e) => {
  if (state !== 'review' || !current) return;
  const step = Math.max(1, current.duration / 20);
  const to = {
    ArrowLeft: audio.currentTime - step, ArrowRight: audio.currentTime + step,
    Home: 0, End: current.duration,
  }[e.key];
  if (to === undefined) return;
  e.preventDefault();
  seekTo(to / current.duration);
});

/* ---------- Salvataggio ---------- */

async function save() {
  if (!current) return;
  const reversed = direction === 'reverse';
  const wav = reversed ? current.reverse : current.forward;
  const name = `registrazione-${current.number}-${reversed ? 'al-contrario' : 'originale'}.wav`;

  // Sul telefono apre il pannello di condivisione (File, WhatsApp, AirDrop...).
  if (window.matchMedia('(pointer: coarse)').matches && navigator.canShare) {
    try {
      const file = new File([wav.blob], name, { type: 'audio/wav' });
      if (navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file] });
        return;
      }
    } catch (err) {
      if (err.name === 'AbortError') return;   // pannello chiuso dall'utente
    }
  }
  const a = document.createElement('a');
  a.href = wav.url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/* ---------- Elenco ---------- */

function deleteTake(take) {
  if (!window.confirm(`Eliminare la registrazione ${take.number}? Non si può recuperare.`)) return;
  const wasCurrent = take === current;
  if (wasCurrent) {
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
  }
  take.deleted = true;
  URL.revokeObjectURL(take.forward.url);
  if (take.reverse) URL.revokeObjectURL(take.reverse.url);
  takes = takes.filter((t) => t !== take);

  if (!wasCurrent) { render(); return; }
  current = null;
  if (takes.length) openTake(takes[0]);
  else { state = 'idle'; direction = 'forward'; say(''); render(); }
}

function renderTakes() {
  el.takes.hidden = state !== 'review' || !takes.length;
  el.takesList.textContent = '';
  takes.forEach((take) => {
    const li = document.createElement('li');

    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'take-open';
    if (take === current) open.setAttribute('aria-current', 'true');
    const name = document.createElement('span');
    name.textContent = `Registrazione ${take.number}`;
    const length = document.createElement('span');
    length.textContent = formatTime(take.duration);
    open.append(name, length);
    open.onclick = () => { openTake(take); play(); window.scrollTo({ top: 0, behavior: 'smooth' }); };

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'take-delete';
    del.setAttribute('aria-label', `Elimina registrazione ${take.number}`);
    del.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/></svg>';
    del.onclick = () => deleteTake(take);

    li.append(open, del);
    el.takesList.append(li);
  });
}

/* ---------- Onda ---------- */

const WAVE_PAD = 20;
const BAR = 4;
const GAP = 3;
const g = el.canvas.getContext('2d');
let size = { w: 0, h: 0 };
let bars = null;

function fitCanvas() {
  const w = el.wave.clientWidth;
  const h = el.wave.clientHeight;
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  if (w === size.w && h === size.h && el.canvas.width === Math.round(w * dpr)) return;
  size = { w, h };
  el.canvas.width = Math.round(w * dpr);
  el.canvas.height = Math.round(h * dpr);
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  bars = null;
}

function drawBar(x, level) {
  const h = Math.max(BAR, level * (size.h - 24));
  const y = (size.h - h) / 2;
  const r = BAR / 2;
  g.beginPath();
  g.arc(x + r, y + r, r, Math.PI, 0);
  g.arc(x + r, y + h - r, r, 0, Math.PI);
  g.closePath();
  g.fill();
}

const loudness = (p) => Math.pow(Math.min(1, p), 0.6);

function drawLive() {
  fitCanvas();
  g.clearRect(0, 0, size.w, size.h);
  g.globalAlpha = 1;
  g.fillStyle = getComputedStyle(document.body).getPropertyValue('--red');
  const peaks = rec.peaks;
  const pairs = Math.floor(peaks.length / 2);
  let x = size.w / 2;
  for (let i = pairs - 1; i >= 0 && x > -BAR; i--) {
    drawBar(x, loudness(Math.max(peaks[i * 2], peaks[i * 2 + 1]) * 1.4));
    x -= BAR + GAP;
  }
}

function computeBars() {
  const n = Math.max(1, Math.floor((size.w - WAVE_PAD * 2 + GAP) / (BAR + GAP)));
  const { peaks } = current;
  const out = [];
  let max = 0.02;                         // sotto questa soglia è silenzio: non va gonfiato
  for (let i = 0; i < n; i++) {
    const from = Math.floor((i * peaks.length) / n);
    const to = Math.max(from + 1, Math.floor(((i + 1) * peaks.length) / n));
    let p = 0;
    for (let k = from; k < to; k++) if (peaks[k] > p) p = peaks[k];
    if (p > max) max = p;
    out.push(p);
  }
  return out.map((p) => loudness(p / max));
}

// Al contrario il canvas è specchiato dal CSS, quindi la parte già sentita parte dal fondo.
function drawReview() {
  fitCanvas();
  if (!bars) bars = computeBars();
  g.clearRect(0, 0, size.w, size.h);
  g.fillStyle = direction === 'reverse' ? '#cfe0ff' : '#17206b';
  const p = progress();
  const n = bars.length;
  const x0 = (size.w - (n * (BAR + GAP) - GAP)) / 2;
  for (let i = 0; i < n; i++) {
    const at = (i + 0.5) / n;
    const heard = direction === 'reverse' ? at > 1 - p : at < p;
    g.globalAlpha = heard || p === 0 ? 1 : 0.35;
    drawBar(x0 + i * (BAR + GAP), bars[i]);
  }
}

function tick() {
  if (state === 'recording' && rec) {
    el.time.textContent = formatTime(rec.samples / rec.ctx.sampleRate);
    drawLive();
  } else if (state === 'review' && current) {
    const now = formatTime(audio.currentTime);
    const total = formatTime(current.duration);
    el.time.textContent = `${now} di ${total}`;
    el.wave.setAttribute('aria-valuenow', String(Math.round(progress() * 100)));
    el.wave.setAttribute('aria-valuetext', `${now} di ${total}`);
    drawReview();
  }
}

let looping = false;
function loop() {
  if (looping) return;
  looping = true;
  const step = () => {
    tick();
    if (state === 'recording' || (state === 'review' && !audio.paused)) requestAnimationFrame(step);
    else looping = false;
  };
  requestAnimationFrame(step);
}

/* ---------- Schermata ---------- */

function render() {
  const recording = state === 'recording' || state === 'stopping';
  const review = state === 'review';
  const starting = state === 'starting';
  const reversed = review && direction === 'reverse';

  // Mentre si aspetta il permesso del microfono resta visibile la schermata di prima.
  if (!starting) {
    document.body.dataset.state = recording ? 'recording' : state;
    document.body.dataset.dir = reversed ? 'reverse' : 'forward';
    document.querySelector('meta[name="theme-color"]').content = reversed ? '#17206b' : '#cfe0ff';
    el.wordmark.textContent = reversed ? 'esreveR' : 'Reverse';

    el.intro.hidden = state !== 'idle';
    el.stage.hidden = state === 'idle';
    el.controlsRecord.hidden = review;
    el.controlsReview.hidden = !review;
    renderTakes();
  }

  el.label.textContent = recording ? 'Ti ascolto' : (reversed ? 'Al contrario' : 'Originale');
  el.reverseLabel.textContent = reversed ? 'Torna all\'originale' : 'Reverse';
  el.recLabel.textContent = recording ? 'Ferma' : 'Registra';
  el.recBtn.disabled = starting || state === 'stopping';
  [el.newBtn, el.reverseBtn, el.playBtn, el.saveBtn].forEach((b) => { b.disabled = starting; });

  if (review) {
    el.wave.setAttribute('role', 'slider');
    el.wave.setAttribute('aria-label', 'Posizione nell\'audio');
    el.wave.setAttribute('aria-valuemin', '0');
    el.wave.setAttribute('aria-valuemax', '100');
    el.wave.tabIndex = 0;
  } else {
    ['role', 'aria-label', 'aria-valuemin', 'aria-valuemax', 'aria-valuenow', 'aria-valuetext', 'tabindex']
      .forEach((a) => el.wave.removeAttribute(a));
  }

  if (recording) loop();
  tick();
}

el.recBtn.addEventListener('click', () => (state === 'recording' ? stopRecording() : startRecording()));
el.newBtn.addEventListener('click', () => { window.scrollTo(0, 0); startRecording(); });
el.reverseBtn.addEventListener('click', toggleDirection);
el.playBtn.addEventListener('click', () => { if (audio.paused) play(); else audio.pause(); });
el.saveBtn.addEventListener('click', save);

if (window.ResizeObserver) new ResizeObserver(() => tick()).observe(el.wave);
else window.addEventListener('resize', () => tick());

window.addEventListener('beforeunload', (e) => {
  if (state === 'recording' || takes.length) { e.preventDefault(); e.returnValue = ''; }
});

render();
