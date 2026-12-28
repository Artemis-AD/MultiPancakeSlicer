import type { ProjectStore } from '../persist/backend';
import type { StoredDoc } from '../persist/session';
import type { State } from '../state/store';
import { recoveryDocument } from './project-recovery';
import type { ProjectDraftMeta, ProjectDraftStore } from '../persist/drafts';
import { loadWorkspace, type Workspace, type WorkspaceRecord } from '../persist/workspace';

const FRESH_MS = 10_000;
export interface OpenedProject { workspace: Workspace | null; record: WorkspaceRecord | null; drafts: ProjectDraftMeta[]; fields?: Promise<Partial<State>> }
interface Prefetched { id: string; request: AbortController; settledAt: number | null; opened: Promise<OpenedProject> }
let held: Prefetched | null = null;
const usable = (id: string) => held?.id === id && (held.settledAt === null || Date.now() - held.settledAt < FRESH_MS);

export async function readProject(id: string, storage: ProjectStore, drafts: () => Promise<ProjectDraftStore>, signal?: AbortSignal): Promise<OpenedProject> {
  const workspace = await loadWorkspace(id, signal);
  if (workspace) return { workspace, record: workspace.record, drafts: workspace.drafts.filter((d) => !d.live).map((d) => d.metadata) };
  const [record, listed] = await Promise.all([storage.load(id, signal), (await drafts()).listMetadata()]);
  return { workspace: null, record, drafts: listed.filter((d) => d.projectId === (record?.meta.id ?? id)) };
}

export async function readPage(id: string, storage: ProjectStore, drafts: () => Promise<ProjectDraftStore>, signal: AbortSignal): Promise<OpenedProject> {
  const [opened, { decode }] = await Promise.all([readProject(id, storage, drafts, signal), import('../persist/session')]);
  const { record } = opened;
  if (!record || opened.drafts.length || 'bedType' in record.doc || 'flush' in record.doc) return opened;
  const fields = decode(recoveryDocument(record.doc) as StoredDoc, (key) => storage.getBlob(record.meta.id, key, signal));
  fields.catch(() => {});
  return { ...opened, fields };
}

export function dropPrefetched(except?: string): void {
  if (!held || held.id === except) return;
  held.request.abort();
  held = null;
}
export function prefetch(id: string, read: (signal: AbortSignal) => Promise<OpenedProject>): void {
  if (usable(id)) return;
  dropPrefetched();
  const request = new AbortController(), entry: Prefetched = { id, request, settledAt: null, opened: read(request.signal) };
  held = entry;
  void entry.opened.then(() => { entry.settledAt = Date.now(); }, () => { if (held === entry) held = null; });
}
export function takePrefetched(id: string, signal: AbortSignal): Promise<OpenedProject> | null {
  const hit = usable(id) ? held : null;
  if (!hit) dropPrefetched();
  held = null;
  if (signal.aborted) hit?.request.abort();
  else signal.addEventListener('abort', () => hit?.request.abort(), { once: true });
  return hit?.opened ?? null;
}
