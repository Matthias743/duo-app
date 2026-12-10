import * as C from './crypto.js';
import * as S from './store.js';
import * as A from './api.js';
import { initCamera } from './camera.js';

const POLL_MS = 1200;
const POLL_HIDDEN_MS = 6000; // app en arrière-plan : on interroge moins souvent
const AUTO_LOCK_MS = 2 * 60 * 1000;
const STORY_TTL = 24 * 3600;
const WINDOW = 60; // messages affichés d'un coup ; le reste se charge à la demande
const TYPING_RESEND_MS = 3000;
const TYPING_STALE_MS = 6000;
const TYPING_IDLE_MS = 4000; // plus court que le battement, pour qu'il l'annonce
const HEARTBEAT_MS = 5000;
const PRESENCE_STALE_MS = 15000;
const STREAK_KEEP_DAYS = 400;
const UNLOCK_FREE_TRIES = 5;
const REACTIONS = ['❤️', '😂', '😮', '😢', '👍', '🔥'];
const MILESTONES = [10, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 25000, 50000, 100000];
// 'corail' est la couleur signature de Duo, et la valeur par défaut.
const ACCENTS = ['corail', 'violet', 'rose', 'rouge', 'orange', 'vert', 'bleu'];
const AVATARS = [
  '🙂', '😎', '🥰', '😈', '🤠', '👻', '🦊', '🐱', '🐶', '🐼', '🐸', '🐵',
  '🦁', '🐯', '🐰', '🐻', '🐨', '🐧', '🦄', '🐙', '🌙', '⭐', '🔥', '🌸',
];
const DEFAULT_PREFS = { nick: '', accent: 'corail', avatar: '🙂', sound: true, notify: false };
const ID_RE = /^[A-Za-z0-9_-]{16,128}$/;
// Types affichés tels quels dans la discussion. Le SVG en est exclu : c'est
// un document qui peut contenir du script, et ouvert dans un nouvel onglet il
// aurait les droits de l'app. Il est proposé en téléchargement, comme le reste.
const MEDIA_RE = /^(?!image\/svg)(image|audio|video)\/[\w.+-]+$/;

const te = new TextEncoder();
const td = new TextDecoder();
const $ = (id) => document.getElementById(id);

const st = {
  identity: null, // { pub, wrapped }
  room: null, // { id, peerPub, verified, secret, pastPeers?, rekey? }
  // Tout ce qui suit ne vit qu'en mémoire, tant que l'app est déverrouillée.
  priv: null, // clé privée
  vault: null, // clé du coffre de l'appareil
  space: null, // { auth, mix } tirés du mot de passe commun
  key: null, // clé de conversation
  pastKeys: [], // clés d'anciens appareils de l'autre, pour relire l'historique
  prefs: { ...DEFAULT_PREFS },
  seq: 0,
  seen: new Set(),
  gone: new Set(), // messages supprimés ou expirés pendant cette session
  timeline: [], // messages dans l'ordre : { id, seq, ts, li, sep, attached, broken, mine }
  attachFrom: 0, // nombre de messages anciens pas encore affichés
  bulk: false, // chargement en masse : on n'affiche qu'à la fin
  items: new Map(), // id du message -> son entrée dans la timeline
  senders: new Map(), // id du message -> clé publique de l'auteur
  blobs: new Map(), // id du message -> id de son fichier sur le relais
  reacts: new Map(), // id du message -> { cléPublique: emoji }
  stories: new Map(), // id -> { m, payload, mine }
  deleted: new Map(), // id d'un message supprimé -> clé publique de son auteur
  pending: new Map(), // id -> bulle « envoi en cours »
  outbox: [], // envois en attente de réseau
  replyTo: null, // { id, from, text }
  streak: { days: {} }, // 'AAAA-MM-JJ' -> { me, them }
  streakDirty: false,
  myState: { typing: false, got: 0, read: 0 }, // got = reçu par l'app, read = vu à l'écran
  peer: null, // { typing, here, avatar, got, read, ts } : dernier état reçu de l'autre
  peerTs: 0,
  typingSentAt: 0,
  lastInputAt: 0,
  stateSentAt: 0,
  maxTheirSeq: 0,
  score: { me: 0, them: 0, created: 0 }, // envois comptés par le relais
  scoreKnown: false,
  live: false, // premier échange avec le relais terminé
  notifiedAt: 0,
  session: 0,
  poll: 0,
  ticking: false,
  again: false,
  halted: false,
  hiddenAt: 0,
  timers: [],
  urls: [],
  galleryUrls: [],
  galleryRun: 0,
  storyUrls: [],
  storyRun: 0,
  viewing: null, // photo ouverte en grand : { buffer, mime, name, url, galleryId? }
  recorder: null,
};

// ---------- utilitaires d'interface ----------

function show(name) {
  for (const id of ['setup', 'unlock', 'pair', 'chat']) $(id).hidden = id !== name;
}

let toastTimer = 0;
function toast(message) {
  const el = $('toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3500);
}

function setStatus(text) { $('status').textContent = text; }

function setComposer(enabled) {
  $('composer').classList.toggle('off', !enabled);
  for (const id of ['text', 'send', 'mic', 'cam', 'file', 'ttl']) $(id).disabled = !enabled;
}

function fmtSize(n) {
  if (n < 1024) return `${n} o`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} Ko`;
  return `${(n / 1024 / 1024).toFixed(1)} Mo`;
}

function fmtTime(ts) {
  return new Date(ts).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
}

const fmtNumber = (n) => n.toLocaleString('fr-FR');
const peerLabel = () => st.prefs.nick || "L'autre personne";
const whoLabel = (pub) => (pub === st.identity.pub ? 'Vous' : peerLabel());
const quiet = (promise) => promise.catch(() => {});

function dayKey(when) {
  const d = new Date(when);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// Renvoie le premier emoji du texte, ou null si ce n'en est pas un.
// Sert à la fois pour l'avatar tapé au clavier et pour celui reçu de l'autre.
function asEmoji(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || text.length > 24) return null;
  const first = typeof Intl.Segmenter === 'function'
    ? [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)][0]?.segment
    : Array.from(text)[0];
  return first && /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(first) ? first : null;
}

// Petits réglages et compteurs gardés sur l'appareil, chiffrés par le coffre.
async function sealJson(label, value) {
  return C.encrypt(st.vault, te.encode(JSON.stringify(value)), `duo/vault/${label}`);
}

async function openJson(label, sealed, fallback) {
  if (!sealed) return fallback;
  try {
    return JSON.parse(td.decode(await C.decrypt(st.vault, sealed.iv, sealed.ct, `duo/vault/${label}`)));
  } catch {
    return fallback;
  }
}

// Bouton à deux appuis : le premier demande confirmation, le second agit.
function confirmButton(btn, label, confirmLabel, action) {
  btn.textContent = label;
  btn.addEventListener('click', async () => {
    if (btn.textContent !== confirmLabel) {
      btn.textContent = confirmLabel;
      setTimeout(() => { btn.textContent = label; }, 4000);
      return;
    }
    btn.textContent = label;
    await action();
  });
}

// ---------- démarrage, création, déverrouillage ----------

async function boot() {
  // Glissée dans le cadre d'une autre page, l'app ne s'ouvre pas : cette page
  // pourrait cacher ce qu'on touche ou ce qu'on tape.
  if (window.top !== window.self) {
    document.body.textContent = "Duo ne s'ouvre pas à l'intérieur d'une autre page. Ouvrez-le directement.";
    return;
  }
  if (!window.isSecureContext || !window.crypto?.subtle) {
    document.body.textContent = "Cette app a besoin d'une connexion sécurisée (HTTPS ou localhost).";
    return;
  }
  st.identity = await S.get('identity');
  st.room = (await S.get('room')) || null;
  show(st.identity ? 'unlock' : 'setup');
}

$('setup-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const pass = $('setup-pass').value;
  const err = $('setup-error');
  err.textContent = '';
  if (pass.length < 6) { err.textContent = 'Le code doit faire au moins 6 caractères.'; return; }
  if (pass !== $('setup-pass2').value) { err.textContent = 'Les deux codes ne sont pas identiques.'; return; }
  try {
    st.identity = await C.createIdentity(pass);
    await S.set('identity', st.identity);
    ({ priv: st.priv, vault: st.vault } = await C.unlockIdentity(st.identity.wrapped, pass));
  } catch {
    err.textContent = "Impossible de créer l'accès sur cet appareil.";
    return;
  }
  $('setup-pass').value = '';
  $('setup-pass2').value = '';
  await afterUnlock();
});

// Après plusieurs codes faux, l'app impose une attente de plus en plus longue.
// Ça freine quelqu'un qui essaie des codes à la main sur le téléphone.
function unlockDelay(count) {
  if (count < UNLOCK_FREE_TRIES) return 0;
  return Math.min(15 * 60, 30 * 2 ** (count - UNLOCK_FREE_TRIES)) * 1000;
}

$('unlock-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('unlock-error');
  err.textContent = '';
  const fails = (await S.get('fails')) || { count: 0, until: 0 };
  const wait = () => Math.ceil((fails.until - Date.now()) / 1000);
  if (fails.until > Date.now()) {
    err.textContent = `Trop d'essais. Réessayez dans ${wait()} s.`;
    return;
  }
  try {
    ({ priv: st.priv, vault: st.vault } = await C.unlockIdentity(
      st.identity.wrapped,
      $('unlock-pass').value,
    ));
  } catch (ex) {
    if (ex.code === 'legacy') {
      err.textContent = "Cet accès vient d'une ancienne version de test. Utilisez « Tout effacer sur cet appareil », puis recréez-le.";
      return;
    }
    fails.count += 1;
    const delay = unlockDelay(fails.count);
    fails.until = delay ? Date.now() + delay : 0;
    await S.set('fails', fails);
    err.textContent = delay ? `Code incorrect. Trop d'essais : réessayez dans ${wait()} s.` : 'Code incorrect.';
    return;
  }
  if (fails.count) await S.set('fails', null);
  $('unlock-pass').value = '';
  await afterUnlock();
});

$('btn-wipe').addEventListener('click', async () => {
  const ok = confirm(
    "Effacer vos clés de cet appareil ? Vous ne pourrez plus lire cette conversation depuis ici. C'est irréversible.",
  );
  if (!ok) return;
  await S.wipe();
  location.replace(location.pathname);
});

async function afterUnlock() {
  const saved = await openJson('prefs', await S.get('prefs'), {});
  st.prefs = {
    nick: typeof saved.nick === 'string' ? saved.nick.slice(0, 24) : '',
    accent: ACCENTS.includes(saved.accent) ? saved.accent : DEFAULT_PREFS.accent,
    avatar: asEmoji(saved.avatar) || DEFAULT_PREFS.avatar,
    sound: saved.sound !== false,
    notify: saved.notify === true,
  };
  applyPrefs();
  if (!st.room) { showPair(); return; }
  st.space = JSON.parse(td.decode(await C.openSecret(st.vault, st.room.secret)));
  A.setAuth(st.space.auth);
  await enterChat();
}

// ---------- espace et mot de passe commun ----------

function invitedRoom() {
  const id = new URLSearchParams(location.hash.slice(1)).get('r');
  return id && ID_RE.test(id) ? id : null;
}

function showPair() {
  const joining = Boolean(invitedRoom());
  $('pair-lead').textContent = joining
    ? "Vous avez été invité. Entrez le mot de passe commun pour rejoindre l'espace."
    : "Créez votre espace. Il sera protégé par un mot de passe commun que l'autre personne devra taper pour vous rejoindre.";
  $('pair-hint').textContent = joining
    ? "C'est le mot de passe que vous avez choisi ensemble, pas votre code secret personnel."
    : "Au moins 8 caractères. Choisissez-le ensemble et dites-le de vive voix : ne l'envoyez jamais par message, et surtout pas avec le lien d'invitation.";
  $('pair-confirm').hidden = joining;
  $('pair-submit').textContent = joining ? "Rejoindre l'espace" : 'Créer notre espace';
  $('pair-error').textContent = '';
  show('pair');
}

const PAIR_ERRORS = {
  bad_password: 'Mot de passe commun incorrect.',
  room_full: 'Cet espace est déjà complet : deux appareils y sont déjà associés.',
  too_many_attempts: "Trop d'essais. Attendez une minute avant de réessayer.",
  removed: "Cet appareil a été retiré de l'espace.",
  closed: "Ce relais est réservé à un autre espace. Impossible d'en créer un nouveau.",
};

$('pair-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('pair-error');
  const btn = $('pair-submit');
  err.textContent = '';
  const invited = invitedRoom();
  const pass = $('pair-pass').value.trim();
  if (pass.length < 8) { err.textContent = 'Le mot de passe doit faire au moins 8 caractères.'; return; }
  if (!invited && pass !== $('pair-pass2').value.trim()) {
    err.textContent = 'Les deux mots de passe ne sont pas identiques.';
    return;
  }
  btn.disabled = true;
  try {
    const id = invited || C.randomId();
    const space = await C.spaceSecrets(pass, id);
    await A.join(id, st.identity.pub, space.auth);
    // Le mot de passe lui-même n'est pas gardé : seuls ses dérivés le sont,
    // chiffrés par le coffre de l'appareil.
    const secret = await C.sealSecret(st.vault, te.encode(JSON.stringify(space)));
    st.room = { id, peerPub: null, verified: false, secret };
    await S.set('room', st.room);
    await S.cacheClear();
    st.space = space;
    A.setAuth(space.auth);
    history.replaceState(null, '', location.pathname);
  } catch (ex) {
    err.textContent = PAIR_ERRORS[ex.code]
      || (invited ? "Impossible de rejoindre l'espace pour le moment." : "Impossible de créer l'espace pour le moment.");
    return;
  } finally {
    btn.disabled = false;
  }
  $('pair-pass').value = '';
  $('pair-pass2').value = '';
  await enterChat();
});

// ---------- fil de la discussion ----------
// Tous les messages sont traités (réactions, flammes, accusés…), mais seuls
// les plus récents sont posés dans la page. Les plus anciens se chargent à la
// demande, pour que l'ouverture reste rapide même avec un long historique.

const earlierRow = document.createElement('li');
earlierRow.className = 'earlier';
const earlierBtn = document.createElement('button');
earlierBtn.type = 'button';
earlierBtn.textContent = 'Voir les messages précédents';
earlierBtn.addEventListener('click', loadEarlier);
earlierRow.append(earlierBtn);

// Quand la zone des messages change de taille (clavier du téléphone, bandeau
// qui apparaît), elle reste calée en bas si elle l'était déjà.
let pinned = true;
{
  const list = $('messages');
  list.addEventListener('scroll', () => {
    pinned = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
  }, { passive: true });
  new ResizeObserver(() => { if (pinned) list.scrollTop = list.scrollHeight; }).observe(list);
}

function dayLabel(ts) {
  const key = dayKey(ts);
  if (key === dayKey(Date.now())) return "Aujourd'hui";
  if (key === dayKey(Date.now() - 86400000)) return 'Hier';
  return new Date(ts).toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' });
}

function makeSep(ts) {
  const li = document.createElement('li');
  li.className = 'day-sep';
  li.textContent = dayLabel(ts);
  return li;
}

function refreshEarlier() {
  const list = $('messages');
  if (st.attachFrom > 0) {
    if (earlierRow.parentNode !== list) list.prepend(earlierRow);
  } else {
    earlierRow.remove();
  }
}

function resetView() {
  st.seq = 0;
  st.seen.clear();
  st.gone.clear();
  st.timeline = [];
  st.attachFrom = 0;
  st.bulk = false;
  st.items.clear();
  st.senders.clear();
  st.blobs.clear();
  st.reacts.clear();
  st.stories.clear();
  st.deleted.clear();
  st.pending.clear();
  st.maxTheirSeq = 0;
  st.timers.forEach(clearTimeout);
  st.timers = [];
  st.urls.forEach((u) => URL.revokeObjectURL(u));
  st.urls = [];
  mediaObserver.disconnect();
  $('messages').replaceChildren();
  setReply(null);
  refreshStoryButton();
}

function addEntry(entry) {
  st.timeline.push(entry);
  if (entry.id) st.items.set(entry.id, entry);
  if (st.bulk) { st.attachFrom = st.timeline.length; return; }
  attachTail(entry);
}

function attachTail(entry) {
  const list = $('messages');
  const index = st.timeline.length - 1;
  const prev = st.timeline[index - 1];
  const nearBottom = pinned || list.scrollHeight - list.scrollTop - list.clientHeight < 160;
  if (!prev || !prev.attached) st.attachFrom = index;
  if (!prev || !prev.attached || dayKey(prev.ts) !== dayKey(entry.ts)) entry.sep = makeSep(entry.ts);
  // Les bulles « envoi en cours » restent toujours tout en bas.
  const before = list.querySelector('.pending');
  if (entry.sep) list.insertBefore(entry.sep, before);
  list.insertBefore(entry.li, before);
  entry.attached = true;
  // On ne ramène pas en bas quelqu'un qui est remonté lire l'historique.
  if (entry.mine || nearBottom) list.scrollTop = list.scrollHeight;
}

function attachRange(start, end) {
  const frag = document.createDocumentFragment();
  let prev = null;
  for (let i = start; i < end; i++) {
    const entry = st.timeline[i];
    if (!prev || dayKey(prev.ts) !== dayKey(entry.ts)) {
      entry.sep = makeSep(entry.ts);
      frag.append(entry.sep);
    }
    frag.append(entry.li);
    entry.attached = true;
    prev = entry;
  }
  return { frag, last: prev };
}

function endBulk() {
  st.bulk = false;
  const list = $('messages');
  const start = Math.max(0, st.timeline.length - WINDOW);
  st.attachFrom = start;
  list.insertBefore(attachRange(start, st.timeline.length).frag, list.querySelector('.pending'));
  refreshEarlier();
  list.scrollTop = list.scrollHeight;
}

function loadEarlier() {
  const list = $('messages');
  const end = st.attachFrom;
  const start = Math.max(0, end - WINDOW);
  if (start === end) return;
  const before = list.scrollHeight;
  const { frag, last } = attachRange(start, end);
  // Le premier message déjà affiché n'a plus besoin de son séparateur si le
  // morceau ajouté se termine le même jour.
  const next = st.timeline[end];
  if (next?.sep && last && dayKey(last.ts) === dayKey(next.ts)) {
    next.sep.remove();
    next.sep = null;
  }
  earlierRow.after(frag);
  st.attachFrom = start;
  refreshEarlier();
  list.scrollTop += list.scrollHeight - before; // la vue ne saute pas
}

function removeEntry(entry) {
  const index = st.timeline.indexOf(entry);
  if (index < 0) return;
  st.timeline.splice(index, 1);
  if (entry.id) st.items.delete(entry.id);
  if (!entry.attached) {
    st.attachFrom -= 1;
    refreshEarlier(); // plus rien à charger : le bouton disparaît
    return;
  }
  const next = st.timeline[index];
  if (entry.sep) {
    // Le séparateur du jour passe au message suivant s'il est du même jour.
    if (next?.attached && !next.sep && dayKey(next.ts) === dayKey(entry.ts)) next.sep = entry.sep;
    else entry.sep.remove();
  }
  entry.li.remove();
}

// ---------- discussion ----------

async function enterChat() {
  st.session += 1;
  const session = st.session;
  st.halted = false;
  st.live = false;
  st.scoreKnown = false;
  st.outbox = [];
  st.peer = null;
  st.peerTs = 0;
  st.key = null;
  st.pastKeys = [];
  st.myState = { typing: false, got: 0, read: 0 };
  resetView();
  $('invite').hidden = true;
  $('verify').hidden = true;
  $('alarm').hidden = true;
  $('removed').hidden = true;
  $('gone').hidden = true;
  $('btn-code').hidden = true;
  $('presence').hidden = true;
  $('invite-link').value = `${location.origin}${location.pathname}#r=${st.room.id}`;
  setComposer(false);
  setStatus('Connexion…');
  show('chat');

  await loadWallpaper();
  const streak = await openJson('streak', await S.get('streak'), null);
  if (session !== st.session) return;
  st.streak = streak && typeof streak.days === 'object' && streak.days ? streak : { days: {} };
  st.streakDirty = false;
  refreshFlame();

  // Les clés se recalculent sans réseau : l'historique en cache est lisible
  // même hors ligne.
  const me = st.identity.pub;
  const mix = C.fromB64(st.space.mix);
  for (const pub of st.room.pastPeers || []) {
    try { st.pastKeys.push(await C.deriveRoomKey(st.priv, me, pub, st.room.id, mix)); } catch { /* clé inutilisable */ }
  }
  await ensureKey();
  if (session !== st.session) return;
  await replayCache(session);
  if (session !== st.session) return;
  tick();
}

// Calcule la clé de conversation dès que la clé de l'autre est connue.
async function ensureKey() {
  if (st.key || !st.room.peerPub) return;
  st.key = await C.deriveRoomKey(
    st.priv,
    st.identity.pub,
    st.room.peerPub,
    st.room.id,
    C.fromB64(st.space.mix),
  );
  // Tant que le code de sécurité n'a pas été comparé, on peut lire mais pas
  // écrire : c'est la seule protection si quelqu'un a intercepté le lien
  // d'invitation et le mot de passe commun.
  setComposer(st.room.verified);
  $('btn-code').hidden = false;
  if (!st.room.verified) await showVerify();
}

async function replayCache(session) {
  if (!st.key && !st.pastKeys.length) return;
  const now = Date.now();
  const cached = (await S.cacheAll()).sort((a, b) => a.seq - b.seq);
  quiet(S.cacheDelete(cached.filter((m) => m.exp && m.exp <= now).map((m) => m.seq)));
  if (session !== st.session || !cached.length) return;
  st.bulk = true;
  for (const m of cached) {
    await processEnvelope(m);
    if (session !== st.session) return;
    st.seq = Math.max(st.seq, m.seq);
  }
  endBulk();
  refreshReadMarks();
}

async function tick() {
  if (st.ticking) { st.again = true; return; }
  if (!st.priv || st.halted) return;
  st.ticking = true;
  clearTimeout(st.poll);
  const session = st.session;
  try {
    await flushOutbox(session);
    if (session !== st.session) return;
    const res = await A.fetchMessages(st.room.id, st.seq);
    if (session !== st.session) return;

    // Espace effacé du relais : on s'arrête avant de toucher au cache, pour
    // que l'historique gardé sur cet appareil reste lisible.
    if (Array.isArray(res.members) && !res.members.length) await handleMembers(res.members);

    // Le relais a moins de messages que notre cache : il a été réinitialisé.
    if (Number.isFinite(res.seq) && res.seq < st.seq) {
      await S.cacheClear();
      if (session === st.session) resetView();
      return;
    }

    readScore(res);
    await handleMembers(res.members);
    if (session !== st.session) return;

    if (st.key || st.pastKeys.length) {
      const bulk = st.attachFrom === st.timeline.length && res.messages.length > WINDOW;
      if (bulk) st.bulk = true;
      for (const m of res.messages) {
        await processEnvelope(m);
        if (session !== st.session) return;
        st.seq = Math.max(st.seq, m.seq);
      }
      if (bulk) endBulk();
      const keep = res.messages.filter((m) => !st.gone.has(m.id));
      if (keep.length) quiet(S.cachePut(keep));
    }

    if (st.key) {
      await handleStates(res);
      if (session !== st.session) return;
      markRead();
      if (Date.now() - st.stateSentAt > HEARTBEAT_MS) publishState();
    }
    await saveStreak();
    if (session !== st.session) return;
    refreshFlame();
    st.live = true;
    if (st.key) setStatus(st.outbox.length ? 'Envoi en attente…' : 'Chiffré de bout en bout');
  } catch {
    if (session === st.session && !st.halted) setStatus('Hors ligne, nouvelle tentative…');
  } finally {
    st.ticking = false;
    if (session === st.session && st.priv && !st.halted) {
      if (st.again) {
        st.again = false;
        tick();
      } else {
        st.poll = setTimeout(tick, document.hidden ? POLL_HIDDEN_MS : POLL_MS);
      }
    } else {
      st.again = false;
    }
  }
}

async function handleMembers(list) {
  const me = st.identity.pub;
  let members = list;
  if (!members.length) {
    // L'espace n'existe plus sur le relais (effacé). On ne le recrée surtout
    // pas tout seul : il prendrait la place d'un espace créé ailleurs.
    st.halted = true;
    st.key = null;
    setComposer(false);
    $('gone').hidden = false;
    $('presence').hidden = true;
    setStatus('Espace introuvable');
    throw new Error('room gone');
  }
  if (!members.includes(me)) {
    try {
      members = (await A.join(st.room.id, me, st.space.auth)).members;
    } catch (err) {
      if (err.code === 'removed') {
        // L'autre personne a associé un nouvel appareil à la place de celui-ci.
        st.halted = true;
        st.key = null;
        setComposer(false);
        $('removed').hidden = false;
        $('presence').hidden = true;
        setStatus('Appareil retiré');
      }
      throw err;
    }
  }

  const other = members.find((m) => m !== me);
  if (!other) {
    $('invite').hidden = false;
    setStatus("En attente de l'autre personne");
    return;
  }
  $('invite').hidden = true;

  if (!st.room.peerPub) {
    // Première rencontre (ou nouvel appareil) : on mémorise sa clé.
    st.room.peerPub = other;
    await S.set('room', st.room);
  }
  if (other !== st.room.peerPub) {
    st.halted = true;
    st.key = null;
    setComposer(false);
    $('alarm').hidden = false;
    setStatus('Envoi bloqué');
    throw new Error('peer key changed');
  }
  await ensureKey();
  if (st.room.rekey && st.key) {
    // Après un changement d'appareil, un repère marque le point à partir
    // duquel le nouvel appareil peut lire.
    st.room.rekey = false;
    await S.set('room', st.room);
    quiet(sendPayload({ t: 'rekey' }, 0, { silent: true }));
  }
}

async function showVerify() {
  $('verify-code').textContent = await C.safetyCode(st.identity.pub, st.room.peerPub);
  $('verify-ok').hidden = st.room.verified;
  // Pas encore vérifié : le bandeau ne peut pas être fermé sans répondre.
  $('verify-close').hidden = !st.room.verified;
  $('verify-pending').hidden = st.room.verified;
  $('verify').hidden = false;
}

$('btn-code').addEventListener('click', () => { closeSettings(); showVerify(); });
$('verify-close').addEventListener('click', () => { $('verify').hidden = true; });
$('verify-ok').addEventListener('click', async () => {
  st.room.verified = true;
  await S.set('room', st.room);
  $('verify').hidden = true;
  setComposer(Boolean(st.key));
  toast('Code vérifié. Vous pouvez écrire.');
});

$('invite-copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('invite-link').value);
    toast('Lien copié.');
  } catch {
    $('invite-link').select();
    toast('Sélectionné : copiez-le à la main.');
  }
});

// ---------- présence, « en train d'écrire », accusés ----------
// Chacun publie un petit état chiffré que le relais écrase à chaque envoi.
// Il porte aussi la présence : « je suis dans la discussion », renvoyée toutes
// les quelques secondes tant que l'app est à l'écran, et mon avatar.

async function publishState(leaving = false) {
  // Rien ne part avant la confirmation du code de sécurité, pas même la
  // présence, l'avatar ou les accusés de lecture : l'autre appareil n'est
  // peut-être pas celui qu'on croit.
  if (!canWrite()) return;
  // Tout est capturé d'emblée : au verrouillage, ces valeurs sont effacées
  // juste après l'appel.
  const key = st.key;
  const room = st.room.id;
  const auth = st.space.auth;
  const from = st.identity.pub;
  const now = Date.now();
  st.stateSentAt = now;
  const state = {
    ...st.myState,
    // Plus de frappe depuis quelques secondes : on n'écrit plus, même si du
    // texte reste dans la zone de saisie.
    typing: !leaving && st.myState.typing && now - st.lastInputAt < TYPING_IDLE_MS,
    here: !leaving && !document.hidden,
    avatar: st.prefs.avatar,
  };
  try {
    const { iv, ct } = await C.encrypt(key, te.encode(JSON.stringify(state)), `${room}|state|${from}`);
    await A.postState(room, { from, iv, ct: C.toB64(ct) }, auth);
  } catch {
    // Sans gravité : l'état repartira au prochain changement.
  }
}

async function handleStates(res) {
  const raw = res.states?.[st.room.peerPub];
  if (raw && raw.ts !== st.peerTs) {
    st.peerTs = raw.ts;
    try {
      const plain = await C.decrypt(
        st.key,
        raw.iv,
        C.fromB64(raw.ct),
        `${st.room.id}|state|${st.room.peerPub}`,
      );
      const data = JSON.parse(td.decode(plain));
      const read = Number(data.read) || 0;
      st.peer = {
        typing: Boolean(data.typing),
        here: Boolean(data.here),
        avatar: asEmoji(data.avatar) || AVATARS[0],
        read,
        got: Math.max(Number(data.got) || 0, read), // un message vu a forcément été reçu
        ts: raw.ts,
      };
    } catch {
      // État illisible : on garde le précédent.
    }
  }
  const age = st.peer ? res.now - st.peer.ts : Infinity;
  const typing = Boolean(st.peer?.typing) && age < TYPING_STALE_MS;
  // Sans nouvelles depuis trop longtemps (app fermée, réseau coupé) : absent.
  const here = Boolean(st.peer?.here) && age < PRESENCE_STALE_MS;
  if (typing || here) {
    $('presence-avatar').textContent = st.peer.avatar;
    $('typing').textContent = typing ? `${peerLabel()} est en train d'écrire…` : `${peerLabel()} est là`;
  }
  $('presence').hidden = !(typing || here);
  refreshReadMarks();
}

function setTyping(on) {
  const now = Date.now();
  if (on) st.lastInputAt = now;
  if (on) {
    if (st.myState.typing && now - st.typingSentAt < TYPING_RESEND_MS) return;
  } else if (!st.myState.typing) {
    return;
  }
  st.myState.typing = on;
  st.typingSentAt = now;
  publishState();
}

// Je signale ce que mon app a reçu (« remis ») et, seulement si elle est
// réellement à l'écran, ce que j'ai vu.
function markRead() {
  let changed = false;
  if (st.maxTheirSeq > st.myState.got) { st.myState.got = st.maxTheirSeq; changed = true; }
  if (!document.hidden && st.maxTheirSeq > st.myState.read) { st.myState.read = st.maxTheirSeq; changed = true; }
  if (changed) publishState();
}

// Coches sous chacun de mes messages :
// ✓ envoyé, ✓✓ remis sur l'autre appareil, ✓✓ en couleur vu.
function refreshReadMarks() {
  const got = st.peer?.got || 0;
  const read = st.peer?.read || 0;
  for (const li of document.querySelectorAll('#messages .msg.mine:not(.pending)')) {
    const seq = Number(li.dataset.seq);
    const label = seq <= read ? 'Vu' : seq <= got ? 'Remis' : 'Envoyé';
    const el = li.querySelector('.receipt');
    if (!el) continue;
    el.textContent = label === 'Envoyé' ? '✓' : '✓✓';
    el.classList.toggle('seen', label === 'Vu');
    el.title = label;
    el.setAttribute('aria-label', label);
  }
}

// ---------- son et notification à l'arrivée d'un message ----------
// Uniquement quand l'app est en arrière-plan. Le texte de la notification ne
// révèle jamais le contenu du message.

let audioCtx = null;

function beep() {
  try {
    audioCtx ||= new (window.AudioContext || window.webkitAudioContext)();
    const t = audioCtx.currentTime;
    for (const [freq, at] of [[660, 0], [880, 0.12]]) {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.frequency.value = freq;
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      gain.gain.setValueAtTime(0.0001, t + at);
      gain.gain.exponentialRampToValueAtTime(0.15, t + at + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + at + 0.18);
      osc.start(t + at);
      osc.stop(t + at + 0.2);
    }
  } catch {
    // Pas de son sur cet appareil : sans gravité.
  }
}

function notifyIncoming() {
  if (!document.hidden || Date.now() - st.notifiedAt < 2000) return;
  st.notifiedAt = Date.now();
  if (st.prefs.sound) beep();
  try { navigator.vibrate?.(80); } catch { /* vibration indisponible */ }
  if (st.prefs.notify && 'Notification' in window && Notification.permission === 'granted') {
    try {
      const note = new Notification('Duo', { body: 'Nouveau message', icon: 'icon-192.png', tag: 'duo' });
      note.onclick = () => { window.focus(); note.close(); };
    } catch {
      // Certains navigateurs n'autorisent les notifications que pour une app installée.
    }
  }
}

// ---------- flammes ----------
// Un jour compte quand vous avez tous les deux envoyé quelque chose.
// Le compteur est tenu sur l'appareil, car les messages éphémères
// disparaissent du relais.

function noteActivity(ts, mine) {
  const key = dayKey(ts);
  const day = st.streak.days[key] || (st.streak.days[key] = {});
  const who = mine ? 'me' : 'them';
  if (day[who]) return;
  day[who] = true;
  st.streakDirty = true;
}

async function saveStreak() {
  if (!st.streakDirty) return;
  st.streakDirty = false;
  const oldest = dayKey(Date.now() - STREAK_KEEP_DAYS * 86400000);
  for (const key of Object.keys(st.streak.days)) if (key < oldest) delete st.streak.days[key];
  await S.set('streak', await sealJson('streak', st.streak));
}

function streakCount() {
  const full = (d) => {
    const day = st.streak.days[dayKey(d)];
    return Boolean(day && day.me && day.them);
  };
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  // Aujourd'hui pas encore validé : la série tient tant qu'hier l'était.
  if (!full(d)) d.setDate(d.getDate() - 1);
  let n = 0;
  while (full(d)) { n += 1; d.setDate(d.getDate() - 1); }
  return n;
}

function refreshFlame() {
  const n = streakCount();
  const el = $('flame');
  el.hidden = n < 1;
  el.textContent = `🔥 ${n}`;
  el.title = n > 1 ? `${n} jours d'affilée` : "1 jour d'affilée";
}

// ---------- profil de la conversation et score ----------
// Le score est le nombre total d'envois des deux personnes. C'est le relais
// qui compte, pour que les deux appareils voient exactement le même chiffre,
// y compris pour les messages éphémères déjà disparus. Il ne voit toujours
// que des envois chiffrés : il sait combien, jamais quoi.

function readScore(res) {
  const counts = res.counts && typeof res.counts === 'object' ? res.counts : {};
  let me = 0;
  let them = 0;
  for (const [pub, n] of Object.entries(counts)) {
    const value = Math.max(0, Math.floor(Number(n) || 0));
    if (pub === st.identity.pub) me += value;
    else them += value;
  }
  const before = st.score.me + st.score.them;
  const total = me + them;
  if (st.scoreKnown && total > before) {
    const reached = MILESTONES.filter((m) => before < m && m <= total).at(-1);
    if (reached) toast(`🏆 Palier atteint : ${fmtNumber(reached)} !`);
  }
  st.scoreKnown = true;
  st.score = { me, them, created: Number(res.created) || 0 };
  if (!$('profile').hidden) refreshProfile();
}

function refreshProfile() {
  const { me, them, created } = st.score;
  const total = me + them;
  const flames = streakCount();
  const reached = MILESTONES.filter((m) => m <= total).at(-1) || 0;
  const next = MILESTONES.find((m) => m > total);
  $('profile-me').textContent = st.prefs.avatar;
  $('profile-them').textContent = st.peer?.avatar || '❔';
  $('profile-names').textContent = `Vous et ${st.prefs.nick || "l'autre personne"}`;
  $('profile-score').textContent = fmtNumber(total);
  $('profile-mine').textContent = fmtNumber(me);
  $('profile-theirs').textContent = fmtNumber(them);
  $('profile-theirs-label').textContent = `envoyés par ${st.prefs.nick || "l'autre"}`;
  $('profile-flame').textContent = `🔥 ${flames}`;
  $('profile-flame-label').textContent = flames > 1 ? "jours d'affilée" : "jour d'affilée";
  $('profile-level').textContent = reached ? `🏆 Palier ${fmtNumber(reached)} atteint` : 'Aucun palier pour l\'instant';
  $('profile-progress').hidden = !next;
  if (next) {
    $('profile-progress').value = (total - reached) / (next - reached);
    $('profile-next').textContent = `Encore ${fmtNumber(next - total)} avant le palier ${fmtNumber(next)}.`;
  } else {
    $('profile-next').textContent = 'Tous les paliers sont atteints.';
  }
  $('profile-since').textContent = created
    ? `Ensemble sur Duo depuis le ${new Date(created).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' })}.`
    : '';
}

function openProfile() {
  if (!st.vault) return;
  refreshProfile();
  $('profile').hidden = false;
}

function closeProfile() { $('profile').hidden = true; }

$('btn-profile').addEventListener('click', openProfile);
$('profile-close').addEventListener('click', closeProfile);

// ---------- réception des messages ----------

// Essaie la clé actuelle, puis celles d'anciens appareils de l'autre personne.
async function decryptAny(iv, ct, aad) {
  for (const key of [st.key, ...st.pastKeys]) {
    if (!key) continue;
    try {
      return await C.decrypt(key, iv, ct, aad);
    } catch {
      // Mauvaise clé : on essaie la suivante.
    }
  }
  throw new Error('undecryptable');
}

async function openEnvelope(m) {
  try {
    const plain = await decryptAny(m.iv, C.fromB64(m.ct), `${st.room.id}|${m.id}|${m.from}`);
    const payload = JSON.parse(td.decode(plain));
    return payload && typeof payload === 'object' ? payload : null;
  } catch {
    return null;
  }
}

function previewOf(payload) {
  if (payload.t === 'text') return String(payload.body).replace(/\s+/g, ' ').slice(0, 80);
  const kind = mediaKind(String(payload.mime || ''));
  if (kind === 'image') return '📷 Photo';
  if (kind === 'video') return '🎥 Vidéo';
  if (kind === 'audio') return '🎤 Message vocal';
  return `📎 ${String(payload.name || 'Fichier').slice(0, 60)}`;
}

async function processEnvelope(m) {
  if (st.seen.has(m.id)) return;
  st.seen.add(m.id);
  if (m.exp && m.exp <= Date.now()) { st.gone.add(m.id); return; }
  // Déjà supprimé par son auteur : il ne revient pas, même si le relais le
  // renvoie plus tard sous un autre numéro.
  if (st.deleted.get(m.id) === m.from) { st.gone.add(m.id); return; }

  const mine = m.from === st.identity.pub;
  const payload = await openEnvelope(m);

  // Le message est arrivé au relais : sa bulle « envoi en cours » s'efface.
  const pending = st.pending.get(m.id);
  if (pending) { pending.remove(); st.pending.delete(m.id); }

  // Les envois techniques ne sont pas des bulles.
  if (payload?.t === 'react') {
    applyReaction(String(payload.target), m.from, String(payload.emoji || ''));
    return;
  }
  if (payload?.t === 'delete') {
    // On ne supprime que les messages de celui qui le demande. L'ordre reste
    // dans le cache : il vaut donc aussi après un verrouillage.
    const target = String(payload.target);
    st.deleted.set(target, m.from);
    if (st.senders.get(target) === m.from) removeMessage(target);
    return;
  }
  if (payload?.t === 'rekey') { handleRekey(m); return; }

  st.senders.set(m.id, m.from);
  if (!mine) st.maxTheirSeq = Math.max(st.maxTheirSeq, m.seq);
  if (payload) noteActivity(m.ts, mine);
  if (payload && !mine && st.live) notifyIncoming();
  if (payload?.t === 'file' && ID_RE.test(String(payload.blob))) st.blobs.set(m.id, payload.blob);
  if (m.exp) st.timers.push(setTimeout(() => removeMessage(m.id), m.exp - Date.now()));

  if (payload?.t === 'file' && payload.story) {
    addStory(m, payload, mine);
    return;
  }

  addEntry({
    id: m.id,
    seq: m.seq,
    ts: m.ts,
    li: buildMessage(m, payload, mine),
    sep: null,
    attached: false,
    broken: !payload,
    mine,
  });
  renderReactions(m.id);
}

function buildMessage(m, payload, mine) {
  const li = document.createElement('li');
  li.className = `msg ${mine ? 'mine' : 'theirs'}`;
  li.dataset.seq = m.seq;
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  const body = document.createElement('div');
  body.className = 'body';

  if (!payload) {
    li.classList.add('broken');
    body.textContent = 'Message illisible.';
  } else {
    const quote = buildQuote(payload.re);
    if (quote) bubble.append(quote);
    if (payload.t === 'text') body.textContent = String(payload.body);
    else if (payload.t === 'file') renderFile(body, payload);
    else body.textContent = 'Type de message inconnu.';
  }
  bubble.append(body);

  const reacts = document.createElement('div');
  reacts.className = 'reacts';
  reacts.hidden = true;

  const meta = document.createElement('div');
  meta.className = 'meta';
  const time = document.createElement('span');
  time.textContent = fmtTime(m.ts) + (m.exp ? ' · éphémère' : '');
  meta.append(time);
  if (mine) {
    const receipt = document.createElement('span');
    receipt.className = 'receipt';
    receipt.setAttribute('role', 'img');
    receipt.textContent = '✓';
    receipt.title = 'Envoyé';
    meta.append(receipt);
  }
  if (payload) meta.append(actionButton(li, m, payload, mine));

  li.append(bubble, reacts, meta);
  return li;
}

// Citation du message auquel on répond. Le texte cité voyage dans la réponse,
// donc il reste visible même si l'original a disparu.
function buildQuote(re) {
  if (!re || typeof re !== 'object' || typeof re.text !== 'string') return null;
  const quote = document.createElement('button');
  quote.type = 'button';
  quote.className = 'quote';
  const who = document.createElement('strong');
  who.textContent = whoLabel(String(re.from));
  const text = document.createElement('span');
  text.textContent = re.text.slice(0, 120);
  quote.append(who, text);
  quote.addEventListener('click', () => {
    const target = st.items.get(String(re.id));
    if (!target?.attached) { toast("Le message d'origine n'est pas affiché."); return; }
    target.li.scrollIntoView({ block: 'center', behavior: 'smooth' });
    target.li.classList.add('flash');
    setTimeout(() => target.li.classList.remove('flash'), 1200);
  });
  return quote;
}

async function loadBlob(payload) {
  if (!ID_RE.test(String(payload.blob))) throw new Error('bad blob id');
  const ct = await A.getBlob(st.room.id, payload.blob);
  return decryptAny(payload.iv, ct, `${st.room.id}|blob`);
}

function objectUrl(buffer, mime, list = st.urls) {
  const type = MEDIA_RE.test(mime) ? mime : 'application/octet-stream';
  const url = URL.createObjectURL(new Blob([buffer], { type }));
  list.push(url);
  return url;
}

function mediaKind(mime) {
  return MEDIA_RE.test(mime) ? mime.split('/')[0] : 'other';
}

// Construit l'élément <img>, <video> ou <audio> d'un fichier déchiffré.
function mediaElement(kind, buffer, mime, name, urls) {
  const url = objectUrl(buffer, mime, urls);
  let el;
  if (kind === 'image') {
    el = document.createElement('img');
    el.alt = name;
    el.tabIndex = 0;
    el.setAttribute('role', 'button');
    const zoom = () => openViewer({ buffer, mime, name, url });
    el.addEventListener('click', zoom);
    el.addEventListener('keydown', (e) => { if (e.key === 'Enter') zoom(); });
  } else {
    el = document.createElement(kind);
    el.controls = true;
    el.playsInline = true;
    el.setAttribute('controlsList', 'nodownload');
  }
  el.src = url;
  return el;
}

// Les photos et les vocaux ne sont téléchargés que lorsqu'ils approchent de
// l'écran, pas tous d'un coup à l'ouverture.
const mounts = new WeakMap();
const mediaObserver = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    mediaObserver.unobserve(entry.target);
    mounts.get(entry.target)?.();
    mounts.delete(entry.target);
  }
}, { root: $('messages'), rootMargin: '400px 0px' });

function renderFile(body, payload) {
  const name = String(payload.name || 'fichier');
  const mime = String(payload.mime || '');
  const kind = mediaKind(mime);
  const label = `${name} (${fmtSize(Number(payload.size) || 0)})`;
  const session = st.session;

  const fail = () => { body.textContent = `Fichier indisponible : ${name}`; };

  const mount = async () => {
    const buffer = await loadBlob(payload);
    if (session !== st.session) return;
    const el = mediaElement(kind, buffer, mime, name, st.urls);
    // Si la vue était en bas avant que l'image prenne sa place, elle y reste.
    // Sinon (on relit l'historique), on ne la déplace pas.
    const list = $('messages');
    const atBottom = pinned || list.scrollHeight - list.scrollTop - list.clientHeight < 200;
    if (atBottom) el.addEventListener('load', () => { list.scrollTop = list.scrollHeight; });
    body.replaceChildren(el);
  };

  if (kind === 'image' || kind === 'audio') {
    body.textContent = kind === 'image' ? '📷 Photo' : '🎤 Message vocal';
    body.classList.add('lazy');
    mounts.set(body, () => { body.classList.remove('lazy'); mount().catch(fail); });
    mediaObserver.observe(body);
    return;
  }

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.textContent = kind === 'video' ? `Lire la vidéo ${label}` : `Télécharger ${label}`;
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try {
      if (kind === 'video') {
        await mount();
      } else {
        const a = document.createElement('a');
        a.href = objectUrl(await loadBlob(payload), mime);
        a.download = name;
        a.click();
        btn.disabled = false;
      }
    } catch {
      fail();
    }
  });
  body.replaceChildren(btn);
}

// Fait disparaître un message partout sur cet appareil : écran, story, cache.
function removeMessage(id) {
  st.gone.add(id);
  const story = st.stories.get(id);
  if (story) {
    st.stories.delete(id);
    quiet(S.cacheDelete([story.m.seq]));
    refreshStoryButton();
    if (!$('story').hidden) openStory();
  }
  const entry = st.items.get(id);
  if (entry) {
    removeEntry(entry);
    quiet(S.cacheDelete([entry.seq]));
  }
  st.reacts.delete(id);
  st.senders.delete(id);
  st.blobs.delete(id);
  if (st.replyTo?.id === id) setReply(null);
}

// Repère posé après un changement d'appareil. Le nouvel appareil ne peut pas
// lire ce qui précède : on remplace ces messages illisibles par une note.
function handleRekey(m) {
  const unreadable = st.timeline.filter((e) => e.broken && e.seq < m.seq);
  for (const entry of unreadable) removeEntry(entry);
  quiet(S.cacheDelete(unreadable.map((e) => e.seq)));
  const li = document.createElement('li');
  li.className = 'system';
  li.textContent = "Nouvel appareil associé. Les messages précédents ne sont lisibles que sur l'appareil qui les avait déjà.";
  addEntry({ id: null, seq: m.seq, ts: m.ts, li, sep: null, attached: false, broken: false, mine: false });
}

// ---------- actions sur un message : réagir, répondre, supprimer ----------

function applyReaction(target, from, emoji) {
  if (emoji && !REACTIONS.includes(emoji)) return;
  const current = st.reacts.get(target) || {};
  if (emoji) current[from] = emoji;
  else delete current[from];
  st.reacts.set(target, current);
  renderReactions(target);
}

function renderReactions(id) {
  const entry = st.items.get(id);
  if (!entry) return;
  const box = entry.li.querySelector('.reacts');
  if (!box) return;
  const entries = Object.entries(st.reacts.get(id) || {});
  box.replaceChildren(...entries.map(([who, emoji]) => {
    const chip = document.createElement('span');
    chip.className = 'chip';
    chip.textContent = emoji;
    chip.title = who === st.identity.pub ? 'Votre réaction' : `Réaction de ${peerLabel()}`;
    return chip;
  }));
  box.hidden = entries.length === 0;
}

function actionButton(li, m, payload, mine) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'react-btn';
  btn.textContent = '🙂';
  btn.setAttribute('aria-label', 'Réagir, répondre ou supprimer');
  btn.addEventListener('click', () => {
    const open = li.querySelector('.picker');
    if (open) { open.remove(); return; }
    document.querySelector('#messages .picker')?.remove();
    const picker = document.createElement('div');
    picker.className = 'picker';

    const emojis = document.createElement('div');
    emojis.className = 'picker-row';
    const current = (st.reacts.get(m.id) || {})[st.identity.pub];
    for (const emoji of REACTIONS) {
      const choice = document.createElement('button');
      choice.type = 'button';
      choice.textContent = emoji;
      choice.setAttribute('aria-pressed', String(emoji === current));
      choice.addEventListener('click', async () => {
        picker.remove();
        try {
          // Choisir la même réaction une seconde fois la retire.
          await sendPayload({ t: 'react', target: m.id, emoji: emoji === current ? '' : emoji }, 0);
        } catch {
          toast("Échec de l'envoi de la réaction.");
        }
      });
      emojis.append(choice);
    }

    const acts = document.createElement('div');
    acts.className = 'picker-row acts';
    const reply = document.createElement('button');
    reply.type = 'button';
    reply.textContent = 'Répondre';
    reply.addEventListener('click', () => {
      picker.remove();
      setReply({ id: m.id, from: m.from, text: previewOf(payload) });
      $('text').focus();
    });
    acts.append(reply);
    if (mine) {
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'danger';
      confirmButton(del, 'Supprimer', 'Confirmer', () => { picker.remove(); return deleteMessage(m.id); });
      acts.append(del);
    }

    picker.append(emojis, acts);
    li.append(picker);
    const list = $('messages');
    if (li === list.lastElementChild) list.scrollTop = list.scrollHeight;
  });
  return btn;
}

function setReply(reply) {
  st.replyTo = reply;
  $('reply-bar').hidden = !reply;
  if (!reply) return;
  $('reply-who').textContent = `Réponse à ${whoLabel(reply.from).toLowerCase()}`;
  $('reply-preview').textContent = reply.text;
}

$('reply-cancel').addEventListener('click', () => setReply(null));

// Supprime un de mes messages pour nous deux : un ordre chiffré le retire des
// deux appareils, puis le relais efface le message et son fichier.
async function deleteMessage(id) {
  const blob = st.blobs.get(id);
  try {
    await sendPayload({ t: 'delete', target: id }, 0, { silent: true });
    await A.deleteMessage(st.room.id, { from: st.identity.pub, id, blob });
  } catch {
    toast('Échec de la suppression, réessayez.');
  }
}

// ---------- story à deux ----------
// Une story est une photo ou une vidéo envoyée avec une durée de vie de 24 h.
// Elle n'apparaît pas dans la discussion mais dans son propre écran.

function addStory(m, payload, mine) {
  st.stories.set(m.id, { m, payload, mine });
  refreshStoryButton();
  if (!$('story').hidden) openStory();
}

function refreshStoryButton() {
  const n = st.stories.size;
  $('story-count').textContent = n;
  $('story-count').hidden = n === 0;
  $('btn-story').title = n ? `Story (${n})` : 'Story';
}

async function openStory() {
  closeStory();
  const run = st.storyRun;
  $('story').hidden = false;
  const entries = [...st.stories.values()].sort((a, b) => b.m.seq - a.m.seq);
  $('story-empty').hidden = entries.length > 0;
  for (const { m, payload, mine } of entries) {
    const name = String(payload.name || 'fichier');
    const mime = String(payload.mime || '');
    const kind = mediaKind(mime);
    const li = document.createElement('li');
    const head = document.createElement('div');
    head.className = 'story-head';
    const who = document.createElement('p');
    who.className = 'story-who';
    who.textContent = `${mine ? 'Vous' : peerLabel()} · ${fmtTime(m.ts)}`;
    head.append(who);
    if (mine) {
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'danger small';
      confirmButton(del, 'Supprimer', 'Confirmer', () => deleteMessage(m.id));
      head.append(del);
    }
    const media = document.createElement('div');
    media.className = 'story-media';
    media.textContent = 'Chargement…';
    li.append(head, media);
    $('story-list').append(li);
    try {
      if (kind !== 'image' && kind !== 'video') throw new Error('unsupported');
      const buffer = await loadBlob(payload);
      if (run !== st.storyRun) return;
      media.replaceChildren(mediaElement(kind, buffer, mime, name, st.storyUrls));
    } catch {
      if (run !== st.storyRun) return;
      media.textContent = 'Indisponible.';
    }
  }
}

function closeStory() {
  st.storyRun += 1;
  $('story').hidden = true;
  $('story-list').replaceChildren();
  st.storyUrls.forEach((u) => URL.revokeObjectURL(u));
  st.storyUrls = [];
}

$('btn-story').addEventListener('click', openStory);
$('story-close').addEventListener('click', closeStory);
$('story-add').addEventListener('click', () => { closeStory(); camera.open(); });

// ---------- envoi ----------

const currentTtl = () => Number($('ttl').value) || 0;

// Bulle provisoire, affichée tout de suite avec une horloge. Elle est
// remplacée par le vrai message dès que le relais l'a reçu.
function showPending(id, text) {
  const li = document.createElement('li');
  li.className = 'msg mine pending';
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  bubble.textContent = text;
  const meta = document.createElement('div');
  meta.className = 'meta';
  meta.textContent = '🕓 Envoi…';
  li.append(bubble, meta);
  st.pending.set(id, li);
  const list = $('messages');
  list.append(li);
  list.scrollTop = list.scrollHeight;
}

// `pending` : le message s'affiche tout de suite et, sans réseau, attend dans
// une file au lieu d'échouer. `silent` : envoi technique, hors score.
async function sendPayload(payload, ttl, { silent = false, pending = false } = {}) {
  // Seul le repère technique de changement d'appareil passe avant la
  // vérification du code : il ne contient rien.
  if (payload.t !== 'rekey' && !canWrite()) throw new Error('security code not verified');
  const id = C.randomId();
  const from = st.identity.pub;
  const { iv, ct } = await C.encrypt(
    st.key,
    te.encode(JSON.stringify(payload)),
    `${st.room.id}|${id}|${from}`,
  );
  const envelope = { id, from, iv, ct: C.toB64(ct), ttl };
  if (silent) envelope.silent = true;
  if (pending) showPending(id, String(payload.body));
  try {
    await A.postMessage(st.room.id, envelope);
  } catch (err) {
    // Pas de réseau ou relais en panne : on réessaiera tout seul.
    if (pending && (!err.status || err.status >= 500 || err.status === 429)) {
      st.outbox.push(envelope);
      setStatus('Envoi en attente…');
      return;
    }
    dropPending(id);
    throw err;
  }
  tick();
}

function dropPending(id) {
  st.pending.get(id)?.remove();
  st.pending.delete(id);
}

async function flushOutbox(session) {
  while (st.outbox.length && session === st.session) {
    const envelope = st.outbox[0];
    try {
      await A.postMessage(st.room.id, envelope);
    } catch (err) {
      if (!err.status || err.status >= 500 || err.status === 429) return; // toujours hors ligne
      // Refus définitif du relais : inutile de réessayer.
      dropPending(envelope.id);
      toast("Un message n'a pas pu être envoyé.");
    }
    st.outbox.shift();
  }
}

function showUpload(name, fraction) {
  $('upload').hidden = false;
  $('upload-label').textContent = `Envoi de ${name}… ${Math.round(fraction * 100)} %`;
  $('upload-bar').value = fraction;
}

// On n'écrit rien tant que le code de sécurité n'a pas été confirmé.
const canWrite = () => Boolean(st.key && st.room?.verified);

async function sendFile(file, { story = false } = {}) {
  if (!canWrite()) return;
  if (file.size > A.MAX_FILE) { toast(`${file.name} dépasse ${Math.round(A.MAX_FILE / 1048576)} Mo.`); return; }
  const ttl = story ? STORY_TTL : currentTtl();
  const reply = story ? null : st.replyTo;
  showUpload(file.name, 0);
  try {
    const { iv, ct } = await C.encrypt(st.key, await file.arrayBuffer(), `${st.room.id}|blob`);
    const { id } = await A.putBlob(st.room.id, ct, ttl, (f) => showUpload(file.name, f));
    const payload = {
      t: 'file',
      blob: id,
      iv,
      name: file.name,
      mime: file.type || 'application/octet-stream',
      size: file.size,
    };
    if (story) payload.story = true;
    if (reply) { payload.re = reply; setReply(null); }
    await sendPayload(payload, ttl);
    if (story) toast('Ajouté à la story pour 24 h.');
  } catch {
    toast(`Échec de l'envoi de ${file.name}.`);
  } finally {
    $('upload').hidden = true;
  }
}

$('composer').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('text');
  const body = input.value.trim();
  if (!body || !canWrite()) return;
  const payload = { t: 'text', body };
  if (st.replyTo) payload.re = st.replyTo;
  input.value = '';
  input.style.height = '';
  setTyping(false);
  setReply(null);
  try {
    await sendPayload(payload, currentTtl(), { pending: true });
  } catch {
    input.value = body;
    toast("Échec de l'envoi, réessayez.");
  }
});

$('text').addEventListener('input', (e) => {
  e.target.style.height = '';
  e.target.style.height = `${e.target.scrollHeight + 2}px`;
  if (st.key) setTyping(e.target.value.trim().length > 0);
});

$('text').addEventListener('blur', () => { if (st.key) setTyping(false); });

$('text').addEventListener('keydown', (e) => {
  const touch = matchMedia('(pointer: coarse)').matches;
  if (e.key === 'Enter' && !e.shiftKey && !touch && !e.isComposing) {
    e.preventDefault();
    $('composer').requestSubmit();
  }
});

$('file').addEventListener('change', async (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  for (const file of files) await sendFile(file);
});

// ---------- message vocal ----------

$('mic').addEventListener('click', async () => {
  if (st.recorder) { st.recorder.stop(); return; }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    toast('Micro indisponible ou refusé.');
    return;
  }
  const mime = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm']
    .find((m) => MediaRecorder.isTypeSupported(m));
  const recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
  const chunks = [];
  const session = st.session;
  recorder.addEventListener('dataavailable', (e) => chunks.push(e.data));
  recorder.addEventListener('stop', async () => {
    stream.getTracks().forEach((t) => t.stop());
    st.recorder = null;
    $('mic').setAttribute('aria-pressed', 'false');
    if (session !== st.session) return;
    const type = (recorder.mimeType || 'audio/webm').split(';')[0];
    const ext = type === 'audio/mp4' ? 'm4a' : 'webm';
    await sendFile(new File(chunks, `vocal.${ext}`, { type }));
  });
  st.recorder = recorder;
  $('mic').setAttribute('aria-pressed', 'true');
  recorder.start();
  toast('Enregistrement… touchez à nouveau pour envoyer.');
});

// ---------- galerie privée ----------
// Les photos gardées sont chiffrées par le coffre et stockées dans l'app,
// jamais dans la galerie du téléphone.

const galleryAad = (id) => `duo/vault/gallery|${id}`;

async function keepInGallery(buffer, mime, name) {
  const id = C.randomId();
  const { iv, ct } = await C.encrypt(st.vault, buffer, galleryAad(id));
  await S.galleryAdd({ id, ts: Date.now(), mime, name, iv, ct });
  // Demande au navigateur de ne pas effacer ce stockage tout seul.
  try { await navigator.storage?.persist?.(); } catch { /* sans gravité */ }
}

async function openGallery() {
  if (!st.vault) return;
  closeGallery();
  const run = st.galleryRun;
  $('gallery').hidden = false;
  const items = (await S.galleryAll()).sort((a, b) => b.ts - a.ts);
  if (run !== st.galleryRun) return;
  $('gallery-empty').hidden = items.length > 0;
  for (const item of items) {
    let buffer;
    try {
      buffer = await C.decrypt(st.vault, item.iv, item.ct, galleryAad(item.id));
    } catch {
      continue;
    }
    if (run !== st.galleryRun) return;
    const url = objectUrl(buffer, item.mime, st.galleryUrls);
    const img = document.createElement('img');
    img.alt = `Photo du ${new Date(item.ts).toLocaleString('fr-FR', { dateStyle: 'medium', timeStyle: 'short' })}`;
    img.src = url;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'thumb';
    btn.append(img);
    btn.addEventListener('click', () =>
      openViewer({ buffer, mime: item.mime, name: item.name, url, galleryId: item.id }));
    const li = document.createElement('li');
    li.append(btn);
    $('gallery-grid').append(li);
  }
}

function closeGallery() {
  st.galleryRun += 1;
  $('gallery').hidden = true;
  $('gallery-grid').replaceChildren();
  $('gallery-empty').hidden = true;
  st.galleryUrls.forEach((u) => URL.revokeObjectURL(u));
  st.galleryUrls = [];
}

$('btn-gallery').addEventListener('click', openGallery);
$('gallery-close').addEventListener('click', closeGallery);

// ---------- photo en grand ----------

function openViewer(item) {
  st.viewing = item;
  const fromGallery = Boolean(item.galleryId);
  $('viewer-img').src = item.url;
  $('viewer-img').alt = item.name;
  $('viewer-keep').hidden = fromGallery;
  $('viewer-delete').hidden = !fromGallery;
  $('viewer-delete').textContent = 'Supprimer';
  $('viewer-send').hidden = !fromGallery || !st.key;
  $('viewer').hidden = false;
}

function closeViewer() {
  st.viewing = null;
  $('viewer').hidden = true;
  $('viewer-img').removeAttribute('src');
}

$('viewer-close').addEventListener('click', closeViewer);

$('viewer-keep').addEventListener('click', async () => {
  const item = st.viewing;
  if (!item) return;
  $('viewer-keep').hidden = true;
  try {
    await keepInGallery(item.buffer, item.mime, item.name);
    toast('Gardée dans la galerie.');
  } catch {
    $('viewer-keep').hidden = false;
    toast('Impossible de garder cette photo.');
  }
});

$('viewer-delete').addEventListener('click', async () => {
  const item = st.viewing;
  if (!item?.galleryId) return;
  const btn = $('viewer-delete');
  // Deux appuis pour supprimer : le premier demande confirmation.
  if (btn.textContent === 'Supprimer') { btn.textContent = 'Confirmer la suppression'; return; }
  await S.galleryRemove(item.galleryId);
  closeViewer();
  toast('Photo supprimée.');
  await openGallery();
});

$('viewer-send').addEventListener('click', async () => {
  const item = st.viewing;
  if (!item) return;
  const file = new File([item.buffer], item.name, { type: item.mime });
  closeViewer();
  closeGallery();
  await sendFile(file);
});

// ---------- appareil photo ----------

const camera = initCamera({
  canOpen: () => canWrite(),
  toast,
  onSend: (file) => sendFile(file),
  onStory: (file) => sendFile(file, { story: true }),
  onKeep: keepInGallery,
});

$('cam').addEventListener('click', camera.open);

// ---------- réglages ----------
// Ces réglages restent sur cet appareil, chiffrés par le coffre.

function applyPrefs() {
  document.documentElement.dataset.accent = st.prefs.accent;
  $('peer-name').textContent = st.prefs.nick || 'Duo';
  $('me-avatar').textContent = st.prefs.avatar;
}

async function savePrefs() {
  applyPrefs();
  await S.set('prefs', await sealJson('prefs', st.prefs));
}

for (const accent of ACCENTS) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'swatch';
  btn.dataset.accent = accent;
  btn.setAttribute('aria-label', `Couleur ${accent}`);
  btn.addEventListener('click', async () => {
    st.prefs.accent = accent;
    refreshSwatches();
    await savePrefs();
  });
  $('accents').append(btn);
}

function refreshSwatches() {
  for (const btn of $('accents').children) {
    btn.setAttribute('aria-pressed', String(btn.dataset.accent === st.prefs.accent));
  }
}

for (const avatar of AVATARS) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.textContent = avatar;
  btn.setAttribute('aria-label', `Avatar ${avatar}`);
  btn.addEventListener('click', () => chooseAvatar(avatar));
  $('avatars').append(btn);
}

let quickAvatar = false; // réglages ouverts depuis mon avatar, dans la discussion

async function chooseAvatar(avatar) {
  st.prefs.avatar = avatar;
  refreshAvatars();
  await savePrefs();
  publishState(); // l'autre personne voit le changement tout de suite
  if (quickAvatar) closeSettings();
}

function refreshAvatars() {
  const listed = AVATARS.includes(st.prefs.avatar);
  for (const btn of $('avatars').children) {
    btn.setAttribute('aria-pressed', String(btn.textContent === st.prefs.avatar));
  }
  // Un emoji tapé au clavier, hors de la liste, reste affiché dans le champ.
  $('avatar-custom').value = listed ? '' : st.prefs.avatar;
}

// N'importe quel emoji du clavier peut servir d'avatar.
$('avatar-custom').addEventListener('input', async (e) => {
  const emoji = asEmoji(e.target.value);
  if (!emoji) {
    if (e.target.value.trim()) toast("Ce n'est pas un emoji.");
    return;
  }
  e.target.blur();
  await chooseAvatar(emoji);
});

function openSettings({ avatarOnly = false } = {}) {
  if (!st.vault) return;
  quickAvatar = avatarOnly;
  $('nick').value = st.prefs.nick;
  $('pref-sound').checked = st.prefs.sound;
  $('pref-notify').checked = st.prefs.notify;
  $('repair').hidden = !st.room?.peerPub;
  $('repair-hint').hidden = !st.room?.peerPub;
  $('pass-error').textContent = '';
  refreshAvatars();
  refreshSwatches();
  $('settings').hidden = false;
  $('settings').querySelector('.panel').scrollTop = 0;
}

function closeSettings() {
  quickAvatar = false;
  $('settings').hidden = true;
}

$('btn-settings').addEventListener('click', () => openSettings());
$('me-avatar').addEventListener('click', () => openSettings({ avatarOnly: true }));
$('settings-close').addEventListener('click', closeSettings);

$('nick').addEventListener('change', async (e) => {
  st.prefs.nick = e.target.value.trim().slice(0, 24);
  await savePrefs();
});

$('pref-sound').addEventListener('change', async (e) => {
  st.prefs.sound = e.target.checked;
  await savePrefs();
  if (st.prefs.sound) beep(); // aperçu du son
});

$('pref-notify').addEventListener('change', async (e) => {
  let granted = false;
  if (e.target.checked && 'Notification' in window) {
    try { granted = (await Notification.requestPermission()) === 'granted'; } catch { granted = false; }
    if (!granted) toast('Notifications refusées ou indisponibles sur cet appareil.');
  }
  st.prefs.notify = e.target.checked && granted;
  e.target.checked = st.prefs.notify;
  await savePrefs();
});

// Changement de code secret : seule l'enveloppe de la clé maîtresse change,
// la galerie et le reste n'ont pas besoin d'être rechiffrés.
$('pass-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('pass-error');
  err.textContent = '';
  const next = $('pass-new').value;
  if (next.length < 6) { err.textContent = 'Le nouveau code doit faire au moins 6 caractères.'; return; }
  if (next !== $('pass-new2').value) { err.textContent = 'Les deux nouveaux codes ne sont pas identiques.'; return; }
  try {
    const wrapped = await C.changePasscode(st.identity.wrapped, $('pass-old').value, next);
    st.identity = { ...st.identity, wrapped };
    await S.set('identity', st.identity);
  } catch {
    err.textContent = 'Code actuel incorrect.';
    return;
  }
  for (const id of ['pass-old', 'pass-new', 'pass-new2']) $(id).value = '';
  toast('Code secret changé.');
});

// L'autre personne a perdu ou changé de téléphone : on libère sa place.
// Son ancien appareil est exclu de l'espace, et un nouveau peut la reprendre
// avec le lien d'invitation et le mot de passe commun.
confirmButton($('repair'), 'Associer un nouvel appareil', "Confirmer : exclure l'ancien appareil", async () => {
  try {
    await A.resetPeer(st.room.id, st.identity.pub);
  } catch {
    toast("Impossible de libérer la place pour le moment.");
    return;
  }
  const past = new Set(st.room.pastPeers || []);
  if (st.room.peerPub) past.add(st.room.peerPub);
  if (st.key) st.pastKeys.push(st.key); // pour continuer à relire l'historique
  st.room = { ...st.room, pastPeers: [...past], peerPub: null, verified: false, rekey: true };
  await S.set('room', st.room);
  st.key = null;
  st.peer = null;
  setComposer(false);
  $('btn-code').hidden = true;
  $('presence').hidden = true;
  $('verify').hidden = true;
  closeSettings();
  toast("Place libérée. Envoyez le lien d'invitation à son nouvel appareil.");
  tick();
});

// ---------- fond de la discussion ----------
// Une photo choisie par l'utilisateur, réduite puis chiffrée par le coffre.
// Elle reste sur cet appareil : l'autre personne ne la voit pas.

const WALL_MAX = 1600;
const WALL_AAD = 'duo/vault/wallpaper';
let wallUrl = null;

function showWallpaper(buffer) {
  if (wallUrl) URL.revokeObjectURL(wallUrl);
  wallUrl = buffer ? URL.createObjectURL(new Blob([buffer], { type: 'image/jpeg' })) : null;
  $('chat').classList.toggle('has-wall', Boolean(wallUrl));
  if (wallUrl) $('messages').style.setProperty('--wall', `url("${wallUrl}")`);
  else $('messages').style.removeProperty('--wall');
  $('wall-remove').hidden = !wallUrl;
}

async function loadWallpaper() {
  const session = st.session;
  let buffer = null;
  const sealed = await S.get('wallpaper');
  if (sealed) {
    try { buffer = await C.decrypt(st.vault, sealed.iv, sealed.ct, WALL_AAD); } catch { buffer = null; }
  }
  if (session === st.session) showWallpaper(buffer);
}

async function setWallpaper(source) {
  const bitmap = await createImageBitmap(source);
  const scale = Math.min(1, WALL_MAX / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85));
  const buffer = await blob.arrayBuffer();
  const { iv, ct } = await C.encrypt(st.vault, buffer, WALL_AAD);
  await S.set('wallpaper', { iv, ct });
  showWallpaper(buffer);
}

async function pickWallpaper(source) {
  if (!st.vault) return;
  try {
    await setWallpaper(source);
    toast('Fond mis à jour.');
  } catch {
    toast("Cette image n'a pas pu être utilisée comme fond.");
  }
}

$('wall-pick').addEventListener('click', () => $('wall-file').click());

$('wall-file').addEventListener('change', async (e) => {
  const [file] = e.target.files;
  e.target.value = '';
  if (file) await pickWallpaper(file);
});

$('wall-remove').addEventListener('click', async () => {
  await S.set('wallpaper', null);
  showWallpaper(null);
  toast('Fond retiré.');
});

$('viewer-wall').addEventListener('click', async () => {
  const item = st.viewing;
  if (item) await pickWallpaper(new Blob([item.buffer], { type: item.mime }));
});

// ---------- verrouillage ----------

function lock() {
  publishState(true); // annonce le départ avant d'effacer les clés
  camera.close();
  closeViewer();
  closeGallery();
  closeStory();
  closeSettings();
  closeProfile();
  showWallpaper(null);
  st.session += 1;
  clearTimeout(st.poll);
  if (st.outbox.length) toast(`${st.outbox.length} message(s) en attente n'ont pas été envoyés.`);
  st.outbox = [];
  resetView();
  st.priv = null;
  st.vault = null;
  st.space = null;
  st.key = null;
  st.pastKeys = [];
  A.setAuth(null);
  st.streak = { days: {} };
  st.streakDirty = false;
  st.peer = null;
  st.live = false;
  st.scoreKnown = false;
  st.score = { me: 0, them: 0, created: 0 };
  st.prefs = { ...DEFAULT_PREFS };
  if (st.recorder) st.recorder.stop();
  $('text').value = '';
  $('upload').hidden = true;
  $('presence').hidden = true;
  $('flame').hidden = true;
  $('unlock-error').textContent = '';
  // L'écran de verrouillage ne révèle ni surnom, ni couleur, ni avatar.
  delete document.documentElement.dataset.accent;
  $('peer-name').textContent = 'Duo';
  $('me-avatar').textContent = DEFAULT_PREFS.avatar;
  show('unlock');
}

$('btn-lock').addEventListener('click', lock);

document.addEventListener('visibilitychange', () => {
  // Quitter l'écran ou y revenir se signale tout de suite à l'autre personne.
  if (document.hidden) { st.hiddenAt = Date.now(); publishState(); return; }
  if (!st.priv) return;
  if (st.hiddenAt && Date.now() - st.hiddenAt > AUTO_LOCK_MS) { lock(); return; }
  publishState();
  tick();
});

// Le réseau revient : on relance tout de suite, sans attendre le prochain tour.
window.addEventListener('online', () => { if (st.priv) tick(); });

boot();
