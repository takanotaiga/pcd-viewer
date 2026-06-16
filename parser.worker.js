/*
 * parser.worker.js
 * .pcd / .pcd.bin を解析して、インターリーブされた Float32Array [x, y, z, intensity] * N を返す。
 *
 * 対応:
 *   - ASCII ヘッダー付き PCD (DATA ascii / binary)
 *   - ヘッダー無しの生バイナリ (点あたりのバイト数を自動推定)
 *
 * すべてメインスレッドを止めないようワーカー内で処理し、結果は転送 (transfer) で返す。
 */

self.onmessage = (e) => {
  const { buffer, name } = e.data || {};
  try {
    const res = parseAny(buffer, name || '');
    self.postMessage(res, [res.data.buffer]);
  } catch (err) {
    self.postMessage({ error: err && err.message ? err.message : String(err) });
  }
};

function parseAny(buffer, name) {
  const head = asciiHead(buffer, 48);
  if (/^#?\s*\.?PCD/i.test(head) || /(^|\n)\s*VERSION\b/i.test(head) || /(^|\n)\s*FIELDS\b/i.test(head)) {
    return parsePCD(buffer);
  }
  return parseRaw(buffer);
}

function asciiHead(buffer, n) {
  const len = Math.min(n, buffer.byteLength);
  const u = new Uint8Array(buffer, 0, len);
  let s = '';
  for (let i = 0; i < len; i++) s += String.fromCharCode(u[i]);
  return s;
}

/* ----------------------------------------------------------------------------
 * 生バイナリ: 点あたりのバイト数(stride)を推定する。
 *
 * 手掛かり:
 *   - 正しい stride では先頭3つの float (x,y,z) が有限かつ妥当な範囲に収まり、ばらつく。
 *   - LiDAR ダンプは末尾に一定値のパディング列 (intensity=0, flag=-1 等) を持つことが多い。
 *     正しい stride でのみ offset>=12 に「全点で一定」のレーンが現れる。これを強い手掛かりにする。
 *   - 倍数 (40, 60…) も一定レーンを持つため、stride が小さいほど僅かに優遇して基本周期を選ぶ。
 * -------------------------------------------------------------------------- */
function parseRaw(buffer) {
  const total = buffer.byteLength;
  const dv = new DataView(buffer);

  const candidates = [];
  for (let s = 12; s <= 64; s += 4) {
    if (total % s === 0) candidates.push(s);
  }
  if (candidates.length === 0) {
    throw new Error('点群として解釈できません (ファイル長が点サイズで割り切れません)');
  }

  let best = null;
  for (const stride of candidates) {
    const n = total / stride;
    const sampleN = Math.min(n, 5000);
    const step = Math.max(1, Math.floor(n / sampleN));

    let finite = 0;
    let count = 0;
    const minv = [Infinity, Infinity, Infinity];
    const maxv = [-Infinity, -Infinity, -Infinity];

    // offset>=12 の各 4byte レーンが一定かどうかを判定するための最初の値
    const laneOffsets = [];
    for (let o = 12; o + 4 <= stride; o += 4) laneOffsets.push(o);
    const laneConst = laneOffsets.map(() => true);
    const laneFirst = laneOffsets.map(() => null);

    for (let i = 0; i < n; i += step) {
      const off = i * stride;
      const x = dv.getFloat32(off, true);
      const y = dv.getFloat32(off + 4, true);
      const z = dv.getFloat32(off + 8, true);
      count++;
      const ok = (v) => Number.isFinite(v) && Math.abs(v) < 1e6;
      if (ok(x) && ok(y) && ok(z)) {
        finite++;
        const xyz = [x, y, z];
        for (let k = 0; k < 3; k++) {
          if (xyz[k] < minv[k]) minv[k] = xyz[k];
          if (xyz[k] > maxv[k]) maxv[k] = xyz[k];
        }
      }
      for (let l = 0; l < laneOffsets.length; l++) {
        if (!laneConst[l]) continue;
        const bits = dv.getUint32(off + laneOffsets[l], true);
        if (laneFirst[l] === null) laneFirst[l] = bits;
        else if (laneFirst[l] !== bits) laneConst[l] = false;
      }
    }

    const finiteFrac = finite / count;
    const varies =
      maxv[0] - minv[0] > 1e-4 &&
      maxv[1] - minv[1] > 1e-4 &&
      maxv[2] - minv[2] > 1e-9; // z はほぼ平面のこともあるので緩く
    const hasConstLane = laneConst.some((v) => v);

    if (finiteFrac < 0.9 || !varies) continue;

    // 一定パディング列を持つ stride を強く優遇、同条件なら小さい stride を優遇。
    const score = (hasConstLane ? 1000 : 0) + finiteFrac - stride * 0.01;
    if (!best || score > best.score) {
      best = { stride, score, n, hasConstLane };
    }
  }

  if (!best) {
    // フォールバック: 先頭3 float がもっとも素直な最小 stride
    best = { stride: candidates[0], n: total / candidates[0], hasConstLane: false };
  }

  const stride = best.stride;
  const n = best.n;
  const hasIntensity = stride >= 16; // offset 12 を強度とみなす (float32, ベストエフォート)
  return buildFromBinary(dv, n, stride, 0, 4, 8, hasIntensity ? 12 : -1, {
    format: `生バイナリ · ${stride} byte/点`,
  });
}

/* ----------------------------------------------------------------------------
 * ASCII ヘッダー付き PCD
 * -------------------------------------------------------------------------- */
function parsePCD(buffer) {
  const maxHeader = Math.min(buffer.byteLength, 8192);
  const u = new Uint8Array(buffer, 0, maxHeader);

  const lines = [];
  let lineStart = 0;
  let dataStart = -1;
  let dataType = '';
  for (let i = 0; i < maxHeader; i++) {
    if (u[i] === 0x0a) {
      const line = bytesToStr(u, lineStart, i).replace(/\r$/, '');
      lines.push(line);
      lineStart = i + 1;
      if (/^\s*DATA\b/i.test(line)) {
        dataStart = i + 1;
        dataType = (line.trim().split(/\s+/)[1] || '').toLowerCase();
        break;
      }
    }
  }
  if (dataStart < 0) throw new Error('PCD ヘッダーを解析できませんでした');

  const fields = [];
  let sizes = [];
  let types = [];
  let counts = [];
  let pointCount = 0;
  let width = 0;
  let height = 1;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/\s+/);
    const key = parts[0].toUpperCase();
    const rest = parts.slice(1);
    if (key === 'FIELDS') fields.push(...rest.map((s) => s.toLowerCase()));
    else if (key === 'SIZE') sizes = rest.map(Number);
    else if (key === 'TYPE') types = rest.map((s) => s.toUpperCase());
    else if (key === 'COUNT') counts = rest.map(Number);
    else if (key === 'WIDTH') width = Number(rest[0]);
    else if (key === 'HEIGHT') height = Number(rest[0]);
    else if (key === 'POINTS') pointCount = Number(rest[0]);
  }
  if (!pointCount) pointCount = width * (height || 1);
  if (!counts.length) counts = fields.map(() => 1);
  if (!pointCount || !fields.length) throw new Error('PCD ヘッダーに必要な情報が不足しています');

  if (dataType === 'binary_compressed') {
    throw new Error('binary_compressed 形式には未対応です');
  }

  // 各フィールドのバイト内オフセットを算出
  const offsets = [];
  let stride = 0;
  for (let f = 0; f < fields.length; f++) {
    offsets.push(stride);
    stride += sizes[f] * counts[f];
  }
  const idx = (name) => fields.indexOf(name);
  const xi = idx('x'), yi = idx('y'), zi = idx('z');
  if (xi < 0 || yi < 0 || zi < 0) throw new Error('x/y/z フィールドが見つかりません');
  let ii = idx('intensity');
  if (ii < 0) ii = idx('i');

  const fieldReader = (f) => {
    const t = types[f];
    const sz = sizes[f];
    if (t === 'F' && sz === 4) return (dv, o) => dv.getFloat32(o, true);
    if (t === 'F' && sz === 8) return (dv, o) => dv.getFloat64(o, true);
    if (t === 'U' && sz === 1) return (dv, o) => dv.getUint8(o);
    if (t === 'U' && sz === 2) return (dv, o) => dv.getUint16(o, true);
    if (t === 'U' && sz === 4) return (dv, o) => dv.getUint32(o, true);
    if (t === 'I' && sz === 1) return (dv, o) => dv.getInt8(o);
    if (t === 'I' && sz === 2) return (dv, o) => dv.getInt16(o, true);
    if (t === 'I' && sz === 4) return (dv, o) => dv.getInt32(o, true);
    return (dv, o) => dv.getFloat32(o, true);
  };

  const data = new Float32Array(pointCount * 4);
  const bounds = newBounds();

  if (dataType === 'ascii') {
    const text = bytesToStr(new Uint8Array(buffer), dataStart, buffer.byteLength);
    const rows = text.split('\n');
    let p = 0;
    for (let r = 0; r < rows.length && p < pointCount; r++) {
      const row = rows[r].trim();
      if (!row) continue;
      const tok = row.split(/\s+/);
      // ascii では COUNT を平坦化したトークン位置を求める
      const tokOffset = [];
      let acc = 0;
      for (let f = 0; f < fields.length; f++) { tokOffset.push(acc); acc += counts[f]; }
      const x = parseFloat(tok[tokOffset[xi]]);
      const y = parseFloat(tok[tokOffset[yi]]);
      const z = parseFloat(tok[tokOffset[zi]]);
      const inten = ii >= 0 ? parseFloat(tok[tokOffset[ii]]) : 0;
      writePoint(data, p, x, y, z, inten, bounds);
      p++;
    }
    return finalize(data, p, bounds, { format: `PCD ascii · ${pointCount} 点` });
  }

  // binary
  const dv = new DataView(buffer, dataStart);
  const readX = fieldReader(xi), readY = fieldReader(yi), readZ = fieldReader(zi);
  const readI = ii >= 0 ? fieldReader(ii) : null;
  for (let p = 0; p < pointCount; p++) {
    const base = p * stride;
    const x = readX(dv, base + offsets[xi]);
    const y = readY(dv, base + offsets[yi]);
    const z = readZ(dv, base + offsets[zi]);
    const inten = readI ? readI(dv, base + offsets[ii]) : 0;
    writePoint(data, p, x, y, z, inten, bounds);
  }
  return finalize(data, pointCount, bounds, { format: `PCD binary · ${pointCount} 点` });
}

/* ---------- 共通ヘルパー ---------- */
function buildFromBinary(dv, n, stride, ox, oy, oz, oi, info) {
  const data = new Float32Array(n * 4);
  const bounds = newBounds();
  for (let p = 0; p < n; p++) {
    const base = p * stride;
    const x = dv.getFloat32(base + ox, true);
    const y = dv.getFloat32(base + oy, true);
    const z = dv.getFloat32(base + oz, true);
    const inten = oi >= 0 ? dv.getFloat32(base + oi, true) : 0;
    writePoint(data, p, x, y, z, inten, bounds);
  }
  return finalize(data, n, bounds, info);
}

function newBounds() {
  return {
    min: [Infinity, Infinity, Infinity],
    max: [-Infinity, -Infinity, -Infinity],
    imin: Infinity,
    imax: -Infinity,
    dmin: Infinity,
    dmax: -Infinity,
    valid: 0,
  };
}

function writePoint(data, p, x, y, z, inten, b) {
  // 不正な点はスキップ (原点に潰さない)
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
    data[p * 4] = NaN;
    return;
  }
  const o = p * 4;
  data[o] = x;
  data[o + 1] = y;
  data[o + 2] = z;
  data[o + 3] = Number.isFinite(inten) ? inten : 0;
  if (x < b.min[0]) b.min[0] = x;
  if (y < b.min[1]) b.min[1] = y;
  if (z < b.min[2]) b.min[2] = z;
  if (x > b.max[0]) b.max[0] = x;
  if (y > b.max[1]) b.max[1] = y;
  if (z > b.max[2]) b.max[2] = z;
  const inv = data[o + 3];
  if (inv < b.imin) b.imin = inv;
  if (inv > b.imax) b.imax = inv;
  const d = Math.sqrt(x * x + y * y + z * z);
  if (d < b.dmin) b.dmin = d;
  if (d > b.dmax) b.dmax = d;
  b.valid++;
}

function finalize(data, count, b, info) {
  if (b.valid === 0) throw new Error('有効な点がありませんでした');
  const center = [
    (b.min[0] + b.max[0]) / 2,
    (b.min[1] + b.max[1]) / 2,
    (b.min[2] + b.max[2]) / 2,
  ];
  const radius =
    0.5 *
    Math.max(
      b.max[0] - b.min[0],
      b.max[1] - b.min[1],
      b.max[2] - b.min[2],
      1e-3
    );
  return {
    data,
    count,
    bounds: {
      min: b.min,
      max: b.max,
      center,
      radius,
      zRange: [b.min[2], b.max[2]],
      iRange: [b.imin, b.imax],
      dRange: [b.dmin, b.dmax],
    },
    info,
  };
}

function bytesToStr(u, start, end) {
  let s = '';
  // チャンク化して引数長制限を回避
  const CHUNK = 8192;
  for (let i = start; i < end; i += CHUNK) {
    const sub = u.subarray(i, Math.min(i + CHUNK, end));
    s += String.fromCharCode.apply(null, sub);
  }
  return s;
}
