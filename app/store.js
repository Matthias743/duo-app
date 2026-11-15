// Stockage local (IndexedDB). Trois tiroirs :
// - 'kv'      : 'identity' (clé publique + coffre verrouillé par le code),
//               'room' (espace, clé publique de l'autre, secret chiffré),
//               réglages, flammes, fond d'écran (tous chiffrés par le coffre).
// - 'gallery' : les photos gardées dans l'app, chacune chiffrée par le coffre.
// - 'msgs'    : le cache des messages, tels que reçus du relais, donc encore
//               chiffrés par la clé de conversation.
// Rien n'y est lisible sans déverrouiller l'app.

const DB = 'duo';
const KV = 'kv';
const GALLERY = 'gallery';
const MSGS = 'msgs';

function open() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 3);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(KV)) db.createObjectStore(KV);
      if (!db.objectStoreNames.contains(GALLERY)) db.createObjectStore(GALLERY, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(MSGS)) db.createObjectStore(MSGS, { keyPath: 'seq' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function run(stores, mode, fn) {
  const db = await open();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(stores, mode);
      const req = fn(tx);
      tx.oncomplete = () => resolve(req?.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export const get = (key) => run(KV, 'readonly', (tx) => tx.objectStore(KV).get(key));
export const set = (key, value) => run(KV, 'readwrite', (tx) => tx.objectStore(KV).put(value, key));

// item = { id, ts, mime, name, iv, ct }
export const galleryAdd = (item) => run(GALLERY, 'readwrite', (tx) => tx.objectStore(GALLERY).put(item));
export const galleryAll = () => run(GALLERY, 'readonly', (tx) => tx.objectStore(GALLERY).getAll());
export const galleryRemove = (id) => run(GALLERY, 'readwrite', (tx) => tx.objectStore(GALLERY).delete(id));

// Cache des messages : évite de tout retélécharger à chaque ouverture.
export const cacheAll = () => run(MSGS, 'readonly', (tx) => tx.objectStore(MSGS).getAll());
export const cacheClear = () => run(MSGS, 'readwrite', (tx) => tx.objectStore(MSGS).clear());

export function cachePut(envelopes) {
  if (!envelopes.length) return Promise.resolve();
  return run(MSGS, 'readwrite', (tx) => {
    const store = tx.objectStore(MSGS);
    for (const envelope of envelopes) store.put(envelope);
  });
}

export function cacheDelete(seqs) {
  if (!seqs.length) return Promise.resolve();
  return run(MSGS, 'readwrite', (tx) => {
    const store = tx.objectStore(MSGS);
    for (const seq of seqs) store.delete(seq);
  });
}

export const wipe = () =>
  run([KV, GALLERY, MSGS], 'readwrite', (tx) => {
    tx.objectStore(KV).clear();
    tx.objectStore(GALLERY).clear();
    return tx.objectStore(MSGS).clear();
  });
