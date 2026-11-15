// Appareil photo intégré.
// - Un appui : photo, puis éditeur (légende, dessin, filtre).
// - Appui maintenu : vidéo courte (15 s maximum).
// La photo ou la vidéo va de la caméra au chiffrement sans jamais être écrite
// sur le téléphone : elle n'existe qu'en mémoire, le temps d'être envoyée,
// ajoutée à la story ou gardée dans la galerie de l'app.

import { createEditor, COLORS } from './editor.js';

const $ = (id) => document.getElementById(id);
const HOLD_MS = 350;
const MAX_CLIP_MS = 15000;
const VIDEO_TYPES = ['video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm'];

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function initCamera({ canOpen, toast, onSend, onStory, onKeep }) {
  const cam = {
    stream: null,
    audio: null,
    facing: 'environment',
    shot: null, // { kind: 'photo' } ou { kind: 'video', blob, url }
    recorder: null,
    holdTimer: 0,
    clipTimer: 0,
    clock: 0,
    pressed: false,
    abortClip: false,
    discard: false,
    skipClick: false,
  };

  const editor = createEditor($('cam-canvas'), refreshUndo);

  function refreshUndo() {
    $('edit-undo').hidden = !(editor.isDrawing() && editor.strokeCount() > 0);
  }

  function resetEditUi() {
    editor.setDrawing(false);
    $('edit-draw').setAttribute('aria-pressed', 'false');
    $('edit-text').setAttribute('aria-pressed', 'false');
    $('edit-colors').hidden = true;
    $('edit-caption').hidden = true;
    $('edit-caption').value = '';
    $('edit-undo').hidden = true;
    $('edit-filter').textContent = 'Filtre : aucun';
  }

  function setMode(mode) {
    const live = mode === 'live';
    const photo = mode === 'photo';
    $('cam-video').hidden = !live;
    $('cam-canvas').hidden = !photo;
    $('cam-clip').hidden = mode !== 'video';
    $('cam-live').hidden = !live;
    $('cam-review').hidden = live;
    $('cam-flip').hidden = !live;
    $('cam-edit').hidden = !photo;
    $('cam-keep').hidden = !photo;
    if (!photo) resetEditUi();
  }

  function stopAudio() {
    cam.audio?.getTracks().forEach((t) => t.stop());
    cam.audio = null;
  }

  function stopStream() {
    cam.stream?.getTracks().forEach((t) => t.stop());
    cam.stream = null;
    $('cam-video').srcObject = null;
    stopAudio();
  }

  function dropShot() {
    if (cam.shot?.url) URL.revokeObjectURL(cam.shot.url);
    cam.shot = null;
    $('cam-clip').removeAttribute('src');
    $('cam-clip').load();
    editor.clear();
  }

  async function start() {
    stopStream();
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: cam.facing, width: { ideal: 1920 }, height: { ideal: 1080 } },
        audio: false,
      });
    } catch {
      toast('Caméra indisponible ou refusée.');
      close();
      return;
    }
    // Fermée ou verrouillée pendant la demande d'autorisation : on coupe tout.
    if ($('camera').hidden || cam.shot) { stream.getTracks().forEach((t) => t.stop()); return; }
    stopStream();
    cam.stream = stream;
    const video = $('cam-video');
    video.classList.toggle('mirror', cam.facing === 'user');
    video.srcObject = stream;
  }

  function open() {
    if (!canOpen()) return;
    dropShot();
    setMode('live');
    $('camera').hidden = false;
    start();
  }

  function close() {
    $('camera').hidden = true;
    clearTimeout(cam.holdTimer);
    cam.holdTimer = 0;
    cam.pressed = false;
    cam.discard = true;
    cam.abortClip = true;
    stopClip();
    stopStream();
    dropShot();
  }

  // ---------- photo ----------

  function snapPhoto() {
    const video = $('cam-video');
    if (!cam.stream || !video.videoWidth) return;
    const base = document.createElement('canvas');
    base.width = video.videoWidth;
    base.height = video.videoHeight;
    base.getContext('2d').drawImage(video, 0, 0);
    resetEditUi();
    editor.load(base);
    cam.shot = { kind: 'photo' };
    setMode('photo');
    stopStream();
  }

  // ---------- vidéo courte ----------

  async function beginClip() {
    if (!cam.stream || cam.recorder) return;
    cam.abortClip = false;
    let audioTrack;
    try {
      cam.audio = await navigator.mediaDevices.getUserMedia({ audio: true });
      [audioTrack] = cam.audio.getAudioTracks();
    } catch {
      toast('Micro refusé : la vidéo sera sans le son.');
    }
    // Doigt relâché (ou caméra fermée) pendant la demande du micro.
    if (cam.abortClip || !cam.stream || $('camera').hidden) {
      stopAudio();
      if (!$('camera').hidden) toast('Restez appuyé pour filmer.');
      return;
    }
    const tracks = [...cam.stream.getVideoTracks()];
    if (audioTrack) tracks.push(audioTrack);
    const mime = VIDEO_TYPES.find((m) => MediaRecorder.isTypeSupported(m));
    let recorder;
    try {
      recorder = new MediaRecorder(new MediaStream(tracks), mime ? { mimeType: mime } : undefined);
    } catch {
      toast("La vidéo n'est pas disponible sur cet appareil.");
      stopAudio();
      return;
    }
    const chunks = [];
    cam.discard = false;
    recorder.addEventListener('dataavailable', (e) => { if (e.data.size) chunks.push(e.data); });
    recorder.addEventListener('stop', () => {
      cam.recorder = null;
      clearTimeout(cam.clipTimer);
      clearInterval(cam.clock);
      $('cam-snap').classList.remove('rec');
      $('cam-timer').hidden = true;
      if (cam.discard || !chunks.length) return;
      const type = (recorder.mimeType || mime || 'video/webm').split(';')[0];
      const blob = new Blob(chunks, { type });
      cam.shot = { kind: 'video', blob, url: URL.createObjectURL(blob) };
      $('cam-clip').src = cam.shot.url;
      setMode('video');
      stopStream();
    });
    cam.recorder = recorder;
    recorder.start();
    const started = Date.now();
    const showClock = () => {
      const sec = Math.floor((Date.now() - started) / 1000);
      $('cam-timer').textContent = `0:${String(sec).padStart(2, '0')}`;
    };
    showClock();
    $('cam-timer').hidden = false;
    $('cam-snap').classList.add('rec');
    cam.clock = setInterval(showClock, 250);
    cam.clipTimer = setTimeout(stopClip, MAX_CLIP_MS);
  }

  function stopClip() {
    if (cam.recorder?.state === 'recording') cam.recorder.stop();
  }

  // ---------- déclencheur : appui court = photo, appui maintenu = vidéo ----------

  const snap = $('cam-snap');

  snap.addEventListener('pointerdown', () => {
    if (!cam.stream || cam.recorder) return;
    cam.pressed = true;
    cam.holdTimer = setTimeout(() => { cam.holdTimer = 0; beginClip(); }, HOLD_MS);
  });

  const release = () => {
    if (!cam.pressed) return;
    cam.pressed = false;
    // Le navigateur enverra aussi un « click » : on l'ignore, c'est déjà traité.
    cam.skipClick = true;
    setTimeout(() => { cam.skipClick = false; }, 400);
    if (cam.holdTimer) {
      clearTimeout(cam.holdTimer);
      cam.holdTimer = 0;
      snapPhoto();
    } else if (cam.recorder) {
      stopClip();
    } else {
      cam.abortClip = true;
    }
  };
  snap.addEventListener('pointerup', release);
  snap.addEventListener('pointercancel', release);
  snap.addEventListener('pointerleave', release);
  // Clavier (Entrée, Espace) : pas d'appui maintenu, donc une photo.
  snap.addEventListener('click', () => { if (!cam.skipClick) snapPhoto(); });
  snap.addEventListener('contextmenu', (e) => e.preventDefault());

  $('cam-close').addEventListener('click', close);

  $('cam-flip').addEventListener('click', () => {
    cam.facing = cam.facing === 'user' ? 'environment' : 'user';
    start();
  });

  // ---------- éditeur ----------

  for (const color of COLORS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ink';
    btn.style.background = color;
    btn.setAttribute('aria-label', `Couleur ${color}`);
    btn.addEventListener('click', () => {
      editor.setColor(color);
      for (const other of $('edit-colors').children) other.setAttribute('aria-pressed', String(other === btn));
    });
    $('edit-colors').append(btn);
  }
  $('edit-colors').firstElementChild.setAttribute('aria-pressed', 'true');

  $('edit-draw').addEventListener('click', () => {
    const on = !editor.isDrawing();
    editor.setDrawing(on);
    $('edit-draw').setAttribute('aria-pressed', String(on));
    $('edit-colors').hidden = !on;
    refreshUndo();
  });

  $('edit-undo').addEventListener('click', () => editor.undo());

  $('edit-text').addEventListener('click', () => {
    const input = $('edit-caption');
    const showing = input.hidden;
    input.hidden = !showing;
    $('edit-text').setAttribute('aria-pressed', String(showing));
    if (showing) input.focus();
  });

  $('edit-caption').addEventListener('input', (e) => editor.setCaption(e.target.value));

  $('edit-filter').addEventListener('click', () => {
    $('edit-filter').textContent = `Filtre : ${editor.nextFilter()}`;
  });

  // ---------- après la prise ----------

  async function finalFile() {
    if (!cam.shot) return null;
    if (cam.shot.kind === 'video') {
      const type = cam.shot.blob.type || 'video/webm';
      const ext = type === 'video/mp4' ? 'mp4' : 'webm';
      return new File([cam.shot.blob], `video-${stamp()}.${ext}`, { type });
    }
    const blob = await editor.toBlob();
    return blob ? new File([blob], `photo-${stamp()}.jpg`, { type: 'image/jpeg' }) : null;
  }

  const backToLive = () => {
    dropShot();
    setMode('live');
    start();
  };

  $('cam-retry').addEventListener('click', backToLive);

  $('cam-send').addEventListener('click', async () => {
    const file = await finalFile();
    if (!file) return;
    close();
    await onSend(file);
  });

  $('cam-story').addEventListener('click', async () => {
    const file = await finalFile();
    if (!file) return;
    close();
    await onStory(file);
  });

  $('cam-keep').addEventListener('click', async () => {
    const file = await finalFile();
    if (!file) return;
    try {
      await onKeep(await file.arrayBuffer(), file.type, file.name);
      toast('Gardée dans la galerie.');
    } catch {
      toast('Impossible de garder cette photo.');
      return;
    }
    if (!$('camera').hidden) backToLive();
  });

  return { open, close };
}
