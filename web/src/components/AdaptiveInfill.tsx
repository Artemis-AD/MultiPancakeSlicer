import type { Config } from '../api/types';
import { DEMO } from '../demo/config';
import { openLoads } from '../plater/loadsTool';
import { objectLoads } from '../plater/geometry';
import { heatScale } from '../plater/stressHeat';
import { LOADS, loadsText, writeLoads } from '../plater/stressLoads';
import { setStressShown, stressObject, useStressShown } from '../plater/stressOverlay';
import { useStore } from '../state/store';
import { adaptiveInfill, adaptiveRuns, useStressPreview } from '../stress-preview';
import { canPreviewStress } from '../stress';
import { Check } from './Check';
import { StressFile } from './StressFile';
import './process-settings.css';

export function LoadsRow({ disabled = false }: { disabled?: boolean }) {
  const marks = useStore((s) => { const o = stressObject(s); return o && !o.project ? loadsText(writeLoads(objectLoads(o))) : null; });
  const open = useStore((s) => s.gizmo === 'loads');
  return <div className="opt-line loads-row" data-opt={LOADS}>
    <span className="opt-label"><span className="opt-label-text">Loads</span></span>
    <fieldset className="opt-field" disabled={disabled || marks === null || open}>
      <span className="stress-file-name">{marks ?? 'Select a part'}</span>
      <button type="button" className="btn" onClick={openLoads}>Mark</button>
    </fieldset>
  </div>;
}

export function AdaptiveInfill({ config, onSet, live, disabled = false }: { config: Config; onSet(key: string, value: string): void; live: boolean; disabled?: boolean }) {
  const adaptive = adaptiveInfill(config), preview = useStressPreview(), shown = useStressShown();
  const previews = useStore((s) => !DEMO && !s.project && !s.api?.mock) && canPreviewStress();
  const problem = adaptive.low >= adaptive.high ? 'Max density needs to be above the sparse infill density' : preview.state === 'failed' ? preview.error : null;
  return <>
    {adaptive.source === 'file' && <StressFile config={config} onSet={onSet} disabled={disabled} />}
    {adaptive.source === 'loads' && live && <LoadsRow disabled={disabled} />}
    {live && previews && <>
      {adaptive.source !== 'file' && <div className="opt-line is-switch">
        <span className="opt-label"><span className="opt-label-text">Show on part</span></span>
        <span className="opt-field"><Check checked={shown} aria-label="Show infill density on part" onCheckedChange={setStressShown} /></span>
      </div>}
      {shown && adaptiveRuns(adaptive) && preview.state !== 'off' && <div className="opt-line">
        <span className="opt-label"><span className="opt-label-text">Density</span></span>
        <span className="opt-field stress-summary heat-scale" role="status">{preview.state === 'ready'
          ? <><span>{adaptive.low}%</span><span className="heat-bar" style={{ backgroundImage: heatScale }} /><span>{adaptive.high}%</span></>
          : preview.state === 'busy' ? 'Solving…' : '–'}</span>
      </div>}
    </>}
    {live && problem && <div className="surface-why stress-problem" role="alert">{problem}</div>}
  </>;
}
