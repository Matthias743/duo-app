// Chiffrement de bout en bout, uniquement avec WebCrypto (intégré au navigateur).
//
// - Identité : une paire de clés ECDH P-256 par appareil.
// - Coffre : une clé maîtresse aléatoire chiffre tout ce qui reste sur
//   l'appareil (clé privée, secret de l'espace, galerie, réglages…).
// - Code secret : il ne chiffre que la clé maîtresse (PBKDF2 + AES-GCM).
//   Changer de code revient donc à ré-emballer cette seule clé.
// - Clé de conversation : ECDH entre les deux appareils + mot de passe commun,
//   puis HKDF -> AES-GCM 256.
// - Chaque message et chaque fichier : AES-GCM avec un IV aléatoire de 96 bits.

const te = new TextEncoder();
const PBKDF2_ITERS = 600000;
const CURVE = { name: 'ECDH', namedCurve: 'P-256' };
const FORMAT = 2;

export function toB64(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromB64(str) {
  const s = atob(str.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export function randomId(bytes = 16) {
  return toB64(crypto.getRandomValues(new Uint8Array(bytes)));
}

// ---------- code secret et coffre ----------

async function passcodeKey(passcode, salt, iterations) {
  const base = await crypto.subtle.importKey('raw', te.encode(passcode), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

const MASTER_AAD = te.encode('duo/master');
const IDENTITY_AAD = te.encode('duo/vault/identity');

// Emballe la clé maîtresse avec le code secret.
async function lockMaster(master, passcode) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await passcodeKey(passcode, salt, PBKDF2_ITERS);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: MASTER_AAD }, key, master);
  return { salt: toB64(salt), iv: toB64(iv), ct: toB64(ct), iterations: PBKDF2_ITERS };
}

// Déballe la clé maîtresse. Lève une erreur si le code est faux.
async function openMaster(lock, passcode) {
  const key = await passcodeKey(passcode, fromB64(lock.salt), lock.iterations);
  return new Uint8Array(await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromB64(lock.iv), additionalData: MASTER_AAD },
    key,
    fromB64(lock.ct),
  ));
}

const importVault = (master) =>
  crypto.subtle.importKey('raw', master, 'AES-GCM', false, ['encrypt', 'decrypt']);

// Crée l'identité de l'appareil. Rien de ce qui est renvoyé n'est lisible
// sans le code secret, à part la clé publique.
export async function createIdentity(passcode) {
  const pair = await crypto.subtle.generateKey(CURVE, true, ['deriveBits']);
  const pub = toB64(await crypto.subtle.exportKey('raw', pair.publicKey));
  const pkcs8 = await crypto.subtle.exportKey('pkcs8', pair.privateKey);
  const master = crypto.getRandomValues(new Uint8Array(32));
  const vault = await importVault(master);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: IDENTITY_AAD }, vault, pkcs8);
  const lock = await lockMaster(master, passcode);
  master.fill(0);
  return { pub, wrapped: { v: FORMAT, lock, key: { iv: toB64(iv), ct: toB64(ct) } } };
}

// Déverrouille l'appareil avec le code. Renvoie la clé privée et la clé du
// coffre, toutes deux non exportables et gardées en mémoire seulement.
export async function unlockIdentity(wrapped, passcode) {
  if (wrapped?.v !== FORMAT) {
    const err = new Error('unsupported identity format');
    err.code = 'legacy';
    throw err;
  }
  const master = await openMaster(wrapped.lock, passcode);
  const vault = await importVault(master);
  master.fill(0);
  const pkcs8 = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromB64(wrapped.key.iv), additionalData: IDENTITY_AAD },
    vault,
    fromB64(wrapped.key.ct),
  );
  const priv = await crypto.subtle.importKey('pkcs8', pkcs8, CURVE, false, ['deriveBits']);
  return { priv, vault };
}

// Change le code secret : seule l'enveloppe de la clé maîtresse est refaite.
// Lève une erreur si l'ancien code est faux.
export async function changePasscode(wrapped, oldPasscode, newPasscode) {
  const master = await openMaster(wrapped.lock, oldPasscode);
  const lock = await lockMaster(master, newPasscode);
  master.fill(0);
  return { ...wrapped, lock };
}

const VAULT_AAD = te.encode('duo/vault/space');

export async function sealSecret(vault, bytes) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: VAULT_AAD }, vault, bytes);
  return { iv: toB64(iv), ct: toB64(ct) };
}

export function openSecret(vault, sealed) {
  return crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromB64(sealed.iv), additionalData: VAULT_AAD },
    vault,
    fromB64(sealed.ct),
  );
}

// ---------- espace et conversation ----------

// Mot de passe commun de l'espace. On en tire deux secrets indépendants :
// - auth : prouvé au relais pour rejoindre l'espace et pour chaque requête ;
// - mix  : mélangé à la clé de conversation, jamais envoyé nulle part.
// Connaître `auth` (ce que voit le relais) ne permet pas de retrouver `mix`
// sans casser le mot de passe lui-même.
export async function spaceSecrets(password, roomId) {
  const base = await crypto.subtle.importKey(
    'raw',
    te.encode(password.trim().normalize('NFKC')),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const master = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: te.encode('duo/space|' + roomId), iterations: PBKDF2_ITERS },
    base,
    256,
  );
  const hkdf = await crypto.subtle.importKey('raw', master, 'HKDF', false, ['deriveBits']);
  const part = (label) =>
    crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: te.encode(label) },
      hkdf,
      256,
    );
  return { auth: toB64(await part('duo/space/auth')), mix: toB64(await part('duo/space/key')) };
}

// Clé de conversation = échange de clés entre les deux appareils + mot de passe
// commun. Il faut les deux pour lire quoi que ce soit.
export async function deriveRoomKey(privateKey, myPub, peerPub, roomId, mix) {
  const peer = await crypto.subtle.importKey('raw', fromB64(peerPub), CURVE, false, []);
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'ECDH', public: peer }, privateKey, 256),
  );
  const ikm = new Uint8Array(shared.length + mix.length);
  ikm.set(shared, 0);
  ikm.set(mix, shared.length);
  const hkdf = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveKey']);
  const info = te.encode('duo/v2|' + [myPub, peerPub].sort().join('|'));
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: te.encode(roomId), info },
    hkdf,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

// `aad` lie le contenu chiffré à son contexte (espace, message, expéditeur) :
// un message déplacé ou réattribué ne se déchiffre plus.
export async function encrypt(key, bytes, aad) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: te.encode(aad) },
    key,
    bytes,
  );
  return { iv: toB64(iv), ct };
}

export function decrypt(key, iv, ct, aad) {
  return crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromB64(iv), additionalData: te.encode(aad) },
    key,
    ct,
  );
}

// Code de sécurité : identique sur les deux appareils si et seulement si
// personne ne s'est glissé entre eux lors de l'échange des clés.
export async function safetyCode(pubA, pubB) {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', te.encode([pubA, pubB].sort().join('|'))),
  );
  const groups = [];
  for (let i = 0; i < 6; i++) {
    const n = (digest[i * 3] << 16) | (digest[i * 3 + 1] << 8) | digest[i * 3 + 2];
    groups.push(String(n % 100000).padStart(5, '0'));
  }
  return groups.join(' ');
}
