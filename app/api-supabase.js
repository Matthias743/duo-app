// Accès au relais en ligne (Supabase). Tout ce qui passe ici est déjà chiffré.
//
// - Messages, état, score : fonctions SQL `duo_*` (voir supabase/schema.sql),
//   appelées en HTTP. Chacune vérifie la preuve du mot de passe commun.
// - Fichiers : stockage Supabase. On réserve d'abord un nom auprès du relais,
//   puis on y dépose le fichier chiffré.

import { SUPABASE_URL, SUPABASE_KEY } from './config.js';

export const MAX_FILE = 50 * 1024 * 1024; // limite du stockage en offre gratuite

const BUCKET = 'duo';
const REST = `${SUPABASE_URL}/rest/v1/rpc/`;
const STORAGE = `${SUPABASE_URL}/storage/v1/object`;
const KEY_HEADERS = { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` };

// Codes d'erreur du relais -> statut HTTP équivalent, pour que l'app réagisse
// de la même façon qu'avec le relais local.
const STATUS = {
  bad_request: 400,
  forbidden: 403,
  bad_password: 403,
  removed: 403,
  room_full: 403,
  closed: 403,
  not_found: 404,
  too_large: 413,
  too_many_attempts: 429,
};

// Preuve du mot de passe commun. En mémoire seulement.
let token = null;
export function setAuth(value) { token = value; }

function failure(status, code) {
  const err = new Error(`HTTP ${status}`);
  err.status = status; // 0 = pas de réseau
  err.code = code;
  return err;
}

async function rpc(name, args) {
  let res;
  try {
    res = await fetch(REST + name, {
      method: 'POST',
      headers: { ...KEY_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
    });
  } catch {
    throw failure(0, 'offline');
  }
  if (!res.ok) throw failure(res.status, 'server');
  const body = await res.json();
  if (body && body.error) throw failure(STATUS[body.error] || 400, body.error);
  return body;
}

export const join = (room, pub, auth) =>
  rpc('duo_join', { p_room: room, p_pub: pub, p_auth: auth });

export async function fetchMessages(room, after) {
  const body = await rpc('duo_poll', { p_room: room, p_auth: token, p_after: after });
  if (body.purge?.length) collect(room, body.purge);
  return body;
}

// message = { id, from, iv, ct, ttl, silent? }. Rejouer le même envoi est sans
// risque : le relais reconnaît l'identifiant et ne crée pas de doublon.
export const postMessage = (room, message) =>
  rpc('duo_post', { p_room: room, p_auth: token, p_msg: message });

// Efface du relais un de mes messages, et son fichier s'il en a un.
export async function deleteMessage(room, { from, id, blob }) {
  const body = await rpc('duo_delete', {
    p_room: room, p_auth: token, p_from: from, p_id: id, p_blob: blob || null,
  });
  if (body.blob) collect(room, [body.blob]);
  return body;
}

// Libère la place de l'autre personne (téléphone perdu ou remplacé).
export const resetPeer = (room, from) =>
  rpc('duo_reset', { p_room: room, p_auth: token, p_from: from });

// `auth` est passé explicitement : au verrouillage, l'app annonce son départ
// alors que la preuve globale vient d'être effacée de la mémoire.
export const postState = (room, state, auth) =>
  rpc('duo_state', { p_room: room, p_auth: auth, p_from: state.from, p_iv: state.iv, p_ct: state.ct });

// ---------- fichiers chiffrés ----------

// Envoi d'un fichier chiffré, avec suivi de progression (0..1).
export async function putBlob(room, bytes, ttl, onProgress) {
  const { id } = await rpc('duo_blob_ticket', { p_room: room, p_auth: token, p_ttl: ttl || 0 });
  await new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${STORAGE}/${BUCKET}/${id}`);
    xhr.setRequestHeader('apikey', KEY_HEADERS.apikey);
    xhr.setRequestHeader('Authorization', KEY_HEADERS.Authorization);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('x-upsert', 'false');
    xhr.upload.onprogress = (e) => { if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total); };
    xhr.onerror = () => reject(failure(0, 'offline'));
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      else reject(failure(xhr.status, xhr.status === 413 ? 'too_large' : 'server'));
    };
    xhr.send(bytes);
  });
  return { id };
}

export async function getBlob(room, id) {
  let res;
  try {
    res = await fetch(`${STORAGE}/public/${BUCKET}/${id}`);
  } catch {
    throw failure(0, 'offline');
  }
  if (!res.ok) throw failure(res.status === 400 ? 404 : res.status, 'not_found');
  return res.arrayBuffer();
}

// Ménage : le relais signale les fichiers à supprimer (message effacé ou
// éphémère expiré). L'app les retire du stockage, puis le confirme au relais.
let collecting = false;

async function collect(room, names) {
  if (collecting || !token) return;
  collecting = true;
  const auth = token;
  try {
    await fetch(`${STORAGE}/${BUCKET}`, {
      method: 'DELETE',
      headers: { ...KEY_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prefixes: names }),
    });
    await rpc('duo_blob_gone', { p_room: room, p_auth: auth, p_names: names });
  } catch {
    // Sans gravité : ce sera retenté au prochain passage.
  } finally {
    collecting = false;
  }
}
