import type { ProjectStore } from '../persist/backend';
import type { ProjectDraftMeta } from '../persist/drafts';

const FRESH_MS = 10_000;
interface Prefetched { id: string; settledAt: number | null; project: ReturnType<ProjectStore['load']>; drafts: Promise<ProjectDraftMeta[]> }
let held: Prefetched | null = null;
const usable = (id: string) => held?.id === id && (held.settledAt === null || Date.now() - held.settledAt < FRESH_MS);

export const dropPrefetched = () => { held = null; };
export function prefetch(id: string, load: () => Prefetched['project'], list: () => Prefetched['drafts']): void {
  if (usable(id)) return;
  const entry: Prefetched = { id, settledAt: null, project: load(), drafts: list() };
  held = entry;
  void Promise.all([entry.project, entry.drafts]).then(() => { entry.settledAt = Date.now(); }, () => { if (held === entry) held = null; });
}
export function takePrefetched(id: string): Prefetched | null {
  const hit = usable(id) ? held : null;
  held = null;
  return hit;
}
