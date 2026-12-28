import { beginBusy, startupBusy } from '../state/busy';
import { app } from '../flow/app';
import { importing } from '../flow/import';
import { loadTab } from '../options';
import { getState, setState, subscribeStore, type State } from '../state/store';
import { bootShape } from '../boot-shape';
import { cachedLibrary } from '../persist/profile-library';
import { prepareProfileLibraryHydration } from './library-hydration';
import { documentGeneration } from '../state/history';
import { initialiseSavedPreferences, preferenceText } from '../saved-preferences';
import { slotFilaments } from './slots';
let catalogLoadGeneration = 0;
const transient = (error: unknown) => error instanceof TypeError || [408, 429].includes((error as {status?:number}).status ?? 0) || ((error as {status?:number}).status ?? 0) >= 500;
let retryDelay = 1000, armed: (() => void) | null = null;
function disarmRetry() { armed?.(); armed = null; }
function retryCatalog(generation: number) {
  disarmRetry();
  const again = () => { disarmRetry(); if (generation === catalogLoadGeneration) void loadCatalog(); };
  const timer = setTimeout(again, retryDelay); window.addEventListener('online', again);
  armed = () => { clearTimeout(timer); window.removeEventListener('online', again); };
  retryDelay = Math.min(retryDelay * 2, 10_000);
}
type Selection = Pick<State, 'records' | 'printer' | 'process' | 'libraryHealth'>;
const selectionOf = ({ records, printer, process, libraryHealth }: State): Selection => ({ records, printer, process, libraryHealth });
let painted: { before: Selection; shown: Selection } | null = null, answered = false;
const unpainted = (s: State): State => painted && s.records === painted.shown.records && s.printer === painted.shown.printer && s.process === painted.shown.process ? { ...s, ...painted.before } : s;
const placeholder = (s: State) => !s.printer && !s.process && !slotFilaments(s).length && !s.project && !s.objects.length && !s.profileSnapshots && !s.projectPresets && !Object.keys(s.dirty.machine).length && !Object.keys(s.dirty.process).length && !Object.keys(s.filamentEdits).length;
export async function paintCachedLibrary() {
  const shape = bootShape();
  if (shape?.library === undefined) return;
  const cached = await cachedLibrary(shape.library), s = getState();
  if (!cached || answered || s.profileLibraryLoad.state !== 'loading' || !placeholder(s)) return;
  const { records, printer = '', process = '' } = prepareProfileLibraryHydration(s, cached.records, { startup: true, remembered: shape.printer });
  const shown: Selection = { records: records!, printer, process, libraryHealth: cached.health };
  painted = { before: selectionOf(s), shown };
  setState({ ...shown, profileLibraryLoad: { state: 'loading', cached: true } });
}
let watchingTab = false;
function refreshWhenLibraryOpens() {
  if (watchingTab || getState().api?.mock) return;
  watchingTab = true;
  let tab = getState().tab;
  subscribeStore(() => {
    const was = tab;
    tab = getState().tab;
    if (tab === 'library' && was !== tab) void import('./transactions').then((m) => m.refreshLibrary());
  });
}
let catalogLibraryTail: Promise<void> = Promise.resolve();
export async function loadCatalog() {
  disarmRetry();
  const generation = ++catalogLoadGeneration, initial = getState(), api = initial.api, documentAtStart=documentGeneration();
  if (!api) return;
  const busy = beginBusy('Loading presets');
  startupBusy.end();
  const showing = unpainted(initial) !== initial;
  setState({ profileLibraryLoad: showing ? { state: 'loading', cached: true } : { state: 'loading' } });
  try {
  const current = () => generation === catalogLoadGeneration && getState().api === api;
  const settings = loadTab('process');
  const library = catalogLibraryTail.then(async () => {
    try {
      const [storage,{watchPrinterSetups},{libraryWritesIdle,knowLibrary},,{watchResolved}]=await Promise.all([
        import('../persist/profile-library'),import('./printer-setups'),import('./library-writes'),import('./transactions'),import('../flow/resolved')]);
      const {libraryWrites}=await import('./library-writes');
      await libraryWritesIdle();
      if(!current())return;
      const [records]=await Promise.all([storage.readLibrary().then(live=>{answered=true;return live;}),settings]);
      if(!current())return;
      const unchanged=()=>{const s=unpainted(getState()),from=unpainted(initial);return current() && documentGeneration()===documentAtStart && s.project===initial.project && s.profileSnapshots===initial.profileSnapshots && s.projectPresets===initial.projectPresets && s.dirty===initial.dirty && s.records===from.records && s.printer===from.printer && s.process===from.process && s.filamentEdits===initial.filamentEdits;};
      const restoreStartupPlaceholder=placeholder(unpainted(initial));
      if(!current())return;
      if(!unchanged())throw new Error('Your setup changed while profiles were loading. We kept your newest changes—just reload profiles to sync up.');
      if(restoreStartupPlaceholder){
        busy.end();
        await initialiseSavedPreferences();
      }
      if(!unchanged())throw new Error('Your setup changed while preferences were loading. Click Retry so you don\'t lose your latest changes.');
      const latest=unpainted(getState()),preferred=restoreStartupPlaceholder ? preferenceText('orca.printer') : undefined;
      const patch=prepareProfileLibraryHydration(latest,records,{startup:restoreStartupPlaceholder,remembered:preferred});
      setState({...patch,profileLibraryLoad:{state:'ready'}});
      painted=null;
      libraryWrites.send({type:'LIBRARY_READY'});
      watchResolved();
      knowLibrary(records);watchPrinterSetups();retryDelay=1000;
      refreshWhenLibraryOpens();
      void import('./view').then(m=>m.watchCatalogLines());
    } catch (error) {
      if(current()){
        const s=getState(),reverted=unpainted(s);painted=null;
        setState({...(reverted===s?{}:selectionOf(reverted)),profileLibraryLoad:{state:'failed',error:error instanceof Error?error.message:String(error)}});
        if(transient(error))retryCatalog(generation);
      }
    }
  });
  catalogLibraryTail=library;
  await library;
  if (!current()) return;
  busy.end();
  app.send({type: 'READY', hasObjects: getState().objects.length > 0, importing: importing.machine.get().value === 'running'});
  } finally { busy.end(); }
}
