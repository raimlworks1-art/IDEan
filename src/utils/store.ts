// IndexedDB holds far more than localStorage's few MB.
const open = () => new Promise<IDBDatabase>((resolve, reject) => {
  const req = indexedDB.open('sbox', 1);
  req.onupgradeneeded = () => req.result.createObjectStore('kv');
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

let loaded: unknown;
export const loadedWorkspace = () => loaded;

export async function preloadWorkspace() {
  const db = await open();
  loaded = await new Promise((resolve, reject) => {
    const req = db.transaction('kv').objectStore('kv').get('workspace');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveWorkspace(value: unknown) {
  const db = await open();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('kv', 'readwrite');
    tx.objectStore('kv').put(value, 'workspace');
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}
