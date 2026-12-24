import type { ProjectStore } from '../persist/backend';
import type { ProjectDraftMeta } from '../persist/drafts';

const FRESH_MS = 10_000;
interface Prefetched { id: string; request: AbortController; settledAt: number | null; project: ReturnType<ProjectStore['load']>; drafts: Promise<ProjectDraftMeta[]> }
let held: Prefetched | null = null;
const usable = (id: string) => held?.id === id && (held.settledAt === null || Date.now() - held.settledAt < FRESH_MS);

export function dropPrefetched(except?: string): void {
  if (!held || held.id === except) return;
  held.request.abort();
  held = null;
}
export function prefetch(id: string, load: (signal: AbortSignal) => Prefetched['project'], list: () => Prefetched['drafts']): void {
  if (usable(id)) return;
  dropPrefetched();
  const request = new AbortController();
  const entry: Prefetched = { id, request, settledAt: null, project: load(request.signal), drafts: list() };
  held = entry;
  void Promise.all([entry.project, entry.drafts]).then(() => { entry.settledAt = Date.now(); }, () => { if (held === entry) held = null; });
}
export function takePrefetched(id: string, signal: AbortSignal): Prefetched | null {
  const hit = usable(id) ? held : null;
  if (!hit) dropPrefetched();
  held = null;
  if (signal.aborted) hit?.request.abort();
  else signal.addEventListener('abort', () => hit?.request.abort(), { once: true });
  return hit;
}
