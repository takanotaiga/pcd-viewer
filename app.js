/*
 * app.js — WebGL2 による点群レンダラ + オービットカメラ + UI。
 * 依存ライブラリ無し・完全クライアント完結。
 */

// ---------------------------------------------------------------------------
// WebGL セットアップ
// ---------------------------------------------------------------------------
const canvas = document.getElementById('gl');
const gl = canvas.getContext('webgl2', {
  antialias: true,
  alpha: false,
  powerPreference: 'high-performance',
});
if (!gl) {
  showToast('お使いの環境では WebGL2 が利用できません。');
  throw new Error('WebGL2 unavailable');
}

const POINT_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos;
layout(location=1) in float aIntensity;
uniform mat4 uProj;
uniform mat4 uView;
uniform float uPointSize;
uniform float uSizeAtten;
uniform int   uColorMode;   // 0:高さ 1:強度 2:距離 3:単色
uniform vec2  uZRange;
uniform vec2  uIRange;
uniform vec2  uDRange;
uniform vec3  uMono;
out vec3 vColor;
out float vCoverage;

vec3 turbo(float x){
  x = clamp(x, 0.0, 1.0);
  const vec4 r4 = vec4(0.13572138, 4.61539260, -42.66032258, 132.13108234);
  const vec4 g4 = vec4(0.09140261, 2.19418839, 4.84296658, -14.18503333);
  const vec4 b4 = vec4(0.10667330, 12.64194608, -60.58204836, 110.36276771);
  const vec2 r2 = vec2(-152.94239396, 59.28637943);
  const vec2 g2 = vec2(4.27729857, 2.82956604);
  const vec2 b2 = vec2(-89.90310912, 27.34824973);
  vec4 v4 = vec4(1.0, x, x*x, x*x*x);
  vec2 v2 = v4.zw * v4.z;
  return clamp(vec3(
    dot(v4, r4) + dot(v2, r2),
    dot(v4, g4) + dot(v2, g2),
    dot(v4, b4) + dot(v2, b2)
  ), 0.0, 1.0);
}

void main(){
  vec4 viewPos = uView * vec4(aPos, 1.0);
  gl_Position = uProj * viewPos;
  float t = 0.0;
  if (uColorMode == 0) {
    t = (aPos.z - uZRange.x) / max(uZRange.y - uZRange.x, 1e-6);
    vColor = turbo(t);
  } else if (uColorMode == 1) {
    t = (aIntensity - uIRange.x) / max(uIRange.y - uIRange.x, 1e-6);
    vColor = turbo(t);
  } else if (uColorMode == 2) {
    float d = length(aPos);
    t = (d - uDRange.x) / max(uDRange.y - uDRange.x, 1e-6);
    vColor = turbo(t);
  } else {
    vColor = uMono;
  }
  float sz = uPointSize * (uSizeAtten / max(-viewPos.z, 0.001));
  // ハードウェアの最小点サイズ(=1px)より細く見せるため、サブピクセル分は
  // 不透明度(被覆率)へ振り替える。
  vCoverage = clamp(sz, 0.18, 1.0);
  gl_PointSize = clamp(sz, 1.0, 64.0);
}`;

const POINT_FS = `#version 300 es
precision highp float;
in vec3 vColor;
in float vCoverage;
out vec4 frag;
void main(){
  vec2 c = gl_PointCoord * 2.0 - 1.0;
  float r2 = dot(c, c);
  if (r2 > 1.0) discard;
  float shade = 0.65 + 0.35 * sqrt(max(0.0, 1.0 - r2)); // 球状の陰影
  frag = vec4(vColor * shade, vCoverage);
}`;

const LINE_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos;
layout(location=1) in vec4 aColor;
uniform mat4 uProj;
uniform mat4 uView;
out vec4 vColor;
void main(){
  gl_Position = uProj * uView * vec4(aPos, 1.0);
  vColor = aColor;
}`;

const LINE_FS = `#version 300 es
precision highp float;
in vec4 vColor;
out vec4 frag;
void main(){ frag = vColor; }`;

function compile(type, src) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    throw new Error('shader: ' + gl.getShaderInfoLog(sh));
  }
  return sh;
}
function program(vs, fs) {
  const p = gl.createProgram();
  gl.attachShader(p, compile(gl.VERTEX_SHADER, vs));
  gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    throw new Error('program: ' + gl.getProgramInfoLog(p));
  }
  return p;
}

const pointProg = program(POINT_VS, POINT_FS);
const lineProg = program(LINE_VS, LINE_FS);

const pUni = {
  proj: gl.getUniformLocation(pointProg, 'uProj'),
  view: gl.getUniformLocation(pointProg, 'uView'),
  pointSize: gl.getUniformLocation(pointProg, 'uPointSize'),
  sizeAtten: gl.getUniformLocation(pointProg, 'uSizeAtten'),
  colorMode: gl.getUniformLocation(pointProg, 'uColorMode'),
  zRange: gl.getUniformLocation(pointProg, 'uZRange'),
  iRange: gl.getUniformLocation(pointProg, 'uIRange'),
  dRange: gl.getUniformLocation(pointProg, 'uDRange'),
  mono: gl.getUniformLocation(pointProg, 'uMono'),
};
const lUni = {
  proj: gl.getUniformLocation(lineProg, 'uProj'),
  view: gl.getUniformLocation(lineProg, 'uView'),
};

// ---------------------------------------------------------------------------
// ジオメトリ
// ---------------------------------------------------------------------------
const pointVAO = gl.createVertexArray();
const pointVBO = gl.createBuffer();
let pointCount = 0;

const lineVAO = gl.createVertexArray();
const lineVBO = gl.createBuffer();
let lineCount = 0;

function uploadPoints(interleaved, count) {
  pointCount = count;
  gl.bindVertexArray(pointVAO);
  gl.bindBuffer(gl.ARRAY_BUFFER, pointVBO);
  gl.bufferData(gl.ARRAY_BUFFER, interleaved, gl.STATIC_DRAW);
  // stride 16: vec3 pos @0, float intensity @12
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 16, 0);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 1, gl.FLOAT, false, 16, 12);
  gl.bindVertexArray(null);
}

function uploadLines(verts) {
  lineCount = verts.length / 7; // x,y,z,r,g,b,a
  gl.bindVertexArray(lineVAO);
  gl.bindBuffer(gl.ARRAY_BUFFER, lineVBO);
  gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 28, 0);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 28, 12);
  gl.bindVertexArray(null);
}

// 地面グリッド + 原点軸を生成
function buildGrid(bounds) {
  const verts = [];
  const z = bounds.min[2];
  const ext = Math.max(bounds.max[0] - bounds.min[0], bounds.max[1] - bounds.min[1], 1);
  const step = niceStep(ext / 20);
  const pad = step;
  const x0 = Math.floor((bounds.min[0] - pad) / step) * step;
  const x1 = Math.ceil((bounds.max[0] + pad) / step) * step;
  const y0 = Math.floor((bounds.min[1] - pad) / step) * step;
  const y1 = Math.ceil((bounds.max[1] + pad) / step) * step;
  const g = [0.30, 0.34, 0.42, 0.22];
  const gAxis = [0.42, 0.47, 0.58, 0.4];
  const push = (x, y, zz, c) => verts.push(x, y, zz, c[0], c[1], c[2], c[3]);
  const MAX = 200;
  if ((x1 - x0) / step < MAX && (y1 - y0) / step < MAX) {
    for (let x = x0; x <= x1 + 1e-6; x += step) {
      const c = Math.abs(x) < 1e-6 ? gAxis : g;
      push(x, y0, z, c); push(x, y1, z, c);
    }
    for (let y = y0; y <= y1 + 1e-6; y += step) {
      const c = Math.abs(y) < 1e-6 ? gAxis : g;
      push(x0, y, z, c); push(x1, y, z, c);
    }
  }
  // 原点軸 (X 赤 / Y 緑 / Z 青)
  const L = Math.max(ext * 0.12, step * 2);
  push(0, 0, z, [0.95, 0.35, 0.35, 0.9]); push(L, 0, z, [0.95, 0.35, 0.35, 0.9]);
  push(0, 0, z, [0.45, 0.85, 0.45, 0.9]); push(0, L, z, [0.45, 0.85, 0.45, 0.9]);
  push(0, 0, z, [0.45, 0.65, 0.98, 0.9]); push(0, 0, z + L, [0.45, 0.65, 0.98, 0.9]);
  uploadLines(new Float32Array(verts));
}

function niceStep(x) {
  const exp = Math.floor(Math.log10(x));
  const base = Math.pow(10, exp);
  const f = x / base;
  let nf;
  if (f < 1.5) nf = 1;
  else if (f < 3) nf = 2;
  else if (f < 7) nf = 5;
  else nf = 10;
  return nf * base;
}

// ---------------------------------------------------------------------------
// カメラ (オービット, Z-up)
// ---------------------------------------------------------------------------
const cam = {
  target: [0, 0, 0],
  distance: 50,
  yaw: Math.PI * 0.75,
  pitch: 0.42,
  fov: (50 * Math.PI) / 180,
  sceneRadius: 50,
};
const PITCH_LIMIT = 1.5533; // ~89°
let sizeAtten = 50;

function camEye() {
  const cp = Math.cos(cam.pitch);
  const dir = [cp * Math.cos(cam.yaw), cp * Math.sin(cam.yaw), Math.sin(cam.pitch)];
  return [
    cam.target[0] + cam.distance * dir[0],
    cam.target[1] + cam.distance * dir[1],
    cam.target[2] + cam.distance * dir[2],
  ];
}

function frame(bounds) {
  cam.target = bounds.center.slice();
  cam.sceneRadius = bounds.radius;
  cam.distance = (bounds.radius * 1.5) / Math.tan(cam.fov / 2);
  cam.yaw = Math.PI * 0.75;
  cam.pitch = 0.42;
  sizeAtten = cam.distance;
}

// ---------------------------------------------------------------------------
// 行列
// ---------------------------------------------------------------------------
function perspective(out, fovy, aspect, near, far) {
  const f = 1 / Math.tan(fovy / 2);
  const nf = 1 / (near - far);
  out[0] = f / aspect; out[1] = 0; out[2] = 0; out[3] = 0;
  out[4] = 0; out[5] = f; out[6] = 0; out[7] = 0;
  out[8] = 0; out[9] = 0; out[10] = (far + near) * nf; out[11] = -1;
  out[12] = 0; out[13] = 0; out[14] = 2 * far * near * nf; out[15] = 0;
  return out;
}
function lookAt(out, eye, center, up) {
  let x0, x1, x2, y0, y1, y2, z0, z1, z2, len;
  z0 = eye[0] - center[0]; z1 = eye[1] - center[1]; z2 = eye[2] - center[2];
  len = 1 / Math.hypot(z0, z1, z2); z0 *= len; z1 *= len; z2 *= len;
  x0 = up[1] * z2 - up[2] * z1; x1 = up[2] * z0 - up[0] * z2; x2 = up[0] * z1 - up[1] * z0;
  len = Math.hypot(x0, x1, x2);
  if (!len) { x0 = 0; x1 = 0; x2 = 0; } else { len = 1 / len; x0 *= len; x1 *= len; x2 *= len; }
  y0 = z1 * x2 - z2 * x1; y1 = z2 * x0 - z0 * x2; y2 = z0 * x1 - z1 * x0;
  out[0] = x0; out[1] = y0; out[2] = z0; out[3] = 0;
  out[4] = x1; out[5] = y1; out[6] = z1; out[7] = 0;
  out[8] = x2; out[9] = y2; out[10] = z2; out[11] = 0;
  out[12] = -(x0 * eye[0] + x1 * eye[1] + x2 * eye[2]);
  out[13] = -(y0 * eye[0] + y1 * eye[1] + y2 * eye[2]);
  out[14] = -(z0 * eye[0] + z1 * eye[1] + z2 * eye[2]);
  out[15] = 1;
  return out;
}

const projM = new Float32Array(16);
const viewM = new Float32Array(16);

// ---------------------------------------------------------------------------
// レンダリング (オンデマンド)
// ---------------------------------------------------------------------------
const params = {
  pointSize: 0.3, // 既定は「中」(小:0.1 / 中:0.3 / 大:0.8)
  colorMode: 0,
  mono: [0.78, 0.84, 0.95],
};
let bounds = null;
let needsRender = false;
let dpr = Math.min(window.devicePixelRatio || 1, 2);

function requestRender() { needsRender = true; }

function resize() {
  dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.max(1, Math.round(canvas.clientWidth * dpr));
  const h = Math.max(1, Math.round(canvas.clientHeight * dpr));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  requestRender();
}

function render() {
  gl.viewport(0, 0, canvas.width, canvas.height);
  gl.clearColor(0.039, 0.043, 0.055, 1.0);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  if (!bounds || pointCount === 0) return;

  const aspect = canvas.width / canvas.height;
  const near = Math.max(cam.distance * 0.002, cam.sceneRadius * 0.001, 0.01);
  const far = cam.distance + cam.sceneRadius * 4 + 10;
  perspective(projM, cam.fov, aspect, near, far);
  lookAt(viewM, camEye(), cam.target, [0, 0, 1]);

  gl.enable(gl.DEPTH_TEST);

  // グリッド
  if (lineCount > 0) {
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(lineProg);
    gl.uniformMatrix4fv(lUni.proj, false, projM);
    gl.uniformMatrix4fv(lUni.view, false, viewM);
    gl.bindVertexArray(lineVAO);
    gl.drawArrays(gl.LINES, 0, lineCount);
    gl.disable(gl.BLEND);
  }

  // 点群 (サブピクセルの点は被覆率を不透明度で表現するためブレンド有効)
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  gl.useProgram(pointProg);
  gl.uniformMatrix4fv(pUni.proj, false, projM);
  gl.uniformMatrix4fv(pUni.view, false, viewM);
  gl.uniform1f(pUni.pointSize, params.pointSize);
  gl.uniform1f(pUni.sizeAtten, sizeAtten);
  gl.uniform1i(pUni.colorMode, params.colorMode);
  gl.uniform2fv(pUni.zRange, bounds.zRange);
  gl.uniform2fv(pUni.iRange, bounds.iRange);
  gl.uniform2fv(pUni.dRange, bounds.dRange);
  gl.uniform3fv(pUni.mono, params.mono);
  gl.bindVertexArray(pointVAO);
  gl.drawArrays(gl.POINTS, 0, pointCount);
  gl.bindVertexArray(null);
}

function loop() {
  if (needsRender) {
    needsRender = false;
    render();
  }
  requestAnimationFrame(loop);
}
requestAnimationFrame(loop);

// ---------------------------------------------------------------------------
// 入力 (オービット / パン / ズーム, マウス & タッチ)
// ---------------------------------------------------------------------------
const pointers = new Map();
let mode = null; // 'rotate' | 'pan'
let last = null;
let pinchDist = 0;

function basisVectors() {
  const eye = camEye();
  let fx = cam.target[0] - eye[0], fy = cam.target[1] - eye[1], fz = cam.target[2] - eye[2];
  const fl = Math.hypot(fx, fy, fz) || 1; fx /= fl; fy /= fl; fz /= fl;
  // right = forward × worldUp(0,0,1) = (fy, -fx, 0)
  let rx = fy, ry = -fx, rz = 0;
  const rl = Math.hypot(rx, ry, rz) || 1; rx /= rl; ry /= rl; rz /= rl;
  // camUp = right × forward
  const ux = ry * fz - rz * fy, uy = rz * fx - rx * fz, uz = rx * fy - ry * fx;
  return { right: [rx, ry, rz], up: [ux, uy, uz] };
}

function rotate(dx, dy) {
  const s = 0.005;
  cam.yaw -= dx * s;
  cam.pitch += dy * s;
  cam.pitch = Math.max(-PITCH_LIMIT, Math.min(PITCH_LIMIT, cam.pitch));
  requestRender();
}
function pan(dx, dy) {
  const { right, up } = basisVectors();
  const scale = (cam.distance * Math.tan(cam.fov / 2) * 2) / canvas.clientHeight;
  const mx = -dx * scale, my = dy * scale;
  for (let i = 0; i < 3; i++) cam.target[i] += right[i] * mx + up[i] * my;
  requestRender();
}
function zoom(factor) {
  cam.distance *= factor;
  cam.distance = Math.max(cam.sceneRadius * 1e-3, Math.min(cam.sceneRadius * 50, cam.distance));
  requestRender();
}

canvas.addEventListener('pointerdown', (e) => {
  canvas.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pointers.size === 1) {
    mode = e.button === 2 || e.button === 1 || e.shiftKey ? 'pan' : 'rotate';
    last = { x: e.clientX, y: e.clientY };
  } else if (pointers.size === 2) {
    const p = [...pointers.values()];
    pinchDist = Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y);
    last = { x: (p[0].x + p[1].x) / 2, y: (p[0].y + p[1].y) / 2 };
  }
});

canvas.addEventListener('pointermove', (e) => {
  if (!pointers.has(e.pointerId)) return;
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

  if (pointers.size >= 2) {
    const p = [...pointers.values()];
    const d = Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y);
    if (pinchDist > 0) zoom(pinchDist / Math.max(d, 1));
    pinchDist = d;
    const mid = { x: (p[0].x + p[1].x) / 2, y: (p[0].y + p[1].y) / 2 };
    if (last) pan(mid.x - last.x, mid.y - last.y);
    last = mid;
    return;
  }

  if (!last) return;
  const dx = e.clientX - last.x;
  const dy = e.clientY - last.y;
  last = { x: e.clientX, y: e.clientY };
  if (mode === 'pan') pan(dx, dy);
  else rotate(dx, dy);
});

function endPointer(e) {
  pointers.delete(e.pointerId);
  if (pointers.size < 2) pinchDist = 0;
  if (pointers.size === 0) { mode = null; last = null; }
  else { const p = [...pointers.values()][0]; last = { x: p.x, y: p.y }; }
}
canvas.addEventListener('pointerup', endPointer);
canvas.addEventListener('pointercancel', endPointer);

canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  zoom(Math.exp(e.deltaY * 0.0012));
}, { passive: false });

canvas.addEventListener('contextmenu', (e) => e.preventDefault());

window.addEventListener('keydown', (e) => {
  if (e.key === 'f' || e.key === 'F') {
    if (bounds) { frame(bounds); requestRender(); }
  }
});

window.addEventListener('resize', resize);
new ResizeObserver(resize).observe(canvas);

// ---------------------------------------------------------------------------
// UI
// ---------------------------------------------------------------------------
const fileInput = document.getElementById('file');
const openBtn = document.getElementById('openBtn');
const dropCard = document.getElementById('dropCard');
const colorSel = document.getElementById('colorMode');
const colorGroup = document.getElementById('colorGroup');
const sizeSeg = document.getElementById('sizeSeg');
const metaEl = document.getElementById('meta');
const dropEl = document.getElementById('drop');
const loadingEl = document.getElementById('loading');
const loadingText = document.getElementById('loadingText');
const hintEl = document.getElementById('hint');
const toastEl = document.getElementById('toast');

let hasCloud = false;

// 空状態: 上部の操作(ボタン・色付け・点サイズ)を隠し、ドロップ案内を表示。
// 読込済: 操作を表示し、案内を隠す。
function setEmptyUI(empty) {
  dropEl.hidden = !empty;
  openBtn.hidden = empty;
  colorGroup.hidden = empty;
  sizeSeg.hidden = empty;
}

fileInput.addEventListener('change', (e) => {
  const f = e.target.files && e.target.files[0];
  if (f) loadFile(f);
  fileInput.value = ''; // 同じファイルを再選択できるように
});

// ドロップ案内をクリック / Enter / Space でファイル選択ダイアログを開く
dropCard.addEventListener('click', () => fileInput.click());
dropCard.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    fileInput.click();
  }
});

colorSel.addEventListener('change', () => {
  params.colorMode = parseInt(colorSel.value, 10);
  requestRender();
});
sizeSeg.addEventListener('click', (e) => {
  const btn = e.target.closest('.seg-btn');
  if (!btn) return;
  params.pointSize = parseFloat(btn.dataset.size);
  for (const b of sizeSeg.children) b.classList.toggle('active', b === btn);
  requestRender();
});

// ドラッグ & ドロップ
let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  e.preventDefault();
  dragDepth++;
  document.body.classList.add('dragging');
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('dragleave', (e) => {
  e.preventDefault();
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) document.body.classList.remove('dragging');
});
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('dragging');
  const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (f) loadFile(f);
});

let toastTimer = 0;
function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.hidden = true; }, 4500);
}

function fmtBytes(b) {
  if (b < 1024) return b + ' B';
  if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
  return (b / 1024 / 1024).toFixed(1) + ' MB';
}
function fmtNum(n) { return n.toLocaleString('en-US'); }

// ---------------------------------------------------------------------------
// ファイル読み込み (ワーカーで解析)
// ---------------------------------------------------------------------------
const worker = new Worker('parser.worker.js');
let pending = null;

worker.onmessage = (e) => {
  const msg = e.data;
  loadingEl.hidden = true;
  if (msg.error) {
    showToast('読み込みに失敗しました: ' + msg.error);
    setEmptyUI(!hasCloud); // 未読込なら案内を再表示
    return;
  }
  onParsed(msg);
};
worker.onerror = (e) => {
  loadingEl.hidden = true;
  showToast('解析ワーカーでエラーが発生しました: ' + (e.message || ''));
  setEmptyUI(!hasCloud);
};

async function loadFile(file) {
  try {
    loadingText.textContent = `読み込み中… (${fmtBytes(file.size)})`;
    loadingEl.hidden = false;
    dropEl.hidden = true;
    const buffer = await file.arrayBuffer();
    pending = { name: file.name, size: file.size };
    worker.postMessage({ buffer, name: file.name }, [buffer]);
  } catch (err) {
    loadingEl.hidden = true;
    showToast('ファイルを読み込めませんでした: ' + (err.message || err));
    setEmptyUI(!hasCloud);
  }
}

function onParsed(msg) {
  const { data, count, bounds: b, info } = msg;
  bounds = b;

  // 強度がほぼ一定なら強度モードは無意味なので、デフォルトは高さのまま。
  uploadPoints(data, count);
  buildGrid(b);
  frame(b);
  requestRender();

  const name = pending ? pending.name : '';
  metaEl.hidden = false;
  metaEl.innerHTML =
    `<b>${fmtNum(count)}</b> 点　·　${info ? info.format : ''}　·　${name}`;
  hintEl.hidden = false;

  hasCloud = true;
  setEmptyUI(false); // ボタン表示・ドロップ案内を隠す
}

// 起動時はファイル未選択。検証用ファイルがあっても自動表示はしない。
resize();
