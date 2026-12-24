const DB = 'pancake.library', STORE = 'answers';
export interface LibraryCacheKey { schema: number; epoch: string; build: string }
const keyOf = ({ schema, epoch, build }: LibraryCacheKey) => JSON.stringify([schema, epoch, build]);
export const loadedBuild = () => document.querySelector<HTMLMetaElement>('meta[name="orca-build"]')?.content || null;

const open = () => new Promise<IDBDatabase>((resolve, reject) => {
  const request = indexedDB.open(DB, 1);
  request.onupgradeneeded = () => { request.result.createObjectStore(STORE); };
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
  request.onblocked = () => reject(new Error('Hmm, the library cache is busy right now — another tab might have it open.'));
});
async function transact<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(STORE, mode), request = work(transaction.objectStore(STORE));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onerror = transaction.onabort = () => reject(transaction.error);
    });
  } finally { db.close(); }
}
let tail: Promise<unknown> = Promise.resolve();
const queued = (work: () => Promise<unknown>) => { tail = tail.then(work).catch(() => {}); };

let stored: string | null = null;
export function rememberLibraryAnswer(key: LibraryCacheKey, revision: number, answer: unknown): void {
  const mark = `${keyOf(key)}/${revision}`;
  if (mark === stored) return;
  stored = mark;
  queued(() => transact('readwrite', (store) => { store.clear(); return store.put(answer, keyOf(key)); }));
}
export function forgetLibraryAnswer(): void {
  stored = null;
  queued(() => transact('readwrite', (store) => store.clear()));
}
export const cachedLibraryAnswer = (key: LibraryCacheKey): Promise<unknown> => transact('readonly', (store) => store.get(keyOf(key)));
