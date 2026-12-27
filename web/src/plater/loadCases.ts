import * as THREE from 'three';
import type { Instance, PlateObject } from '../state/store';
import { instanceMatrix } from './geometry';
import { triangleCount } from './paint';
import { faceAt, markFace, stressParts, type StressFace, type StressPart } from './stressRegions';
import type { LoadCase, P3, StressLoads } from './stressLoads';

type V = THREE.Vector3;
interface Side { part: StressPart; face: StressFace; tri: number; centre: V; normal: V; flat: boolean; area: number }

const MOST_SIDES = 160, MOST_FEET = 6, HULL_GAP = 0.4;

function sidesOf(o: PlateObject, world: THREE.Matrix4): Side[] {
  const out: Side[] = [], a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  for (const part of stressParts(o)) {
    const g = part.geometry, at = world.clone().multiply(part.matrix), index = g.index, p = g.attributes.position;
    if (!index) continue;
    const order = Array.from({ length: triangleCount(g) }, (_, t) => {
      a.fromBufferAttribute(p, index.getX(3 * t)); b.fromBufferAttribute(p, index.getX(3 * t + 1)); c.fromBufferAttribute(p, index.getX(3 * t + 2));
      return [t, b.sub(a).cross(c.sub(a)).lengthSq()];
    }).sort((x, y) => y[1] - x[1]);
    const seen = new Set<StressFace>(), done = new Set<number>();
    for (const [tri] of order) {
      if (seen.size >= MOST_SIDES) break;
      if (done.has(tri)) continue;
      const face = faceAt(g, tri);
      if (!face || seen.has(face)) continue;
      seen.add(face);
      face.tris.forEach((t) => done.add(t));
      const spread = face.normal.length();
      out.push({ part, face, tri, centre: face.centre.clone().applyMatrix4(at), normal: face.normal.clone().transformDirection(at), flat: spread > 0.98, area: face.area * at.getMaxScaleOnAxis() ** 2 });
    }
  }
  return out;
}

function cornersOf(o: PlateObject, world: THREE.Matrix4): V[] {
  return stressParts(o).flatMap(({ geometry, matrix }) => {
    const p = geometry.attributes.position, at = world.clone().multiply(matrix), step = Math.max(1, Math.floor(p.count / 20000));
    return Array.from({ length: Math.ceil(p.count / step) }, (_, i) => new THREE.Vector3().fromBufferAttribute(p, i * step).applyMatrix4(at));
  });
}

function longWay({ part, face }: Side, normal: V, world: THREE.Matrix4): V {
  const at = world.clone().multiply(part.matrix), p = face.drawn.attributes.position, points = Array.from({ length: p.count }, (_, i) => new THREE.Vector3().fromBufferAttribute(p, i).applyMatrix4(at));
  const u = Math.abs(normal.z) < 0.9 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(0, 1, 0);
  u.addScaledVector(normal, -u.dot(normal)).normalize();
  const v = normal.clone().cross(u);
  const flat = points.map((q) => [q.dot(u), q.dot(v)]), mean = [0, 1].map((k) => flat.reduce((sum, q) => sum + q[k], 0) / flat.length);
  const [uu, uv, vv] = flat.reduce((sum, [x, y]) => [sum[0] + (x - mean[0]) ** 2, sum[1] + (x - mean[0]) * (y - mean[1]), sum[2] + (y - mean[1]) ** 2], [0, 0, 0]);
  const angle = Math.hypot(uu - vv, 2 * uv) > 0.1 * (uu + vv) ? 0.5 * Math.atan2(2 * uv, uu - vv) : 0;
  const way = u.clone().multiplyScalar(Math.cos(angle)).addScaledVector(v, Math.sin(angle));
  return way.z > 0.1 ? way.negate() : way;
}

export function loadCase(o: PlateObject, inst: Instance, kind: LoadCase, newtons: number): StressLoads | null {
  const world = instanceMatrix(o, inst), sides = sidesOf(o, world), corners = cornersOf(o, world);
  if (!sides.length || !corners.length) return null;
  const mark = (side: Side, force?: V) => {
    const back = force?.clone().transformDirection(world.clone().invert()).multiplyScalar(newtons);
    return markFace(o, side.part, side.tri, back && back.toArray().map((x) => +x.toFixed(3)) as P3);
  };
  const best = (from: Side[], score: (s: Side) => number) => from.reduce<Side | undefined>((top, s) => (score(s) > 0 && (!top || score(s) > score(top)) ? s : top), undefined);
  const depthBehind = (s: Side) => { const at = s.centre.dot(s.normal); let far = 0; for (const q of corners) { const d = at - q.dot(s.normal); if (d < -HULL_GAP) return 0; far = Math.max(far, d); } return far; };
  if (kind === 'cantilever') {
    const held = best(sides.filter((s) => s.flat), (s) => s.area * depthBehind(s) ** 2);
    if (!held) return null;
    const depth = depthBehind(held), reach = (s: Side) => (held.centre.dot(held.normal) - s.centre.dot(held.normal)) / depth;
    const pushed = best(sides.filter((s) => s !== held && reach(s) > 0.7), (s) => s.area * reach(s) ** 2) ?? best(sides.filter((s) => s !== held), reach);
    const anchor = mark(held), load = pushed && mark(pushed, longWay(held, held.normal, world));
    return anchor && load ? { anchors: [anchor], loads: [load], preset: kind } : null;
  }
  const low = Math.min(...corners.map((q) => q.z)), high = Math.max(...corners.map((q) => q.z)), size = high - low;
  const feet = sides.filter((s) => s.flat && s.normal.z < -0.98 && s.centre.z < low + HULL_GAP).sort((x, y) => y.area - x.area).slice(0, MOST_FEET);
  if (!feet.length) feet.push(...[best(sides, (s) => high + 1 - s.centre.z)].filter((s) => !!s));
  const top = best(sides.filter((s) => s.flat && s.normal.z > 0.9 && !feet.includes(s)), (s) => s.area * Math.max(0.01, (s.centre.z - low) / size) ** 4) ?? best(sides.filter((s) => !feet.includes(s)), (s) => s.centre.z - low + 1e-3);
  const anchors = feet.map((s) => mark(s)).filter((r) => !!r), load = top && mark(top, new THREE.Vector3(0, 0, -1));
  return anchors.length && load ? { anchors, loads: [load], preset: kind } : null;
}
