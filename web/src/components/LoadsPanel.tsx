import { useSyncExternalStore } from 'react';
import * as THREE from 'three';
import { clearMarks, loadsOf, loadsTarget, loadsUi, removePicked, setForce, setLoadsUi, subscribeLoadsUi, worldForce } from '../plater/loadsTool';
import { setState, useStore } from '../state/store';
import { Choice } from './kit';
import { Num } from './Num';

const AXES = ['X', 'Y', 'Z'] as const;
const KINDS = [{ id: 'anchors', label: 'Fixed' }, { id: 'loads', label: 'Load' }] as const;

export default function LoadsPanel() {
  const ui = useSyncExternalStore(subscribeLoadsUi, loadsUi);
  useStore((s) => s.objects);
  useStore((s) => s.selected);
  const target = loadsTarget();
  if (!target) return null;
  const { o, inst } = target, all = loadsOf(o), index = ui.picked?.kind === 'loads' ? ui.picked.index : -1, load = all.loads[index];
  const force = load && (ui.turning ? new THREE.Vector3(...ui.turning) : worldForce(o, inst, load.force!));
  const picked = !!ui.picked && !!all[ui.picked.kind][ui.picked.index];
  return (
    <div className="manip-panel loads-panel">
      <div className="manip-title">Loads</div>
      <Choice label="Mark" value={ui.kind} options={KINDS} onChange={(kind) => setLoadsUi({ kind, picked: null })} />
      <div className="loads-force">
        <span>Force N</span>
        {AXES.map((axis, k) => <Num key={axis} axis={axis} label={`Force ${axis}`} value={force?.getComponent(k)}
          check={(v) => force && force.clone().setComponent(k, v).length() < 1e-3 ? { inline: 'Above 0', detail: 'needs to leave some force' } : undefined}
          onCommit={(v) => { if (force && Math.abs(v - force.getComponent(k)) > 0.004) setForce(o, inst, index, force.clone().setComponent(k, v)); }} />)}
      </div>
      <div className="cut-joint-buttons">
        <button type="button" className="btn" disabled={!picked} onClick={removePicked}>Remove</button>
        <button type="button" className="btn" disabled={!all.anchors.length && !all.loads.length} onClick={() => clearMarks(o)}>Remove all</button>
        <span style={{ flex: 1 }} />
        <button type="button" className="btn primary" onClick={() => setState({ gizmo: 'none' })}>Done</button>
      </div>
    </div>
  );
}
