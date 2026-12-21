
import { createNavigation } from './navigation.js';
import { createPicking } from './picking.js';
import { createSection } from './section.js';
import { createRegionView } from './region.js';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { computeBoundsTree, acceleratedRaycast } from '/vendor/bvh.js';
import { createAnnotationPanel } from './annotations.js';

THREE.BufferGeometry.prototype.computeBoundsTree = computeBoundsTree;
THREE.Mesh.prototype.raycast = acceleratedRaycast;

const $ = (id) => document.getElementById(id);
const notice = (message) => { $('notice').textContent = message; $('notice').hidden = !message; };
const viewport = $('viewport');
const scene = new THREE.Scene();
scene.background = new THREE.Color('#f2f1ed');
let renderer;
try {
  renderer = new THREE.WebGLRenderer({ antialias: true, logarithmicDepthBuffer: true });
} catch (error) {
  $('status').textContent = '无法初始化三维视图';
  notice('当前预览窗口无法使用 WebGL 2。可用支持硬件加速的系统浏览器打开同一地址。');
  throw error;
}
const tabUrl = new URL(window.location.href);
const previousSession = history.state?.rhinoPreviewSession;
const reloading = performance.getEntriesByType('navigation')[0]?.type === 'reload' &&
  typeof previousSession === 'string' && previousSession === tabUrl.searchParams.get('session');
const requestedSession = tabUrl.searchParams.get('session');
const resuming = tabUrl.searchParams.get('resume') === '1' && /^[a-f0-9]{32}$/.test(requestedSession || '');
const session = reloading ? previousSession : resuming ? requestedSession : crypto.randomUUID().replaceAll('-', '');
let selectionSequence = reloading ? (history.state.rhinoPickSequence || 0) : 0;
tabUrl.searchParams.set('session', session);
tabUrl.searchParams.delete('resume');
history.replaceState({ ...history.state, rhinoPreviewSession: session, rhinoPickSequence: selectionSequence }, '', tabUrl);
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
viewport.prepend(renderer.domElement);
renderer.localClippingEnabled = true;
const canvas = renderer.domElement;
const navigation = createNavigation();
const section = createSection(updateSection);
const picking = createPicking(renderer, section.planes);
const regionView = createRegionView({ viewport, canvas, renderer, navigation, redraw });
const fit = () => { regionView.clear(); wheelFocus = undefined; if (bounds) navigation.fit(bounds); redraw(); };
scene.add(new THREE.HemisphereLight(0xffffff, 0x8d9282, 3));
const sun = new THREE.DirectionalLight(0xffffff, 3.5);
sun.position.set(-20, -30, 50);
scene.add(sun);
const fill = new THREE.DirectionalLight(0xd6e2ed, 1.5);
fill.position.set(30, 15, 10);
scene.add(fill);
const loader = new GLTFLoader();
const selectionOverlay = new THREE.Group();
scene.add(selectionOverlay);
let model, grid, state, gesture, wheelFocus, bounds, origin, diagonal = 30;
let etag, frame;
let pollTask, syncMessageTimer;
let liveInfo = { mode: 'file' }, liveTask, loadingModel = false, loadError = false, syncBusy = false;
let showEdges = true;
let geometryNotice = '';
let selected = [], committed = [], pending = false;
let mode = 'objects';
let lastMotion = -Infinity;
function navigating() { return performance.now() - lastMotion < 140; }
let selectionWrite = Promise.resolve();
const annotationView = createAnnotationPanel({
  session, viewport, canvas, navigation, section, invalidate: redraw,
  select: (picks) => {
    regionView.clear();
    setMode('objects');
    updateViewButtons();
    select(picks.filter(({ id }) => picking.survives(id)));
  },
  recallRegion: (note) => {
    setMode('region');
    regionView.show(note);
    updateViewButtons();
  },
});

// First display the model. The bundled raycaster uses its exact Three.js path
// until each batch has a BVH. Indirect indexing keeps picking ranges stable.
function warmPicking(owner, pending, stats, started) {
  function step() {
    if (owner !== model || window.previewState !== stats) return;
    if (!pending.length) {
      stats.pickingReadyMs = Math.round(performance.now() - started);
      return;
    }
    if (navigating()) {
      setTimeout(schedule, 150);
      return;
    }
    const geometry = pending.pop();
    try { geometry.computeBoundsTree({ indirect: true }); }
    catch (error) { console.warn('使用标准点选', error); }
    schedule();
  }
  function schedule() {
    if (window.requestIdleCallback) window.requestIdleCallback(step, { timeout: 250 });
    else setTimeout(step, 16);
  }
  requestAnimationFrame(() => {
    if (model === owner) schedule();
  });
}

function redraw() {
  if (frame !== undefined) return;
  frame = requestAnimationFrame(() => {
    frame = undefined;
    renderer.render(scene, navigation.camera);
    annotationView.renderPins();
  });
}

function updateViewButtons() {
  wheelFocus = undefined;
  for (const name of ['iso', 'top', 'front']) $(name).setAttribute('aria-pressed', String(navigation.view === name));
  $('view-hint').textContent = navigation.view === 'iso' ? '右键旋转 · Shift + 右键平移' : '右键平移';
  redraw();
}

function dispose(object) {
  object.traverse((node) => {
    node.geometry?.dispose();
    const materials = Array.isArray(node.material) ? node.material : [node.material];
    for (const material of materials) material?.dispose();
  });
}

function showSelection(rebuild = true) {
  const ids = selected.map(({ id }) => id);
  if (rebuild) {
    dispose(selectionOverlay);
    selectionOverlay.clear();
    picking.highlight(ids, selectionOverlay);
  }
  $('selection').hidden = !ids.length;
  $('selection-count').textContent = '已选中 ' + ids.length + ' 个构件';
  const names = ids.map((id) => state?.objects[id]?.name || '未命名构件');
  $('selected-name').textContent = names[0] || '';
  $('selected-name').hidden = ids.length !== 1;
  $('selected-details').hidden = ids.length < 2;
  $('selected-details').textContent = names.join('、');
  $('selection-hint').textContent = ids.some(picking.isCut)
    ? '高亮显示截切保留部分，修改会作用于原构件。'
    : '可将当前选择保存为一条批注。';
  annotationView.setPicks(selected, pending);
  redraw();
}

function retainedPicks(picks) {
  return picks.filter(({ id }) => picking.survives(id)).map(({ id, point }) => ({
    id,
    point: point && section.planes.every((plane) => plane.distanceToPoint(point) >= 0)
      ? point : picking.anchor(id),
  })).filter(({ point }) => point);
}

async function select(picks) {
  if (!state) return;
  const revision = state.revision;
  const sequence = ++selectionSequence;
  const next = retainedPicks(picks);
  const objects = next.map(({ id, point }) => ({
    objectId: id, point: point.clone().add(origin).toArray(),
  }));
  selected = next;
  pending = true;
  showSelection();
  history.replaceState({ ...history.state, rhinoPickSequence: sequence }, '');
  const write = selectionWrite.then(async () => {
    if (revision !== state?.revision) return;
    const response = await fetch('/api/selection', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session, revision, objects, sequence }),
    });
    if (!response.ok) throw new Error((await response.json()).error);
    if (revision === state?.revision) committed = next;
  });
  selectionWrite = write.catch(() => {});
  try {
    await write;
    if (revision !== state?.revision || sequence !== selectionSequence) return;
    pending = false;
    showSelection(false);
    notice(geometryNotice);
  } catch (error) {
    if (sequence !== selectionSequence || revision !== state?.revision) return;
    selected = retainedPicks(committed);
    pending = false;
    showSelection();
    notice('选择未保存：' + error.message);
  }
}

function updateSection() {
  regionView.clear();
  wheelFocus = undefined;
  const remaining = retainedPicks(selected);
  if (remaining.length !== selected.length || remaining.some(({ point }, index) => point !== selected[index].point)) {
    void select(remaining);
  } else {
    showSelection(false);
  }
}

async function restoreSelection(revision) {
  const sequence = selectionSequence;
  const response = await fetch('/api/selection?session=' + session);
  if (!response.ok) return;
  const { selection } = await response.json();
  if (selection?.revision !== revision || state?.revision !== revision || sequence !== selectionSequence) return;
  const objects = selection.objects || (selection.objectIds || [selection.objectId])
    .map((objectId) => ({ objectId, point: selection.point }));
  selected = retainedPicks(objects.map(({ objectId, point }) => ({
    id: objectId, point: point ? new THREE.Vector3().fromArray(point).sub(origin) : null,
  })));
  committed = selected;
  selectionSequence = Math.max(selectionSequence, selection.sequence);
  showSelection();
}

function poll(force = false) {
  if (pollTask) return pollTask;
  if (model && liveInfo.phase === 'paused') return;
  if (!force && model && navigating()) return;
  pollTask = loadPublishedModel().finally(() => { pollTask = undefined; });
  return pollTask;
}

// A full scene is a collection of immutable GLB batches. A patch replaces only
// the primitive ranges that belong to the changed top-level Rhino GUIDs.
function removePatchRoots(owner, ids, pendingGeometry, edges) {
  const affected = [];
  owner.traverse((node) => {
    if (!node.userData.outline && node.userData.rhinoRanges?.some((range) => ids.has(range[2])))
      affected.push(node);
  });
  for (const node of affected) {
    const geometry = node.geometry;
    const stride = node.isMesh ? 3 : 2;
    const ranges = node.userData.rhinoRanges.filter((range) => !ids.has(range[2]));
    const outline = node.userData.edges;
    if (outline) {
      node.remove(outline);
      dispose(outline);
      delete node.userData.edges;
    }
    if (!ranges.length) {
      node.removeFromParent();
      geometry.dispose();
      continue;
    }
    const previous = geometry.index.array;
    const index = new previous.constructor(ranges.reduce((total, range) => total + range[1] * stride, 0));
    const nextRanges = [];
    let offset = 0;
    for (const [start, count, id] of ranges) {
      index.set(previous.subarray(start * stride, (start + count) * stride), offset);
      nextRanges.push([offset / stride, count, id]);
      offset += count * stride;
    }
    geometry.dispose();
    geometry.boundsTree = null;
    geometry.setIndex(new THREE.BufferAttribute(index, 1));
    const position = geometry.getAttribute('position');
    const box = new THREE.Box3();
    const point = new THREE.Vector3();
    for (const vertex of index) box.expandByPoint(point.fromBufferAttribute(position, vertex));
    geometry.boundingBox = box;
    geometry.boundingSphere = box.getBoundingSphere(new THREE.Sphere());
    node.userData.rhinoRanges = nextRanges;
    if (node.isMesh) {
      pendingGeometry.push(geometry);
      if (edges) addEdges(node);
    }
  }
}

function prepareScene(owner, next, pendingGeometry, edges) {
  owner.traverse((node) => {
    if ((!node.isMesh && !node.isLineSegments) || node.userData.outline) return;
    const id = node.name.match(/^rhino_([a-f0-9-]{36})_/i)?.[1];
    if (id) {
      node.userData.objectId = id;
      if (!node.geometry.hasAttribute('color')) {
        const rgb = next.objects[id]?.color;
        node.material = node.material.clone();
        node.material.color.set(rgb ? `rgb(${rgb.join(',')})` : '#c9c9c1');
      }
    }
    node.material.clippingPlanes = section.planes;
    if (node.isMesh) {
      if (!node.geometry.hasAttribute('normal')) node.geometry.computeVertexNormals();
      pendingGeometry.push(node.geometry);
      if (edges) addEdges(node);
    }
  });
}

async function loadPatchScenes(patches) {
  return Promise.all(patches.map(async (patch) => ({
    ...patch, scene: patch.url ? (await loader.loadAsync(patch.url)).scene : null,
  })));
}

function applyPatches(owner, patches, next, pendingGeometry, edges) {
  const base = new THREE.Vector3(...(owner.userData.rhinoOrigin || [0, 0, 0]));
  for (const patch of patches) {
    const moved = extractTranslations(owner, patch.moves || {});
    removePatchRoots(owner, new Set(patch.ids), pendingGeometry, edges);
    if (moved.children.length) {
      prepareScene(moved, next, pendingGeometry, edges);
      owner.add(moved);
    }
    if (!patch.scene) continue;
    const patchOrigin = new THREE.Vector3(...(patch.scene.userData.rhinoOrigin || [0, 0, 0]));
    patch.scene.position.add(patchOrigin.sub(base));
    prepareScene(patch.scene, next, pendingGeometry, edges);
    owner.add(patch.scene);
  }
}

function extractTranslations(owner, moves) {
  const group = new THREE.Group();
  if (!Object.keys(moves).length) return group;
  owner.updateMatrixWorld(true);
  owner.traverse((node) => {
    if (node.userData.outline || !node.userData.rhinoRanges) return;
    const source = node.geometry;
    const stride = node.isMesh ? 3 : 2;
    const byId = new Map();
    for (const [start, count, id] of node.userData.rhinoRanges) {
      if (!(id in moves)) continue;
      if (!byId.has(id)) byId.set(id, []);
      byId.get(id).push([start * stride, (start + count) * stride]);
    }
    for (const [id, ranges] of byId) {
      const vertices = [];
      for (const [start, end] of ranges) {
        for (let i = start; i < end; i++) vertices.push(source.index.getX(i));
      }
      const geometry = new THREE.BufferGeometry();
      for (const name of ['position', 'normal', 'color']) {
        const attr = source.getAttribute(name);
        if (!attr) continue;
        const data = new attr.array.constructor(vertices.length * attr.itemSize);
        for (let i = 0; i < vertices.length; i++) {
          const start = vertices[i] * attr.itemSize;
          data.set(attr.array.subarray(start, start + attr.itemSize), i * attr.itemSize);
        }
        geometry.setAttribute(name, new THREE.BufferAttribute(data, attr.itemSize, attr.normalized));
      }
      geometry.setIndex(new THREE.BufferAttribute(Uint32Array.from(vertices, (_, index) => index), 1));
      const part = node.isMesh ? new THREE.Mesh(geometry, node.material.clone())
        : new THREE.LineSegments(geometry, node.material.clone());
      part.userData.rhinoRanges = [[0, vertices.length / stride, id]];
      part.matrixAutoUpdate = false;
      part.matrix.makeTranslation(...moves[id]).multiply(node.matrixWorld);
      group.add(part);
    }
  });
  return group;
}

async function loadPublishedModel() {
  let nextModel;
  const started = performance.now();
  try {
    const response = await fetch('/api/current', {
      cache: 'no-store', headers: etag ? { 'If-None-Match': etag } : {},
    });
    if (response.status === 304) {
      loadError = false;
      updateSyncUI();
      return;
    }
    if (!response.ok) throw new Error(`服务器返回 ${response.status}`);
    const next = await response.json();
    if (!next.revision || next.revision === state?.revision) {
      etag = response.headers.get('ETag');
      loadError = false;
      updateSyncUI();
      return;
    }
    loadingModel = true;
    updateSyncUI();
    const beforePatches = state?.patches || [];
    const afterPatches = next.patches || [];
    const incremental = Boolean(model && next.baseRevision &&
      (state.baseRevision || state.revision) === next.baseRevision &&
      beforePatches.length < afterPatches.length &&
      beforePatches.every((patch, index) => patch.revision === afterPatches[index].revision));
    const loadedPatches = await loadPatchScenes(afterPatches.slice(incremental ? beforePatches.length : 0));
    if (!incremental) nextModel = (await loader.loadAsync(next.url)).scene;
    if (model && liveInfo.phase === 'paused') {
      if (nextModel) dispose(nextModel);
      loadedPatches.forEach((patch) => { if (patch.scene) dispose(patch.scene); });
      return;
    }
    const differentDocument = state?.rhinoDocument && next.rhinoDocument &&
      (state.rhinoDocument.slot !== next.rhinoDocument.slot ||
       state.rhinoDocument.runtimeSerialNumber !== next.rhinoDocument.runtimeSerialNumber);
    const first = !model || state?.source !== next.source || Boolean(differentDocument);
    const nextEdges = first ? (next.triangles || 0) <= 300000 : showEdges;
    const pendingGeometry = [];
    const owner = incremental ? model : nextModel;
    if (!incremental) prepareScene(owner, next, pendingGeometry, nextEdges);
    applyPatches(owner, loadedPatches, next, pendingGeometry, nextEdges);
    const activeGeometry = new Set();
    let count = 0;
    owner.traverse((node) => {
      if ((node.isMesh || node.isLineSegments) && !node.userData.outline) {
        count++;
        if (node.isMesh) activeGeometry.add(node.geometry);
      }
    });
    cancelGesture();
    regionView.clear();
    wheelFocus = undefined;
    const nextOrigin = new THREE.Vector3(...(owner.userData.rhinoOrigin || [0, 0, 0]));
    if (!first) navigation.shift(origin.clone().sub(nextOrigin));
    origin = nextOrigin;
    const shouldRestore = !model && (reloading || resuming);
    selected = [];
    committed = [];
    pending = false;
    showSelection();
    if (model && !incremental) { scene.remove(model); dispose(model); }
    if (grid) { scene.remove(grid); dispose(grid); }
    model = owner;
    nextModel = null;
    if (!incremental) scene.add(model);
    state = next;
    etag = response.headers.get('ETag');
    showEdges = nextEdges;
    $('edges').setAttribute('aria-pressed', String(showEdges));
    picking.setModel(model);
    bounds = new THREE.Box3().setFromObject(model);
    diagonal = bounds.getSize(new THREE.Vector3()).length() || 1;
    section.setModel(bounds, next.unit.replace('UnitSystem.', ''), origin, first);
    const center = bounds.getCenter(new THREE.Vector3());
    const gridSize = Math.pow(10, Math.ceil(Math.log10(diagonal))) * 2;
    grid = new THREE.GridHelper(gridSize, 40, '#b6c2b4', '#dfe3da');
    grid.rotation.x = Math.PI / 2;
    grid.position.set(center.x, center.y, bounds.min.z - diagonal * 0.003);
    scene.add(grid);
    navigation.setBounds(bounds);
    const camera = navigation.camera;
    const view = new THREE.Frustum().setFromProjectionMatrix(
      new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
    );
    if (first || (!next.liveBinding && !view.intersectsBox(bounds))) fit();
    $('title').textContent = next.title;
    $('tag').textContent = next.demo ? 'DEMO / 示例模型' : 'MODEL / 建模成果';
    $('subtitle').textContent = '查看模型后，在聊天中继续提出修改。';
    loadError = false;
    updateSyncUI();
    $('stats').textContent = `${next.objectCount || count} 个构件 · ${next.unit.replace('UnitSystem.', '')}`;
    $('updated').textContent = `更新于 ${new Date(next.updatedAt).toLocaleTimeString('zh-CN', { hour12: false })}`;
    geometryNotice = next.omitted?.length
      ? `有 ${next.omitted.length} 项几何显示不完整。缺失渲染网格时会尝试显示边线，详情见发布报告。`
      : '';
    notice(geometryNotice);
    window.previewState = {
      revision: next.revision, meshCount: count, objectCount: next.objectCount || count,
      triangles: next.triangles || 0, segments: next.segments || 0,
    };
    annotationView.setModel(next, origin);
    window.previewState.modelReadyMs = Math.round(performance.now() - started);
    window.previewState.sync = next.sync || { kind: 'full' };
    warmPicking(model, [...new Set(pendingGeometry)].filter((item) => activeGeometry.has(item)), window.previewState, started);
    if (shouldRestore) void restoreSelection(next.revision).catch(() => notice('暂时无法恢复上次选择。'));
    redraw();
  } catch (error) {
    if (nextModel) dispose(nextModel);
    loadError = true;
    notice(`预览暂时无法更新：${error.message}`);
  } finally {
    loadingModel = false;
    updateSyncUI();
  }
}

function updateSyncUI() {
  const status = $('status');
  const button = $('sync-model');
  const live = liveInfo.mode === 'live';
  const phase = liveInfo.phase;
  const labels = { paused: '同步已暂停', disconnected: '连接断开', error: '同步失败 · 版本落后' };
  const caughtUp = phase === 'synced' && state?.revision === liveInfo.revision && !loadingModel && !loadError;
  const text = loadError ? '等待重新连接'
    : live ? (labels[phase] || (caughtUp ? '实时同步' : '正在同步…'))
    : loadingModel ? '正在载入模型…' : state ? '模型已同步' : '等待模型';
  status.replaceChildren();
  if ((!live && state && !loadingModel && !loadError) || caughtUp) status.append(document.createElement('i'));
  status.append(text);
  $('sync-mode').textContent = live ? 'Rhino 当前文档' : '文件模式';
  status.title = liveInfo.error || liveInfo.document?.path || '';
  button.hidden = !live && (!state || Boolean(state.demo || state.rhinoDocument));
  if (!syncBusy) {
    button.textContent = live ? ({ paused: '恢复同步', disconnected: '重新连接', error: '重试同步' }[phase] || '暂停同步') : '同步模型';
    button.disabled = live && phase === 'disconnected' && !liveInfo.canReconnect;
  }
  if (liveInfo.document?.name) {
    $('subtitle').textContent = 'Rhino 文档 · ' + liveInfo.document.name;
    $('subtitle').title = liveInfo.document.path;
  } else if (state) {
    $('subtitle').textContent = '查看模型后，在聊天中继续提出修改。';
    $('subtitle').title = '';
  }
}

async function pollLive() {
  if (liveTask) return liveTask;
  liveTask = (async () => {
    try {
      const response = await fetch('/api/live', { cache: 'no-store' });
      if (!response.ok) return;
      liveInfo = await response.json();
      updateSyncUI();
    } catch { /* The model poll reports connection failures. */ }
  })().finally(() => { liveTask = undefined; });
  return liveTask;
}

function showSyncMessage(message, error = false) {
  const output = $('sync-message');
  clearTimeout(syncMessageTimer);
  output.textContent = message;
  output.hidden = !message;
  output.toggleAttribute('data-error', error);
  if (message) syncMessageTimer = setTimeout(() => { output.hidden = true; }, error ? 7500 : 3500);
}

$('sync-model').onclick = async () => {
  const button = $('sync-model');
  if (button.disabled || syncBusy || (!state && liveInfo.mode !== 'live')) return;
  const live = liveInfo.mode === 'live';
  const revision = state?.revision;
  const action = { paused: 'resume', disconnected: 'reconnect', error: 'retry' }[liveInfo.phase] || 'pause';
  syncBusy = true;
  button.disabled = true;
  button.textContent = '正在同步…';
  button.setAttribute('aria-busy', 'true');
  showSyncMessage('');
  try {
    const response = await fetch(live ? '/api/live' : '/api/sync', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(live ? { action, bindingId: liveInfo.bindingId } : { revision }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    if (live) {
      liveInfo = result;
      if (action !== 'pause') await pollLive();
      return;
    }
    await poll(true);
    if (state.revision !== result.revision) await poll(true);
    if (state.revision !== result.revision) throw new Error('最新预览暂未载入，请稍后查看。');
    showSyncMessage(result.changed ? '已载入 Rhino 最新保存的版本' : '已是 Rhino 最新保存的版本');
  } catch (error) {
    showSyncMessage('同步未完成：' + error.message, true);
  } finally {
    syncBusy = false;
    button.disabled = false;
    button.removeAttribute('aria-busy');
    updateSyncUI();
  }
};

function ndc(x, y) {
  const rect = canvas.getBoundingClientRect();
  return new THREE.Vector2(2 * (x - rect.left) / rect.width - 1, 1 - 2 * (y - rect.top) / rect.height);
}

function surfaceUnderCursor(x, y) {
  // Wait for the batched acceleration tree on large models before raycasting during movement.
  if (state.triangles > 300000 && !window.previewState?.pickingReadyMs) return;
  return picking.surfacePoint(ndc(x, y), navigation.camera);
}

function moveView(event) {
  const { clientX: x, clientY: y } = event;
  const { x: previousX, y: previousY } = gesture;
  if (x === previousX && y === previousY) return;
  regionView.clear();
  if (event.shiftKey && !gesture.panning && navigation.camera.isPerspectiveCamera) {
    gesture.anchor = surfaceUnderCursor(previousX, previousY);
  }
  gesture.panning = event.shiftKey;
  navigation.drag(x - previousX, y - previousY, canvas.clientHeight, event.shiftKey, gesture.anchor);
  gesture.x = x;
  gesture.y = y;
  lastMotion = performance.now();
  redraw();
}

function handleSelection(event, start) {
  if (!state) return;
  const camera = navigation.camera;
  const tolerance = navigation.unitsPerPixel(canvas.clientHeight) * 3;
  const end = ndc(event.clientX, event.clientY);
  let picks;
  if (!start.dragged) {
    const hit = picking.pointPick(end, camera, tolerance);
    picks = hit ? [hit] : [];
  } else {
    const area = regionView.box(start, event.clientX, event.clientY);
    const hits = picking.boxPick(toNdcBox(area), camera, event.clientX < start.x);
    picks = [...hits.keys()].map((id) => ({ id, point: null }));
    if (picks.length) {
      const primary = picks.at(-1);
      const hit = picking.pointPick(hits.get(primary.id), camera, tolerance);
      if (hit?.id === primary.id) primary.point = hit.point;
    }
  }
  if (event.ctrlKey) {
    const removed = new Set(picks.map(({ id }) => id));
    void select(selected.filter(({ id }) => !removed.has(id)));
  } else if (event.shiftKey) {
    const previous = new Set(selected.map(({ id }) => id));
    void select([...selected, ...picks.filter(({ id }) => !previous.has(id))]);
  } else {
    void select(picks);
  }
}

function toNdcBox({ x, y, width, height }) {
  return { left: x * 2 - 1, right: (x + width) * 2 - 1,
    top: 1 - y * 2, bottom: 1 - (y + height) * 2 };
}

function setMode(next) {
  mode = next;
  $('mode-objects').setAttribute('aria-pressed', String(mode === 'objects'));
  $('mode-region').setAttribute('aria-pressed', String(mode === 'region'));
  $('mode-hint').textContent = mode === 'region' ? '左键拖框批注 · Esc 取消' : '左键点选 / 拖框';
  canvas.classList.toggle('region-mode', mode === 'region');
  if (mode === 'region' && selected.length) void select([]);
}

function handleRegion(event, start) {
  const rect = regionView.box(start, event.clientX, event.clientY);
  if (!start.dragged || !regionView.valid(rect)) return;
  const candidateObjectIds = [...picking.boxPick(toNdcBox(rect), navigation.camera, true).keys()];
  const snapshot = {
    kind: 'region', camera: navigation.capture(origin), section: section.capture(),
    region: { rect, frame: regionView.frame(), candidateObjectIds },
  };
  selectionOverlay.visible = false;
  try {
    renderer.render(scene, navigation.camera);
    annotationView.beginRegion(snapshot, regionView.capture(rect));
  } finally {
    selectionOverlay.visible = true;
    redraw();
  }
}

function hideBox() { $('selection-box').hidden = true; }
function cancelGesture() {
  const id = gesture?.id;
  gesture = null;
  hideBox();
  canvas.style.cursor = '';
  if (id !== undefined && canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
}

canvas.addEventListener('contextmenu', (event) => event.preventDefault());
canvas.addEventListener('pointerdown', (event) => {
  if (!state || gesture || (event.button !== 0 && event.button !== 2)) return;
  if (event.button === 0) regionView.clear();
  wheelFocus = undefined;
  gesture = { id: event.pointerId, button: event.button, x: event.clientX, y: event.clientY };
  canvas.setPointerCapture(event.pointerId);
  if (event.button === 2) canvas.style.cursor = 'grabbing';
});
canvas.addEventListener('pointermove', (event) => {
  if (gesture?.id !== event.pointerId) return;
  const { clientX: x, clientY: y } = event;
  if (gesture.button === 2) {
    moveView(event);
  } else {
    gesture.dragged ||= Math.hypot(x - gesture.x, y - gesture.y) > 4;
    if (!gesture.dragged) return;
    const box = $('selection-box');
    box.hidden = false;
    box.classList.toggle('region', mode === 'region');
    box.classList.toggle('crossing', mode === 'objects' && x < gesture.x);
    regionView.place(box, regionView.box(gesture, x, y));
  }
});
canvas.addEventListener('pointerup', (event) => {
  if (gesture?.id !== event.pointerId || event.button !== gesture.button) return;
  const start = gesture;
  if (start.button === 2) moveView(event);
  cancelGesture();
  if (start.button === 0) {
    try {
      if (mode === 'region') handleRegion(event, start);
      else handleSelection(event, start);
    }
    catch (error) { notice('选取暂时不可用：' + error.message); }
  }
});
canvas.addEventListener('pointercancel', cancelGesture);
canvas.addEventListener('lostpointercapture', (event) => { if (gesture?.id === event.pointerId) cancelGesture(); });
canvas.addEventListener('wheel', (event) => {
  event.preventDefault();
  if (!state || gesture || !event.deltaY) return;
  regionView.clear();
  const units = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? canvas.clientHeight : 1;
  const { clientX: x, clientY: y } = event;
  const now = performance.now();
  if (!wheelFocus || now - wheelFocus.time > 260 || Math.hypot(x - wheelFocus.x, y - wheelFocus.y) > 3) {
    wheelFocus = { x, y, point: surfaceUnderCursor(x, y) };
  }
  wheelFocus.time = now;
  navigation.zoom(ndc(x, y), event.deltaY * units, wheelFocus.point);
  lastMotion = now;
  redraw();
}, { passive: false });

$('fit').onclick = fit;
$('mode-objects').onclick = () => { regionView.clear(); cancelGesture(); setMode('objects'); };
$('mode-region').onclick = () => { regionView.clear(); cancelGesture(); setMode('region'); };
for (const view of ['iso', 'top', 'front']) {
  $(view).onclick = () => { regionView.clear(); navigation.setView(view); updateViewButtons(); };
}
$('clear').onclick = () => select([]);
function addEdges(node) {
  if (node.userData.edges) return;
  const edges = new THREE.LineSegments(new THREE.EdgesGeometry(node.geometry, 30), new THREE.LineBasicMaterial({ color: '#4f5b54', transparent: true, opacity: 0.35, clippingPlanes: section.planes }));
  edges.userData.outline = true;
  node.userData.edges = edges;
  node.add(edges);
}
$('edges').onclick = () => {
  showEdges = !showEdges;
  $('edges').setAttribute('aria-pressed', String(showEdges));
  model?.traverse((node) => {
    if (showEdges && node.isMesh) addEdges(node);
    if (node.userData.outline) node.visible = showEdges;
  });
  redraw();
};
window.addEventListener('keydown', (event) => {
  if (event.defaultPrevented || $('annotation-editor').open || $('ref-lightbox').open) return;
  if (event.key === 'Escape') {
    cancelGesture();
    regionView.clear();
    if (selected.length) void select([]);
  }
  if (event.key.toLowerCase() === 'f' && !event.ctrlKey && !event.metaKey && !event.altKey &&
      !event.target.closest?.('input, select, textarea, [contenteditable]')) fit();
});
new ResizeObserver(() => {
  cancelGesture();
  wheelFocus = undefined;
  regionView.resize();
}).observe(viewport);
canvas.addEventListener('webglcontextrestored', redraw);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) { redraw(); void refreshPreview(); }
});
async function refreshPreview() {
  await pollLive();
  await poll();
}
void refreshPreview();
setInterval(() => { if (!document.hidden) void refreshPreview(); }, 650);
