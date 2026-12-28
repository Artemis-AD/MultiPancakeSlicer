import { appUrl } from '../app-url';
import type { JobStatus } from '../api/types';
import type { ProjectMeta, StoredDocBase } from './backend';
import type { ProjectDraftMeta } from './drafts';
import { projectJson } from './project-wire';
import { routeKey, serviceJson } from './service';
import { parseDocument } from './wire';

export interface CameraPose { position: [number, number, number]; target: [number, number, number]; zoom: number; height: number; perspective: boolean }
export interface WorkspacePlate { job: string; signature: string }
export interface WorkspaceSlice extends WorkspacePlate { version?: number; status?: JobStatus }
export interface WorkspaceRecord { meta: ProjectMeta; doc: StoredDocBase }
export interface Workspace {
  project: string; record: WorkspaceRecord; drafts: { metadata: ProjectDraftMeta; live?: boolean }[];
  tab?: string; camera?: CameraPose; slices?: Record<string, WorkspaceSlice>;
}

const DEMO = import.meta.env.MODE === 'demo';
let inline = DEMO ? null : document.getElementById('pancake-workspace');

const LEFT = 'leftDraft';
type Entry = { [LEFT]?: string } | null;
export const leaveDraft = (id: string) => history.replaceState({ ...history.state, [LEFT]: id }, '');
export const forgetLeftDraft = () => { if ((history.state as Entry)?.[LEFT]) history.replaceState({ ...history.state, [LEFT]: undefined }, ''); };
let arriving: Promise<void> | null = null;
export const leftDraftStored = () => arriving ??= draftArrived();
async function draftArrived(): Promise<void> {
  const id = (history.state as Entry)?.[LEFT];
  if (!id) return;
  forgetLeftDraft();
  inline = null;
  for (let left = 12; left > 0; left--) {
    if (await serviceJson(appUrl(`/api/drafts/${routeKey(id)}`), undefined, true).catch(() => null)) return;
    await new Promise((resolve) => { setTimeout(resolve, 125); });
  }
}

export async function loadWorkspace(id: string, signal?: AbortSignal): Promise<Workspace | null> {
  if (DEMO) return null;
  const page = inline;
  inline = null;
  page?.remove();
  if (page?.textContent) {
    const served = parseDocument<Workspace>(page.textContent);
    if (served.project === id) return served;
  }
  return projectJson<Workspace>(appUrl(`/api/workspace?project=${routeKey(id)}`), { signal }, true);
}
