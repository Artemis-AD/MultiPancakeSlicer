import { appUrl } from '../app-url';
import { mutation } from '../api/access';
import type { JobStatus } from '../api/types';
import { recordWarnings } from '../engine-warnings';
import { jsonWrite } from '../persist/service';
import type { CameraPose, Workspace, WorkspacePlate, WorkspaceSlice } from '../persist/workspace';
import { filamentColor } from '../plater/filamentColor';
import { plateJob, plateSignatureAt, setPlateJob } from '../plater/plates';
import { openKeptSlice, sliceAttached } from '../projects/versions';
import { slotFilaments } from '../profiles/slots';
import { onCameraMoved, showCamera } from '../camera';
import { documentGeneration } from '../state/history';
import { getState, subscribeStore, type JobView, type State } from '../state/store';
import { project } from './project';
import { recoverySignature } from './recovery';
import { selectionAnswer } from './resolved';
import { startSliceTracking } from './slice';
import { versionShown } from './version-view';

const TABS: readonly State['tab'][] = ['prepare', 'preview', 'device', 'library'];
const SETTLE_MS = 600;
interface View { tab?: string; camera?: CameraPose; plates?: Record<string, WorkspacePlate> }

let open = '', view: View = {}, timer: ReturnType<typeof setTimeout> | undefined;

function send(id: string, patch: View, leaving = false) {
  const body = jsonWrite('PATCH', { project: id, ...patch });
  void mutation(appUrl('/api/workspace'), { ...body, keepalive: leaving }, false, undefined, undefined, true).catch(() => {});
}
function flush(leaving = false) {
  clearTimeout(timer); timer = undefined;
  if (!open || !Object.keys(view).length) return;
  send(open, view, leaving);
  view = {};
}
function note(patch: View) {
  view = { ...view, ...patch, ...(patch.plates ? { plates: { ...view.plates, ...patch.plates } } : {}) };
  clearTimeout(timer);
  timer = setTimeout(flush, SETTLE_MS);
}

const finished = (job: JobView) => job.state === 'done' && !!job.id && !!job.plateSignature && !job.stale && !job.calib;

export function followWorkspace() {
  if (import.meta.env.MODE === 'demo') return;
  const settle = () => {
    const { value, context } = project.get(), id = context.savedAt && value !== 'opening' && value !== 'missing' ? context.id : '';
    if (id === open || value === 'opening') return;
    if (id && !open) { open = id; send(id, view); view = {}; return; }
    const t = getState().tab;
    flush(); open = id; send(id, id ? { tab: TABS.includes(t) ? t : 'prepare' } : {});
  };
  project.subscribe(settle); settle();
  let last = getState();
  subscribeStore(() => {
    const s = getState(), was = last;
    last = s;
    if (versionShown()) return;
    if (s.tab !== was.tab && TABS.includes(s.tab)) note({ tab: s.tab });
    if (s.job !== was.job && finished(s.job) && !(finished(was.job) && was.job.id === s.job.id))
      note({ plates: { [s.plateIndex]: { job: s.job.id!, signature: recoverySignature(s.job.plateSignature!) } } });
  });
  onCameraMoved((camera) => { if (open) note({ camera }); });
  window.addEventListener('pagehide', () => flush(true));
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(true); });
}

const jobOf = (status: JobStatus): JobView =>
  ({ id: status.id, state: 'done', pct: 100, stage: 'done', status, warnings: recordWarnings(status.record) });
const idle = (index: number) => { const { state } = plateJob(getState(), index); return state === 'idle' || state === 'done' || state === 'failed' || state === 'canceled'; };

async function confirm(id: string, index: number, slice: WorkspaceSlice, current: () => boolean) {
  const status = slice.status ?? await openKeptSlice(id, slice.version!);
  if (!current() || !idle(index)) return;
  if (status.id !== slice.job) note({ plates: { [index]: { job: status.id, signature: slice.signature } } });
  await selectionAnswer();
  if (!current() || !idle(index)) return;
  const s = getState(), signature = plateSignatureAt(s, index);
  if (signature === null) return;
  const fresh = recoverySignature(signature) === slice.signature;
  if (!fresh && finished(plateJob(s, index))) return;
  startSliceTracking();
  if (index === s.plateIndex) sliceAttached(status.id);
  setPlateJob(index, { ...jobOf(status), ...(fresh ? { plateSignature: signature, colours: slotFilaments(s).map((_, i) => filamentColor(s, i + 1)) } : { stale: true }) });
}

export function restoreSlices(id: string, slices: Workspace['slices']) {
  const generation = documentGeneration(), current = () => documentGeneration() === generation && !versionShown() && project.get().context.id === id;
  for (const [key, slice] of Object.entries(slices ?? {})) {
    const index = Number(key), job = plateJob(getState(), index);
    if (job.id === slice.job && finished(job)) continue;
    if (slice.status && job.state === 'idle') setPlateJob(index, jobOf(slice.status));
    void confirm(id, index, slice, current).catch((error: unknown) => console.warn('Slice not restored', error));
  }
}

export function resumeTab(workspace: Workspace | null, first: boolean): State['tab'] {
  const tab = workspace?.tab as State['tab'] | undefined, plate = (workspace?.record.doc as { plateIndex?: number } | undefined)?.plateIndex ?? 1;
  if (!tab || !TABS.includes(tab)) return 'prepare';
  if (tab === 'preview') return workspace?.slices?.[plate] ? 'preview' : 'prepare';
  return first ? tab : 'prepare';
}
export const resumeCamera = (workspace: Workspace | null) => { if (workspace?.camera) showCamera(workspace.camera); };
