import { allocStates, type Header, type LayerRec, type MoveChunk, type States } from './format';

const HISTORY = 1 << 16, MASK = HISTORY - 1, NUM = 160, KEYS = 1 << 16, NONE = -(2 ** 30);
const CURVE = 1, SCALED = 2, REVERSE = 4, CORNER = 8;
const BEAD_CORNER = 0.21460183660255172, FEED_UNIT = 0.01666666753590107;
const MAX_ROWS = 16384;

const word = new Uint32Array(1), real = new Float32Array(word.buffer);
const toFloat = (v: number) => { word[0] = v; return real[0]; };
const toBits = (v: number) => { real[0] = v; return word[0]; };
const round = (v: number) => Math.floor(v + 0.5);
const bitLength = (v: number) => 32 - Math.clz32(v);
const size = (x: number, y: number, z: number) => Math.sqrt(x * x + y * y + z * z);
const cellOf = (a: number, b: number) => (Math.imul(a, 0x9e3779b1) ^ Math.imul(b, 0x85ebca77)) >>> 14;
const extrusion = (v: number) => (Math.abs(v) < 2 ** 29 ? round(v) : 0);
const whole = (v: number, scale: number, unit: number) => {
  const x = Math.floor((v / unit) * scale + 0.5);
  return Math.abs(x) < 2 ** 29 ? x : 0;
};

class Recent {
  v = new Uint32Array(63);
  n = 0;
  at(k: number) {
    return this.front(k, this.v[k]);
  }
  add(v: number) {
    if (this.n < 63) ++this.n;
    return this.front(this.n - 1, v);
  }
  private front(k: number, value: number) {
    const v = this.v;
    for (; k > 0; --k) v[k] = v[k - 1];
    v[0] = value;
    return value;
  }
}

class Pick {
  cost = new Int32Array(9);
  level = 0;
  best(n: number) {
    let b = 0;
    for (let k = 1; k < n; ++k) if (this.cost[k] < this.cost[b]) b = k;
    this.level = Math.min(this.cost[b] >> 7, 15);
    return b;
  }
  learn(k: number, miss: number) {
    this.cost[k] += ((bitLength(miss) << 7) - this.cost[k]) >> 2;
  }
}

interface Row {
  line: number; flags: number; layer: number; state: number;
  feed: number; width: number; height: number; mm3: number;
  x: number; y: number; z: number; de: number; twin: number;
}
const emptyRow = (): Row => ({ line: 0, flags: 0, layer: 0, state: 0, feed: 0, width: 0, height: 0, mm3: 0, x: 0, y: 0, z: 0, de: 0, twin: -1 });

interface Plan {
  speed: number; accel: number; length: number; safe: number; cruise: number; smooth: number;
  x: number; y: number; z: number; e: number; jx: number; jz: number; je: number;
}
const emptyPlan = (): Plan => ({ speed: 0, accel: 0, length: 0, safe: 0, cruise: 0, smooth: 0, x: 0, y: 0, z: 0, e: 0, jx: 0, jz: 0, je: 0 });

export class PackedMoves {
  readonly states: States;
  stateCount = 0;
  private probs: Uint32Array;
  private buf: Uint8Array = new Uint8Array(0);
  private pos = 0;
  private range = new Uint32Array(2);
  private c;
  private mode: number;
  private defs: Uint32Array;
  private defFloats: Float32Array;
  private count = 0;
  private hx = new Int32Array(HISTORY);
  private hy = new Int32Array(HISTORY);
  private hz = new Int32Array(HISTORY);
  private hde = new Int32Array(HISTORY);
  private hflags = new Uint32Array(HISTORY);
  private hvalues = [new Uint32Array(HISTORY), new Uint32Array(HISTORY), new Uint32Array(HISTORY)];
  private hline = new Uint32Array(HISTORY);
  private hmm3 = new Uint32Array(HISTORY);
  private hv = new Uint32Array(HISTORY);
  private sequences = new Int32Array(1 << 18);
  private corners = new Int32Array(1 << 18);
  private match = -1;
  private matched = 0;
  private trail = 0;
  private prev = emptyRow();
  private beforeFlags = 0;
  private d = new Int32Array(12);
  private lastZ = 0;
  private xyPick = Array.from({ length: 16 }, () => new Pick());
  private minorPick = Array.from({ length: 16 }, () => new Pick());
  private zPick = Array.from({ length: 32 }, () => new Pick());
  private twinPick = new Pick();
  private guess = new Int32Array(18);
  private side = new Int32Array(5);
  private lift = new Int32Array(4);
  private recentFlags = new Recent();
  private recentState = new Recent();
  private recentDef = Array.from({ length: 8 }, () => new Recent());
  private recentValue = [new Recent(), new Recent(), new Recent()];
  private recentRetract = new Recent();
  private recentFlow = new Recent();
  private keyed = Array.from({ length: 4 }, () => new Uint32Array(KEYS));
  private cap0 = 0;
  private cap1 = 0;
  private flow = new Float64Array(32);
  private area = 2.405281875;
  private jx = 9;
  private jz = 0;
  private je = 0;
  private zAccel = 1e9;
  private last = emptyPlan();
  private v = 0;
  private clear = NONE;
  private lastClear = 0;
  private rows: Row[] = Array.from({ length: MAX_ROWS }, emptyRow);
  private plans: Plan[] = Array.from({ length: MAX_ROWS }, emptyPlan);
  private limits = new Float64Array(MAX_ROWS);
  private energy = new Float64Array(MAX_ROWS);
  private at0 = 0;
  private at1 = 0;
  private stops = 0;
  private took = 0;

  constructor(h: Header) {
    this.mode = h.mode ?? 0;
    const n = h.stateCount;
    this.defs = new Uint32Array((n + 1) * 8);
    this.defFloats = new Float32Array(this.defs.buffer);
    this.states = allocStates(n);
    let total = 0;
    const at = (length: number) => (total += length) - length;
    this.c = {
      match: at(64), flags: at(256 * 64), tool: at(16), major: at(9 * 16 * NUM), minor: at(5 * 32 * NUM), z: at(64 * NUM),
      layer: at(2 * NUM), line: at(256 * 64 * NUM), stateSame: at(64), stateKey: at(2), stateNew: at(2), stateRecent: at(64),
      defSame: at(8), defRecent: at(8 * 64), defWhole: at(8), defNum: at(8 * NUM),
      valueSame: at(3 * 256), valueRecent: at(3 * 2 * 64), valueWhole: at(3), valueNum: at(3 * NUM),
      capped: at(2), capNum: at(NUM), deMatch: at(17 * NUM), de: at(16 * NUM), wipe: at(2 * NUM),
      retract: at(256 * 64), retractNum: at(16 * NUM), flow: at(3), flowSkew: at(NUM), flowKept: at(16), flowRecent: at(64),
      speed: at(2048 * NUM), idle: at(16 * NUM), kind: at(16), cruise: at(NUM), placed: at(1), inner: at(NUM), place: at(NUM),
      time: at(16 * NUM), clearSame: at(64), clearNone: at(1), clearNum: at(2 * NUM),
      layerID: at(NUM), layerFirst: at(NUM), layerWhole: at(1), layerZ: at(NUM), meta: at(256),
    };
    this.probs = new Uint32Array(total).fill(32768 << 4);
  }

  private open(body: Uint8Array) {
    this.buf = body;
    this.range[0] = 0xffffffff;
    this.range[1] = (body[0] << 24) | (body[1] << 16) | (body[2] << 8) | body[3];
    this.pos = 4;
  }

  private close() {
    if (this.pos > this.buf.length) throw new Error('invalid packed moves (length)');
  }

  private bit(at: number): number {
    const probs = this.probs, range = this.range, s = probs[at], code = range[1];
    let p = s >>> 4, n = s & 15, width = range[0], b = 0;
    const bound = Math.imul(width >>> 12, p >>> 4 || 1) >>> 0;
    if (n < 4) ++n;
    if (code < bound) {
      width = bound;
      p += (65535 - p) >> n;
    } else {
      range[1] = code - bound;
      width = (width - bound) >>> 0;
      p -= p >> n;
      b = 1;
    }
    probs[at] = (p << 4) | n;
    range[0] = width;
    if (width < 0x1000000) this.refill();
    return b;
  }

  private refill() {
    const { range, buf } = this;
    do {
      range[0] <<= 8;
      range[1] = (range[1] << 8) | buf[this.pos++];
    } while (range[0] < 0x1000000);
  }

  private raw(n: number): number {
    let high = 0;
    if (n > 12) {
      high = this.raw(n - 12) * 4096;
      n = 12;
    }
    if (!n) return 0;
    const { range } = this, width = range[0] >>> n;
    const v = Math.min((range[1] / width) >>> 0, (1 << n) - 1);
    range[1] -= v * width;
    range[0] = width;
    if (width < 0x1000000) this.refill();
    return high + v;
  }

  private tree(at: number, n: number): number {
    let node = 1;
    for (let i = 0; i < n; ++i) node = (node << 1) | this.bit(at + node);
    return node - (1 << n);
  }

  private num(at: number): number {
    if (!this.bit(at)) return 0;
    const l = this.tree(at, 5), k = l < 2 ? l : 2;
    const top = (1 << k) | this.tree(at + 32 + l * 4, k);
    const v = l > k ? top * 2 ** (l - k) + this.raw(l - k) : top;
    return v & 1 ? -(v + 1) / 2 : v / 2;
  }

  private held(i: number) {
    return i > 0 && i < this.count && i > this.count - HISTORY + 2 ? i : 0;
  }

  private geometry(r: Row) {
    const { c, prev: pr, d } = this;
    const pt = pr.flags & 15, bt = this.beforeFlags & 15;
    let same = 0, q = 0, o = 0, dx = 0, dy = 0, dz = 0;
    if (this.match >= 0) {
      q = this.match & MASK;
      o = (this.match - 1) & MASK;
      dx = this.hx[q] - this.hx[o];
      dy = this.hy[q] - this.hy[o];
      dz = this.hz[q] - this.hz[o];
      same = this.bit(c.match + this.trail * 8 + Math.min(bitLength(this.matched), 7));
      this.trail = ((this.trail << 1) | same) & 7;
      if (same) ++this.matched;
      else {
        this.matched = 0;
        if (!this.trail) this.match = -1;
      }
    }
    let kind = this.hflags[q] & 0xffff;
    if (!same) {
      const k = this.tree(c.flags + (pt * 16 + bt) * 64, 6);
      kind = k < 63 ? this.recentFlags.at(k) : this.recentFlags.add(this.raw(16));
    }
    const t = kind & 15;
    r.flags = ((this.bit(c.tool + t) ? this.raw(16) << 16 : pr.flags & 0xffff0000) | kind) >>> 0;
    r.twin = same ? q : -1;
    if (!same) {
      const cell = cellOf(pr.x >> 8, pr.y >> 8);
      const g = this.guess;
      g[8] = g[9] = g[10] = g[11] = 0;
      let nx = 0, ny = 0;
      g[2] = d[0]; g[3] = d[1];
      g[4] = -d[3]; g[5] = -d[4];
      g[6] = d[3]; g[7] = d[4];
      const ax = d[0], ay = d[1], bx = d[3], by = d[4];
      const la = size(ax, ay, 0), lb = size(bx, by, 0);
      if (la > 0 && lb > 0) {
        const rx = (ax * bx + ay * by) / (la * lb), ry = (ay * bx - ax * by) / (la * lb);
        g[8] = round(ax * rx - ay * ry);
        g[9] = round(ax * ry + ay * rx);
      }
      const near = this.held(this.corners[cell]);
      if (near > 0) {
        const j = near & MASK, i = (near - 1) & MASK;
        g[10] = this.hx[j] - pr.x;
        g[11] = this.hy[j] - pr.y;
        nx = this.hx[j] - this.hx[i];
        ny = this.hy[j] - this.hy[i];
      }
      g[12] = -d[9]; g[13] = -d[10];
      g[14] = d[9]; g[15] = d[10];
      g[16] = dx; g[17] = dy;
      const pick = this.xyPick[t], sel = pick.best(9);
      const a = Math.abs(d[4]) > Math.abs(d[3]) ? 1 : 0, b = 1 - a;
      const miss = this.num(c.major + (sel * 16 + pick.level) * NUM);
      const da = g[sel * 2 + a] + miss;
      const side = this.side.fill(0);
      side[0] = g[sel * 2 + b];
      for (let k = 1; k < 5; ++k) {
        const wa = k < 4 ? d[(k === 3 ? 3 : k - 1) * 3 + a] : a ? ny : nx;
        const wb = k < 4 ? d[(k === 3 ? 3 : k - 1) * 3 + b] : b ? ny : nx;
        if (!wa) continue;
        const v = round((da * wb) / wa);
        if (Math.abs(v) < 1 << 21) side[k] = v;
      }
      const minor = this.minorPick[t], s = minor.best(5);
      const db = side[s] + this.num(c.minor + ((s * 16 + minor.level) * 2 + (miss ? 0 : 1)) * NUM);
      for (let k = 0; k < 5; ++k) minor.learn(k, Math.abs(db - side[k]));
      dx = a ? db : da;
      dy = a ? da : db;
      for (let k = 0; k < 9; ++k) pick.learn(k, Math.abs(dx - g[k * 2]) + Math.abs(dy - g[k * 2 + 1]));
      const still = !dx && !dy ? 1 : 0, lift = this.lift;
      lift[1] = -this.lastZ;
      lift[2] = this.lastZ;
      lift[3] = 0;
      if (la > 0) {
        const v = round((d[2] * size(dx, dy, 0)) / la);
        if (Math.abs(v) < 1 << 21) lift[3] = v;
      }
      const zs = this.zPick[t * 2 + still], u = zs.best(4);
      dz = lift[u] + this.num(c.z + (zs.level * 4 + still * 2 + (d[2] ? 1 : 0)) * NUM);
      for (let k = 0; k < 4; ++k) zs.learn(k, Math.abs(dz - lift[k]));
      this.corners[cell] = this.count;
    }
    r.x = pr.x + dx;
    r.y = pr.y + dy;
    r.z = pr.z + dz;
    if (dz) this.lastZ = dz;
    const changed = r.flags !== pr.flags ? 1 : 0;
    r.layer = pr.layer + this.num(c.layer + changed * NUM);
    const key = (r.flags & 15) | (((r.flags >>> 8) & 31) << 4) | (((r.flags >>> 16) & 7) << 9);
    this.state(r, key, t, changed, same);
    const at = (t * 2 + changed) * 8, hv = this.hvalues;
    r.width = this.value(0, pr.width, same ? hv[0][q] : 0, same ? hv[0][o] : 0, key, at, changed, same, 0);
    r.height = this.value(1, pr.height, same ? hv[1][q] : 0, same ? hv[1][o] : 0, key, at, changed, same, 0);
    const high = toFloat(r.height);
    let bead = high * (toFloat(r.width) - high * BEAD_CORNER);
    r.feed = this.value(2, pr.feed, same ? hv[2][q] : 0, same ? hv[2][o] : 0, key, at, changed, same, t === 10 && bead > 0 ? bead : 0);
    const diff = (r.width !== pr.width ? 1 : 0) | (r.height !== pr.height ? 2 : 0) | (r.feed !== pr.feed ? 4 : 0) | (r.state !== pr.state ? 8 : 0);
    r.line = pr.line + (same ? this.hline[q] - this.hline[o] : 1) + this.num(c.line + ((t * 16 + pt) * 64 + diff * 4 + changed * 2 + same) * NUM);
    const l = size(dx, dy, dz) / 1000, role = (r.flags >>> 8) & 31;
    if (t === 10 && l > 0) {
      if (bead <= 0) bead = 1;
      r.de = same
        ? this.hde[q] + this.num(c.deMatch + 16 * NUM)
        : extrusion(((this.flow[role] * bead * l) / this.area) * 1e5) + this.num(c.de + (changed * 8 + Math.min(bitLength(round(l * 1000)) >> 1, 7)) * NUM);
      const by = Math.fround((this.area * r.de) / 1e5 / l);
      let mm3 = by;
      r.mm3 = 0;
      if (this.bit(c.flow)) {
        mm3 = toFloat(same ? this.hmm3[q] : pr.mm3);
        if (this.bit(c.flow + 1)) {
          mm3 = this.bit(c.flow + 2) ? Math.fround(by * (1 + this.num(c.flowSkew) / 1000)) : toFloat(this.raw(32));
          if (r.de > 100000 || (r.de > 2000 && Math.abs(by - mm3) > 0.1 * mm3)) this.area = (mm3 * l) / (r.de / 1e5);
        }
      }
      r.mm3 = toBits(mm3);
      this.flow[role] = mm3 / bead;
    } else {
      if (same) r.de = this.hde[q] + this.num(c.deMatch + t * NUM);
      else if (t === 9 && l > 0) {
        let guess = 0;
        const p = size(d[0], d[1], 0);
        if (p > 0 && pt === 9) guess = extrusion((pr.de * l * 1000) / p);
        r.de = guess + this.num(c.wipe + (pt === 9 ? NUM : 0));
      } else {
        const k = this.tree(c.retract + (t * 16 + pt) * 64, 6);
        r.de = k < 63 ? this.recentRetract.at(k) | 0 : this.recentRetract.add(this.num(c.retractNum + t * NUM)) | 0;
      }
      r.mm3 = pr.mm3;
      if (this.bit(c.flowKept + t)) {
        const k = this.tree(c.flowRecent, 6);
        r.mm3 = k < 63 ? this.recentFlow.at(k) : this.recentFlow.add(this.raw(32));
      }
    }
    this.remember(r, dx, dy, dz);
    this.beforeFlags = pr.flags;
    this.prev = r;
  }

  private state(r: Row, key: number, t: number, changed: number, same: number) {
    const { c } = this, was = this.prev.state;
    key = cellOf(was, key) >>> 2;
    r.state = was;
    const keyed = this.keyed[3];
    if (this.bit(c.stateSame + (changed * 2 + same) * 16 + t)) {
      const k = keyed[key];
      if (k > 0 && k - 1 !== was && !this.bit(c.stateKey + changed)) r.state = k - 1;
      else if (this.bit(c.stateNew + changed)) {
        const i = this.tree(c.stateRecent, 6);
        r.state = i < 63 ? this.recentState.at(i) : this.recentState.add(this.raw(32));
        if (r.state >= this.stateCount) throw new Error('invalid packed moves (state)');
      } else {
        const id = this.stateCount++;
        if (id >= this.states.fan.length) throw new Error('invalid packed moves (states)');
        this.recentState.add(id);
        r.state = id;
        this.define(id, was);
      }
    }
    keyed[key] = r.state + 1;
  }

  private define(id: number, was: number) {
    const { c, defs, defFloats: f, states: s } = this, at = id * 8, from = was * 8;
    for (let k = 0; k < 8; ++k) {
      let v = id ? defs[from + k] : 0;
      if (this.bit(c.defSame + k)) {
        const i = this.tree(c.defRecent + k * 64, 6);
        if (i < 63) v = this.recentDef[k].at(i);
        else {
          v = this.bit(c.defWhole + k) ? toBits((whole(toFloat(v), 1000, 1) + this.num(c.defNum + k * NUM)) / 1000) : this.raw(32);
          this.recentDef[k].add(v);
        }
      }
      defs[at + k] = v;
    }
    s.fan[id] = f[at]; s.temp[id] = f[at + 1]; s.pa[id] = f[at + 2]; s.accel[id] = f[at + 3]; s.jerk[id] = f[at + 4]; s.printZ[id] = f[at + 5];
    s.label[id] = defs[at + 6];
    s.shell[id] = defs[at + 7];
    s.band[id] = defs[at + 7] >>> 8;
    s.patch[id] = defs[at + 7] >>> 16;
  }

  private value(k: number, was: number, qv: number, ov: number, key: number, at: number, changed: number, same: number, bead: number): number {
    const { c } = this, keyed = this.keyed[k], g = keyed[key];
    let v = was, how = 0;
    if (same && qv !== ov) {
      v = qv;
      how = 1;
    } else if (changed && g) {
      v = g;
      how = 2;
    }
    if (this.bit(c.valueSame + k * 256 + at + how * 2 + same)) {
      const i = this.tree(c.valueRecent + (k * 2 + changed) * 64, 6);
      if (i < 63) v = this.recentValue[k].at(i);
      else {
        v = this.fresh(k, was, bead);
        this.recentValue[k].add(v);
      }
    }
    keyed[key] = v;
    return v;
  }

  private fresh(k: number, was: number, bead: number): number {
    const { c } = this;
    if (!this.bit(c.valueWhole + k)) return this.raw(32);
    if (k < 2) return toBits((whole(toFloat(was), 1e5, 1) + this.num(c.valueNum + k * NUM)) / 1e5);
    let n: number;
    if (bead && !this.bit(c.capped)) n = round(this.cap0 / bead) + this.num(c.capNum);
    else if (bead && !this.bit(c.capped + 1)) {
      const cap = this.cap1;
      n = round(cap / bead) + this.num(c.capNum);
      this.cap1 = this.cap0;
      this.cap0 = cap;
    } else {
      n = whole(toFloat(was), 1000, FEED_UNIT) + this.num(c.valueNum + k * NUM);
      if (bead) this.cap1 = n * bead;
    }
    return toBits((n / 1000) * FEED_UNIT);
  }

  private remember(r: Row, dx: number, dy: number, dz: number) {
    const i = this.count & MASK, { d, hvalues } = this;
    this.hx[i] = r.x; this.hy[i] = r.y; this.hz[i] = r.z; this.hde[i] = r.de;
    this.hflags[i] = r.flags; this.hline[i] = r.line; this.hmm3[i] = r.mm3;
    hvalues[0][i] = r.width; hvalues[1][i] = r.height; hvalues[2][i] = r.feed;
    for (let k = 11; k > 2; --k) d[k] = d[k - 3];
    d[0] = dx; d[1] = dy; d[2] = dz;
    ++this.count;
    if (this.match >= 0) ++this.match;
    if (this.count < 4) return;
    let h = 0;
    for (let k = 6; k >= 0; k -= 3) {
      h = Math.imul(h ^ d[k], 0x9e3779b1);
      h = Math.imul((h >>> 15) ^ h ^ d[k + 1], 0x85ebca77);
    }
    h >>>= 14;
    if (this.match < 0 || !this.matched) {
      const j = this.held(this.sequences[h]);
      if (j > 0 && j !== this.match) {
        this.match = j;
        this.matched = 0;
        this.trail = 7;
      }
    }
    this.sequences[h] = this.count;
  }

  private plan(n: number, from: Row) {
    const { rows, plans, limits, mode, defFloats } = this;
    for (let i = 0; i < n; ++i) {
      const r = rows[i], p = plans[i], last = this.last;
      const dx = r.x - from.x, dy = r.y - from.y, dz = r.z - from.z;
      from = r;
      const accel = defFloats[r.state * 8 + 3], jerk = defFloats[r.state * 8 + 4];
      p.speed = toFloat(r.feed);
      p.accel = accel;
      p.length = p.safe = p.cruise = p.smooth = p.x = p.y = p.z = p.e = p.jx = p.jz = p.je = 0;
      const l = size(dx, dy, dz) / 1000;
      if (l > 0) {
        p.length = l;
        p.x = dx / 1000 / l;
        p.y = dy / 1000 / l;
        p.z = dz / 1000 / l;
        p.e = r.de / 1e5 / l;
      } else if (r.de && (r.flags & 127) !== 3) {
        p.length = Math.abs(r.de) / 1e5;
        p.e = r.de < 0 ? -1 : 1;
      }
      if (!(p.speed > 0 && accel > 0 && jerk >= 0)) p.length = 0;
      if (!p.length) continue;
      const flat = size(p.x, p.y, 0), was = size(last.x, last.y, 0);
      if (mode & CURVE && flat > 0 && was > 0) {
        const turn = size(p.x / flat - last.x / was, p.y / flat - last.y / was, 0);
        if (turn < 0.5 && turn > 1e-5) p.speed = Math.min(p.speed, Math.sqrt((accel * l * flat) / turn));
      }
      if (!l) this.je = jerk;
      else if (dx || dy) this.jx = jerk;
      else this.jz = jerk;
      if (dz) p.accel = Math.min(accel, this.zAccel / Math.abs(p.z));
      p.jx = this.jx;
      p.jz = this.jz;
      p.je = this.je;
      p.speed = Math.max(round(p.speed * 100), 1) / 100;
      if (!(mode & CORNER)) {
        p.safe = p.speed;
        for (let k = 0; k < 4; ++k) {
          const u = Math.abs(k === 0 ? p.x : k === 1 ? p.y : k === 2 ? p.z : p.e);
          let limit = k < 2 ? p.jx : k === 2 ? p.jz : p.je;
          if (u * p.speed > limit) {
            if (mode & SCALED) limit /= u;
            p.safe = Math.min(p.safe, limit);
          }
        }
      }
      p.cruise = p.speed;
      p.smooth = Math.min(p.accel, accel / 2);
      this.last = p;
    }
    this.last = { ...this.last };
    let next = -1;
    for (let i = n - 1; i >= 0; --i) {
      if (!plans[i].length) continue;
      limits[i] = next < 0 ? plans[i].safe : this.junction(plans[i], plans[next]);
      next = i;
    }
    if (mode & CORNER) this.smoothCruise(n);
    next = -1;
    for (let i = n - 1; i >= 0; --i) {
      if (!plans[i].length) continue;
      if (next >= 0) {
        const q = plans[next];
        limits[i] = Math.min(limits[i], Math.sqrt(limits[next] * limits[next] + 2 * q.accel * q.length));
      }
      next = i;
    }
  }

  private smoothCruise(n: number) {
    const { plans, limits, energy: at } = this;
    let from = ((this.v / 100) * this.v) / 100, was = from;
    for (let i = 0; i < n; ++i) {
      const p = plans[i];
      if (p.length) at[i] = was = Math.min(limits[i] * limits[i], was + 2 * p.length * p.smooth);
    }
    let last = 0;
    for (let i = n - 1; i >= 0; --i) {
      const p = plans[i];
      if (!p.length) continue;
      at[i] = Math.min(at[i], last);
      last = at[i] + 2 * p.length * p.smooth;
    }
    for (let i = 0; i < n; ++i) {
      const p = plans[i];
      if (!p.length) continue;
      p.cruise = Math.min(p.cruise, Math.sqrt(0.5 * (from + at[i]) + p.length * p.smooth));
      from = at[i];
    }
  }

  private junction(p: Plan, q: Plan): number {
    if (this.mode & CORNER) return corner(p, q);
    let v = Math.min(p.speed, q.speed), keep = 1;
    for (let k = 0; k < 4; ++k) {
      const a = v * (k === 0 ? p.x : k === 1 ? p.y : k === 2 ? p.z : p.e);
      const b = q.speed * (k === 0 ? q.x : k === 1 ? q.y : k === 2 ? q.z : q.e);
      let jump = Math.abs(b - a);
      if (this.mode & REVERSE && a * b < 0) jump = Math.max(Math.abs(a), Math.abs(b));
      const limit = k < 2 ? q.jx : k === 2 ? q.jz : q.je;
      if (jump * keep > limit) keep *= limit / (jump * keep);
    }
    v *= keep;
    return p.safe > v * 0.99 && q.safe > v * 0.99 ? q.safe : v;
  }

  private motion(p: Plan, v0: number, v1: number, top: number, moving: boolean) {
    const up = (top * top - v0 * v0) / (2 * p.accel), down = (top * top - v1 * v1) / (2 * p.accel);
    this.took = (top - v0) / p.accel + (top - v1) / p.accel + Math.max(0, p.length - up - down) / top;
    this.stops = 0;
    if (!moving) return;
    if (up > 1e-4 && up < p.length - 1e-4) {
      this.at0 = up;
      this.stops = 1;
    }
    if (down > 1e-4 && p.length - down > Math.min(up, p.length) + 1e-4) {
      if (this.stops) this.at1 = p.length - down;
      else this.at0 = p.length - down;
      ++this.stops;
    }
  }

  private emit(out: MoveChunk, n: number, count: number, from: Row, extended: boolean) {
    const { c, rows, plans, limits, hv, twinPick } = this, base = this.count - n;
    let missed = 0, o = 0;
    for (let i = 0; i < n; ++i) {
      const r = rows[i], p = plans[i], t = r.flags & 15;
      let top = 0, dt = 0;
      this.stops = 0;
      if (p.length > 0) {
        const v0 = this.v / 100, reach = 2 * p.accel * p.length;
        const low = Math.sqrt(Math.max(0, v0 * v0 - reach)), high = Math.sqrt(v0 * v0 + reach);
        const nt = i + 1 < n ? rows[i + 1].flags & 15 : 0;
        const plan = round(Math.max(low, Math.min(high, limits[i], p.speed)) * 100);
        const told = r.twin < 0 ? 0 : hv[r.twin], apart = r.twin >= 0 && Math.abs(told - plan) > 1 + Math.floor(plan / 2000);
        const how = r.twin < 0 ? 0 : !apart ? 1 : twinPick.cost[1] < twinPick.cost[0] ? 3 : 2;
        const off = this.num(c.speed + (((t * 16 + nt) * 2 + missed) * 4 + how) * NUM);
        missed = off ? 1 : 0;
        this.v = (how === 3 ? told : plan) + off;
        if (apart) {
          twinPick.learn(0, Math.abs(this.v - plan));
          twinPick.learn(1, Math.abs(this.v - told));
        }
        const v1 = this.v / 100;
        top = Math.max(v0, v1, Math.min(p.cruise, Math.sqrt(p.accel * p.length + (v0 * v0 + v1 * v1) / 2)));
        if (top <= 0) top = 0.01;
        this.motion(p, v0, v1, top, t >= 8);
        if (this.bit(c.kind + t)) {
          top = (round(top * 100) + this.num(c.cruise)) / 100;
          this.motion(p, v0, v1, top, t >= 8);
          const inner = this.stops;
          dt = this.took;
          const placed = this.bit(c.placed);
          if (placed) {
            this.stops = this.num(c.inner);
            if (this.stops < 0 || this.stops > 2) throw new Error('invalid packed moves (points)');
            for (let j = 0; j < this.stops; ++j) {
              const at = this.num(c.place) / 250;
              if (j) this.at1 = at;
              else this.at0 = at;
            }
          } else this.stops = inner;
          if (!p.x && !p.y && p.z && this.stops > 0 && top > v0 + 1 && top > v1 + 1 && top < p.speed - 1) {
            const a = round((top * top - (v0 * v0 + v1 * v1) / 2) / p.length / 10) * 10;
            if (a > 0) this.zAccel = a;
          }
        } else dt = this.took;
      } else this.v += this.num(c.idle + t * NUM);
      dt += this.num(c.time + t * NUM) / 1e4;
      hv[(base + i) & MASK] = Math.max(this.v, 0);
      if (o + this.stops >= count) throw new Error('invalid packed moves (count)');
      const feed = toFloat(r.feed), width = toFloat(r.width), height = toFloat(r.height), mm3 = toFloat(r.mm3);
      const lerp = (from.flags & 127) === (r.flags & 127);
      for (let j = 0; j <= this.stops; ++j, ++o) {
        const end = j === this.stops;
        const s = end ? 1 : (j ? this.at1 : this.at0) / p.length;
        const w = end || !lerp ? 1 : s;
        out.pos[o * 4] = end ? r.x / 1000 : (from.x + s * (r.x - from.x)) / 1000;
        out.pos[o * 4 + 1] = end ? r.y / 1000 : (from.y + s * (r.y - from.y)) / 1000;
        out.pos[o * 4 + 2] = end ? r.z / 1000 : (from.z + s * (r.z - from.z)) / 1000;
        out.type[o] = end ? r.flags : r.flags | 0x80;
        out.role[o] = r.flags >>> 8;
        out.extruder[o] = r.flags >>> 16;
        out.cp[o] = r.flags >>> 24;
        out.de[o] = w === 1 ? r.de / 1e5 : (from.de + w * (r.de - from.de)) / 1e5;
        out.feed[o] = feed;
        out.width[o] = w === 1 ? width : toFloat(from.width) * (1 - w) + width * w;
        out.height[o] = w === 1 ? height : toFloat(from.height) * (1 - w) + height * w;
        out.mm3[o] = mm3;
        out.time[o] = end ? dt : 0;
        out.state[o] = r.state;
        out.gcode[o] = r.line;
        out.layer[o] = r.layer;
        if (this.bit(c.clearSame + ((this.clear === NONE ? 2 : 0) + (end ? 0 : 1)) * 16 + t)) {
          const none = this.clear === NONE;
          if (!none && this.bit(c.clearNone)) this.clear = NONE;
          else this.lastClear = this.clear = this.lastClear + this.num(c.clearNum + (none ? NUM : 0));
        }
        if (extended) {
          out.actual[o] = end ? this.v / 100 : top;
          out.clearance[o] = this.clear === NONE ? NaN : this.clear / 500;
        }
      }
      from = r;
    }
    if (o !== count) throw new Error('invalid packed moves (moves)');
  }

  block(body: Uint8Array, rows: number, out: MoveChunk, extended: boolean) {
    if (rows > MAX_ROWS || rows > out.count) throw new Error('invalid packed moves (rows)');
    this.open(body);
    const from = { ...this.prev };
    for (let i = 0; i < rows; ++i) this.geometry(this.rows[i]);
    this.prev = { ...this.prev };
    this.plan(rows, from);
    this.emit(out, rows, out.count, from, extended);
    this.close();
  }

  tail(body: Uint8Array, layers: number, meta: number): { layers: LayerRec[]; meta: Uint8Array } {
    const { c } = this, list: LayerRec[] = [], bytes = new Uint8Array(meta);
    this.open(body);
    let id = 0, first = 0, n = 0;
    for (let i = 0; i < layers; ++i) {
      id += this.num(c.layerID);
      first += this.num(c.layerFirst);
      const z = this.bit(c.layerWhole) ? Math.fround((n += this.num(c.layerZ)) / 1e6) : toFloat(this.raw(32));
      list.push({ id, first, z });
    }
    for (let i = 0; i < meta; ++i) bytes[i] = this.tree(c.meta, 8);
    this.close();
    return { layers: list, meta: bytes };
  }
}

function corner(p: Plan, q: Plan): number {
  const np = p.x || p.y || p.z ? Math.sqrt(1 + p.e * p.e) : 1, nq = q.x || q.y || q.z ? Math.sqrt(1 + q.e * q.e) : 1;
  let turn = -(p.x * q.x + p.y * q.y + p.z * q.z + p.e * q.e) / (np * nq);
  if (turn > 0.999999) return 0;
  turn = Math.max(turn, -0.999999);
  const s = Math.sqrt(0.5 * (1 - turn)), c = Math.sqrt(0.5 * (1 + turn)), quarter = (0.25 * s) / c;
  let v = (((q.jx * q.jx * 0.41421356237309515) / q.accel) * Math.min(p.accel, q.accel) * s) / (1 - s);
  v = Math.min(v, 2 * q.length * q.accel * quarter, 2 * p.length * p.accel * quarter, q.speed * q.speed, p.speed * p.speed);
  const e = Math.abs(q.e - p.e);
  if (e > 0) v = Math.min(v, 1 / (e * e));
  return Math.sqrt(v);
}
