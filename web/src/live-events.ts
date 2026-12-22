import { appUrl } from './app-url';
import { serviceAnswered } from './api/access';
import { librarySync } from './flow/library-sync';
import { pageId as id, tabTopic } from './tabs';

export type LiveEvent = 'revision' | 'connections' | 'session' | 'down' | 'up';
type Message = { kind: 'event'; type: LiveEvent; data: string; cursor?: string } | { kind: 'hello' }
  | { kind: 'beat' | 'claim' | 'bye'; term: number; id: string };

const BEAT_MS = 1_000, DEAD_MS = 3_000, CLAIM_MS = 250, STALE_MS = 15_000, CHECK_MS = 2_000, PROBE_MS = 8_000;
const handlers = new Map<LiveEvent, Set<(data: string) => void>>();
const latest = new Map<LiveEvent, string>();
let started = false, cursor = '';
let role: 'follower' | 'claimant' | 'leader' = 'follower', term = 0, heardLeader = 0, beaten = 0;

const deliver = (type: LiveEvent, data: string) => {
  if (type === 'down') librarySync.send({ type: 'STREAM_LOST' });
  else if (librarySync.get().value === 'reconnecting') librarySync.send({ type: 'STREAM_BACK' });
  if (type !== 'down' && type !== 'up') latest.set(type, data);
  handlers.get(type)?.forEach((h) => h(data));
};
const publish = (type: LiveEvent, data: string) => { deliver(type, data); post({ kind: 'event', type, data, cursor }); };
function patched(data: string): string | null {
  const full = latest.get('connections');
  if (!full) return null;
  type Row = { printer: string };
  const snap = JSON.parse(full) as { status: Row[]; transfers: unknown[] }, change = JSON.parse(data) as { status?: Row[]; transfers?: unknown[] };
  const rows = new Map(change.status?.map((s) => [s.printer, s]));
  return JSON.stringify({ ...snap, status: snap.status.map((s) => rows.get(s.printer) ?? s), transfers: change.transfers ?? snap.transfers });
}
const beat = () => { beaten = Date.now(); post({ kind: 'beat', term, id }); };
const outranks = (t: number, other: string) => t > term || (t === term && other < id);

let current: { source: EventSource; watch: ReturnType<typeof setInterval>; probe(): void } | null = null;
function close() { if (current) { current.source.close(); clearInterval(current.watch); current = null; } }
function open() {
  if (role !== 'leader') return;
  close();
  const resume = cursor && latest.has('connections') ? `&after=${encodeURIComponent(cursor)}` : '';
  const source = new EventSource(appUrl(`/api/events?deltas=1${resume}`));
  let heard = Date.now();
  const lost = () => {
    if (current?.source !== source) return;
    close();
    publish('down', '');
  };
  let checked = Date.now();
  const watch = setInterval(() => {
    const now = Date.now(), slept = now - checked > 2 * CHECK_MS;
    checked = now;
    if (document.visibilityState === 'hidden' || slept) { heard = Math.max(heard, now - CHECK_MS); return; }
    if (now - heard > STALE_MS) lost();
  }, CHECK_MS);
  current = { source, watch, probe: () => { heard = Math.min(heard, Date.now() - STALE_MS + PROBE_MS); } };
  const alive = () => { heard = Date.now(); beat(); serviceAnswered(); if (librarySync.get().value === 'reconnecting') publish('up', ''); };
  source.addEventListener('ping', alive);
  for (const type of ['revision', 'connections', 'session'] as const) source.addEventListener(type, (e) => {
    cursor = (e as MessageEvent<string>).lastEventId || cursor;
    alive(); publish(type, (e as MessageEvent<string>).data);
  });
  for (const type of ['status', 'transfers']) source.addEventListener(type, (e) => {
    const data = patched((e as MessageEvent<string>).data);
    if (data) cursor = (e as MessageEvent<string>).lastEventId || cursor;
    alive(); if (data) publish('connections', data);
  });
  source.onerror = lost;
}

function follow() { if (role === 'leader') close(); role = 'follower'; heardLeader = Date.now(); }
function claim() {
  role = 'claimant'; term += 1;
  post({ kind: 'claim', term, id });
  const mine = term;
  setTimeout(() => { if (role === 'claimant' && term === mine) { role = 'leader'; beat(); open(); } }, CLAIM_MS);
}
function leave() { if (role === 'leader') { close(); post({ kind: 'bye', term, id }); } role = 'follower'; heardLeader = Date.now(); }
function rejoin() { heardLeader = Date.now() - DEAD_MS + 2 * CLAIM_MS; post({ kind: 'hello' }); }

function receive(m: Message) {
  if (m.kind === 'event') { heardLeader = Date.now(); cursor = m.cursor ?? ''; deliver(m.type, m.data); return; }
  if (m.kind === 'hello') { if (role === 'leader') { beat(); for (const [type, data] of latest) post({ kind: 'event', type, data, cursor }); } return; }
  if (m.kind === 'bye') { if (role === 'follower') claim(); return; }
  if (outranks(m.term, m.id)) { term = m.term; follow(); }
  else if (role === 'leader') beat();
  else if (m.kind === 'beat') heardLeader = Date.now();
}
const post = tabTopic<Message>('events', (m) => { if (started) receive(m); });

function start() {
  if (started || import.meta.env.MODE === 'demo') return;
  started = true;
  librarySync.send({ type: 'STREAM_OPENER', open });
  setInterval(() => {
    const now = Date.now();
    if (role === 'follower' && now - heardLeader > DEAD_MS) claim();
    else if (role === 'leader' && now - beaten >= BEAT_MS) beat();
  }, CLAIM_MS);
  window.addEventListener('pagehide', leave);
  document.addEventListener('freeze', leave);
  document.addEventListener('resume', rejoin);
  const wake = () => {
    if (document.visibilityState !== 'visible') return;
    if (role === 'follower') heardLeader = Date.now();
    else if (librarySync.get().value === 'reconnecting') librarySync.send({ type: 'WAKE' });
    else current?.probe();
  };
  document.addEventListener('visibilitychange', wake);
  window.addEventListener('online', wake);
  window.addEventListener('pageshow', (e) => { if (e.persisted) rejoin(); });
  rejoin();
}

export function onLiveEvent(type: LiveEvent, handler: (data: string) => void): () => void {
  let set = handlers.get(type);
  if (!set) handlers.set(type, set = new Set());
  set.add(handler);
  const last = latest.get(type);
  if (last !== undefined) handler(last);
  start();
  return () => { set!.delete(handler); };
}
