// Accès au relais local de test (server/relay.py). Tout ce qui passe ici est
// déjà chiffré. Voir api.js pour le choix entre ce relais et Supabase.

const BASE = '/api/rooms/';

// Preuve du mot de passe commun, jointe à chaque requête. En mémoire seulement.
let token = null;
export function setAuth(value) { token = value; }

function failure(status, code) {
  const err = new Error(`HTTP ${status}`);
  err.status = status; // 0 = pas de réseau
  err.code = code;
  return err;
}

async function request(path, options = {}) {
  const headers = { ...options.headers };
  if (token && !headers.Authorization) headers.Authorization = `Bearer ${token}`;
  let res;
  try {
    res = await fetch(BASE + path, { ...options, headers });
  } catch {
    throw failure(0, 'offline');
  }
  if (!res.ok) {
    throw failure(res.status, await res.json().then((b) => b.error, () => undefined));
  }
  return res;
}

const json = (body) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

export const join = (room, pub, auth) =>
  request(`${room}/join`, json({ pub, auth })).then((r) => r.json());

export const fetchMessages = (room, after) =>
  request(`${room}/messages?after=${after}`).then((r) => r.json());

// message = { id, from, iv, ct, ttl, silent? }. Rejouer le même envoi est sans
// risque : le relais reconnaît l'identifiant et ne crée pas de doublon.
export const postMessage = (room, message) =>
  request(`${room}/messages`, json(message)).then((r) => r.json());

// Efface du relais un de mes messages, et son fichier s'il en a un.
export const deleteMessage = (room, body) =>
  request(`${room}/delete`, json(body)).then((r) => r.json());

// Libère la place de l'autre personne (téléphone perdu ou remplacé).
export const resetPeer = (room, from) =>
  request(`${room}/reset`, json({ from })).then((r) => r.json());

// État chiffré de la personne (en train d'écrire, dernier message lu).
// `auth` est passé explicitement : au verrouillage, l'app annonce son départ
// alors que la preuve globale vient d'être effacée de la mémoire.
export const postState = (room, state, auth) => {
  const options = json(state);
  options.headers.Authorization = `Bearer ${auth}`;
  return request(`${room}/state`, options).then((r) => r.json());
};

// Envoi d'un fichier chiffré, avec suivi de progression (0..1).
export function putBlob(room, bytes, ttl, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${BASE}${room}/blobs${ttl ? `?ttl=${ttl}` : ''}`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    xhr.upload.onprogress = (e) => { if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total); };
    xhr.onerror = () => reject(failure(0, 'offline'));
    xhr.onload = () => {
      let body = null;
      try { body = JSON.parse(xhr.responseText); } catch { /* réponse illisible */ }
      if (xhr.status >= 200 && xhr.status < 300 && body) resolve(body);
      else reject(failure(xhr.status, body?.error));
    };
    xhr.send(bytes);
  });
}

export const getBlob = (room, id) => request(`${room}/blobs/${id}`).then((r) => r.arrayBuffer());

export const MAX_FILE = 100 * 1024 * 1024; // limite du relais local
