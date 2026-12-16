import { FaceLandmarker, FilesetResolver } from './vendor/vision_bundle.mjs';

const $ = s => document.querySelector(s);
// ?embed hides the page header when shown inside a WordPress/Elementor iframe
if (new URLSearchParams(location.search).has('embed')) document.documentElement.classList.add('embed');
const D = 180 / Math.PI;
const ACC = '#ff5a3c', TEAL = '#14a3a0', CUR = '#ffffff';
const mean = a => a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN;
const sd = a => { if (a.length < 2) return NaN; const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)); };
const median = a => { if (!a.length) return NaN; const b = [...a].sort((x, y) => x - y), m = b.length >> 1; return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2; };
const f1 = x => Number.isFinite(x) ? x.toFixed(1) : '–';
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

// session state: on = exercise running, loading = exercise screen open while the camera/tracker starts
const ST = { on: false, loading: false, ex: null, phase: 'calib', still: null };
if (location.search.includes('debug')) window.__st = ST; // lets automated tests read game state

/* ---------- settings ---------- */
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { } }
};
const DEF = {
  src: 'camera', voice: 'on', smooth: 'med', invX: 'off', invY: 'off', fs: 'on',
  'tf-n': '12', 'tf-size': '4', 'tf-range': '30', 'tf-dwell': '800', 'tf-pattern': 'random', 'tf-vision': 'visible',
  'jpe-n': '6', 'jpe-order': 'blocked', 'jpe-mode': 'test', 'jpe-thr': '30', 'jpe-rezero': 'on', 'jpe-tick': 'on',
  'jpe-rotL': true, 'jpe-rotR': true, 'jpe-flex': false, 'jpe-ext': false,
  'mt-pattern': 'all', 'mt-speed': '7', 'mt-dur': '30', 'mt-range': '30',
  'rl-amp': '30', 'rl-n': '5', 'rl-order': 'blocked', 'rl-mode': 'test',
  'rl-rotL': true, 'rl-rotR': true, 'rl-flex': false, 'rl-ext': false,
  'bp-diff': 'med', 'bp-dur': '60', 'bp-range': '20', 'gl-diff': 'easy', 'gl-dur': '60', 'gl-obs': 'on', 'ls-dir': 'horizontal', 'ls-bpm': '60', 'ls-dur': '60'
};
const S = { ...DEF, ...store.get('jpe.settings', {}) };
// movement tracking speeds were lowered: carry a saved Slow/Medium/Fast choice over to the new values
S['mt-speed'] = { 8: '4', 14: '7', 22: '10' }[S['mt-speed']] || S['mt-speed'];
for (const k in DEF) {
  const el = document.getElementById(k);
  if (!el) continue;
  // settings can't change while an exercise screen is open (it would reset tracking mid-session)
  const busy = () => { if (!ST.on && !ST.loading) return false; el.type === 'checkbox' ? el.checked = !!S[k] : el.value = S[k]; return true; };
  if (el.type === 'checkbox') { el.checked = !!S[k]; el.onchange = () => { if (busy()) return; S[k] = el.checked; store.set('jpe.settings', S); }; }
  else {
    el.value = S[k];
    el.onchange = () => {
      if (busy()) return;
      S[k] = el.value; store.set('jpe.settings', S);
      if (k === 'src') setSource();
      if (k === 'smooth') resetFilters();
    };
  }
}

/* ---------- sound ---------- */
let AC = null;
function unlockAudio() { try { AC ??= new (window.AudioContext || window.webkitAudioContext)(); AC.resume(); } catch { } }
function beep(f = 660, d = 0.12, v = 0.18) {
  if (!AC) return;
  const o = AC.createOscillator(), g = AC.createGain(), t = AC.currentTime;
  o.frequency.value = f; g.gain.setValueAtTime(v, t); g.gain.exponentialRampToValueAtTime(0.001, t + d);
  o.connect(g).connect(AC.destination); o.start(t); o.stop(t + d + 0.03);
}
function say(text) {
  if (S.voice !== 'on' || !window.speechSynthesis) return;
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text); u.rate = 0.95; speechSynthesis.speak(u);
}

/* ---------- one-euro filter ---------- */
class OneEuro {
  constructor(minCut, beta, dCut = 1) { Object.assign(this, { minCut, beta, dCut, t: null }); }
  f(x, t) {
    if (this.t == null) { this.t = t; this.x = x; this.dx = 0; return x; }
    const dt = Math.max(1e-3, (t - this.t) / 1000); this.t = t;
    const a = c => 1 / (1 + 1 / (2 * Math.PI * c * dt));
    this.dx += a(this.dCut) * ((x - this.x) / dt - this.dx);
    this.x += a(this.minCut + this.beta * Math.abs(this.dx)) * (x - this.x);
    return this.x;
  }
}

/* ---------- tracker ---------- */
const T = {
  lm: null, video: $('#vid'), stream: null, ok: false, yaw: 0, pitch: 0, raw: { y: 0, p: 0 },
  nose: null, R: null, R0: null, off: { y: 0, p: 0 }, hist: [], lastVT: -1, mouse: null,
  map: { cx: 0, cy: 0, g: 10 }, fy: null, fp: null
};
function resetFilters() {
  const m = { low: [2, 0.05], med: [1, 0.02], high: [0.5, 0.01] }[S.smooth] || [1, 0.02];
  T.fy = new OneEuro(...m); T.fp = new OneEuro(...m); T.hist = [];
}
resetFilters();
addEventListener('mousemove', e => { T.mouse = { x: e.clientX, y: e.clientY }; });

function setStatus(text, cls = '') {
  const el = $('#status'); el.textContent = text; el.className = 'pill ' + cls;
  if (ST.loading) stageMsg(cls === 'err' ? `${esc(text)}<small>${text.startsWith('Camera blocked') ? 'allow camera access in the browser address bar, then press Back and try again' : 'press Back and try again'}</small>` : `${esc(text)}<small>the first start can take up to a minute</small>`);
}

let camLoad = null;
function startCamera() {
  camLoad ??= openCamera().then(ok => { if (!ok) camLoad = null; return ok; });
  return camLoad;
}
async function openCamera() {
  if (T.stream && T.lm) return true;
  if (!navigator.mediaDevices?.getUserMedia) { setStatus('Camera needs https or localhost', 'err'); return false; }
  setStatus('Requesting camera…');
  try {
    T.stream ??= await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } }, audio: false });
  } catch (e) { setStatus('Camera blocked (' + e.name + ')', 'err'); return false; }
  T.video.srcObject = T.stream;
  try { await T.video.play(); } catch { }
  if (!T.lm) {
    setStatus('Loading face tracker…');
    const opts = d => ({
      baseOptions: { modelAssetPath: './vendor/face_landmarker.task', delegate: d },
      runningMode: 'VIDEO', numFaces: 1, outputFacialTransformationMatrixes: true
    });
    try {
      const fs = await FilesetResolver.forVisionTasks('./vendor/wasm');
      try { T.lm = await FaceLandmarker.createFromOptions(fs, opts('GPU')); }
      catch { T.lm = await FaceLandmarker.createFromOptions(fs, opts('CPU')); }
    } catch (e) { console.error(e); setStatus('Face tracker failed to load', 'err'); return false; }
  }
  setStatus('Tracking', 'ok');
  $('#cam-btn').textContent = 'Camera on';
  return true;
}

function setSource() {
  T.ok = false; T.R0 = null; T.off = { y: 0, p: 0 }; resetFilters();
  if (S.src === 'mouse') setStatus('Mouse demo', 'ok');
  else setStatus(T.lm ? 'Tracking' : 'Camera off', T.lm ? 'ok' : '');
}

// 4x4 transform -> 3x3 rotation. Detect layout from where the translation sits (z is tens of cm).
function toR(d) {
  const col = Math.abs(d[14]) >= Math.abs(d[11]);
  const R = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) R[i][j] = col ? d[j * 4 + i] : d[i * 4 + j];
  return R;
}
// rotation of R expressed in the neutral head frame: R0^T R
function rel(R0, R) {
  const M = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) M[i][j] += R0[k][i] * R[k][j];
  return M;
}
// nose direction = head +z axis. Right rotation and extension are positive.
function angles(R) {
  const fx = R[0][2], fy = R[1][2], fz = R[2][2];
  return { y: Math.atan2(-fx, fz) * D, p: Math.atan2(fy, Math.hypot(fx, fz)) * D };
}

function track(now) {
  let y, p;
  if (S.src === 'mouse') {
    if (!T.mouse) { T.ok = false; return; }
    y = (T.mouse.x - T.map.cx) / T.map.g - T.off.y;
    p = (T.map.cy - T.mouse.y) / T.map.g - T.off.p;
  } else {
    if (!T.lm || T.video.readyState < 2) { T.ok = false; return; }
    if (T.video.currentTime === T.lastVT) return;
    T.lastVT = T.video.currentTime;
    let res;
    try { res = T.lm.detectForVideo(T.video, now); } catch { return; }
    const m = res.facialTransformationMatrixes?.[0], L = res.faceLandmarks?.[0];
    if (!m || !L) { T.ok = false; T.nose = null; return; }
    T.nose = L[1];
    T.R = toR(m.data);
    ({ y, p } = angles(T.R0 ? rel(T.R0, T.R) : T.R));
    if (S.invX === 'on') y = -y;
    if (S.invY === 'on') p = -p;
  }
  T.ok = true; T.raw = { y, p };
  T.yaw = T.fy.f(y, now); T.pitch = T.fp.f(p, now);
  T.hist.push([now, T.yaw, T.pitch]);
  while (T.hist.length && now - T.hist[0][0] > 600) T.hist.shift();
}
function speed(now) {
  const h = T.hist;
  if (h.length < 3 || now - h[h.length - 1][0] > 250) return 999;
  const b = h[h.length - 1]; let i = 0;
  while (i < h.length - 2 && b[0] - h[i][0] > 250) i++;
  const a = h[i], dt = (b[0] - a[0]) / 1000;
  return dt > 0.05 ? Math.hypot(b[1] - a[1], b[2] - a[2]) / dt : 999;
}
function setNeutral() {
  if (S.src === 'mouse') { T.off.y += T.raw.y; T.off.p += T.raw.p; }
  else if (T.R) T.R0 = T.R;
  resetFilters();
}

/* ---------- target finding ---------- */
class TargetFinding {
  constructor() {
    this.kind = 'tf'; this.name = 'Target finding';
    this.n = +S['tf-n']; this.r = +S['tf-size'] / 2; this.dwell = +S['tf-dwell'];
    this.yR = +S['tf-range']; this.pR = Math.round(this.yR * 0.6);
    this.center = S['tf-pattern'] === 'center'; this.hidden = S['tf-vision'] === 'hidden';
    this.limit = 10000; this.trials = []; this.i = -1; this.done = false;
    this.settings = { targets: this.n, size: +S['tf-size'], range: this.yR, dwell: this.dwell, pattern: S['tf-pattern'], cursor: S['tf-vision'] };
    this.targets = []; let prev = { y: 0, p: 0 };
    for (let k = 0; k < this.n; k++) {
      let t, tries = 0;
      do {
        t = { y: (Math.random() * 2 - 1) * this.yR, p: (Math.random() * 2 - 1) * this.pR }; tries++;
      } while (tries < 200 && (Math.hypot(t.y, t.p) < this.yR * 0.3 || Math.hypot(t.y - prev.y, t.p - prev.p) < this.yR * 0.4));
      t.y = Math.round(t.y * 10) / 10; t.p = Math.round(t.p * 10) / 10;
      this.targets.push(t); prev = this.center ? { y: 0, p: 0 } : t;
    }
  }
  gain(W, H) { return Math.min((W / 2 - 30) / (this.yR + 5), (H / 2 - 60) / (this.pR + 5)); }
  start(now) { say(this.hidden ? 'Find each target. The pointer disappears once you move.' : 'Point your nose at each target and hold.'); this.next(now); }
  next(now) {
    this.i++;
    if (this.i >= this.n) { this.done = true; return; }
    if (this.center && this.i > 0) { this.phase = 'center'; this.cIn = null; }
    else this.begin(now);
  }
  begin(now) {
    const t = this.targets[this.i];
    this.cur = { t, shown: now, start: { y: T.yaw, p: T.pitch }, last: { y: T.yaw, p: T.pitch }, path: 0, pathAtEntry: 0, entries: 0, inSince: null, rt: null, moved: false, still: null };
    this.phase = 'target';
  }
  update(now, P) {
    if (this.phase === 'feedback') { if (now > this.fbUntil) this.next(now); return; }
    if (!P.ok) return;
    if (this.phase === 'center') {
      if (Math.hypot(P.yaw, P.pitch) <= Math.max(this.r, 2)) { this.cIn ??= now; if (now - this.cIn >= 400) this.begin(now); }
      else this.cIn = null;
      return;
    }
    const c = this.cur, t = c.t;
    c.path += Math.hypot(P.yaw - c.last.y, P.pitch - c.last.p); c.last = { y: P.yaw, p: P.pitch };
    const fromStart = Math.hypot(P.yaw - c.start.y, P.pitch - c.start.p);
    if (c.rt == null && fromStart > 2) c.rt = now - c.shown;
    const d = Math.hypot(P.yaw - t.y, P.pitch - t.p);
    if (this.hidden) {
      const dist0 = Math.hypot(t.y - c.start.y, t.p - c.start.p);
      if (fromStart > 3) c.moved = true;
      if (c.moved && fromStart > dist0 * 0.4 && P.speed < 5) {
        c.still ??= now;
        if (now - c.still >= 900) return this.record(now, true, d, P);
      } else c.still = null;
    } else {
      if (d <= this.r) {
        if (c.inSince == null) { c.inSince = now; c.entries++; c.pathAtEntry = c.path; }
        if (now - c.inSince >= this.dwell) return this.record(now, true, d, P);
      } else c.inSince = null;
    }
    if (now - c.shown > this.limit) this.record(now, false, d, P);
  }
  record(now, hit, d, P) {
    const c = this.cur, t = c.t;
    const straight = Math.hypot(t.y - c.start.y, t.p - c.start.p);
    const path = this.hidden ? c.path : c.pathAtEntry;
    this.trials.push({
      trial: this.i + 1, target_yaw: t.y, target_pitch: t.p, hit,
      reaction_ms: c.rt != null ? Math.round(c.rt) : null,
      movement_ms: hit ? Math.round((this.hidden ? c.still : c.inSince) - c.shown) : null,
      efficiency: hit && path > 0 ? Math.min(1, straight / path) : null,
      overshoots: hit && !this.hidden ? c.entries - 1 : null,
      end_yaw: +P.yaw.toFixed(2), end_pitch: +P.pitch.toFixed(2), error_deg: +d.toFixed(2)
    });
    this.land = { y: P.yaw, p: P.pitch, hit, d };
    hit ? beep(this.hidden ? 700 : 990, 0.12) : beep(220, 0.25);
    this.phase = 'feedback'; this.fbUntil = now + (this.hidden ? 1300 : hit ? 250 : 700);
  }
  hud() { return `Target ${Math.min(this.i + 1, this.n)} / ${this.n}`; }
  msg() {
    if (this.phase === 'center') return 'Back to the center';
    if (this.phase === 'feedback' && this.hidden) return `${f1(this.land.d)}° off<small>white cross is where you landed</small>`;
    if (this.phase === 'feedback' && !this.land.hit) return 'Time up';
    return '';
  }
  draw(x, W, H, g, now) {
    const cx = W / 2, cy = H / 2, X = y => cx + y * g, Y = p => cy - p * g;
    grid(x, cx, cy, g, this.yR + 5, this.pR + 5);
    const rr = Math.max(8, this.r * g);
    if (this.phase === 'center') {
      ring(x, cx, cy, Math.max(rr, 2 * g), '#ffffffaa', 3);
      if (this.cIn) arc(x, cx, cy, Math.max(rr, 2 * g) + 8, (now - this.cIn) / 400, CUR);
    } else if (this.cur) {
      const t = this.cur.t, tx = X(t.y), ty = Y(t.p);
      x.fillStyle = this.phase === 'feedback' && this.land.hit && !this.hidden ? TEAL : ACC;
      x.beginPath(); x.arc(tx, ty, rr, 0, 7); x.fill();
      ring(x, tx, ty, rr + 6, '#ff5a3c55', 2);
      if (!this.hidden && this.cur.inSince && this.phase === 'target') arc(x, tx, ty, rr + 10, (now - this.cur.inSince) / this.dwell, CUR);
      if (this.phase === 'feedback' && this.hidden) {
        const lx = X(this.land.y), ly = Y(this.land.p);
        x.strokeStyle = '#ffffff88'; x.lineWidth = 2; x.beginPath(); x.moveTo(tx, ty); x.lineTo(lx, ly); x.stroke();
        cross(x, lx, ly, 10, CUR);
      }
    }
    const showCur = !this.hidden || this.phase === 'center' || (this.phase === 'target' && !this.cur.moved);
    if (showCur && T.ok) dot(x, X(T.yaw), Y(T.pitch));
  }
  summary() {
    const tr = this.trials, hits = tr.filter(t => t.hit);
    if (this.hidden) return { hidden: true, n: tr.length, err: mean(tr.map(t => t.error_deg)), rt: median(tr.map(t => t.reaction_ms).filter(v => v != null)), mt: median(hits.map(t => t.movement_ms)), eff: mean(hits.map(t => t.efficiency).filter(v => v != null)) };
    return { n: tr.length, hits: hits.length, rt: median(tr.map(t => t.reaction_ms).filter(v => v != null)), mt: median(hits.map(t => t.movement_ms)), eff: mean(hits.map(t => t.efficiency).filter(v => v != null)), over: mean(hits.map(t => t.overshoots)) };
  }
}

/* ---------- JPE ---------- */
const DIRS = {
  rotL: { label: 'Rotation left', short: 'L', cmd: 'Turn your head to the left', show: 'Turn left ←', axis: 'y', sign: -1 },
  rotR: { label: 'Rotation right', short: 'R', cmd: 'Turn your head to the right', show: 'Turn right →', axis: 'y', sign: 1 },
  flex: { label: 'Flexion', short: 'F', cmd: 'Bend your head down', show: 'Head down ↓', axis: 'p', sign: -1 },
  ext: { label: 'Extension', short: 'E', cmd: 'Tilt your head up', show: 'Head up ↑', axis: 'p', sign: 1 }
};
class JPE {
  constructor() {
    this.kind = 'jpe'; this.name = 'Head repositioning';
    this.dirs = Object.keys(DIRS).filter(k => S['jpe-' + k]);
    if (!this.dirs.length) this.dirs = ['rotL', 'rotR'];
    this.nPer = +S['jpe-n']; this.train = S['jpe-mode'] === 'train'; this.rezero = S['jpe-rezero'] === 'on';
    this.thrRot = +S['jpe-thr']; this.tick = S['jpe-tick'] === 'on';
    this.seq = this.dirs.flatMap(d => Array(this.nPer).fill(d));
    if (S['jpe-order'] === 'random') shuffle(this.seq);
    this.settings = { movements: this.dirs.map(d => DIRS[d].label), perMovement: this.nPer, order: S['jpe-order'], mode: S['jpe-mode'], minExcursion: this.thrRot, reference: this.rezero ? 'trial start' : 'calibrated neutral' };
    this.trials = []; this.k = -1; this.done = false;
  }
  gain(W, H) { return Math.min(W, H) / 2 / 45; }
  thr(dir) { return DIRS[dir].axis === 'y' ? this.thrRot : Math.round(this.thrRot * 0.6); }
  start(now) { this.next(now, true); }
  next(now, first) {
    this.k++;
    if (this.k >= this.seq.length) { this.done = true; say('Finished. You can open your eyes.'); return; }
    const dir = this.seq[this.k];
    this.cur = { dir, ref: null, peak: 0, reached: false, t0: now, attempts: (this.redo ? this.cur.attempts + 1 : 1) };
    this.redo = false;
    this.phase = 'ready'; this.still = null;
    say(first || this.train ? 'Close your eyes and hold your head in its neutral position.' : 'Keep your eyes closed and hold still.');
  }
  exc(P) { const d = DIRS[this.cur.dir], v = d.axis === 'y' ? P.yaw - this.cur.ref.y : P.pitch - this.cur.ref.p; return v * d.sign; }
  update(now, P) {
    const c = this.cur;
    if (this.phase === 'gap' || this.phase === 'feedback') { if (now > this.until) this.next(now); return; }
    if (this.phase === 'ready') {
      if (P.ok && P.speed < 4 && now - c.t0 > 1500) {
        this.still ??= now;
        if (now - this.still > 1200) {
          c.ref = this.rezero ? { y: P.yaw, p: P.pitch } : { y: 0, p: 0 };
          c.tOut = now; beep(880, 0.15); say(DIRS[c.dir].cmd); this.phase = 'out';
        }
      } else this.still = null;
      return;
    }
    if (this.phase === 'out' || this.phase === 'back') {
      if (P.ok) c.peak = Math.max(c.peak, this.exc(P));
      else if (c.peak >= this.thr(c.dir) * 0.6) c.peak = Math.max(c.peak, this.thr(c.dir)); // face lost far out
      if (!c.reached && c.peak >= this.thr(c.dir)) {
        // far enough: tell the person (eyes closed) to come back. Falling two-note chime always, voice unless set to tone only.
        c.reached = true; beep(660, 0.12); setTimeout(() => beep(494, 0.2), 160);
        if (this.tick) setTimeout(() => say('Now bring your head back to the start.'), 250);
      }
      if (this.phase === 'out' && c.reached) this.phase = 'back';
      if (this.phase === 'out' && now - c.tOut > 15000) {
        say('Not far enough. Let\'s repeat that one.'); this.redo = true; this.k--; this.phase = 'gap'; this.until = now + 2500; return;
      }
      if (this.phase === 'back') {
        if (P.ok && this.exc(P) < c.peak * 0.4 && P.speed < 5) {
          this.still ??= now;
          if (now - this.still > 700) this.record(now, P);
        } else this.still = null;
        if (now - c.tOut > 25000) { say('Let\'s repeat that one.'); this.redo = true; this.k--; this.phase = 'gap'; this.until = now + 2500; }
      }
    }
  }
  mark(now, P) { if (this.phase === 'back' && P.ok) this.record(now, P); }
  record(now, P) {
    const c = this.cur, d = DIRS[c.dir];
    const ey = P.yaw - c.ref.y, ep = P.pitch - c.ref.p;
    const along = d.axis === 'y' ? ey : ep;
    const tr = {
      trial: this.trials.length + 1, direction: d.label, dir: c.dir,
      end_yaw: +ey.toFixed(2), end_pitch: +ep.toFixed(2), error_deg: +Math.hypot(ey, ep).toFixed(2),
      signed_deg: +(-d.sign * along).toFixed(2), peak_deg: +c.peak.toFixed(1), attempts: c.attempts
    };
    this.trials.push(tr); this.last = tr;
    beep(520, 0.18);
    if (this.train) {
      const w = [];
      if (Math.abs(ey) >= 1) w.push(`${Math.round(Math.abs(ey))} ${ey > 0 ? 'right' : 'left'}`);
      if (Math.abs(ep) >= 1) w.push(`${Math.round(Math.abs(ep))} ${ep > 0 ? 'up' : 'down'}`);
      say('Open your eyes. ' + (w.length ? w.join(', ') : 'Spot on.'));
      this.phase = 'feedback'; this.until = now + 4000;
    } else { this.phase = 'gap'; this.until = now + 900; }
  }
  hud() { return `Rep ${Math.min(this.k + 1, this.seq.length)} / ${this.seq.length} · ${DIRS[this.cur?.dir]?.label || ''}`; }
  msg() {
    const c = this.cur; if (!c) return '';
    if (this.phase === 'ready') return 'Eyes closed, hold neutral<small>the cue sounds when you are still</small>';
    if (this.phase === 'out') return DIRS[c.dir].show + '<small>keep going until the cue tells you to come back</small>';
    if (this.phase === 'back') return 'Return to the start<small>stay still when you think you are there</small>';
    if (this.phase === 'feedback') return `${f1(this.last.error_deg)}° error<small>${this.last.signed_deg > 0 ? 'overshoot' : 'undershoot'} ${f1(Math.abs(this.last.signed_deg))}° along the movement</small>`;
    return '';
  }
  draw(x, W, H, g) {
    const cx = W / 2, cy = H * 0.58;
    if (this.phase === 'out' && this.cur.ref) {
      const w = Math.min(W * 0.6, 520), bx = cx - w / 2, by = cy, p = Math.max(0, Math.min(1, this.cur.peak / this.thr(this.cur.dir)));
      x.fillStyle = '#ffffff22'; x.fillRect(bx, by, w, 14);
      x.fillStyle = p >= 1 ? TEAL : ACC; x.fillRect(bx, by, w * p, 14);
      x.fillStyle = '#ffffffaa'; x.font = '600 15px Figtree,sans-serif'; x.textAlign = 'center';
      x.fillText(`excursion ${Math.round(this.cur.peak)}° of ${this.thr(this.cur.dir)}°`, cx, by + 40);
    }
    if (this.phase === 'feedback') {
      const s = Math.min(W, H) * 0.32 / 10;
      ring(x, cx, cy, 5 * s, '#ffffff55', 2);
      x.fillStyle = '#ffffff88'; x.font = '13px Figtree,sans-serif'; x.textAlign = 'left'; x.fillText('5°', cx + 5 * s * 0.72, cy - 5 * s * 0.72);
      cross(x, cx, cy, 14, '#ffffffaa');
      const ex = Math.max(-11, Math.min(11, this.last.end_yaw)), ep = Math.max(-11, Math.min(11, this.last.end_pitch));
      dot(x, cx + ex * s, cy - ep * s, ACC);
    }
  }
  summary() {
    const by = {};
    for (const d of this.dirs) {
      const t = this.trials.filter(r => r.dir === d); if (!t.length) continue;
      by[d] = { n: t.length, ae: mean(t.map(r => r.error_deg)), aeH: mean(t.map(r => Math.abs(r.end_yaw))), aeV: mean(t.map(r => Math.abs(r.end_pitch))), ce: mean(t.map(r => r.signed_deg)), ve: sd(t.map(r => r.signed_deg)) };
    }
    return { by, ae: mean(this.trials.map(r => r.error_deg)), n: this.trials.length };
  }
}

/* ---------- moving-target tracking ---------- */
const PATHS = { eight: 'Figure of eight', zigzag: 'Zigzag', random: 'Random curve' };
const ZIG = [[0, 0], [.25, .8], [.5, 0], [.75, .8], [1, 0], [.75, -.8], [.5, 0], [.25, -.8], [0, 0], [-.25, .8], [-.5, 0], [-.75, .8], [-1, 0], [-.75, -.8], [-.5, 0], [-.25, -.8], [0, 0]];
function pathPoints(kind) {
  const out = [];
  if (kind === 'zigzag') {
    for (let i = 0; i < ZIG.length - 1; i++) { const [a, b] = ZIG[i], [c, d] = ZIG[i + 1]; for (let k = 0; k < 40; k++) out.push([a + (c - a) * k / 40, b + (d - b) * k / 40]); }
    out.push(ZIG.at(-1)); return out;
  }
  let f;
  if (kind === 'eight') f = u => [Math.sin(u), 0.9 * Math.sin(2 * u)];
  else {
    // closed curve from three random harmonics per axis
    const h = () => [1, .6, .35].map(a => [a * (0.7 + Math.random() * 0.6), Math.random() * Math.PI * 2]);
    const ax = h(), ay = h(), sum = (c, u) => c.reduce((s, [a, ph], i) => s + a * Math.sin((i + 1) * u + ph), 0);
    f = u => [sum(ax, u), sum(ay, u)];
  }
  for (let i = 0; i <= 1200; i++) out.push(f(i / 1200 * Math.PI * 2));
  if (kind === 'random') {
    const mx = Math.max(...out.map(p => Math.abs(p[0]))), my = Math.max(...out.map(p => Math.abs(p[1])));
    return out.map(p => [p[0] / mx, p[1] / my]);
  }
  return out;
}
// path parameterised by arc length in degrees, so the target moves at constant angular speed
class Path {
  constructor(kind, yR, pR) {
    this.kind = kind; this.pts = pathPoints(kind).map(([a, b]) => [a * yR, b * pR]); this.cum = [0];
    for (let i = 1; i < this.pts.length; i++) this.cum.push(this.cum[i - 1] + Math.hypot(this.pts[i][0] - this.pts[i - 1][0], this.pts[i][1] - this.pts[i - 1][1]));
    this.L = this.cum.at(-1);
  }
  at(s) {
    s = ((s % this.L) + this.L) % this.L;
    let lo = 0, hi = this.cum.length - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (this.cum[m] <= s) lo = m; else hi = m; }
    const a = this.pts[lo], b = this.pts[hi], t = (s - this.cum[lo]) / ((this.cum[hi] - this.cum[lo]) || 1);
    return { y: a[0] + (b[0] - a[0]) * t, p: a[1] + (b[1] - a[1]) * t };
  }
}
const r1 = v => v == null ? null : Math.round(v * 10) / 10;
class MovingTarget {
  constructor() {
    this.kind = 'mt'; this.name = 'Movement tracking';
    this.yR = +S['mt-range']; this.pR = Math.round(this.yR * 0.6); this.v = +S['mt-speed']; this.dur = +S['mt-dur'] * 1000; this.r = 3;
    this.kinds = S['mt-pattern'] === 'all' ? ['eight', 'zigzag', 'random'] : [S['mt-pattern']];
    this.settings = { patterns: this.kinds.map(k => PATHS[k]), speed: this.v, duration: this.dur / 1000, range: this.yR };
    this.trials = []; this.i = -1; this.done = false;
  }
  gain(W, H) { return Math.min((W / 2 - 30) / (this.yR + 5), (H / 2 - 60) / (this.pR + 5)); }
  start(now) { say('Keep the pointer on the moving target.'); this.next(now); }
  next(now) {
    this.i++;
    if (this.i >= this.kinds.length) { this.done = true; return; }
    this.path = new Path(this.kinds[this.i], this.yR, this.pR); this.phase = 'lead'; this.t0 = now; this.samples = [];
  }
  tgt(now) { return this.phase === 'move' ? this.path.at(this.v * (now - this.tm) / 1000) : this.path.at(0); }
  update(now, P) {
    if (this.phase === 'rest') { if (now > this.until) this.next(now); return; }
    if (this.phase === 'lead') { if (now - this.t0 > 3000) { this.phase = 'move'; this.tm = now; beep(880, 0.1); } return; }
    const t = now - this.tm;
    if (t >= this.dur) return this.finishTrial(now);
    const g = this.path.at(this.v * t / 1000);
    this.samples.push([t, g.y, g.p, P.ok ? P.yaw : null, P.ok ? P.pitch : null]);
  }
  finishTrial(now) {
    const all = this.samples, ok = all.filter(s => s[3] != null), v = this.v, path = this.path;
    const d = ok.map(s => Math.hypot(s[3] - s[1], s[4] - s[2]));
    // lag: shift the target trace back in time to find the delay that best explains the head trace
    const errAt = lag => { let sum = 0, n = 0; for (const s of ok) { const tt = s[0] - lag; if (tt < 0) continue; const g = path.at(v * tt / 1000); sum += Math.hypot(s[3] - g.y, s[4] - g.p); n++; } return n ? sum / n : NaN; };
    let lag = 0, eLag = errAt(0);
    for (let l = 33; l <= 1000; l += 33) { const e = errAt(l); if (e < eLag) { eLag = e; lag = l; } }
    const trace = []; let last = -1e9;
    for (const s of all) if (s[0] - last >= 50) { trace.push([Math.round(s[0]), r1(s[1]), r1(s[2]), r1(s[3]), r1(s[4])]); last = s[0]; }
    this.last = {
      trial: this.i + 1, pattern: PATHS[path.kind], speed: v, duration_s: this.dur / 1000,
      mean_err: +mean(d).toFixed(2), rms_err: +Math.sqrt(mean(d.map(x => x * x))).toFixed(2),
      on_target_pct: d.length ? Math.round(100 * d.filter(x => x <= this.r).length / d.length) : null,
      lag_ms: lag, err_at_lag: +eLag.toFixed(2), lost_pct: all.length ? Math.round(100 * (1 - ok.length / all.length)) : 0, trace
    };
    this.trials.push(this.last); beep(520, 0.18);
    const more = this.i < this.kinds.length - 1;
    if (more) say(`Rest. Next, ${PATHS[this.kinds[this.i + 1]].toLowerCase()}.`);
    this.phase = 'rest'; this.until = now + (more ? 4500 : 1500);
  }
  hud() {
    const left = this.phase === 'move' ? ` · ${Math.max(0, Math.ceil((this.dur - (performance.now() - this.tm)) / 1000))} s` : '';
    return `Pattern ${Math.min(this.i + 1, this.kinds.length)} / ${this.kinds.length} · ${PATHS[this.kinds[Math.min(this.i, this.kinds.length - 1)]]}${left}`;
  }
  msg() {
    if (this.phase === 'lead') return `Get on the target<small>it starts moving in ${Math.max(1, Math.ceil((3000 - (performance.now() - this.t0)) / 1000))}</small>`;
    if (this.phase === 'rest' && this.last) return `${f1(this.last.mean_err)}° average error<small>on target ${this.last.on_target_pct ?? 0}% of the time</small>`;
    return '';
  }
  draw(x, W, H, g, now) {
    const cx = W / 2, cy = H / 2;
    grid(x, cx, cy, g, this.yR + 5, this.pR + 5);
    if (this.phase !== 'rest') {
      const t = this.tgt(now), tx = cx + t.y * g, ty = cy - t.p * g, rr = this.r * g;
      const on = T.ok && Math.hypot(T.yaw - t.y, T.pitch - t.p) <= this.r;
      x.fillStyle = ACC + 'cc'; x.beginPath(); x.arc(tx, ty, rr, 0, 7); x.fill();
      ring(x, tx, ty, rr + 4, on ? TEAL : '#ff5a3c55', on ? 5 : 2);
    }
    if (T.ok) dot(x, cx + T.yaw * g, cy - T.pitch * g);
  }
  summary() {
    const t = this.trials;
    return { n: t.length, err: mean(t.map(r => r.mean_err)), on: mean(t.map(r => r.on_target_pct ?? 0)), lag: median(t.map(r => r.lag_ms)) };
  }
}

/* ---------- target relocation ---------- */
function errWords(ey, ep) {
  const w = [];
  if (Math.abs(ey) >= 1) w.push(`${Math.round(Math.abs(ey))} ${ey > 0 ? 'right' : 'left'}`);
  if (Math.abs(ep) >= 1) w.push(`${Math.round(Math.abs(ep))} ${ep > 0 ? 'up' : 'down'}`);
  return w.length ? w.join(', ') : 'Spot on.';
}
class Relocation {
  constructor() {
    this.kind = 'rl'; this.name = 'Target relocation';
    this.dirs = Object.keys(DIRS).filter(k => S['rl-' + k]);
    if (!this.dirs.length) this.dirs = ['rotL', 'rotR'];
    this.amp = +S['rl-amp']; this.ampP = Math.round(this.amp * 0.6); this.nPer = +S['rl-n']; this.train = S['rl-mode'] === 'train'; this.r = 2.5;
    this.seq = this.dirs.flatMap(d => Array(this.nPer).fill(d));
    if (S['rl-order'] === 'random') shuffle(this.seq);
    this.settings = { movements: this.dirs.map(d => DIRS[d].label), amplitude: this.amp, perMovement: this.nPer, order: S['rl-order'], mode: S['rl-mode'] };
    this.trials = []; this.k = -1; this.done = false;
  }
  gain(W, H) { return Math.min((W / 2 - 40) / (this.amp + 8), (H / 2 - 60) / (this.ampP + 8)); }
  start(now) { say('Keep your eyes open until you are asked to close them.'); this.next(now, true); }
  next(now, first) {
    if (!this.redo) this.k++;
    this.redo = false;
    if (this.k >= this.seq.length) { this.done = true; say('Finished. You can open your eyes.'); return; }
    const d = DIRS[this.seq[this.k]];
    this.t = { y: d.axis === 'y' ? d.sign * this.amp : 0, p: d.axis === 'p' ? d.sign * this.ampP : 0 };
    this.phase = 'center'; this.still = null; this.ph0 = now;
    if (!first) say(this.train ? 'Back to the center.' : 'Open your eyes. Back to the center.');
  }
  retry(now) { say('Let\'s repeat that one.'); this.redo = true; this.phase = 'gap'; this.until = now + 2500; }
  update(now, P) {
    if (this.phase === 'gap' || this.phase === 'feedback') { if (now > this.until) this.next(now); return; }
    if (this.phase === 'close' && now > this.until) { this.phase = 'relocate'; this.ph0 = now; this.still = null; beep(880, 0.15); }
    if (!P.ok) { this.still = null; return; }
    const dc = Math.hypot(P.yaw, P.pitch), dt = Math.hypot(P.yaw - this.t.y, P.pitch - this.t.p), dist0 = Math.hypot(this.t.y, this.t.p);
    if (this.phase === 'center' || this.phase === 'back') {
      if (dc <= 3 && P.speed < 5) {
        this.still ??= now;
        if (now - this.still > 600) {
          if (this.phase === 'center') { this.phase = 'show'; this.ph0 = now; this.inSince = null; say('Move to the target and hold it there.'); }
          else { this.phase = 'close'; this.until = now + 2800; say('Close your eyes. After the beep, find the target again.'); }
        }
      } else this.still = null;
      return;
    }
    if (this.phase === 'show') {
      if (dt <= this.r) {
        this.inSince ??= now;
        if (now - this.inSince >= 2000) { beep(990, 0.12); say('Remember this position. Now back to the center.'); this.phase = 'back'; this.still = null; }
      } else this.inSince = null;
      if (now - this.ph0 > 20000) this.retry(now);
      return;
    }
    if (this.phase === 'relocate') {
      if (dc > dist0 * 0.4 && P.speed < 4) { this.still ??= now; if (now - this.still > 800) this.record(now, P); }
      else this.still = null;
      if (now - this.ph0 > 20000) this.retry(now);
    }
  }
  mark(now, P) { if (this.phase === 'relocate' && P.ok) this.record(now, P); }
  record(now, P) {
    const dir = this.seq[this.k], d = DIRS[dir], ey = P.yaw - this.t.y, ep = P.pitch - this.t.p;
    const tr = {
      trial: this.trials.length + 1, direction: d.label, dir, target_yaw: this.t.y, target_pitch: this.t.p,
      end_yaw: +P.yaw.toFixed(2), end_pitch: +P.pitch.toFixed(2), err_yaw: +ey.toFixed(2), err_pitch: +ep.toFixed(2),
      error_deg: +Math.hypot(ey, ep).toFixed(2), signed_deg: +(d.sign * (d.axis === 'y' ? ey : ep)).toFixed(2)
    };
    this.trials.push(tr); this.last = tr; beep(520, 0.18);
    if (this.train) { say('Open your eyes. ' + errWords(ey, ep)); this.phase = 'feedback'; this.until = now + 4000; }
    else { this.phase = 'gap'; this.until = now + 800; }
  }
  hud() { return `Rep ${Math.min(this.k + 1, this.seq.length)} / ${this.seq.length} · ${DIRS[this.seq[Math.min(this.k, this.seq.length - 1)]].label}`; }
  msg() {
    const m = {
      center: 'Eyes open, center the pointer',
      show: 'Move onto the target and hold<small>remember where it is</small>',
      back: 'Back to the center',
      close: 'Close your eyes<small>find the target after the beep</small>',
      relocate: 'Find the target, eyes closed<small>hold still when you think you are there</small>'
    }[this.phase];
    if (m) return m;
    if (this.phase === 'feedback') { const s = this.last.signed_deg; return `${f1(this.last.error_deg)}° from target<small>${s >= 0 ? 'past' : 'short of'} the target by ${f1(Math.abs(s))}° along the movement</small>`; }
    return '';
  }
  draw(x, W, H, g, now) {
    const cx = W / 2, cy = H / 2, tx = cx + this.t.y * g, ty = cy - this.t.p * g, rr = Math.max(8, this.r * g);
    const ph = this.phase;
    if (ph === 'close' || ph === 'relocate' || ph === 'gap') return;
    grid(x, cx, cy, g, this.amp + 8, this.ampP + 8);
    if (ph === 'center' || ph === 'back') { ring(x, cx, cy, 3 * g, '#ffffffaa', 2); if (this.still) arc(x, cx, cy, 3 * g + 8, (now - this.still) / 600, TEAL); }
    if (ph === 'show' || ph === 'feedback') {
      x.fillStyle = ACC; x.beginPath(); x.arc(tx, ty, rr, 0, 7); x.fill();
      if (ph === 'show' && this.inSince) arc(x, tx, ty, rr + 10, (now - this.inSince) / 2000, CUR);
    }
    if (ph === 'feedback') {
      const lx = cx + this.last.end_yaw * g, ly = cy - this.last.end_pitch * g;
      x.strokeStyle = '#ffffff88'; x.lineWidth = 2; x.beginPath(); x.moveTo(tx, ty); x.lineTo(lx, ly); x.stroke();
      cross(x, lx, ly, 12, CUR); return;
    }
    if (T.ok) dot(x, cx + T.yaw * g, cy - T.pitch * g);
  }
  summary() {
    const by = {};
    for (const d of this.dirs) {
      const t = this.trials.filter(r => r.dir === d); if (!t.length) continue;
      by[d] = { n: t.length, ae: mean(t.map(r => r.error_deg)), aeH: mean(t.map(r => Math.abs(r.err_yaw))), aeV: mean(t.map(r => Math.abs(r.err_pitch))), ce: mean(t.map(r => r.signed_deg)), ve: sd(t.map(r => r.signed_deg)) };
    }
    return { by, ae: mean(this.trials.map(r => r.error_deg)), n: this.trials.length };
  }
}

/* ---------- games ---------- */
// floating "+10" texts and pop rings, positioned in degrees
function drawFx(x, fx, now, X, Y) {
  for (const f of fx) {
    const a = (now - f.t) / 700; if (a > 1) continue;
    x.globalAlpha = 1 - a;
    if (f.text) { x.fillStyle = f.c; x.font = '800 22px Figtree,sans-serif'; x.textAlign = 'center'; x.fillText(f.text, X(f.y), Y(f.p) - a * 40); }
    else ring(x, X(f.y), Y(f.p), f.r + a * 30, f.c, 3);
  }
  x.globalAlpha = 1;
}
function endChime() { beep(660, 0.15); setTimeout(() => beep(990, 0.25), 180); }

const BP_D = { easy: { v: 3, every: 1500, r: 4.5, bomb: 0 }, med: { v: 4.5, every: 1100, r: 4, bomb: 0.08 }, hard: { v: 6, every: 800, r: 3.2, bomb: 0.12 } };
class BubblePop {
  constructor() {
    this.kind = 'bp'; this.name = 'Bubble pop'; this.game = true;
    this.d = BP_D[S['bp-diff']] || BP_D.med; this.yR = +S['bp-range']; this.pR = Math.round(this.yR * 0.6);
    this.dur = +S['bp-dur'] * 1000; this.dwell = 300; this.g = 10;
    this.settings = { difficulty: S['bp-diff'], duration: this.dur / 1000, range: this.yR };
    Object.assign(this, { trials: [], b: [], fx: [], score: 0, combo: 0, bestCombo: 0, lastPop: -1e9, level: 1, done: false, phase: 'play' });
  }
  gain(W, H) { return Math.min((W / 2 - 30) / (this.yR + 6), (H / 2 - 50) / (this.pR + 8)); }
  start(now) {
    this.t0 = this.last = now; this.nextAt = now + 500;
    say('Pop the bubbles by holding the pointer on them. Gold ones are worth more.' + (this.d.bomb ? ' Avoid the dark ones.' : ''));
  }
  mult() { return Math.min(5, 1 + Math.floor((this.combo - 1) / 3)); }
  log(b, result, now) { this.trials.push({ trial: this.trials.length + 1, type: b.type, result, time_ms: Math.round(now - b.born), target_yaw: r1(b.cx), target_pitch: r1(b.p) }); }
  update(now, P) {
    const dt = Math.min(0.1, (now - this.last) / 1000); this.last = now;
    this.fx = this.fx.filter(f => now - f.t < 700);
    if (this.phase === 'end') { if (now > this.until) this.done = true; return; }
    const el = now - this.t0;
    this.level = 1 + Math.floor(el / 20000);
    if (el >= this.dur) { this.phase = 'end'; this.until = now + 2500; endChime(); say(`Time! ${this.score} points.`); return; }
    if (now >= this.nextAt) { this.spawn(now); this.nextAt = now + Math.max(350, this.d.every * 0.88 ** (this.level - 1)) * (0.7 + Math.random() * 0.6); }
    for (const b of this.b) {
      b.p += b.v * dt; b.cx = b.x + Math.sin(b.ph + (now - b.born) / 700) * 1.2;
      if (!P.ok) { b.in = null; continue; }
      if (Math.hypot(P.yaw - b.cx, P.pitch - b.p) <= b.r) { b.in ??= now; if (now - b.in >= this.dwell && !b.gone) this.pop(b, now); }
      else b.in = null;
    }
    for (const b of this.b) if (!b.gone && b.p - b.r > this.pR + 6) {
      b.gone = true;
      if (b.type === 'bomb') this.log(b, 'avoided', now); else { this.log(b, 'missed', now); this.combo = 0; }
    }
    this.b = this.b.filter(b => !b.gone);
  }
  spawn(now) {
    const r = Math.random(), bomb = this.d.bomb * (this.level > 1 ? 1 : 0.5);
    const type = r < bomb ? 'bomb' : r < bomb + 0.12 ? 'gold' : 'normal';
    const rad = this.d.r * (type === 'gold' ? 0.75 : 1) * (0.9 + Math.random() * 0.25);
    const x = (Math.random() * 2 - 1) * (this.yR - rad);
    this.b.push({
      type, x, cx: x, p: -this.pR - rad - 3, r: rad, born: now, ph: Math.random() * 6.3, in: null,
      v: this.d.v * (1 + 0.12 * (this.level - 1)) * (type === 'gold' ? 1.3 : 1) * (0.85 + Math.random() * 0.3)
    });
  }
  pop(b, now) {
    b.gone = true;
    if (b.type === 'bomb') {
      this.score = Math.max(0, this.score - 20); this.combo = 0; beep(150, 0.35, 0.25);
      this.fx.push({ y: b.cx, p: b.p, t: now, text: '−20', c: ACC }); this.log(b, 'bomb', now); return;
    }
    this.combo = now - this.lastPop < 2500 ? this.combo + 1 : 1; this.lastPop = now; this.bestCombo = Math.max(this.bestCombo, this.combo);
    const gold = b.type === 'gold', pts = (gold ? 30 : 10) * this.mult();
    this.score += pts; beep(Math.min(1400, 520 + this.combo * 45), 0.09);
    this.fx.push({ y: b.cx, p: b.p, t: now, r: b.r * this.g, c: gold ? '#ffd24a' : '#bfe9ff' }, { y: b.cx, p: b.p, t: now, text: '+' + pts, c: gold ? '#ffd24a' : '#ffffff' });
    this.log(b, 'popped', now);
  }
  hud() {
    const left = Math.max(0, Math.ceil((this.dur - (performance.now() - this.t0)) / 1000));
    return `Score ${this.score}${this.combo > 3 ? ` · combo ×${this.mult()}` : ''} · Level ${this.level} · ${left} s`;
  }
  msg() {
    if (this.phase === 'end') return `Time! ${this.score} points`;
    return performance.now() - this.t0 < 2500 ? 'Pop the bubbles!' : '';
  }
  draw(x, W, H, g, now) {
    this.g = g;
    const cx = W / 2, cy = H / 2, X = y => cx + y * g, Y = p => cy - p * g;
    for (const b of this.b) {
      const bx = X(b.cx), by = Y(b.p), r = b.r * g;
      if (b.type === 'bomb') {
        x.fillStyle = '#1d2426'; x.beginPath(); x.arc(bx, by, r, 0, 7); x.fill(); ring(x, bx, by, r, ACC, 2);
        x.strokeStyle = '#c9b48a'; x.lineWidth = 3; x.beginPath(); x.moveTo(bx + r * 0.5, by - r * 0.8); x.quadraticCurveTo(bx + r * 0.9, by - r * 1.3, bx + r * 1.1, by - r * 1.2); x.stroke();
        x.fillStyle = (now / 120 | 0) % 2 ? '#ffd24a' : ACC; x.beginPath(); x.arc(bx + r * 1.1, by - r * 1.2, 4, 0, 7); x.fill();
      } else {
        const gold = b.type === 'gold';
        x.fillStyle = gold ? 'rgba(255,200,60,.35)' : 'rgba(120,200,255,.18)'; x.beginPath(); x.arc(bx, by, r, 0, 7); x.fill();
        ring(x, bx, by, r, gold ? '#ffd24a' : 'rgba(190,235,255,.9)', 2);
        x.fillStyle = 'rgba(255,255,255,.7)'; x.beginPath(); x.ellipse(bx - r * 0.35, by - r * 0.4, r * 0.22, r * 0.12, -0.6, 0, 7); x.fill();
      }
      if (b.in) arc(x, bx, by, r + 6, (now - b.in) / this.dwell, CUR);
    }
    drawFx(x, this.fx, now, X, Y);
    if (T.ok && this.phase !== 'end') dot(x, X(T.yaw), Y(T.pitch));
  }
  summary() {
    const t = this.trials, popped = t.filter(r => r.result === 'popped'), missed = t.filter(r => r.result === 'missed').length;
    return {
      score: this.score, popped: popped.length, missed, bombs: t.filter(r => r.result === 'bomb').length, combo: this.bestCombo, level: this.level,
      acc: popped.length + missed ? 100 * popped.length / (popped.length + missed) : NaN, popMs: median(popped.map(r => r.time_ms))
    };
  }
}

const GL_D = {
  // storm: chance of a storm cloud between two rings; sr: its radius in degrees
  easy: { r: 5.5, gap: 1700, amp: 0.5, sharp: 0, travel: 3200, hint: true, storm: 0.3, sr: 2.5 },
  med: { r: 4.5, gap: 1350, amp: 0.75, sharp: 0.12, travel: 2800, hint: true, storm: 0.45, sr: 3 },
  hard: { r: 3.5, gap: 1050, amp: 0.9, sharp: 0.25, travel: 2400, hint: false, storm: 0.6, sr: 3.5 }
};
class Glider {
  constructor() {
    this.kind = 'gl'; this.name = 'Glider'; this.game = true;
    this.d = GL_D[S['gl-diff']] || GL_D.easy; this.yR = 25; this.pR = 15; this.dur = +S['gl-dur'] * 1000;
    this.storms = S['gl-obs'] !== 'off';
    this.settings = { difficulty: S['gl-diff'], duration: this.dur / 1000, obstacles: this.storms ? 'on' : 'off' };
    this.bumps = 0; this.shake = -1e9; this.stormAt = null;
    this.ph = [0, 0, 0, 0].map(() => Math.random() * 6.3); this.jog = 0;
    Object.assign(this, { trials: [], rings: [], fx: [], clouds: [], score: 0, streak: 0, bestStreak: 0, hit: 0, done: false, phase: 'play', px: 0, pp: 0, bank: 0 });
    for (let i = 0; i < 40; i++) this.clouds.push(this.cloud(Math.random()));
  }
  cloud(z) { return { x: (Math.random() * 2 - 1) * 80, y: (Math.random() * 2 - 1) * 50, z, s: 0.6 + Math.random() }; }
  gain(W, H) { return Math.min((W / 2 - 40) / (this.yR + 6), (H / 2 - 60) / (this.pR + 6)); }
  // smooth flight path in degrees; u in seconds
  pathAt(u) {
    const a = this.d.amp, [p1, p2, p3, p4] = this.ph;
    return { y: this.yR * a * (0.65 * Math.sin(0.35 * u + p1) + 0.35 * Math.sin(0.8 * u + p2)), p: this.pR * a * (0.6 * Math.sin(0.45 * u + p3) + 0.4 * Math.sin(0.95 * u + p4)) };
  }
  start(now) { this.t0 = this.last = now; this.nextAt = now + 600; say('Steer the glider through the rings.'); }
  update(now, P) {
    const dt = Math.min(0.1, (now - this.last) / 1000); this.last = now; const el = now - this.t0;
    this.fx = this.fx.filter(f => now - f.t < 700);
    if (P.ok) {
      const vy = (P.yaw - this.px) / Math.max(dt, 1e-3);
      this.bank += (Math.max(-1, Math.min(1, vy / 30)) - this.bank) * Math.min(1, dt * 6);
      this.px = P.yaw; this.pp = P.pitch;
    }
    for (const c of this.clouds) { c.z -= dt / (this.d.travel / 1000) * 0.8; if (c.z <= 0.02) Object.assign(c, this.cloud(1)); }
    if (this.phase === 'end') { if (now > this.until) this.done = true; return; }
    if (el < this.dur && now >= this.nextAt) {
      const c = this.pathAt((el + this.d.travel) / 1000);
      if (Math.random() < this.d.sharp) this.jog = this.jog ? 0 : (Math.random() < 0.5 ? -1 : 1) * this.yR * 0.35;
      c.y = Math.max(-this.yR, Math.min(this.yR, c.y + this.jog));
      this.rings.push({ y: c.y, p: c.p, born: now, z: 1, done: false });
      this.nextAt = now + this.d.gap;
      // sometimes send a storm cloud halfway to the next ring, a little off the flight path
      if (this.storms && el > 2500 && Math.random() < this.d.storm) this.stormAt = now + this.d.gap / 2;
    }
    if (this.stormAt && now >= this.stormAt) {
      this.stormAt = null;
      const c = this.pathAt((el + this.d.travel) / 1000), a = Math.random() * Math.PI * 2, off = this.d.sr * 0.6;
      this.rings.push({
        storm: true, r: this.d.sr, born: now, z: 1, done: false,
        y: Math.max(-this.yR, Math.min(this.yR, c.y + this.jog + Math.cos(a) * off)), p: Math.max(-this.pR, Math.min(this.pR, c.p + Math.sin(a) * off))
      });
    }
    for (const r of this.rings) { r.z = 1 - (now - r.born) / this.d.travel; if (!r.done && r.z <= 0) r.storm ? this.dodge(r, now) : this.judge(r, now); }
    this.rings = this.rings.filter(r => r.z > -0.25);
    if (el >= this.dur && !this.rings.some(r => !r.done)) {
      this.phase = 'end'; this.until = now + 2500; endChime(); say(`Landed! ${this.hit} of ${this.ringCount()} rings.`);
    }
  }
  ringCount() { return this.trials.filter(t => t.type !== 'storm').length; }
  dodge(o, now) {
    o.done = true;
    const d = Math.hypot(this.px - o.y, this.pp - o.p), bumped = d < o.r + 0.8; o.bumped = bumped;
    if (bumped) {
      this.bumps++; this.streak = 0; this.score = Math.max(0, this.score - 15); this.shake = now;
      beep(110, 0.35, 0.3); this.fx.push({ y: o.y, p: o.p, t: now, text: 'bump! −15', c: ACC });
    }
    this.trials.push({ trial: this.trials.length + 1, type: 'storm', result: bumped ? 'bumped' : 'dodged', target_yaw: r1(o.y), target_pitch: r1(o.p), end_yaw: r1(this.px), end_pitch: r1(this.pp), error_deg: +d.toFixed(2) });
  }
  judge(r, now) {
    r.done = true;
    const err = Math.hypot(this.px - r.y, this.pp - r.p), hit = err <= this.d.r, bull = err <= this.d.r * 0.4; r.hit = hit;
    if (hit) {
      this.hit++; this.streak++; this.bestStreak = Math.max(this.bestStreak, this.streak);
      const pts = (10 + (bull ? 5 : 0)) * Math.min(5, 1 + Math.floor((this.streak - 1) / 4));
      this.score += pts; beep(Math.min(1400, 600 + this.streak * 40), 0.1);
      this.fx.push({ y: r.y, p: r.p, t: now, text: '+' + pts + (bull ? ' bullseye' : ''), c: '#ffffff' });
    } else { this.streak = 0; beep(200, 0.2, 0.15); this.fx.push({ y: r.y, p: r.p, t: now, text: 'miss', c: ACC }); }
    this.trials.push({ trial: this.trials.length + 1, type: 'ring', target_yaw: r1(r.y), target_pitch: r1(r.p), end_yaw: r1(this.px), end_pitch: r1(this.pp), error_deg: +err.toFixed(2), hit });
  }
  hud() {
    const left = Math.max(0, Math.ceil((this.dur - (performance.now() - this.t0)) / 1000));
    return `Score ${this.score} · Rings ${this.hit}/${this.ringCount()}${this.bumps ? ` · bumps ${this.bumps}` : ''}${this.streak > 2 ? ` · streak ${this.streak}` : ''} · ${left} s`;
  }
  msg() {
    if (this.phase === 'end') return `Landed! ${this.score} points`;
    return performance.now() - this.t0 < 2500 ? (this.storms ? 'Fly through the rings, dodge the storms' : 'Fly through the rings') : '';
  }
  draw(x, W, H, g, now) {
    const cx = W / 2, cy = H / 2, X = y => cx + y * g, Y = p => cy - p * g, f = z => 1 / (1 + 4 * Math.max(z, -0.2));
    const sh = 1 - (now - this.shake) / 300;
    x.save(); if (sh > 0) x.translate((Math.random() - 0.5) * 14 * sh, (Math.random() - 0.5) * 14 * sh);
    const sky = x.createLinearGradient(0, 0, 0, H); sky.addColorStop(0, '#123a5a'); sky.addColorStop(1, '#0b1517');
    x.fillStyle = sky; x.fillRect(0, 0, W, H);
    for (const c of this.clouds) {
      const k = f(c.z); x.fillStyle = `rgba(255,255,255,${0.04 + 0.1 * (1 - c.z)})`;
      x.beginPath(); x.arc(cx + c.x * g * k * 0.5, cy - c.y * g * k * 0.5, c.s * 14 * k, 0, 7); x.fill();
    }
    const next = this.rings.filter(r => !r.done && !r.storm).sort((a, b) => a.z - b.z)[0];
    if (next && this.d.hint) ring(x, X(next.y), Y(next.p), this.d.r * g, 'rgba(255,90,60,.3)', 1.5);
    for (const r of [...this.rings].sort((a, b) => b.z - a.z)) {
      const k = f(r.z), col = r.done ? (r.hit ? TEAL : ACC) : r === next ? ACC : 'rgba(255,255,255,.55)';
      x.globalAlpha = r.done ? Math.max(0, 1 + r.z * 4) : Math.min(1, (1 - r.z) * 2 + 0.2);
      if (r.storm) { stormCloud(x, cx + r.y * g * k, cy - r.p * g * k, r.r * g * k, r.bumped, now); x.globalAlpha = 1; continue; }
      ring(x, cx + r.y * g * k, cy - r.p * g * k, this.d.r * g * k, col, Math.max(2, 7 * k));
      x.globalAlpha = 1;
    }
    drawFx(x, this.fx, now, X, Y);
    // paper glider seen from behind, banking with sideways movement
    x.save(); x.translate(X(this.px), Y(this.pp)); x.rotate(this.bank * 0.5);
    x.fillStyle = '#ffffff'; x.beginPath(); x.moveTo(0, -14); x.lineTo(26, 10); x.lineTo(0, 4); x.lineTo(-26, 10); x.closePath(); x.fill();
    x.fillStyle = '#bfe9ff'; x.beginPath(); x.moveTo(0, -14); x.lineTo(0, 4); x.lineTo(-26, 10); x.closePath(); x.fill();
    x.restore();
    x.restore();
  }
  summary() {
    const t = this.trials.filter(r => r.type !== 'storm'), st = this.trials.filter(r => r.type === 'storm');
    return { score: this.score, hit: this.hit, total: t.length, acc: t.length ? 100 * this.hit / t.length : NaN, err: mean(t.map(r => r.error_deg)), streak: this.bestStreak, storms: st.length, bumps: this.bumps };
  }
}

// dark storm cloud with a lightning bolt; R is its radius in pixels
function stormCloud(x, cx, cy, R, bumped, now) {
  const puffs = [[-0.5, 0.1, 0.55], [0, -0.25, 0.7], [0.5, 0.05, 0.55], [0.1, 0.3, 0.5]];
  x.strokeStyle = 'rgba(255,255,255,.55)'; x.lineWidth = Math.max(2, R * 0.08);
  for (const [a, b, c] of puffs) { x.beginPath(); x.arc(cx + a * R, cy + b * R, c * R, 0, 7); x.stroke(); }
  x.fillStyle = bumped ? '#a8442f' : '#6b7186';
  for (const [a, b, c] of puffs) { x.beginPath(); x.arc(cx + a * R, cy + b * R, c * R, 0, 7); x.fill(); }
  x.strokeStyle = (now / 150 | 0) % 3 ? '#ffd24a' : '#fff4c2'; x.lineWidth = Math.max(2, R * 0.12); x.lineJoin = 'round';
  x.beginPath(); x.moveTo(cx + 0.05 * R, cy + 0.2 * R); x.lineTo(cx - 0.15 * R, cy + 0.6 * R); x.lineTo(cx + 0.1 * R, cy + 0.6 * R); x.lineTo(cx - 0.1 * R, cy + 1.0 * R); x.stroke();
}
const SIZES = [80, 66, 54, 44, 36, 30, 25, 21, 18, 15];
// tumbling E: arms point right at rotation 0
function drawE(x, cx, cy, s, ori) {
  const u = s / 5; x.save(); x.translate(cx, cy); x.rotate({ right: 0, down: Math.PI / 2, left: Math.PI, up: -Math.PI / 2 }[ori]);
  x.fillStyle = '#ffffff'; x.fillRect(-s / 2, -s / 2, u, s);
  for (const k of [0, 2, 4]) x.fillRect(-s / 2, -s / 2 + k * u, s, u);
  x.restore();
}
class LetterSpotter {
  constructor() {
    this.kind = 'ls'; this.name = 'Letter spotter'; this.game = true;
    this.axis = S['ls-dir'] === 'vertical' ? 'p' : 'y'; this.bpm = +S['ls-bpm']; this.dur = +S['ls-dur'] * 1000;
    this.amp = this.axis === 'y' ? 15 : 10; this.si = 2; this.flashMs = 300;
    this.settings = { direction: this.axis === 'y' ? 'side to side' : 'up and down', startBpm: this.bpm, duration: this.dur / 1000 };
    Object.assign(this, { trials: [], score: 0, streak: 0, bestStreak: 0, maxBpm: this.bpm, done: false, phase: 'lead', beat: 0, pulse: 0, tr: [], p2p: 0, ori: null });
  }
  gain(W, H) { return Math.min(W, H) / 2 / 40; }
  start(now) {
    this.t0 = now; this.nextBeat = now + 600; this.until = now + 9000;
    say(`Keep your eyes on the dot and ${this.axis === 'y' ? 'turn your head side to side' : 'nod your head up and down'} with the beat. When the E flashes, press the arrow key for the way its arms point.`);
  }
  update(now, P) {
    if (now >= this.nextBeat && this.phase !== 'end') {
      this.beat++; this.pulse = now; beep(this.beat % 2 ? 880 : 660, 0.04, 0.12);
      this.nextBeat += 60000 / this.bpm; if (this.nextBeat < now) this.nextBeat = now + 60000 / this.bpm;
    }
    // head swing size over the last two beats
    if (P.ok) { this.tr.push([now, this.axis === 'y' ? P.yaw : P.pitch]); }
    this.tr = this.tr.filter(s => now - s[0] < 2 * 60000 / this.bpm);
    const v = this.tr.map(s => s[1]); this.p2p = v.length > 5 ? Math.max(...v) - Math.min(...v) : 0;
    const el = now - this.t0;
    if (this.phase === 'lead') { if (now > this.until) { this.phase = 'move'; this.flashAt = now + 1500; } return; }
    if (this.phase === 'end') { if (now > this.endAt) this.done = true; return; }
    if (this.phase === 'move') {
      if (el >= this.dur) { this.phase = 'end'; this.endAt = now + 2500; endChime(); say(`Done. ${this.trials.filter(t => t.correct).length} right.`); return; }
      if (now >= this.flashAt) {
        const expected = 2 * this.amp * this.bpm / 60;
        if (P.ok && P.speed >= Math.max(12, 0.4 * expected)) {
          this.ori = ['up', 'down', 'left', 'right'].filter(o => o !== this.ori)[Math.floor(Math.random() * 3)];
          this.fStart = now; this.fSpeed = P.speed; this.phase = 'flash';
        } else if (now - this.flashAt > 4000 && !this.nagged) { this.nagged = true; say('Keep moving with the beat.'); }
      }
      return;
    }
    if (this.phase === 'flash' && now - this.fStart >= this.flashMs) this.phase = 'answer';
    if ((this.phase === 'flash' || this.phase === 'answer') && now - this.fStart > 3000 + this.flashMs) this.answer(null, now);
    if (this.phase === 'fb' && now > this.fbUntil) { this.phase = 'move'; this.flashAt = now + 1800 + Math.random() * 1700; this.nagged = false; }
  }
  key(dir, now) { if (this.phase === 'flash' || this.phase === 'answer') this.answer(dir, now); }
  answer(dir, now) {
    const ok = dir === this.ori;
    this.trials.push({ trial: this.trials.length + 1, orientation: this.ori, answer: dir || 'none', correct: ok, bpm: this.bpm, size_px: SIZES[this.si], head_speed: r1(this.fSpeed), response_ms: dir ? Math.round(now - this.fStart) : null });
    if (ok) {
      this.streak++; this.bestStreak = Math.max(this.bestStreak, this.streak);
      this.score += 10 + Math.round((this.bpm - 60) / 4) + this.si * 2;
      beep(990, 0.08); setTimeout(() => beep(1320, 0.1), 90);
      this.si = Math.min(SIZES.length - 1, this.si + 1);
      if (this.streak % 4 === 0 && this.bpm < 140) { this.bpm += 10; this.maxBpm = Math.max(this.maxBpm, this.bpm); this.fbText = 'Faster!'; }
      else this.fbText = 'Right!';
    } else {
      this.streak = 0; this.si = Math.max(0, this.si - 1); beep(180, 0.25, 0.15);
      this.fbText = dir ? `It pointed ${this.ori}` : 'Too slow';
    }
    this.lastOk = ok; this.phase = 'fb'; this.fbUntil = now + 900;
  }
  hud() {
    const left = Math.max(0, Math.ceil((this.dur - (performance.now() - this.t0)) / 1000));
    return `${this.bpm} beats/min · Score ${this.score}${this.streak > 1 ? ` · streak ${this.streak}` : ''} · ${this.phase === 'lead' ? '' : left + ' s'}`;
  }
  msg() {
    const verb = this.axis === 'y' ? 'Turn' : 'Nod';
    if (this.phase === 'lead') return `Eyes on the dot, ${verb.toLowerCase()} with the beat<small>when the E flashes, press the arrow key for the way its arms point</small>`;
    if (this.phase === 'end') return `Done! ${this.score} points`;
    if (this.phase === 'answer') return 'Which way did it point?<small>← ↑ → ↓</small>';
    if (this.phase === 'fb') return this.fbText;
    if (this.phase === 'move' && this.p2p > 0 && this.p2p < 1.2 * this.amp) return `${verb} a little further`;
    if (this.phase === 'move' && this.p2p > 3.2 * this.amp) return 'Smaller movements';
    return '';
  }
  draw(x, W, H, g, now) {
    const cx = W / 2, cy = H / 2, pa = (now - this.pulse) / 250;
    if (pa < 1) ring(x, cx, cy, 10 + pa * 30, `rgba(255,255,255,${0.5 * (1 - pa)})`, 2);
    if (this.phase === 'flash') drawE(x, cx, cy, SIZES[this.si], this.ori);
    else { x.fillStyle = this.phase === 'fb' ? (this.lastOk ? TEAL : ACC) : '#ffffff'; x.beginPath(); x.arc(cx, cy, 6, 0, 7); x.fill(); }
    // head position meter at the edge of vision, with the target swing marked
    const horiz = this.axis === 'y', len = Math.min(horiz ? W * 0.5 : H * 0.5, 420), s = len / 2 / (this.amp * 1.6);
    const mx = horiz ? cx : W - 50, my = horiz ? H - 60 : cy, val = horiz ? T.yaw : -T.pitch;
    const at = d => horiz ? [mx + d * s, my] : [mx, my + d * s];
    x.fillStyle = '#ffffff14'; horiz ? x.fillRect(mx - len / 2, my - 3, len, 6) : x.fillRect(mx - 3, my - len / 2, 6, len);
    x.fillStyle = '#14a3a066';
    for (const d of [-this.amp, this.amp]) { const [a, b] = at(d); x.fillRect(a - 6, b - 6, 12, 12); }
    if (T.ok) { const [a, b] = at(Math.max(-1.6 * this.amp, Math.min(1.6 * this.amp, val))); x.fillStyle = '#ffffffcc'; x.beginPath(); x.arc(a, b, 7, 0, 7); x.fill(); }
  }
  summary() {
    const t = this.trials, ok = t.filter(r => r.correct);
    return { score: this.score, n: t.length, correct: ok.length, pct: t.length ? 100 * ok.length / t.length : NaN, maxBpm: this.maxBpm, minSize: ok.length ? Math.min(...ok.map(r => r.size_px)) : NaN, speed: mean(t.map(r => r.head_speed)), streak: this.bestStreak };
  }
}

/* ---------- drawing helpers ---------- */
function grid(x, cx, cy, g, yMax, pMax) {
  x.strokeStyle = '#ffffff10'; x.lineWidth = 1;
  for (let a = -Math.floor(yMax / 10) * 10; a <= yMax; a += 10) { x.beginPath(); x.moveTo(cx + a * g, cy - pMax * g); x.lineTo(cx + a * g, cy + pMax * g); x.stroke(); }
  for (let a = -Math.floor(pMax / 10) * 10; a <= pMax; a += 10) { x.beginPath(); x.moveTo(cx - yMax * g, cy - a * g); x.lineTo(cx + yMax * g, cy - a * g); x.stroke(); }
  cross(x, cx, cy, 8, '#ffffff40');
}
function ring(x, cx, cy, r, c, w) { x.strokeStyle = c; x.lineWidth = w; x.beginPath(); x.arc(cx, cy, r, 0, 7); x.stroke(); }
function arc(x, cx, cy, r, p, c) { x.strokeStyle = c; x.lineWidth = 4; x.beginPath(); x.arc(cx, cy, r, -Math.PI / 2, -Math.PI / 2 + Math.min(1, p) * Math.PI * 2); x.stroke(); }
function cross(x, cx, cy, s, c) { x.strokeStyle = c; x.lineWidth = 2; x.beginPath(); x.moveTo(cx - s, cy); x.lineTo(cx + s, cy); x.moveTo(cx, cy - s); x.lineTo(cx, cy + s); x.stroke(); }
function dot(x, cx, cy, c = CUR) {
  x.fillStyle = c + '33'; x.beginPath(); x.arc(cx, cy, 18, 0, 7); x.fill();
  x.fillStyle = c; x.beginPath(); x.arc(cx, cy, 7, 0, 7); x.fill();
}
function sizeCanvas(cv) {
  const r = devicePixelRatio || 1, w = cv.clientWidth, h = cv.clientHeight;
  if (cv.width !== Math.round(w * r) || cv.height !== Math.round(h * r)) { cv.width = Math.round(w * r); cv.height = Math.round(h * r); }
  const x = cv.getContext('2d'); x.setTransform(r, 0, 0, r, 0, 0); return { x, w, h };
}
function drawVideo(x, w, h, laser) {
  x.fillStyle = '#081e1f'; x.fillRect(0, 0, w, h);
  if (S.src === 'mouse') {
    x.fillStyle = '#eaf6f3'; x.font = '600 18px Figtree,sans-serif'; x.textAlign = 'center';
    x.fillText('Mouse demo: move the pointer to steer', w / 2, h / 2);
    return;
  }
  if (T.video.readyState < 2) {
    x.fillStyle = '#eaf6f3aa'; x.font = '600 18px Figtree,sans-serif'; x.textAlign = 'center';
    x.fillText('Camera off', w / 2, h / 2); return;
  }
  const vw = T.video.videoWidth, vh = T.video.videoHeight, s = Math.max(w / vw, h / vh), dw = vw * s, dh = vh * s, ox = (w - dw) / 2, oy = (h - dh) / 2;
  x.save(); x.translate(w, 0); x.scale(-1, 1); x.drawImage(T.video, w - ox - dw, oy, dw, dh); x.restore();
  if (T.nose && T.ok) {
    const nx = ox + (1 - T.nose.x) * dw, ny = oy + T.nose.y * dh;
    if (laser) {
      x.strokeStyle = ACC; x.lineWidth = 3; x.beginPath(); x.moveTo(nx, ny);
      x.lineTo(nx + T.yaw * 5, ny - T.pitch * 5); x.stroke();
    }
    x.fillStyle = ACC; x.beginPath(); x.arc(nx, ny, laser ? 7 : 4, 0, 7); x.fill();
  } else if (T.lm) {
    x.fillStyle = '#ffb3a5'; x.font = '600 16px Figtree,sans-serif'; x.textAlign = 'center';
    x.fillText('No face found', w / 2, h - 20);
  }
}

/* ---------- stage ---------- */
const EX = { tf: TargetFinding, jpe: JPE, mt: MovingTarget, rl: Relocation, bp: BubblePop, gl: Glider, ls: LetterSpotter };
const NAMES = { tf: 'Target finding', jpe: 'Head repositioning', mt: 'Movement tracking', rl: 'Target relocation', bp: 'Bubble pop', gl: 'Glider', ls: 'Letter spotter' };
function stageMsg(html) { const m = $('#hud-msg'); m.innerHTML = html; m.dataset.m = ''; }
// while the exercise screen is open, the page underneath can't be clicked, tabbed to or changed
function lockPage(on) { for (const el of document.querySelectorAll('header.top, #home, #results, footer.foot')) el.inert = on; }
async function startExercise(kind) {
  if (ST.on || ST.loading) return;
  unlockAudio();
  if (S['fs'] === 'on') document.documentElement.requestFullscreen?.().catch(() => { });
  // open the exercise screen straight away so a slow first load can't be mistaken for nothing happening
  ST.loading = true; lockPage(true);
  $('#stage').hidden = false; $('#hud-title').textContent = NAMES[kind]; $('#hud-prog').textContent = ''; $('#hud-warn').textContent = '';
  $('#hud-stop').textContent = 'Back (Esc)'; $('#thumb').hidden = true;
  $('#stage-c').getContext('2d').clearRect(0, 0, 1e5, 1e5);
  stageMsg(S.src === 'camera' ? 'Starting camera…' : 'Starting…');
  if (S.src === 'camera' && !(await startCamera())) { if (!ST.loading) return; setStatus($('#status').textContent, 'err'); return; }
  if (!ST.loading) return; // Back was pressed while loading
  ST.loading = false;
  $('#hud-stop').textContent = 'Stop (Esc)';
  ST.ex = new EX[kind]();
  ST.phase = 'calib'; ST.still = null; ST.on = true; ST.t0 = performance.now();
  say(S.src === 'mouse' ? 'Put the pointer on the center dot and hold still.' : 'Sit upright, face the center of the screen, and hold still.');
}
function stageFrame(now) {
  const cv = $('#stage-c'), { x, w, h } = sizeCanvas(cv), ex = ST.ex, g = ex.gain(w, h);
  T.map = { cx: w / 2, cy: h / 2, g };
  const P = { ok: T.ok, yaw: T.yaw, pitch: T.pitch, speed: speed(now) };
  x.clearRect(0, 0, w, h);
  let msg = '';
  if (ST.phase === 'calib') {
    if (P.ok && P.speed < 4 && now - ST.t0 > 1200) {
      ST.still ??= now;
      if (now - ST.still > 1800) { setNeutral(); beep(990); ST.phase = 'run'; ex.start(now); }
    } else ST.still = null;
    cross(x, w / 2, h / 2, 16, '#ffffffcc');
    if (ST.still) arc(x, w / 2, h / 2, 30, (now - ST.still) / 1800, TEAL);
    msg = 'Face the center and hold still<small>setting your neutral position</small>';
    $('#hud-prog').textContent = '';
  } else {
    ex.update(now, P);
    if (ex.done) return finish();
    ex.draw(x, w, h, g, now);
    msg = ex.msg(); $('#hud-prog').textContent = ex.hud();
  }
  if ($('#hud-msg').dataset.m !== msg) { $('#hud-msg').innerHTML = msg; $('#hud-msg').dataset.m = msg; }
  $('#hud-warn').textContent = P.ok ? '' : S.src === 'mouse' ? 'Move the mouse to start' : 'Face not detected: stay in view of the camera';
  if (S.src === 'camera') { const tc = $('#thumb'), tx = tc.getContext('2d'); drawVideo(tx, tc.width, tc.height, false); }
  $('#thumb').hidden = S.src !== 'camera';
}
function stopStage() {
  ST.on = false; ST.loading = false; $('#stage').hidden = true; lockPage(false);
  if (document.fullscreenElement) document.exitFullscreen().catch(() => { });
  window.speechSynthesis?.cancel();
}
function finish(partial) {
  const ex = ST.ex; stopStage();
  if (!ex.trials.length) return;
  const sess = { id: Date.now().toString(36), date: new Date().toISOString(), kind: ex.kind, name: ex.name, partial: !!partial, settings: ex.settings, trials: ex.trials, summary: ex.summary() };
  if (ex.game) {
    const best = store.get('jpe.best', {});
    sess.pb = sess.summary.score > (best[ex.kind] || 0);
    if (sess.pb) { best[ex.kind] = sess.summary.score; store.set('jpe.best', best); renderBests(); }
  }
  const all = store.get('jpe.sessions', []); all.unshift(sess); store.set('jpe.sessions', all);
  renderHistory(); showResults(sess);
}
$('#hud-stop').onclick = () => ST.on ? finish(true) : stopStage();
addEventListener('keydown', e => {
  if (ST.loading && e.key === 'Escape') return stopStage();
  if (!ST.on) return;
  if (e.key === 'Escape') finish(true);
  const dir = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right', w: 'up', s: 'down', a: 'left', d: 'right' }[e.key];
  if (dir && ST.ex.key) { e.preventDefault(); ST.ex.key(dir, performance.now()); }
  if (e.code === 'Space') { e.preventDefault(); ST.ex.mark?.(performance.now(), { ok: T.ok, yaw: T.yaw, pitch: T.pitch }); }
});

/* ---------- results ---------- */
const modeName = s => s.settings.mode === 'train' ? 'practice' : 'challenge';
function headline(s) {
  const m = s.summary, end = s.partial ? ' · stopped early' : '', pb = s.pb ? ' · new personal best!' : '';
  if (s.kind === 'bp') return [`${m.score} points${pb}`, `${m.popped} bubbles popped · best combo ${m.combo} · reached level ${m.level}${end}`];
  if (s.kind === 'gl') return [`${m.hit} of ${m.total} rings, ${m.score} points${pb}`, `${s.settings.difficulty} level · best streak ${m.streak}${m.storms ? ` · ${m.storms - m.bumps} of ${m.storms} storms dodged` : ''}${end}`];
  if (s.kind === 'ls') return [`${m.correct} of ${m.n} letters right, ${m.score} points${pb}`, `up to ${m.maxBpm} beats/min · ${s.settings.direction}${end}`];
  if (s.kind === 'rl') return [`Mean relocation error ${f1(m.ae)}°`, `${m.n} repetitions · ${s.settings.amplitude}° targets · ${modeName(s)} mode${end}`];
  if (s.kind === 'mt') return [`Tracking error ${f1(m.err)}°, on target ${Math.round(m.on)}% of the time`, `${m.n} pattern${m.n > 1 ? 's' : ''} · ${s.settings.speed}°/s · ${s.settings.duration} s each${end}`];
  if (s.kind === 'jpe') {
    return [`Average repositioning error ${f1(m.ae)}°`, `${m.n} repetitions · ${modeName(s)} mode${end}`];
  }
  if (m.hidden) return [`Landed ${f1(m.err)}° from target on average`, `${m.n} targets, cursor hidden${s.partial ? ' · stopped early' : ''}`];
  return [`${m.hits} of ${m.n} targets found, median ${f1(m.mt / 1000)} s`, `${s.settings.size}° targets, ±${s.settings.range}° range${s.partial ? ' · stopped early' : ''}`];
}
function oneLine(s) {
  const m = s.summary;
  if (s.kind === 'bp') return `${m.score} points · ${m.popped} popped · combo ${m.combo}`;
  if (s.kind === 'gl') return `${m.score} points · ${m.hit}/${m.total} rings${m.storms ? ` · ${m.storms - m.bumps}/${m.storms} storms dodged` : ''}`;
  if (s.kind === 'ls') return `${m.score} points · ${m.correct}/${m.n} right · up to ${m.maxBpm}/min`;
  if (s.kind === 'rl') return `Relocation ${f1(m.ae)}° (` + Object.entries(m.by).map(([d, v]) => `${DIRS[d].short} ${f1(v.ae)}`).join(', ') + ')';
  if (s.kind === 'mt') return `${f1(m.err)}° error · ${Math.round(m.on)}% on target · ${Math.round(m.lag)} ms lag`;
  if (s.kind === 'jpe') return `Repositioning ${f1(m.ae)}° (` + Object.entries(m.by).map(([d, v]) => `${DIRS[d].short} ${f1(v.ae)}`).join(', ') + ')';
  if (m.hidden) return `${f1(m.err)}° landing error, ${m.n} targets`;
  return `${m.hits}/${m.n} hit · ${f1(m.mt / 1000)} s · ${f1(m.eff * 100)}% efficient`;
}
function figs(s) {
  const m = s.summary, F = [];
  if (s.kind === 'bp') {
    F.push([String(m.score), 'Points'], [String(m.popped), 'Bubbles popped'], [Math.round(m.acc) + '%', 'Caught before they floated away'], [String(m.combo), 'Best combo'], [f1(m.popMs / 1000) + ' s', 'Median time to pop']);
    if (m.bombs) F.push([String(m.bombs), 'Dark bubbles hit']);
  } else if (s.kind === 'gl') {
    F.push([String(m.score), 'Points'], [Math.round(m.acc) + '%', 'Rings flown through'], [f1(m.err) + '°', 'Average distance from ring center'], [String(m.streak), 'Best streak']);
    if (m.storms) F.push([`${m.storms - m.bumps}/${m.storms}`, 'Storm clouds dodged']);
  } else if (s.kind === 'ls') {
    F.push([String(m.score), 'Points'], [Math.round(m.pct) + '%', 'Letters right'], [m.maxBpm + '/min', 'Fastest beat'], [Number.isFinite(m.minSize) ? m.minSize + ' px' : '–', 'Smallest letter read'], [Math.round(m.speed) + '°/s', 'Average head speed at the flash']);
  } else if (s.kind === 'rl') {
    F.push([f1(m.ae) + '°', 'Overall relocation error']);
    for (const [d, v] of Object.entries(m.by)) F.push([f1(v.ae) + '°', `${DIRS[d].label}: ${v.ce >= 0 ? 'past' : 'short'} by ${f1(Math.abs(v.ce))}° on average, consistency ±${f1(v.ve)}°`]);
  } else if (s.kind === 'mt') {
    F.push([f1(m.err) + '°', 'Mean tracking error'], [Math.round(m.on) + '%', 'Time on target'], [Math.round(m.lag) + ' ms', 'Median lag behind target']);
    for (const t of s.trials) F.push([f1(t.mean_err) + '°', `${t.pattern}: ${t.on_target_pct}% on target`]);
  } else if (s.kind === 'jpe') {
    F.push([f1(m.ae) + '°', 'Average repositioning error']);
    for (const [d, v] of Object.entries(m.by)) F.push([f1(v.ae) + '°', `${DIRS[d].label}: ${v.ce >= 0 ? 'past' : 'short'} by ${f1(Math.abs(v.ce))}° on average, consistency ±${f1(v.ve)}°`]);
  } else if (m.hidden) {
    F.push([f1(m.err) + '°', 'Mean landing error'], [f1(m.rt) + ' ms', 'Median reaction time'], [f1(m.eff * 100) + '%', 'Path efficiency']);
  } else {
    F.push([`${m.hits}/${m.n}`, 'Targets found'], [f1(m.mt / 1000) + ' s', 'Median time to target'], [Math.round(m.rt) + ' ms', 'Median reaction time'], [f1(m.eff * 100) + '%', 'Path efficiency'], [f1(m.over), 'Overshoots per target']);
  }
  return F.map(([v, l, bad]) => `<div class="fig"><b class="${bad ? 'bad' : ''}">${esc(v)}</b><span>${esc(l)}</span></div>`).join('');
}
const COLS = {
  jpe: [['trial', 'Rep'], ['direction', 'Movement'], ['error_deg', 'Error °'], ['end_yaw', 'Horiz. °'], ['end_pitch', 'Vert. °'], ['signed_deg', 'Past(+)/short(−) °'], ['peak_deg', 'Excursion °']],
  bp: [['trial', '#'], ['type', 'Bubble'], ['result', 'Result'], ['time_ms', 'Time ms'], ['target_yaw', 'Yaw °'], ['target_pitch', 'Pitch °']],
  gl: [['trial', '#'], ['type', 'Object'], ['hit', 'Through ring'], ['result', 'Storm'], ['error_deg', 'Distance from center °'], ['target_yaw', 'Yaw °'], ['target_pitch', 'Pitch °']],
  ls: [['trial', '#'], ['orientation', 'Pointed'], ['answer', 'Answer'], ['correct', 'Right'], ['bpm', 'Beat /min'], ['size_px', 'Size px'], ['head_speed', 'Head speed °/s'], ['response_ms', 'Response ms']],
  rl: [['trial', 'Rep'], ['direction', 'Movement'], ['error_deg', 'Error °'], ['err_yaw', 'Horiz. °'], ['err_pitch', 'Vert. °'], ['signed_deg', 'Past(+)/short(−) °']],
  mt: [['trial', '#'], ['pattern', 'Pattern'], ['speed', 'Speed °/s'], ['mean_err', 'Mean error °'], ['rms_err', 'RMS error °'], ['on_target_pct', 'On target %'], ['lag_ms', 'Lag ms'], ['err_at_lag', 'Error after lag °'], ['lost_pct', 'Tracking lost %']],
  tf: [['trial', 'Target'], ['target_yaw', 'Yaw °'], ['target_pitch', 'Pitch °'], ['hit', 'Found'], ['reaction_ms', 'Reaction ms'], ['movement_ms', 'Time ms'], ['efficiency', 'Efficiency'], ['overshoots', 'Overshoots'], ['error_deg', 'End error °']]
};
const fmt = (k, v) => v == null ? '' : k === 'hit' || k === 'correct' ? (v ? 'yes' : 'no') : k === 'efficiency' ? Math.round(v * 100) + '%' : typeof v === 'number' ? (Number.isInteger(v) ? v : v.toFixed(1)) : v;
let curSess = null;
function showResults(s) {
  curSess = s;
  $('#home').hidden = true; $('#results').hidden = false; scrollTo(0, 0);
  const [h, sub] = headline(s);
  $('#res-title').textContent = h;
  $('#res-sub').textContent = new Date(s.date).toLocaleString() + ' · ' + sub;
  $('#res-figs').innerHTML = figs(s);
  const cols = COLS[s.kind];
  $('#res-table').innerHTML = '<thead><tr>' + cols.map(c => `<th>${c[1]}</th>`).join('') + '</tr></thead><tbody>' +
    s.trials.map(t => '<tr>' + cols.map(c => `<td data-l="${esc(c[1])}">${esc(fmt(c[0], t[c[0]]))}</td>`).join('') + '</tr>').join('') + '</tbody>';
  drawPlot(s);
}
function drawPlot(s) {
  const cv = $('#res-plot'), { x, w, h } = sizeCanvas(cv), ink = getComputedStyle(cv).color;
  x.clearRect(0, 0, w, h); x.font = '14px Figtree,sans-serif';
  const faint = c => c.replace('rgb(', 'rgba(').replace(')', ',0.25)');
  if (s.kind === 'ls') {
    const t = s.trials, pad = 40, lo = 50, hi = 150, Xp = i => pad + (w - pad - 10) * (t.length > 1 ? i / (t.length - 1) : 0.5), Yp = b => h - 30 - (h - 60) * (b - lo) / (hi - lo);
    x.strokeStyle = faint(ink); x.lineWidth = 1; x.fillStyle = ink; x.textAlign = 'right'; x.font = '12px Figtree,sans-serif';
    for (const b of [60, 80, 100, 120, 140]) { x.beginPath(); x.moveTo(pad, Yp(b)); x.lineTo(w - 10, Yp(b)); x.stroke(); x.fillText(b + '/min', pad - 4, Yp(b) + 4); }
    t.forEach((r, i) => { x.fillStyle = r.correct ? TEAL : ACC; x.beginPath(); x.arc(Xp(i), Yp(r.bpm), 3 + r.size_px / 10, 0, 7); x.fill(); });
    x.textAlign = 'left'; x.fillStyle = ink; x.fillText('each letter: teal right, coral wrong; bigger dot = bigger letter', pad, 16);
    return;
  }
  if (s.kind === 'bp' || s.kind === 'gl') {
    const yR = (s.kind === 'gl' ? 25 : s.settings.range) + 6, pR = (s.kind === 'gl' ? 15 : Math.round(s.settings.range * 0.6)) + 8;
    const g = Math.min((w / 2 - 20) / yR, (h / 2 - 20) / pR), cx = w / 2, cy = h / 2;
    x.strokeStyle = faint(ink); x.lineWidth = 1; x.strokeRect(cx - yR * g, cy - pR * g, 2 * yR * g, 2 * pR * g); cross(x, cx, cy, 10, faint(ink));
    for (const t of s.trials) {
      const tx = cx + t.target_yaw * g, ty = cy - t.target_pitch * g;
      if (s.kind === 'gl' && t.type === 'storm') { t.result === 'bumped' ? cross(x, tx, ty, 7, ACC) : ring(x, tx, ty, 5, faint(ink), 3); continue; }
      if (s.kind === 'gl') {
        x.strokeStyle = faint(ink); x.beginPath(); x.moveTo(tx, ty); x.lineTo(cx + t.end_yaw * g, cy - t.end_pitch * g); x.stroke();
        ring(x, tx, ty, 6, t.hit ? TEAL : ACC, 2.5);
      } else if (t.result === 'popped') { x.fillStyle = t.type === 'gold' ? '#e0a800' : TEAL; x.beginPath(); x.arc(tx, ty, 5, 0, 7); x.fill(); }
      else if (t.result === 'bomb') cross(x, tx, ty, 6, ACC);
      else if (t.result === 'missed') ring(x, tx, cy - pR * g + 8, 5, ACC, 2);
    }
    x.fillStyle = ink; x.textAlign = 'left'; x.font = '13px Figtree,sans-serif';
    x.fillText(s.kind === 'gl' ? 'rings: teal through, coral missed; lines show where the glider was · storms: grey dodged, coral cross bumped' : 'teal: popped where it was popped · gold: gold bubbles · coral circles at top: floated away', 4, h - 4);
    return;
  }
  if (s.kind === 'mt') {
    const n = s.trials.length, pw = w / n, yR = s.settings.range + 5, pR = Math.round(s.settings.range * 0.6) + 5;
    const g = Math.min((pw / 2 - 12) / yR, (h / 2 - 30) / pR);
    s.trials.forEach((t, i) => {
      const cx = pw * i + pw / 2, cy = h / 2 + 12;
      x.strokeStyle = faint(ink); x.lineWidth = 1; x.strokeRect(cx - yR * g, cy - pR * g, 2 * yR * g, 2 * pR * g);
      x.fillStyle = ink; x.textAlign = 'center'; x.font = '600 15px Figtree,sans-serif';
      x.fillText(`${t.pattern}: ${f1(t.mean_err)}°`, cx, 18);
      const line = (iy, ip, c, lw) => {
        x.strokeStyle = c; x.lineWidth = lw; x.beginPath(); let pen = false;
        for (const r of t.trace) { if (r[iy] == null) { pen = false; continue; } const px = cx + r[iy] * g, py = cy - r[ip] * g; pen ? x.lineTo(px, py) : x.moveTo(px, py); pen = true; }
        x.stroke();
      };
      line(1, 2, ink, 3); line(3, 4, ACC, 1.5);
    });
    x.font = '13px Figtree,sans-serif'; x.textAlign = 'left'; x.fillStyle = ink; x.fillText('dark line: target path · coral: head', 4, h - 4);
    return;
  }
  if (s.kind === 'jpe' || s.kind === 'rl') {
    const ds = Object.keys(s.summary.by), n = ds.length, pw = w / n, R = Math.min(pw, h) / 2 - 26;
    ds.forEach((d, i) => {
      const cx = pw * i + pw / 2, cy = h / 2 + 10, sc = R / 10;
      ring(x, cx, cy, R, faint(ink), 1); ring(x, cx, cy, 5 * sc, ink, 1.5); cross(x, cx, cy, R, faint(ink));
      x.fillStyle = ink; x.textAlign = 'center'; x.font = '600 15px Figtree,sans-serif';
      x.fillText(`${DIRS[d].label}: ${f1(s.summary.by[d].ae)}°`, cx, 18);
      x.font = '12px Figtree,sans-serif'; x.fillText('5°', cx + 5 * sc + 12, cy - 4);
      x.fillText('±10°', cx + R - 14, cy + R - 2);
      for (const t of s.trials.filter(t => t.dir === d)) {
        const ex = Math.max(-10, Math.min(10, t.err_yaw ?? t.end_yaw)), ep = Math.max(-10, Math.min(10, t.err_pitch ?? t.end_pitch));
        x.fillStyle = ACC; x.beginPath(); x.arc(cx + ex * sc, cy - ep * sc, 5, 0, 7); x.fill();
      }
    });
    return;
  }
  const yR = s.settings.range + 5, pR = Math.round(s.settings.range * 0.6) + 5, g = Math.min((w / 2 - 20) / yR, (h / 2 - 20) / pR), cx = w / 2, cy = h / 2;
  x.strokeStyle = faint(ink); x.strokeRect(cx - yR * g, cy - pR * g, 2 * yR * g, 2 * pR * g); cross(x, cx, cy, 10, faint(ink));
  for (const t of s.trials) {
    const tx = cx + t.target_yaw * g, ty = cy - t.target_pitch * g, r = Math.max(6, s.settings.size / 2 * g);
    if (s.settings.cursor === 'hidden') {
      x.strokeStyle = ink; x.lineWidth = 1.5; x.beginPath(); x.moveTo(tx, ty); x.lineTo(cx + t.end_yaw * g, cy - t.end_pitch * g); x.stroke();
      cross(x, cx + t.end_yaw * g, cy - t.end_pitch * g, 5, ink);
    }
    x.fillStyle = t.hit ? TEAL : ACC; x.beginPath(); x.arc(tx, ty, r, 0, 7); x.fill();
    x.fillStyle = ink; x.textAlign = 'center';
    x.fillText(t.hit && t.movement_ms != null ? (t.movement_ms / 1000).toFixed(1) + ' s' : t.hit ? '' : 'missed', tx, ty - r - 6);
  }
}
function toCSV(list) {
  const keys = ['session', 'date', 'exercise', 'trial', 'direction', 'target_yaw', 'target_pitch', 'hit', 'reaction_ms', 'movement_ms', 'efficiency', 'overshoots', 'end_yaw', 'end_pitch', 'err_yaw', 'err_pitch', 'error_deg', 'signed_deg', 'peak_deg', 'pattern', 'speed', 'duration_s', 'mean_err', 'rms_err', 'on_target_pct', 'lag_ms', 'err_at_lag', 'lost_pct', 'type', 'result', 'time_ms', 'orientation', 'answer', 'correct', 'bpm', 'size_px', 'head_speed', 'response_ms'];
  const q = v => v == null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v);
  const rows = [keys.join(',')];
  for (const s of list) for (const t of s.trials) rows.push(keys.map(k => q(k === 'session' ? s.id : k === 'date' ? new Date(s.date).toLocaleString() : k === 'exercise' ? s.name : t[k])).join(','));
  return rows.join('\n');
}
function download(name, text) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv' })); a.download = name;
  document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
$('#res-csv').onclick = () => download(`${curSess.kind}-${curSess.id}.csv`, toCSV([curSess]));
$('#res-copy').onclick = async () => {
  const [h, sub] = headline(curSess), b = $('#res-copy');
  const text = `${curSess.name}, ${new Date(curSess.date).toLocaleString()}\n${h}\n${sub}\n${oneLine(curSess)}`;
  try { await navigator.clipboard.writeText(text); b.textContent = 'Copied'; } catch { b.textContent = 'Copy failed'; }
  setTimeout(() => b.textContent = 'Copy summary', 1500);
};
$('#res-back').onclick = () => { $('#results').hidden = true; $('#home').hidden = false; location.hash = 'history'; $('#history').scrollIntoView(); };
addEventListener('resize', () => { if (!$('#results').hidden && curSess) drawPlot(curSess); });

/* ---------- history ---------- */
function renderHistory() {
  const all = store.get('jpe.sessions', []);
  $('#hist-empty').hidden = all.length > 0; $('#hist').hidden = !all.length;
  $('#hist tbody').innerHTML = all.map((s, i) => `<tr><td data-l="Date">${esc(new Date(s.date).toLocaleString())}</td><td data-l="Exercise">${esc(s.name)}${s.partial ? ' (partial)' : ''}</td><td data-l="Result">${esc(oneLine(s))}</td><td><button class="ghost" data-v="${i}">View</button> <button class="ghost" data-d="${i}">Delete</button></td></tr>`).join('');
}
$('#hist').onclick = e => {
  const all = store.get('jpe.sessions', []), b = e.target.closest('button'); if (!b) return;
  if (b.dataset.v) showResults(all[+b.dataset.v]);
  if (b.dataset.d) { all.splice(+b.dataset.d, 1); store.set('jpe.sessions', all); renderHistory(); }
};
$('#csv-all').onclick = () => { const all = store.get('jpe.sessions', []); if (all.length) download('impulse-pt-neck-trainer-history.csv', toCSV(all)); };
$('#clear-all').onclick = e => {
  const b = e.currentTarget;
  if (b.dataset.arm) { store.set('jpe.sessions', []); renderHistory(); b.textContent = 'Clear history'; delete b.dataset.arm; }
  else { b.dataset.arm = 1; b.textContent = 'Click again to clear'; setTimeout(() => { b.textContent = 'Clear history'; delete b.dataset.arm; }, 3000); }
};
renderHistory();
function renderBests() {
  const best = store.get('jpe.best', {});
  for (const k of ['bp', 'gl', 'ls']) { const el = document.getElementById('best-' + k); if (el) el.textContent = best[k] ? `Personal best: ${best[k]} points` : 'No score yet. Set the first one.'; }
}
renderBests();

/* ---------- home ---------- */
$('#cam-btn').onclick = () => { unlockAudio(); if (S.src === 'mouse') { S.src = 'camera'; $('#src').value = 'camera'; store.set('jpe.settings', S); setSource(); } startCamera(); };
$('#zero-btn').onclick = () => setNeutral();
document.querySelectorAll('.go').forEach(b => b.onclick = () => startExercise(b.dataset.ex));
setSource();

function homeFrame() {
  T.map = { cx: innerWidth / 2, cy: innerHeight / 2, g: Math.min(innerWidth, innerHeight) / 2 / 45 };
  const { x, w, h } = sizeCanvas($('#prev'));
  drawVideo(x, w, h, true);
  if (S.src === 'mouse' && T.ok) dot(x, w / 2 + T.yaw * w / 90, h / 2 - T.pitch * w / 90, ACC);
  $('#readout').textContent = T.ok ? `${Math.abs(T.yaw).toFixed(1)}° ${T.yaw >= 0 ? 'right' : 'left'} · ${Math.abs(T.pitch).toFixed(1)}° ${T.pitch >= 0 ? 'up' : 'down'}${T.R0 || S.src === 'mouse' ? '' : ' (vs camera)'}` : '';
}
function loop(now) {
  track(now);
  if (ST.on) stageFrame(now); else if (!$('#home').hidden) homeFrame();
  requestAnimationFrame(loop);
}
requestAnimationFrame(loop);
