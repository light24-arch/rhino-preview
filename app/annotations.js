
import { Vector3 } from 'three';

const $ = (id) => document.getElementById(id);

export function createAnnotationPanel({ session, viewport, canvas, navigation, section, select, recallRegion, invalidate = () => {} }) {
  const tray = $('notes-panel');
  const toggle = $('notes-toggle');
  const editor = $('annotation-editor');
  const input = $('note-text');
  const save = $('save-note');
  const endpoint = '/api/annotations';
  const origin = new Vector3();
  const projected = new Vector3();
  let revision, source, draft;
  let picks = [];
  let notes = [], pins = [], generation = 0, mutating = false;

  function message(id, text = '') {
    $(id).textContent = text;
    $(id).hidden = !text;
  }

  function openTray(open) {
    tray.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
  }

  function capture(point) {
    return point.clone().add(origin).toArray();
  }

  function noteObjects(note) {
    return note.objects || [{ objectId: note.objectId, point: note.point, name: note.name }];
  }

  function recall(note) {
    if (note.revision !== revision) return;
    navigation.restore(note.camera, origin);
    section.restore(note.section);
    if (note.kind === 'region') {
      recallRegion(note);
      return;
    }
    select(noteObjects(note).map(({ objectId, point }) => ({
      id: objectId, point: new Vector3().fromArray(point).sub(origin),
    })));
  }

  const copy = document.createElement('button');
  copy.type = 'button';
  copy.textContent = '复制批注定位';
  copy.title = '把当前会话、模型版本和批注编号复制到聊天中';
  copy.hidden = true;
  $('notes-instruction').after(copy);
  copy.onclick = async () => {
    const ids = notes.filter(n => n.revision === revision && n.source === source).map(n => n.id);
    if (!ids.length || mutating) return;
    const reference = `Rhino 预览 session=${session} revision=${revision} 批注 ${ids.join(' ')}`;
    try {
      await navigator.clipboard.writeText(reference);
      message('notes-message', '已复制。粘贴到聊天中并说明要怎样修改。');
    } catch {
      message('notes-message', reference);
    }
  };

  const form = $('note-form');
  const picker = $('ref-files');
  const lightbox = $('ref-lightbox');
  const imageSrc = ref => ref.url || '/api/references/' + session + '/' + ref.key;

  function renderPictures(grid, images, editable = false) {
    grid.replaceChildren();
    images.forEach((ref, index) => {
      const cell = document.createElement('div');
      cell.className = 'ref-cell';
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'ref-thumb';
      button.title = '查看 ' + ref.name;
      const img = document.createElement('img');
      img.alt = ref.name;
      img.loading = 'lazy';
      img.decoding = 'async';
      img.src = imageSrc(ref);
      button.append(img);
      button.onclick = () => {
        $('ref-large').src = imageSrc(ref);
        $('ref-label').textContent = (index + 1) + ' / ' + images.length + ' · ' + ref.name;
        lightbox.showModal();
      };
      cell.append(button);
      if (editable) {
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'ref-remove';
        remove.setAttribute('aria-label', '移除 ' + ref.name);
        remove.textContent = '×';
        remove.onclick = () => {
          if (save.disabled) return;
          if (ref.url) URL.revokeObjectURL(ref.url);
          images.splice(index, 1);
          updatePictures();
          message('note-error');
        };
        cell.append(remove);
      }
      grid.append(cell);
    });
  }

  $('ref-close').onclick = () => lightbox.close();
  lightbox.onclose = () => $('ref-large').removeAttribute('src');
  function updatePictures() {
    $('ref-count').textContent = draft.images.length + ' / 8';
    renderPictures($('ref-grid'), draft.images, true);
  }

  async function addFiles(files) {
    if (!draft || save.disabled || !files.length) return;
    const current = draft;
    let total = current.images.reduce((n, img) => n + img.size, 0);
    const issues = new Set();
    save.disabled = true;
    try {
      for (const file of files) {
        if (current.images.length >= 8) { issues.add('最多添加 8 张图片。'); break; }
        if (!['image/jpeg','image/png','image/webp'].includes(file.type)) {
          issues.add('仅支持 JPG、PNG 和 WebP。'); continue;
        }
        if (file.size > 12 * 1048576 || total + file.size > 48 * 1048576) {
          issues.add('单张不能超过 12 MB，合计不能超过 48 MB。'); continue;
        }
        const url = URL.createObjectURL(file);
        const check = new Image();
        check.src = url;
        try { await check.decode(); }
        catch { URL.revokeObjectURL(url); issues.add('跳过了无法打开的图片。'); continue; }
        current.images.push({ name: file.name, size: file.size, file, url });
        total += file.size;
      }
      updatePictures();
      message('note-error', [...issues].join(' '));
    } finally { save.disabled = false; }
  }

  $('ref-add').onclick = () => picker.click();
  picker.onchange = () => {
    const incoming = [...picker.files];
    picker.value = '';
    void addFiles(incoming);
  };
  editor.onpaste = event => {
    if (!event.clipboardData?.files.length) return;
    event.preventDefault();
    void addFiles([...event.clipboardData.files]);
  };
  editor.ondragover = event => {
    event.preventDefault();
    form.classList.add('dragging');
  };
  editor.ondragleave = event => {
    if (!editor.contains(event.relatedTarget)) form.classList.remove('dragging');
  };
  editor.ondrop = event => {
    event.preventDefault();
    form.classList.remove('dragging');
    void addFiles([...event.dataTransfer.files]);
  };
  editor.oncancel = event => { if (save.disabled) event.preventDefault(); };
  editor.onclose = () => {
    for (const ref of draft?.images || []) if (ref.url) URL.revokeObjectURL(ref.url);
    if (draft?.screenshot?.url) URL.revokeObjectURL(draft.screenshot.url);
    $('region-preview-image').removeAttribute('src');
    form.classList.remove('dragging');
    $('ref-grid').replaceChildren();
    draft = null;
  };

  function begin(note = null, regionDraft = null) {
    if (mutating || editor.open || (!note && !regionDraft && !picks.length)) return;
    const snapshot = regionDraft?.snapshot || {
      objects: picks.map(({ id, point }) => ({ objectId: id, point: capture(point) })),
      camera: navigation.capture(origin), section: section.capture(),
    };
    const region = regionDraft?.snapshot.region || note?.region;
    const screenshot = regionDraft
      ? { file: regionDraft.file, url: URL.createObjectURL(regionDraft.file), name: regionDraft.file.name }
      : region?.screenshot;
    draft = { revision, note, snapshot, images: [...(note?.images || [])], screenshot, region };
    $('note-editor-title').textContent = note ? '编辑批注 ' + note.id : region ? '添加区域批注' : '添加批注';
    $('note-object').textContent = region ? '区域范围'
      : note ? noteObjects(note).map(obj => obj.name).join('、') : $('selected-name').textContent;
    $('region-preview').hidden = !region;
    if (region) {
      $('region-preview-image').src = imageSrc(screenshot);
      const count = region.candidateObjectIds.length;
      $('region-candidate-info').textContent = count
        ? '范围内有 ' + count + ' 个可见候选构件，用于定位。'
        : '范围内为空白。可在意见中注明楼层或参照面。';
    }
    $('rebind-row').hidden = Boolean(region) || !note || !picks.length;
    $('rebind').checked = false;
    $('rebind-label').textContent = '改用当前选中的 ' + picks.length + ' 个构件和当前视角';
    input.value = note?.text || '';
    save.textContent = note ? '保存修改' : '保存批注';
    message('note-error');
    updatePictures();
    editor.showModal();
    input.focus();
  }

  function renderNotes() {
    invalidate();
    const list = $('notes-list');
    const layer = $('annotation-pins');
    list.replaceChildren();
    layer.replaceChildren();
    pins = [];
    const relevant = notes.filter((note) => note.source === source);
    const current = relevant.filter((note) => note.revision === revision);
    const count = current.length;
    toggle.textContent = count ? `批注 ${count}` : '批注';
    $('notes-empty').hidden = Boolean(relevant.length);
    $('notes-instruction').hidden = copy.hidden = !count;
    for (const note of [...current, ...relevant.filter((item) => item.revision !== revision)]) {
      const active = note.revision === revision;
      const row = document.createElement('li');
      row.className = 'note-row';
      const entry = document.createElement(active ? 'button' : 'div');
      if (active) entry.type = 'button';
      entry.className = active ? 'note-recall' : 'note-archived';
      const number = document.createElement('span');
      number.className = 'note-number';
      number.textContent = note.id;
      const name = document.createElement('span');
      name.className = 'note-name';
      const targets = noteObjects(note);
      const label = note.kind === 'region'
        ? (note.region.candidateObjectIds.length ? '区域 · ' + note.region.candidateObjectIds.length + ' 个候选' : '区域 · 空白位置')
        : targets.length > 1 ? `${targets.length} 个构件` : note.name;
      name.title = note.kind === 'region' ? '点击回看区域与原始视角' : targets.map((target) => target.name).join('、');
      name.textContent = active ? label : `旧版 · ${label}`;
      const content = document.createElement('span');
      content.className = 'note-copy';
      content.textContent = note.text;
      entry.append(number, name, content);
      row.append(entry);
      if (note.kind === 'region') {
        const screenshot = document.createElement('div');
        screenshot.className = 'ref-grid region-screenshot';
        renderPictures(screenshot, [note.region.screenshot]);
        row.append(screenshot);
      }
      if (note.images?.length) {
        const grid = document.createElement('div');
        grid.className = 'ref-grid';
        renderPictures(grid, note.images);
        row.append(grid);
      }
      if (active) {
        const actions = document.createElement('div');
        actions.className = 'note-actions';
        const status = document.createElement('small');
        status.textContent = [note.images?.length ? note.images.length + ' 张图' : '', note.updatedAt ? '已编辑' : ''].filter(Boolean).join(' · ');
        const edit = document.createElement('button');
        edit.type = 'button';
        edit.className = 'note-edit';
        edit.textContent = '编辑';
        edit.setAttribute('aria-label', '编辑批注 ' + note.id);
        edit.onclick = () => begin(note);
        entry.onclick = () => recall(note);
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'note-remove';
        remove.textContent = '删除';
        remove.setAttribute('aria-label', `删除批注 ${note.id}`);
        remove.onclick = async () => {
          try { await mutate('DELETE', { id: note.id, revision: note.revision, version: note.version || 1 }); }
          catch (error) { message('notes-message', error.message); }
        };
        actions.append(status, edit, remove);
        row.append(actions);

        if (note.kind !== 'region') {
          const pin = document.createElement('button');
          pin.type = 'button';
          pin.className = 'annotation-pin';
          pin.hidden = true;
          pin.textContent = note.id;
          pin.title = `${note.id} · ${label}`;
          pin.setAttribute('aria-label', `定位批注 ${note.id}，${label}`);
          pin.onclick = () => { openTray(true); recall(note); };
          pins.push({ pin, position: new Vector3().fromArray(note.point).sub(origin) });
          layer.append(pin);
        }
      }
      list.append(row);
    }
  }

  async function responseNotes(response) {
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || '批注未保存');
    return result.notes;
  }

  async function loadNotes() {
    const ticket = ++generation;
    try {
      const next = await responseNotes(await fetch(`${endpoint}?session=${session}`));
      if (ticket !== generation || mutating) return;
      notes = next;
      message('notes-message');
      renderNotes();
    } catch {
      if (ticket === generation) message('notes-message', '暂时无法读取批注，请重新打开批注列表。');
    }
  }

  async function mutate(method, fields, images = [], screenshot = null) {
    if (mutating) throw new Error('上一条批注正在保存，请稍候。');
    mutating = true;
    generation += 1;
    try {
      const body = new FormData();
      body.append('note', JSON.stringify({ session, ...fields, retain: images.filter(img => img.key).map(img => img.key) }));
      for (const ref of images) if (ref.file) body.append('file', ref.file);
      if (screenshot?.file) body.append('screenshot', screenshot.file);
      const options = method === 'DELETE'
        ? { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({session, ...fields}) }
        : { method, body };
      notes = await responseNotes(await fetch(endpoint, options));
      message('notes-message');
      renderNotes();
    } finally {
      mutating = false;
    }
  }

  toggle.onclick = () => {
    const opening = tray.hidden;
    openTray(opening);
    if (opening) void loadNotes();
  };
  $('add-note').onclick = () => begin();
  $('cancel-note').onclick = () => { if (!save.disabled) editor.close(); };
  form.onsubmit = async event => {
    event.preventDefault();
    if (save.disabled || !draft) return;
    const text = input.value.trim();
    const { note, snapshot, images, screenshot, region } = draft;
    if (region && !text) return message('note-error', '请说明区域内希望如何修改。');
    if (!text && !images.length) return message('note-error', '请填写意见或添加参考图。');
    if (draft.revision !== revision) return message('note-error', '模型已更新，请先复制意见，再在当前版本中定位。');
    const fields = { revision, text };
    if (note) Object.assign(fields, { id: note.id, version: note.version || 1, rebind: $('rebind').checked });
    if (!note || fields.rebind) Object.assign(fields, snapshot);
    save.disabled = true;
    input.readOnly = true;
    save.textContent = '保存中…';
    try {
      await mutate(note ? 'PATCH' : 'POST', fields, images, screenshot);
      editor.close();
      openTray(true);
      toggle.focus();
      if (region && !note) recall(notes.at(-1));
    } catch (error) {
      message('note-error', error.message);
    } finally {
      input.readOnly = false;
      save.disabled = false;
      save.textContent = note ? '保存修改' : '保存批注';
    }
  };

  return {
    beginRegion(snapshot, file) { begin(null, { snapshot, file }); },
    setModel(next, offset) {
      revision = next.revision;
      source = next.source;
      origin.copy(offset);
      toggle.hidden = false;
      renderNotes();
      void loadNotes();
    },
    setPicks(selected, pending) {
      picks = selected;
      $('add-note').hidden = !selected.length;
      $('add-note').disabled = pending;
    },
    renderPins() {
      if (!pins.length) return;
      const frame = canvas.getBoundingClientRect();
      const outer = viewport.getBoundingClientRect();
      for (const { pin, position } of pins) {
        projected.copy(position).project(navigation.camera);
        const visible = Math.abs(projected.x) <= 1 && Math.abs(projected.y) <= 1 && Math.abs(projected.z) <= 1 &&
          section.planes.every(plane => plane.distanceToPoint(position) >= 0);
        pin.hidden = !visible;
        if (visible) {
          pin.style.left = `${frame.left - outer.left + (projected.x + 1) * frame.width / 2}px`;
          pin.style.top = `${frame.top - outer.top + (1 - projected.y) * frame.height / 2}px`;
        }
      }
    },
  };
}
