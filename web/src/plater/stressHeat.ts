import * as THREE from 'three';
import type { PlateObject } from '../state/store';
import { engineFrame, partBox } from './geometry';

export interface HeatLevels { cell: number; min: [number, number, number]; size: [number, number, number]; level: Uint8Array }
export interface Heat { levels: THREE.Data3DTexture; frame: THREE.Matrix4; materials: Map<string, THREE.MeshStandardMaterial> }

const RED = [0.13572138, 4.6153926, -42.66032258, 132.13108234, -152.94239396, 59.28637943];
const GREEN = [0.09140261, 2.19418839, 4.84296658, -14.18503333, 4.27729857, 2.82956604];
const BLUE = [0.1066733, 12.64194608, -60.58204836, 110.36276771, -89.90310912, 27.34824973];
export function heatColour(t: number): [number, number, number] {
  const x = 0.1 + 0.85 * Math.min(1, Math.max(0, t));
  return [RED, GREEN, BLUE].map((k) => Math.round(255 * Math.min(1, Math.max(0, k.reduceRight((sum, c) => sum * x + c, 0))))) as [number, number, number];
}
export const heatScale = `linear-gradient(to right, ${Array.from({ length: 13 }, (_, i) => `rgb(${heatColour(i / 12).join(' ')})`).join(', ')})`;

let ramp: THREE.DataTexture | null = null;
function rampTexture(): THREE.DataTexture {
  if (ramp) return ramp;
  ramp = new THREE.DataTexture(new Uint8Array(Array.from({ length: 128 }, (_, i) => [...heatColour(i / 127), 255]).flat()), 128, 1);
  ramp.colorSpace = THREE.SRGBColorSpace;
  ramp.minFilter = ramp.magFilter = THREE.LinearFilter;
  ramp.needsUpdate = true;
  return ramp;
}

function grown({ level, size: [nx, ny, nz] }: HeatLevels): Uint8Array<ArrayBuffer> {
  let from = Uint8Array.from(level);
  for (let pass = 0; pass < 2; pass++) {
    const to = Uint8Array.from(from);
    for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
      const i = x + nx * (y + ny * z);
      if (from[i]) continue;
      let sum = 0, count = 0;
      const add = (inside: boolean, k: number) => { if (inside && from[k]) { sum += from[k]; count++; } };
      add(x > 0, i - 1); add(x + 1 < nx, i + 1); add(y > 0, i - nx); add(y + 1 < ny, i + nx); add(z > 0, i - nx * ny); add(z + 1 < nz, i + nx * ny);
      if (count) to[i] = Math.round(sum / count);
    }
    from = to;
  }
  return from;
}

export function buildHeat(o: PlateObject, grid: HeatLevels): Heat {
  const levels = new THREE.Data3DTexture(grown(grid), ...grid.size);
  levels.format = THREE.RedFormat;
  levels.minFilter = levels.magFilter = THREE.LinearFilter;
  levels.unpackAlignment = 1;
  levels.needsUpdate = true;
  const placed = engineFrame(o), corner = partBox(o, placed).min.add(new THREE.Vector3(...grid.min));
  const frame = new THREE.Matrix4().makeScale(...grid.size.map((n) => 1 / (n * grid.cell)) as [number, number, number])
    .multiply(new THREE.Matrix4().makeTranslation(-corner.x, -corner.y, -corner.z)).multiply(placed);
  return { levels, frame, materials: new Map() };
}

export function heatMaterial(heat: Heat, matrix?: number[]): THREE.MeshStandardMaterial {
  const key = matrix?.join() ?? '';
  let m = heat.materials.get(key);
  if (m) return m;
  m = new THREE.MeshStandardMaterial({ roughness: 0.8, metalness: 0, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
  const frame = matrix ? heat.frame.clone().multiply(new THREE.Matrix4().fromArray(matrix)) : heat.frame;
  m.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, { heatLevels: { value: heat.levels }, heatRamp: { value: rampTexture() }, heatFrame: { value: frame } });
    shader.vertexShader = shader.vertexShader.replace('#include <common>', '#include <common>\nuniform mat4 heatFrame;\nvarying vec3 vHeat;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvHeat = (heatFrame * vec4(position, 1.0)).xyz;');
    shader.fragmentShader = shader.fragmentShader.replace('#include <common>', '#include <common>\nuniform highp sampler3D heatLevels;\nuniform sampler2D heatRamp;\nvarying vec3 vHeat;')
      .replace('#include <color_fragment>', '#include <color_fragment>\ndiffuseColor.rgb = texture2D(heatRamp, vec2(clamp((texture(heatLevels, vHeat).r * 255.0 - 1.0) / 254.0, 0.004, 0.996), 0.5)).rgb;');
  };
  m.customProgramCacheKey = () => 'stress-heat';
  heat.materials.set(key, m);
  return m;
}

export function dropHeat(heat: Heat) {
  heat.levels.dispose();
  for (const m of heat.materials.values()) m.dispose();
  heat.materials.clear();
}
