import { unzipSync } from 'fflate';
import { gcodeToStream } from './gcode';
import { PackedMoves } from './packed';
import { openWire, wakeWire, type Wire } from './wire';
import { BLOCK, CHUNK, MAGIC, PACKED_MAGIC, TRANSFER_FORM, TRANSFER_MAGIC, readHeader, sliceStates, transferBlockSize, readStates, readStatistics, MoveType, type Header, type LayerRec, type MoveChunk, type States, type StreamMeta } from './format';

const LOD_TOLERANCE = 0.05;
const CUSTOM_ROLE = 18;

export type WorkerIn = { url?: string; file?: Blob; shellLayers?: boolean };
export type WorkerOut =
  | { kind: 'header'; header: Header; states: States; bytesTotal: number }
  | { kind: 'chunk'; chunk: MoveChunk; layers: LayerRec[]; lod: Uint32Array; lodBlocks: Uint32Array; states: States | null; statesAt: number; bytes: number }
  | { kind: 'done'; layers: LayerRec[]; meta: StreamMeta; ms: number; bytes: number; layerTableMatches: boolean }
  | { kind: 'error'; message: string };

const post = (m: WorkerOut, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(m, transfer);

async function open(src: WorkerIn, wire: Wire): Promise<{ stream: ReadableStream<Uint8Array>; total: number; wide: boolean }> {
  let body: ReadableStream<Uint8Array>;
  let total = 0, wide = true;
  if (src.file) {
    const peek = new Uint8Array(await src.file.slice(0, 8).arrayBuffer());
    const magic = String.fromCharCode(...peek);
    if (magic.startsWith('PK') || (magic !== MAGIC && magic !== TRANSFER_MAGIC && magic !== PACKED_MAGIC && !(peek[0] === 0x1f && peek[1] === 0x8b))) {
      let text: string;
      if (magic.startsWith('PK')) {
        const zip = unzipSync(new Uint8Array(await src.file.arrayBuffer()), { filter: (f) => /^Metadata\/plate_\d+\.gcode$/.test(f.name) });
        const name = Object.keys(zip).sort()[0];
        if (!name) throw new Error('no plate G-code in this 3MF');
        text = new TextDecoder().decode(zip[name]);
      } else text = await src.file.text();
      const stream = new Blob([gcodeToStream(text)]);
      return { stream: stream.stream() as ReadableStream<Uint8Array>, total: stream.size, wide };
    }
    body = src.file.stream() as ReadableStream<Uint8Array>;
    total = src.file.size;
  } else {
    const url = new URL(src.url!, self.location.href);
    if (url.pathname.endsWith('/moves')) {
      wide = url.searchParams.get('extended') === '1';
      url.searchParams.set('extended', '1');
      if (typeof DecompressionStream !== 'undefined') url.searchParams.set('raw', '1');
    }
    url.searchParams.set('form', TRANSFER_FORM);
    ({ body, total } = await openWire(url, wire));
  }
  const reader = body.getReader();
  const first = await reader.read();
  let head = first.value ?? new Uint8Array(), ended = first.done;
  while (!ended && head.length < 2) {
    const next = await reader.read();
    ended = next.done;
    if (next.value) {
      const joined = new Uint8Array(head.length + next.value.length);
      joined.set(head);
      joined.set(next.value, head.length);
      head = joined;
    }
  }
  const rest = new ReadableStream<Uint8Array>({
    start(c) {
      if (head.length) c.enqueue(head);
      if (ended) c.close();
    },
    async pull(c) {
      const { value, done } = await reader.read();
      if (done) c.close();
      else c.enqueue(value);
    },
    cancel(reason) { return reader.cancel(reason); },
  });
  if (head[0] === 0x1f && head[1] === 0x8b) {
    if (typeof DecompressionStream === 'undefined')
      throw new Error('Unsupported browser: gzip preview requires Chrome or Edge 109+, Firefox 115+, or Safari 16.4+.');
    return { stream: rest.pipeThrough(new DecompressionStream('gzip') as unknown as TransformStream<Uint8Array, Uint8Array>), total: 0, wide };
  }
  return { stream: rest, total, wide };
}

class Bytes {
  buf = new Uint8Array(1 << 20);
  len = 0;
  pos = 0;
  push(b: Uint8Array) {
    if (this.len + b.length > this.buf.length) {
      const keep = this.len - this.pos;
      const cap = Math.max(this.buf.length, (keep + b.length) * 2);
      if (cap > this.buf.length) {
        const next = new Uint8Array(cap);
        next.set(this.buf.subarray(this.pos, this.len), 0);
        this.buf = next;
      } else this.buf.copyWithin(0, this.pos, this.len);
      this.len = keep;
      this.pos = 0;
    }
    this.buf.set(b, this.len);
    this.len += b.length;
  }
  get avail() {
    return this.len - this.pos;
  }
  view(n: number) {
    return new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, n);
  }
}

function untransfer(q: Bytes, first: number, n: number, m: number, t: number, words: number, diffs: Uint32Array, prev: Uint32Array, out: Uint32Array): DataView {
  const b = q.buf, at = q.pos + 8;
  const tokens = new DataView(b.buffer, b.byteOffset + at, 12 * t);
  const lit = at + 12 * t;
  let o = first, li = 0;
  const literal = (count: number) => {
    if (li + count > m) throw new Error('invalid transfer block (literals)');
    for (const end = li + count; li < end; ++li, ++o)
      for (let w = 0, p = lit + li; w < words; ++w, p += 4 * m) diffs[o * words + w] = (b[p] | b[p + m] << 8 | b[p + 2 * m] << 16 | b[p + 3 * m] << 24) >>> 0;
  };
  for (let k = 0; k < t; ++k) {
    literal(tokens.getUint32(k * 4, true));
    const dist = tokens.getUint32((t + k) * 4, true), len = tokens.getUint32((2 * t + k) * 4, true);
    if (!dist || dist > o || o + len > first + n) throw new Error('invalid transfer block (copy)');
    if (dist >= len) diffs.copyWithin(o * words, (o - dist) * words, (o - dist + len) * words);
    else for (let r = 0; r < len; ++r) diffs.copyWithin((o + r) * words, (o + r - dist) * words, (o + r - dist + 1) * words);
    o += len;
  }
  literal(m - li);
  if (o !== first + n) throw new Error('invalid transfer block (moves)');
  for (let i = 0, d = first * words; i < n; ++i)
    for (let w = 0; w < words; ++w, ++d) out[i * words + w] = prev[w] = (prev[w] + diffs[d]) >>> 0;
  return new DataView(out.buffer, 0, n * words * 4);
}

function allocChunk(start: number, count: number, extended: boolean, oriented: boolean): MoveChunk {
  const ext = extended ? count : 0;
  return {
    orientation: new Float32Array(oriented ? count * 3 : 0), inverseTime: new Float32Array(oriented ? count : 0),
    actual: new Float32Array(ext), clearance: new Float32Array(ext),
    start, count, pos: new Float32Array(count * 4), type: new Uint8Array(count), role: new Uint8Array(count),
    extruder: new Uint8Array(count), cp: new Uint8Array(count), de: new Float32Array(count), feed: new Float32Array(count),
    width: new Float32Array(count), height: new Float32Array(count), mm3: new Float32Array(count),
    time: new Float32Array(count), state: new Uint32Array(count), gcode: new Uint32Array(count), layer: new Uint32Array(count),
  };
}

const near = (a: number, b: number) => Math.abs(a - b) <= 0.05 * Math.max(Math.abs(a), Math.abs(b));
const sameClearance = (a: number, b: number) => (Number.isNaN(a) ? Number.isNaN(b) : Math.abs(a - b) <= 0.05);

function buildLod(c: MoveChunk, prev: [number, number, number]): { lod: Uint32Array; blocks: Uint32Array } {
  const out: number[] = [];
  const blocks = new Uint32Array(Math.ceil(c.count / BLOCK) * 2);
  const P = c.pos;
  const px = (v: number, k: number) => (v < c.start ? prev[k] : P[(v - c.start) * 4 + k]);
  const keep = new Uint8Array(c.count + 1);
  const stack: number[] = [];
  const dp = (a: number, b: number) => {
    stack.push(a, b);
    while (stack.length) {
      const e = stack.pop()!, s = stack.pop()!;
      if (e - s < 2) continue;
      const ax = px(s, 0), ay = px(s, 1), az = px(s, 2);
      const dx = px(e, 0) - ax, dy = px(e, 1) - ay, dz = px(e, 2) - az;
      const l2 = dx * dx + dy * dy + dz * dz;
      let worst = -1, wd = LOD_TOLERANCE * LOD_TOLERANCE;
      for (let v = s + 1; v < e; ++v) {
        const qx = px(v, 0) - ax, qy = px(v, 1) - ay, qz = px(v, 2) - az;
        let t = l2 > 0 ? (qx * dx + qy * dy + qz * dz) / l2 : 0;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        const ex = qx - t * dx, ey = qy - t * dy, ez = qz - t * dz;
        const d = ex * ex + ey * ey + ez * ez;
        if (d > wd) { wd = d; worst = v; }
      }
      if (worst >= 0) {
        keep[worst - c.start + 1] = 1;
        stack.push(s, worst, worst, e);
      }
    }
  };
  for (let b0 = 0, bi = 0; b0 < c.count; b0 += BLOCK, ++bi) {
    const b1 = Math.min(c.count, b0 + BLOCK);
    blocks[bi * 2] = out.length / 2;
    let i = b0;
    while (i < b1) {
      const t = c.type[i] & 0x7f;
      if ((t !== MoveType.Extrude && t !== MoveType.Travel && t !== MoveType.Wipe) || c.start + i === 1) { ++i; continue; }
      let j = i + 1;
      while (j < b1 && (c.type[j] & 0x7f) === t && c.role[j] === c.role[i] && c.extruder[j] === c.extruder[i] &&
             c.cp[j] === c.cp[i] && (!c.orientation.length || [0, 1, 2].every((k) => Math.abs(c.orientation[j * 3 + k] - c.orientation[i * 3 + k]) <= 0.1)) && c.layer[j] === c.layer[i] && c.state[j] === c.state[i] && c.feed[j] === c.feed[i] &&
             near(c.width[j], c.width[i]) && near(c.height[j], c.height[i]) && near(c.mm3[j], c.mm3[i]) &&
             (!c.actual.length || near(c.actual[j], c.actual[i]) && sameClearance(c.clearance[j], c.clearance[i]))) ++j;
      const va = c.start + i - 1, vb = c.start + j - 1;
      keep[va - c.start + 1] = 1;
      keep[vb - c.start + 1] = 1;
      dp(va, vb);
      let last = va;
      for (let v = va + 1; v <= vb; ++v)
        if (keep[v - c.start + 1]) {
          out.push(last, v);
          last = v;
        }
      i = j;
    }
    blocks[bi * 2 + 1] = out.length / 2;
  }
  return { lod: Uint32Array.from(out), blocks };
}

function readMeta(bytes: Uint8Array): StreamMeta {
  try {
    const value = JSON.parse(new TextDecoder().decode(bytes));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return { ...value, statistics: readStatistics(value.statistics) };
  } catch {
    return {};
  }
}

async function run(src: WorkerIn, wire: Wire) {
  const t0 = performance.now();
  const { stream, total, wide } = await open(src, wire);
  const reader = stream.getReader();
  const q = new Bytes();
  let received = 0;
  let header: Header | null = null;
  let states: States | null = null;
  let parsed = 0;
  let stage: 'header' | 'states' | 'moves' | 'layers' | 'meta' | 'end' = 'header';
  const layers: LayerRec[] = [];
  const fileLayers: LayerRec[] = [];
  let layerOf = -1, lastShell = 0xff;
  const vgcodeZ: number[] = [];
  let meta: StreamMeta = {};
  let prev: [number, number, number] = [0, 0, 0];
  let eof = false;
  let diffs = new Uint32Array(0), last = new Uint32Array(0), records = new Uint32Array(0);
  let block = 0;
  let packed: PackedMoves | null = null;

  const place = (c: MoveChunk, i: number, v: number, layerId: number) => {
    const type = c.type[i], st = c.state[i];
    if (v === 0) {
      c.layer[i] = 0;
      return;
    }
    let z = states!.printZ[st] ?? 0;
    if (z <= 0 && (type & 0x7f) === MoveType.Extrude && states!.shell[st] === 0xff) z = c.pos[i * 4 + 2];
    const last = layers[layers.length - 1];
    const extrusionZ = (type & 0x7f) === MoveType.Extrude && c.role[i] !== CUSTOM_ROLE ? c.pos[i * 4 + 2] : null;
    const curved = !!src.shellLayers && states!.shell[st] !== 0xff;
    if (!last || layerOf !== layerId || curved && states!.shell[st] !== lastShell) {
      layers.push({ id: src.shellLayers ? layers.length : layerId, first: v, z: curved ? extrusionZ ?? 0 : z });
      vgcodeZ.push(extrusionZ ?? 0);
      layerOf = layerId;
    } else {
      if (curved ? extrusionZ != null && extrusionZ > last.z : z > last.z) last.z = curved ? extrusionZ! : z;
      if (extrusionZ != null) vgcodeZ[vgcodeZ.length - 1] = extrusionZ;
    }
    if (curved) lastShell = states!.shell[st];
    c.layer[i] = layers.length - 1;
  };

  const flushMoves = async (final: boolean) => {
    const h = header!;
    while (parsed < h.moveCount) {
      const frame = h.transfer === 2;
      if (frame && q.avail < 12) {
        if (final) throw new Error('truncated move stream (moves)');
        return;
      }
      const copied = h.transfer === 1;
      const n = frame ? q.view(4).getUint32(0, true) : Math.min(copied ? transferBlockSize(block) : CHUNK, h.moveCount - parsed);
      if (!n || n > CHUNK || n > h.moveCount - parsed) throw new Error('invalid toolpath block');
      const counts = copied && q.avail >= 8 ? q.view(8) : null;
      const literals = counts?.getUint32(0, true) ?? 0, copies = counts?.getUint32(4, true) ?? 0;
      const size = frame ? 12 + q.view(12).getUint32(8, true) : !copied ? n * h.moveStride : counts ? 8 + 12 * copies + literals * h.moveStride : Infinity;
      if (q.avail < size) {
        if (final) throw new Error('truncated move stream (moves)');
        return;
      }
      const c = allocChunk(parsed, n, h.extended, !!h.oriented);
      const known = packed?.stateCount ?? 0;
      if (packed) {
        packed.block(q.buf.subarray(q.pos + 12, q.pos + size), q.view(8).getUint32(4, true), c, h.extended);
        for (let i = 0; i < n; ++i) place(c, i, parsed + i, c.layer[i]);
      } else {
        const words = h.moveStride / 4;
        const dv = copied ? untransfer(q, parsed, n, literals, copies, words, diffs, last, records) : q.view(size);
        for (let i = 0, o = 0; i < n; ++i, o += h.moveStride) {
          const v = parsed + i;
          c.gcode[i] = dv.getUint32(o, true);
          const type = dv.getUint8(o + 4);
          c.type[i] = type;
          c.role[i] = dv.getUint8(o + 5);
          c.extruder[i] = dv.getUint8(o + 6);
          c.cp[i] = dv.getUint8(o + 7);
          c.pos[i * 4] = dv.getFloat32(o + 8, true);
          c.pos[i * 4 + 1] = dv.getFloat32(o + 12, true);
          c.pos[i * 4 + 2] = dv.getFloat32(o + 16, true);
          c.de[i] = dv.getFloat32(o + 20, true);
          c.feed[i] = dv.getFloat32(o + 24, true);
          c.width[i] = dv.getFloat32(o + 28, true);
          c.height[i] = dv.getFloat32(o + 32, true);
          c.mm3[i] = dv.getFloat32(o + 36, true);
          c.time[i] = dv.getFloat32(o + 40, true);
          if (h.extended) {
            c.actual[i] = dv.getFloat32(o + 52, true);
            c.clearance[i] = dv.getFloat32(o + 56, true);
          }
          if (h.oriented) {
            const at = o + h.moveStride - 16;
            for (let k = 0; k < 3; ++k) c.orientation[i * 3 + k] = dv.getFloat32(at + k * 4, true);
            c.inverseTime[i] = dv.getFloat32(at + 12, true);
          }
          const layerId = dv.getUint32(o + 44, true);
          let st = dv.getUint32(o + 48, true);
          if (st >= h.stateCount) st = 0;
          c.state[i] = st;
          place(c, i, v, layerId);
        }
      }
      q.pos += size;
      ++block;
      const { lod, blocks } = buildLod(c, prev);
      prev = [c.pos[(n - 1) * 4], c.pos[(n - 1) * 4 + 1], c.pos[(n - 1) * 4 + 2]];
      parsed += n;
      const buffers = [c.orientation, c.inverseTime, c.pos, c.type, c.role, c.extruder, c.cp, c.de, c.actual, c.clearance, c.feed, c.width, c.height, c.mm3, c.time, c.state, c.gcode, c.layer, lod, blocks]
        .map((a) => a.buffer as ArrayBuffer);
      const ready = new Promise<void>((resolve) => { resume = resolve; });
      post({ kind: 'chunk', chunk: c, layers: layers.map((l) => ({ ...l })), lod, lodBlocks: blocks, states: packed && packed.stateCount > known ? sliceStates(packed.states, known, packed.stateCount) : null, statesAt: known, bytes: received }, buffers);
      await ready;
    }
  };

  for (;;) {
    if (!eof) {
      const { value, done } = await reader.read();
      if (done) eof = true;
      else {
        q.push(value);
        received += value.length;
      }
    }
    if (stage === 'header' && q.avail >= 64) {
      const dv0 = q.view(64);
      const h = readHeader(dv0);
      if (q.avail < h.headerSize) { if (eof) throw new Error('truncated header'); continue; }
      if (!wide) h.extended = false;
      header = h;
      q.pos += h.headerSize;
      stage = 'states';
    }
    if (stage === 'states' && header?.transfer === 2) {
      packed = new PackedMoves(header);
      states = packed.states;
      post({ kind: 'header', header, states, bytesTotal: total });
      stage = 'moves';
    }
    if (stage === 'states' && header && q.avail >= header.stateCount * header.stateStride) {
      states = readStates(q.view(header.stateCount * header.stateStride), 0, header);
      q.pos += header.stateCount * header.stateStride;
      if (header.transfer === 1) {
        const words = header.moveStride / 4;
        diffs = new Uint32Array(header.moveCount * words);
        last = new Uint32Array(words);
        records = new Uint32Array(CHUNK * words);
      }
      post({ kind: 'header', header, states, bytesTotal: total });
      stage = 'moves';
    }
    if (stage === 'moves') {
      await flushMoves(eof);
      if (parsed === header!.moveCount) stage = 'layers';
    }
    if (stage === 'layers' && packed) {
      const size = q.avail >= 12 ? 12 + q.view(12).getUint32(8, true) : Infinity;
      if (q.avail >= size) {
        const end = packed.tail(q.buf.subarray(q.pos + 12, q.pos + size), header!.layerCount, header!.metaBytes);
        fileLayers.push(...end.layers);
        meta = readMeta(end.meta);
        stage = 'end';
      }
    } else if (stage === 'layers' && q.avail >= header!.layerCount * header!.layerStride) {
      const h = header!;
      const dv = q.view(h.layerCount * h.layerStride);
      for (let i = 0, o = 0; i < h.layerCount; ++i, o += h.layerStride)
        fileLayers.push({ id: dv.getUint32(o, true), first: Number(dv.getBigUint64(o + 4, true)), z: dv.getFloat32(o + 12, true) });
      q.pos += h.layerCount * h.layerStride;
      stage = 'meta';
    }
    if (stage === 'meta' && q.avail >= header!.metaBytes) {
      const bytes = q.buf.slice(q.pos, q.pos + header!.metaBytes);
      meta = readMeta(bytes);
      stage = 'end';
    }
    if (stage === 'end') break;
    if (eof) throw new Error(`truncated move stream (${stage})`);
  }
  const matches = fileLayers.length === layers.length &&
    fileLayers.every((l, i) => l.id === layers[i].id && l.first === layers[i].first);
  const final = matches ? fileLayers : layers;
  if (!meta.belt_tilt_angle && final.some((l, i) => i > 0 && final[i - 1].z >= l.z))
    final.forEach((l, i) => (l.z = vgcodeZ[i]));
  post({ kind: 'done', layers: final, meta, ms: performance.now() - t0, bytes: received, layerTableMatches: matches });
}

async function load(src: WorkerIn) {
  for (let left = 3; ; --left) {
    const wire: Wire = { changed: false };
    try { return await run(src, wire); } catch (err) { if (!wire.changed || !left) throw err; }
  }
}

let resume: (() => void) | null = null;
self.onmessage = (e: MessageEvent<WorkerIn | { kind: 'ready' | 'wake' }>) => {
  if ('kind' in e.data) { if (e.data.kind === 'wake') return wakeWire(); const next = resume; resume = null; next?.(); return; }
  load(e.data).catch((err) => post({ kind: 'error', message: String(err?.message ?? err) }));
};
