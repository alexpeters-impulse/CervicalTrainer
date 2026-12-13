import { FaceLandmarker, FilesetResolver } from './vendor/vision_bundle.mjs';

const $ = s => document.querySelector(s);
const D = 180 / Math.PI;
const ACC = '#ff5a3c', TEAL = '#14a3a0', CUR = '#ffffff';
const mean = a => a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN;
const sd = a => { if (a.length < 2) return NaN; const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)); };
const median = a => { if (!a.length) return NaN; const b = [...a].sort((x, y) => x - y), m = b.length >> 1; return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2; };
const f1 = x => Number.isFinite(x) ? x.toFixed(1) : '–';
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

/* ---------- settings ---------- */
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { } }
};
const DEF = {
  src: 'camera', voice: 'on', smooth: 'med', invX: 'off', invY: 'off', fs: 'on',
  'tf-n': '12', 'tf-size': '4', 'tf-range': '30', 'tf-dwell': '800', 'tf-pattern': 'random', 'tf-vision': 'visible',
  'jpe-n': '6', 'jpe-order': 'blocked', 'jpe-mode': 'test', 'jpe-thr': '30', 'jpe-rezero': 'on', 'jpe-tick': 'on',
  'jpe-rotL': true, 'jpe-rotR': true, 'jpe-flex': false, 'jpe-ext': false
};
const S = { ...DEF, ...store.get('jpe.settings', {}) };
for (const k in DEF) {
  const el = document.getElementById(k);
  if (!el) continue;
  if (el.type === 'checkbox') { el.checked = !!S[k]; el.onchange = () => { S[k] = el.checked; store.set('jpe.settings', S); }; }
  else {
    el.value = S[k];
    el.onchange = () => {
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

function setStatus(text, cls = '') { const el = $('#status'); el.textContent = text; el.className = 'pill ' + cls; }

async function startCamera() {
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
    if (this.phase === 'center') return 'Back to the centre';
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
    this.kind = 'jpe'; this.name = 'Joint position error';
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
    say(first || this.train ? 'Close your eyes and hold your head in its neutral position.' : 'Hold still.');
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
      if (!c.reached && c.peak >= this.thr(c.dir)) { c.reached = true; if (this.tick) beep(1320, 0.05, 0.08); }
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
  hud() { return `Trial ${Math.min(this.k + 1, this.seq.length)} / ${this.seq.length} · ${DIRS[this.cur?.dir]?.label || ''}`; }
  msg() {
    const c = this.cur; if (!c) return '';
    if (this.phase === 'ready') return 'Eyes closed, hold neutral<small>the cue sounds when you are still</small>';
    if (this.phase === 'out') return DIRS[c.dir].show + '<small>about halfway, then come back</small>';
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
      ring(x, cx, cy, 4.5 * s, '#ffffff55', 2);
      x.fillStyle = '#ffffff88'; x.font = '13px Figtree,sans-serif'; x.textAlign = 'left'; x.fillText('4.5°', cx + 4.5 * s * 0.72, cy - 4.5 * s * 0.72);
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
const ST = { on: false, ex: null, phase: 'calib', still: null };
async function startExercise(kind) {
  unlockAudio();
  if (S['fs'] === 'on') document.documentElement.requestFullscreen?.().catch(() => { });
  if (S.src === 'camera' && !(await startCamera())) { document.fullscreenElement && document.exitFullscreen(); return; }
  ST.ex = kind === 'tf' ? new TargetFinding() : new JPE();
  ST.phase = 'calib'; ST.still = null; ST.on = true; ST.t0 = performance.now();
  $('#stage').hidden = false; $('#hud-title').textContent = ST.ex.name;
  say(S.src === 'mouse' ? 'Put the pointer on the centre dot and hold still.' : 'Sit upright, face the centre of the screen, and hold still.');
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
    msg = 'Face the centre and hold still<small>setting your neutral position</small>';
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
  ST.on = false; $('#stage').hidden = true;
  if (document.fullscreenElement) document.exitFullscreen().catch(() => { });
  window.speechSynthesis?.cancel();
}
function finish(partial) {
  const ex = ST.ex; stopStage();
  if (!ex.trials.length) return;
  const sess = { id: Date.now().toString(36), date: new Date().toISOString(), kind: ex.kind, name: ex.name, partial: !!partial, settings: ex.settings, trials: ex.trials, summary: ex.summary() };
  const all = store.get('jpe.sessions', []); all.unshift(sess); store.set('jpe.sessions', all);
  renderHistory(); showResults(sess);
}
$('#hud-stop').onclick = () => finish(true);
addEventListener('keydown', e => {
  if (!ST.on) return;
  if (e.key === 'Escape') finish(true);
  if (e.code === 'Space') { e.preventDefault(); ST.ex.mark?.(performance.now(), { ok: T.ok, yaw: T.yaw, pitch: T.pitch }); }
});

/* ---------- results ---------- */
function headline(s) {
  const m = s.summary;
  if (s.kind === 'jpe') {
    const bad = m.ae > 4.5;
    return [`Mean JPE ${f1(m.ae)}°, ${bad ? 'above' : 'within'} the 4.5° reference`, `${m.n} trials · ${s.settings.mode === 'train' ? 'training' : 'test'} mode${s.partial ? ' · stopped early' : ''}`];
  }
  if (m.hidden) return [`Landed ${f1(m.err)}° from target on average`, `${m.n} targets, cursor hidden${s.partial ? ' · stopped early' : ''}`];
  return [`${m.hits} of ${m.n} targets found, median ${f1(m.mt / 1000)} s`, `${s.settings.size}° targets, ±${s.settings.range}° range${s.partial ? ' · stopped early' : ''}`];
}
function oneLine(s) {
  const m = s.summary;
  if (s.kind === 'jpe') return `AE ${f1(m.ae)}° (` + Object.entries(m.by).map(([d, v]) => `${DIRS[d].short} ${f1(v.ae)}`).join(', ') + ')';
  if (m.hidden) return `${f1(m.err)}° landing error, ${m.n} targets`;
  return `${m.hits}/${m.n} hit · ${f1(m.mt / 1000)} s · ${f1(m.eff * 100)}% efficient`;
}
function figs(s) {
  const m = s.summary, F = [];
  if (s.kind === 'jpe') {
    F.push([f1(m.ae) + '°', 'Overall absolute error', m.ae > 4.5]);
    for (const [d, v] of Object.entries(m.by)) F.push([f1(v.ae) + '°', `${DIRS[d].label}: CE ${v.ce >= 0 ? '+' : ''}${f1(v.ce)}°, VE ${f1(v.ve)}°`, v.ae > 4.5]);
  } else if (m.hidden) {
    F.push([f1(m.err) + '°', 'Mean landing error'], [f1(m.rt) + ' ms', 'Median reaction time'], [f1(m.eff * 100) + '%', 'Path efficiency']);
  } else {
    F.push([`${m.hits}/${m.n}`, 'Targets found'], [f1(m.mt / 1000) + ' s', 'Median time to target'], [Math.round(m.rt) + ' ms', 'Median reaction time'], [f1(m.eff * 100) + '%', 'Path efficiency'], [f1(m.over), 'Overshoots per target']);
  }
  return F.map(([v, l, bad]) => `<div class="fig"><b class="${bad ? 'bad' : ''}">${esc(v)}</b><span>${esc(l)}</span></div>`).join('');
}
const COLS = {
  jpe: [['trial', 'Trial'], ['direction', 'Movement'], ['error_deg', 'Error °'], ['end_yaw', 'Horiz. °'], ['end_pitch', 'Vert. °'], ['signed_deg', 'Over(+)/under(−) °'], ['peak_deg', 'Excursion °']],
  tf: [['trial', 'Target'], ['target_yaw', 'Yaw °'], ['target_pitch', 'Pitch °'], ['hit', 'Found'], ['reaction_ms', 'Reaction ms'], ['movement_ms', 'Time ms'], ['efficiency', 'Efficiency'], ['overshoots', 'Overshoots'], ['error_deg', 'End error °']]
};
const fmt = (k, v) => v == null ? '' : k === 'hit' ? (v ? 'yes' : 'no') : k === 'efficiency' ? Math.round(v * 100) + '%' : typeof v === 'number' ? (Number.isInteger(v) ? v : v.toFixed(1)) : v;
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
  if (s.kind === 'jpe') {
    const ds = Object.keys(s.summary.by), n = ds.length, pw = w / n, R = Math.min(pw, h) / 2 - 26;
    ds.forEach((d, i) => {
      const cx = pw * i + pw / 2, cy = h / 2 + 10, sc = R / 10;
      ring(x, cx, cy, R, faint(ink), 1); ring(x, cx, cy, 4.5 * sc, ink, 1.5); cross(x, cx, cy, R, faint(ink));
      x.fillStyle = ink; x.textAlign = 'center'; x.font = '600 15px Figtree,sans-serif';
      x.fillText(`${DIRS[d].label}: ${f1(s.summary.by[d].ae)}°`, cx, 18);
      x.font = '12px Figtree,sans-serif'; x.fillText('4.5°', cx + 4.5 * sc + 14, cy - 4);
      x.fillText('±10°', cx + R - 14, cy + R - 2);
      for (const t of s.trials.filter(t => t.dir === d)) {
        const ex = Math.max(-10, Math.min(10, t.end_yaw)), ep = Math.max(-10, Math.min(10, t.end_pitch));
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
  const keys = ['session', 'date', 'exercise', 'trial', 'direction', 'target_yaw', 'target_pitch', 'hit', 'reaction_ms', 'movement_ms', 'efficiency', 'overshoots', 'end_yaw', 'end_pitch', 'error_deg', 'signed_deg', 'peak_deg'];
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
$('#csv-all').onclick = () => { const all = store.get('jpe.sessions', []); if (all.length) download('jpe-trainer-history.csv', toCSV(all)); };
$('#clear-all').onclick = e => {
  const b = e.currentTarget;
  if (b.dataset.arm) { store.set('jpe.sessions', []); renderHistory(); b.textContent = 'Clear history'; delete b.dataset.arm; }
  else { b.dataset.arm = 1; b.textContent = 'Click again to clear'; setTimeout(() => { b.textContent = 'Clear history'; delete b.dataset.arm; }, 3000); }
};
renderHistory();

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
