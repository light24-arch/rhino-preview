export function createRegionView({ viewport, canvas, renderer, navigation, redraw }) {
  const overlay = document.getElementById('region-replay');
  let replay = null;

  function box(start, x, y) {
    const frame = canvas.getBoundingClientRect();
    const position = (value, first, span) => Math.max(0, Math.min(1, (value - first) / span));
    const ax = position(start.x, frame.left, frame.width);
    const ay = position(start.y, frame.top, frame.height);
    const bx = position(x, frame.left, frame.width);
    const by = position(y, frame.top, frame.height);
    return { x: Math.min(ax, bx), y: Math.min(ay, by), width: Math.abs(ax - bx), height: Math.abs(ay - by) };
  }

  function place(element, area) {
    const outer = viewport.getBoundingClientRect();
    const frame = canvas.getBoundingClientRect();
    element.style.left = frame.left - outer.left + area.x * frame.width + 'px';
    element.style.top = frame.top - outer.top + area.y * frame.height + 'px';
    element.style.width = area.width * frame.width + 'px';
    element.style.height = area.height * frame.height + 'px';
  }

  function resize() {
    const outer = viewport.getBoundingClientRect();
    if (!outer.width || !outer.height) return;
    let { width, height } = outer;
    if (replay) {
      const aspect = replay.region.frame.width / replay.region.frame.height;
      width = Math.min(width, height * aspect);
      height = width / aspect;
    }
    canvas.style.width = width + 'px';
    canvas.style.height = height + 'px';
    canvas.style.left = (outer.width - width) / 2 + 'px';
    canvas.style.top = (outer.height - height) / 2 + 'px';
    renderer.setSize(width, height, false);
    navigation.resize(width, height);
    if (replay) place(overlay, replay.region.rect);
    redraw();
  }

  function capture(area) {
    const image = document.createElement('canvas');
    const scale = Math.min(1, 1600 / Math.max(canvas.width, canvas.height));
    image.width = Math.max(1, Math.round(canvas.width * scale));
    image.height = Math.max(1, Math.round(canvas.height * scale));
    const ctx = image.getContext('2d');
    ctx.drawImage(canvas, 0, 0, image.width, image.height);
    const x = area.x * image.width, y = area.y * image.height;
    const w = area.width * image.width, h = area.height * image.height;
    ctx.fillStyle = 'rgba(38, 130, 150, .12)';
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = '#167e9c';
    ctx.lineWidth = Math.max(2, image.width / 600);
    ctx.strokeRect(x, y, w, h);
    const bytes = Uint8Array.from(atob(image.toDataURL('image/jpeg', .9).split(',')[1]), c => c.charCodeAt(0));
    return new File([bytes], '区域截图.jpg', { type: 'image/jpeg' });
  }

  return {
    box, place, resize, capture,
    valid(area) {
      return area.width * canvas.clientWidth >= 5 && area.height * canvas.clientHeight >= 5;
    },
    frame() {
      const rect = canvas.getBoundingClientRect();
      return { width: rect.width, height: rect.height };
    },
    show(note) {
      replay = note;
      document.getElementById('region-replay-label').textContent = note.id;
      overlay.hidden = false;
      resize();
    },
    clear() {
      if (!replay) return;
      replay = null;
      overlay.hidden = true;
      resize();
    },
  };
}
