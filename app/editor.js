// Éditeur de photo : filtre, dessin au doigt et légende.
// Tout est dessiné sur un seul canvas, à la résolution de la photo, et c'est
// ce canvas qui est exporté. Rien ne quitte la mémoire de l'app.

const FILTERS = [
  ['none', 'aucun'],
  ['bw', 'noir et blanc'],
  ['warm', 'chaud'],
  ['blur', 'flou'],
];

export const COLORS = ['#ffffff', '#000000', '#ff3b30', '#ffcc00', '#34c759', '#0a84ff', '#ff2d92'];

const clamp = (v, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));

function scaled(source, width, height) {
  const out = document.createElement('canvas');
  out.width = Math.max(1, Math.round(width));
  out.height = Math.max(1, Math.round(height));
  const ctx = out.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, out.width, out.height);
  return out;
}

function filteredCopy(base, kind) {
  const w = base.width;
  const h = base.height;
  if (kind === 'blur') {
    // Flou bon marché : on réduit fortement l'image puis on la ré-agrandit.
    const small = scaled(scaled(base, w / 4, h / 4), w / 16, h / 16);
    return scaled(scaled(small, w / 4, h / 4), w, h);
  }
  const out = scaled(base, w, h);
  if (kind === 'none') return out;
  const ctx = out.getContext('2d');
  const image = ctx.getImageData(0, 0, w, h);
  const d = image.data;
  for (let i = 0; i < d.length; i += 4) {
    if (kind === 'bw') {
      const g = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      d[i] = g;
      d[i + 1] = g;
      d[i + 2] = g;
    } else {
      d[i] = d[i] * 1.12 + 8;
      d[i + 1] = d[i + 1] * 1.02;
      d[i + 2] = d[i + 2] * 0.86;
    }
  }
  ctx.putImageData(image, 0, 0);
  return out;
}

export function createEditor(canvas, onChange = () => {}) {
  const ctx = canvas.getContext('2d');
  const s = {
    base: null,
    filtered: null,
    filter: 0,
    strokes: [], // { color, width, points: [[x, y], …] } en coordonnées 0..1
    color: COLORS[0],
    drawing: false,
    caption: '',
    captionY: 0.78,
    active: null,
  };

  function render() {
    if (!s.filtered) return;
    const w = canvas.width;
    const h = canvas.height;
    ctx.drawImage(s.filtered, 0, 0);

    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const stroke of s.strokes) {
      ctx.strokeStyle = stroke.color;
      ctx.lineWidth = stroke.width * w;
      ctx.beginPath();
      stroke.points.forEach(([x, y], i) => (i ? ctx.lineTo(x * w, y * h) : ctx.moveTo(x * w, y * h)));
      if (stroke.points.length === 1) {
        const [x, y] = stroke.points[0];
        ctx.lineTo(x * w + 0.01, y * h);
      }
      ctx.stroke();
    }

    if (s.caption) {
      let size = Math.round(w / 16);
      const font = () => { ctx.font = `600 ${size}px system-ui, -apple-system, "Segoe UI", sans-serif`; };
      font();
      while (ctx.measureText(s.caption).width > w * 0.92 && size > 12) { size -= 2; font(); }
      const band = size * 1.9;
      const cy = s.captionY * h;
      ctx.fillStyle = 'rgba(0, 0, 0, 0.55)';
      ctx.fillRect(0, cy - band / 2, w, band);
      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(s.caption, w / 2, cy);
    }
  }

  // Le canvas est affiché en « contain » : on retire les bandes vides avant
  // de convertir la position du doigt en coordonnées de la photo.
  function toNorm(e) {
    const r = canvas.getBoundingClientRect();
    const scale = Math.min(r.width / canvas.width, r.height / canvas.height) || 1;
    const dw = canvas.width * scale;
    const dh = canvas.height * scale;
    const ox = r.left + (r.width - dw) / 2;
    const oy = r.top + (r.height - dh) / 2;
    return [clamp((e.clientX - ox) / dw), clamp((e.clientY - oy) / dh)];
  }

  canvas.addEventListener('pointerdown', (e) => {
    if (!s.base) return;
    const [x, y] = toNorm(e);
    if (s.drawing) {
      const stroke = { color: s.color, width: 0.012, points: [[x, y]] };
      s.strokes.push(stroke);
      s.active = { stroke };
    } else if (s.caption) {
      s.active = { caption: true };
      s.captionY = clamp(y, 0.08, 0.92);
    } else {
      return;
    }
    try { canvas.setPointerCapture(e.pointerId); } catch { /* pointeur non capturable */ }
    e.preventDefault();
    render();
    onChange();
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!s.active) return;
    const [x, y] = toNorm(e);
    if (s.active.stroke) s.active.stroke.points.push([x, y]);
    else s.captionY = clamp(y, 0.08, 0.92);
    render();
  });

  const end = () => {
    if (!s.active) return;
    s.active = null;
    onChange();
  };
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);

  function reset() {
    s.filter = 0;
    s.strokes = [];
    s.color = COLORS[0];
    s.drawing = false;
    s.caption = '';
    s.captionY = 0.78;
    s.active = null;
  }

  return {
    // Charge une nouvelle photo (un canvas) et repart de zéro.
    load(source) {
      reset();
      s.base = source;
      canvas.width = source.width;
      canvas.height = source.height;
      s.filtered = filteredCopy(source, 'none');
      render();
    },
    clear() {
      reset();
      s.base = null;
      s.filtered = null;
    },
    // Passe au filtre suivant et renvoie son nom.
    nextFilter() {
      if (!s.base) return FILTERS[0][1];
      s.filter = (s.filter + 1) % FILTERS.length;
      s.filtered = filteredCopy(s.base, FILTERS[s.filter][0]);
      render();
      return FILTERS[s.filter][1];
    },
    setDrawing(on) { s.drawing = Boolean(on); },
    isDrawing: () => s.drawing,
    setColor(color) { if (COLORS.includes(color)) s.color = color; },
    strokeCount: () => s.strokes.length,
    undo() {
      s.strokes.pop();
      render();
      onChange();
    },
    setCaption(text) {
      s.caption = String(text).trim().slice(0, 60);
      render();
    },
    toBlob: () => new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9)),
  };
}
