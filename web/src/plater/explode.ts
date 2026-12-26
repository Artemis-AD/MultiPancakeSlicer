import * as THREE from 'three';
import { unzip, strFromU8 } from 'fflate';
import type { Config } from '../api/types';
import { type NativeObject, type PlateObject } from '../state/store';
import type { PlateJson } from '../api/types';
import { engineSettings, instanceBox, instanceMatrix, setNativePlate } from './geometry';
import { paintJson, type PaintKind } from './paint';

type Json = Record<string, unknown>;
type Rows = number[][];

const pristine = new WeakSet<THREE.BufferGeometry>();
export const markPristine = (g: THREE.BufferGeometry) => { pristine.add(g); return g; };

const fromRows = (r: Rows) => new THREE.Matrix4().set(...(r.flat() as [number, number, number, number, number, number, number, number, number, number, number, number, number, number, number, number]));
function rows(m: THREE.Matrix4): Rows {
  const e = m.elements;
  return [[e[0], e[4], e[8], e[12]], [e[1], e[5], e[9], e[13]], [e[2], e[6], e[10], e[14]], [e[3], e[7], e[11], e[15]]];
}

export async function volumeMesh(blob: Blob): Promise<THREE.BufferGeometry> {
  const zip = await new Promise<Record<string, Uint8Array>>(async (resolve, reject) =>
    unzip(new Uint8Array(await blob.arrayBuffer()), (err, data) => (err ? reject(err) : resolve(data))));
  const model = Object.entries(zip).find(([k]) => /\.model$/i.test(k))?.[1];
  if (!model) throw new Error('No 3D geometry found inside that part.');
  const text = strFromU8(model), pos: number[] = [], idx: number[] = [];
  for (const m of text.matchAll(/<vertex\s+x="([^"]+)"\s+y="([^"]+)"\s+z="([^"]+)"/g)) pos.push(+m[1], +m[2], +m[3]);
  for (const m of text.matchAll(/<triangle\s+v1="(\d+)"\s+v2="(\d+)"\s+v3="(\d+)"/g)) idx.push(+m[1], +m[2], +m[3]);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
  g.setIndex(new THREE.BufferAttribute(new Uint32Array(idx), 1));
  return g;
}

export function rawArrays(position: Float32Array, index: Uint32Array | Uint16Array | null): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(position, 3));
  if (index) g.setIndex(new THREE.BufferAttribute(index, 1));
  g.computeVertexNormals();
  g.computeBoundingBox();
  g.computeBoundingSphere();
  return g;
}

function rawGeometry(mesh: THREE.BufferGeometry, frame: THREE.Matrix4, transform: Rows): THREE.BufferGeometry {
  const g = mesh.clone().applyMatrix4(frame.clone().multiply(fromRows(transform)));
  g.computeVertexNormals();
  g.computeBoundingBox();
  g.computeBoundingSphere();
  return markPristine(g);
}




export async function nativeGeometry(n: NativeObject): Promise<THREE.BufferGeometry> {
  const v = (n.entry.volumes as Json[])[n.main];
  return rawGeometry(await volumeMesh(n.files[String(v.file)]), new THREE.Matrix4().fromArray(n.frame), v.transform as Rows);
}



const KINDS: PaintKind[] = ['support', 'seam', 'fuzzy', 'color'];
function nativePaint(target: { geometry: THREE.BufferGeometry; paint?: PlateObject['paint'] }, original: unknown) {
  const now = paintJson(target) ?? {};
  for (const k of KINDS) if ((original as Json | undefined)?.[k] && !now[k]) now[k] = {};
  return Object.keys(now).length ? now : undefined;
}

const sameFrame = (o: PlateObject, n: NativeObject) => o.rotX === n.base.rotX && o.rotY === n.base.rotY && o.scale.every((v, k) => v === n.base.scale[k]);

function nativeEntry(o: PlateObject, settings: (c: Config) => Record<string, string>, profile: () => number[] | undefined, prefix: string): { entry: PlateJson['objects'][number]; files: { name: string; blob: () => Blob | Promise<Blob> }[] } | null {
  const n = o.native;
  if (!n || !pristine.has(o.geometry)) return null;
  const frame = new THREE.Matrix4().fromArray(n.frame), inverse = frame.clone().invert();
  const original = n.entry.volumes as Json[];
  const files: { name: string; blob: () => Blob | Promise<Blob> }[] = [];
  const volume = (k: number, patch: Json): Json => {
    const v = original[k];
    files.push({ name: String(v.file), blob: () => n.files[String(v.file)] });
    return { ...v, ...patch };
  };
  const out: Json[] = [];
  const web = new Map((o.volumes ?? []).filter((v) => v.native !== undefined && pristine.has(v.geometry)).map((v) => [v.native!, v]));
  original.forEach((v, k) => {
    if (k === n.main) return void out.push(volume(k, { paint: nativePaint(o, v.paint) }));
    const w = web.get(k);
    if (!w) return;
    const moved = !new THREE.Matrix4().fromArray(w.matrix).equals(new THREE.Matrix4());
    out.push(volume(k, {
      name: w.name, type: w.type, ...(w.type === 'seam' ? { seam_mode: w.seamMode ?? 'center' } : {}), settings: settings(w.settings), paint: w.type === 'part' ? nativePaint(w, v.paint) : undefined,
      extruder: w.extruder || undefined,
      ...(moved ? { transform: rows(inverse.clone().multiply(new THREE.Matrix4().fromArray(w.matrix)).multiply(frame).multiply(fromRows(v.transform as Rows))) } : {}),
    }));
  });
  (o.volumes ?? []).filter((v) => !(v.native !== undefined && pristine.has(v.geometry))).forEach((v, k) => {
    const name = `${prefix}.added${k + 1}.stl`;
    files.push({ name, blob: () => rawStl(v.geometry) });
    out.push({ file: name, name: v.name, type: v.type, ...(v.type === 'seam' ? { seam_mode: v.seamMode ?? 'center' } : {}), mesh_space: 'volume', transform: rows(inverse.clone().multiply(new THREE.Matrix4().fromArray(v.matrix))),
      ...(Object.keys(v.settings).length ? { settings: settings(v.settings) } : {}), ...(v.extruder ? { extruder: v.extruder } : {}),
      ...(v.type === 'part' && paintJson(v) ? { paint: paintJson(v) } : {}) });
  });
  const keep = sameFrame(o, n);
  const instances = o.instances.map((i): Json => {
    const nat = i.native;
    if (nat && keep) {
      const { plate: _, ...json } = nat.json;
      if (i.x === nat.x && i.y === nat.y && (i.z ?? 0) === nat.z && i.rotZ === nat.rotZ) return { ...json, printable: i.printable !== false };
      const b = instanceBox(o, i);
      return { ...json, x: (b.min.x + b.max.x) / 2, y: (b.min.y + b.max.y) / 2, z: b.min.z, rot: i.rotZ, printable: i.printable !== false };
    }
    return { transform: rows(instanceMatrix(o, i).multiply(frame)), printable: i.printable !== false, ...(nat ? { identify_id: nat.json.identify_id } : {}) };
  });
  const { volumes: _v, instances: _i, layer_height_profile: lhp, ranges: _r, settings: _s, extruder: _e, name: _n, ...rest } = n.entry;
  const lh = o.layerProfile === n.layerProfile ? lhp : profile();
  return {
    entry: {
      ...rest, name: o.name, extruder: o.extruder, settings: settings(engineSettings(o, inverse)), volumes: out, instances,
      ...(o.ranges?.length ? { ranges: o.ranges.map((r) => ({ z: r.z, layer_height: r.layer_height, settings: settings(r.settings) })) } : {}),
      ...(lh ? { layer_height_profile: lh } : {}),
    } as unknown as PlateJson['objects'][number],
    files,
  };
}

function rawStl(g: THREE.BufferGeometry): Blob {
  const p = g.attributes.position.array as Float32Array, idx = g.index?.array;
  const n = idx ? idx.length / 3 : p.length / 9;
  const buf = new ArrayBuffer(84 + 50 * n), dv = new DataView(buf);
  dv.setUint32(80, n, true);
  for (let t = 0; t < n; t++)
    for (let k = 0; k < 3; k++) {
      const v = idx ? idx[3 * t + k] : 3 * t + k;
      for (let a = 0; a < 3; a++) dv.setFloat32(84 + 50 * t + 12 + 12 * k + 4 * a, p[3 * v + a], true);
    }
  return new Blob([buf]);
}

setNativePlate(nativeEntry, (o) => o.native && pristine.has(o.geometry) ? new THREE.Matrix4().fromArray(o.native.frame).invert() : null);
