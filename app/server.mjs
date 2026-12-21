
import http from 'node:http';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createLiveSync } from './live_sync.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const skillRoot = path.resolve(root, '..');
const agentsDirectory = path.dirname(path.dirname(skillRoot));
const projectData = path.join(path.dirname(agentsDirectory), '.modeling');
const projectRuntime = path.basename(agentsDirectory) === '.agents' && existsSync(projectData)
  ? path.join(projectData, 'rhino-preview') : path.join(skillRoot, 'runtime');
const runtime = path.resolve(process.env.RHINO_PREVIEW_RUNTIME || projectRuntime);
const statePath = path.join(runtime, 'state', 'current.json');
const selections = path.join(runtime, 'state', 'selections');
const annotations = path.join(runtime, 'state', 'annotations');
const vendor = path.join(skillRoot, 'vendor', 'three');
const port = Number(process.argv[2] || process.env.RHINO_PREVIEW_PORT || 2776);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid preview port');
const host = `127.0.0.1:${port}`;
const origin = `http://${host}`;
const idPattern = /^[0-9a-f]{32}$/;
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.glb': 'model/gltf-binary',
  '.json': 'application/json; charset=utf-8',
};
const pages = new Map([['/', 'index.html'], ...['viewer.js', 'annotations.js', 'navigation.js', 'picking.js', 'section.js', 'region.js', 'style.css']
  .map(file => [`/${file}`, file])]);
const stateWrites = new Map();
const runFile = promisify(execFile);
let stateCache;
let syncJob;
const liveSync = createLiveSync({ runtime, readState, optionalJSON, runFile, root, port });

function sendJSON(res, status, value) {
  res.writeHead(status, { 'Content-Type': types['.json'], 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

async function readState() {
  try {
    const stat = await fs.stat(statePath, { bigint: true });
    const stamp = `${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`;
    if (stateCache?.stamp === stamp) return stateCache;
    const bytes = await fs.readFile(statePath);
    const state = JSON.parse(bytes);
    stateCache = { stamp, bytes, state };
    return stateCache;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { state: { revision: null }, bytes: Buffer.from('{"revision":null}') };
  }
}

async function optionalJSON(target, fallback) {
  try { return JSON.parse(await fs.readFile(target, 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return fallback;
  }
}

async function writeForRevision(target, value, revision) {
  await fs.mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify(value));
    // Windows readers and scanners can briefly hold the destination open.
    for (const wait of [0, 25, 75, 200, 400]) {
      if (wait) await delay(wait);
      if ((await readState()).state.revision !== revision) return false;
      try {
        await fs.rename(temporary, target);
        return true;
      } catch (error) {
        if (wait === 400 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      }
    }
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

async function queueWrite(target, action) {
  const previous = stateWrites.get(target) || Promise.resolve();
  const current = previous.catch(() => {}).then(action);
  stateWrites.set(target, current);
  try { return await current; }
  finally {
    if (stateWrites.get(target) === current) stateWrites.delete(target);
  }
}

function targetFields(targets, state) {
  const objects = targets.map(({ objectId, point }) => ({ objectId, point, name: state.objects[objectId].name }));
  const primary = objects.at(-1);
  return { objects, objectIds: objects.map(item => item.objectId), objectId: primary?.objectId ?? null, point: primary?.point ?? null, name: primary?.name ?? null };
}

async function recordSelection(target, { session, revision, targets, sequence }, res) {
  const { state } = await readState();
  if (revision !== state.revision) return sendJSON(res, 409, { error: '模型已更新，请重新点选' });
  if (targets.some(({ objectId }) => !Object.hasOwn(state.objects, objectId))) {
    return sendJSON(res, 400, { error: '当前模型缺少选集中的构件' });
  }
  const previous = await optionalJSON(target, null);
  if (previous?.revision === revision && previous.sequence >= sequence) {
    return sendJSON(res, 409, { error: '已收到较新的点选' });
  }
  const written = await writeForRevision(target, {
    session, revision, sequence, source: state.source, sourceSha256: state.sourceSha256,
    ...targetFields(targets, state), selectedAt: new Date().toISOString(),
  }, revision);
  if (!written) return sendJSON(res, 409, { error: '模型已更新，请重新点选' });
  return sendJSON(res, 200, { ok: true });
}

async function readJSONBody(req, res, allowFiles = false) {
  const type = req.headers['content-type'] || '';
  const multipart = allowFiles && type.startsWith('multipart/form-data;');
  if (req.headers.origin !== origin || (!multipart && !type.startsWith('application/json'))) {
    sendJSON(res, 403, { error: 'Local origin required' });
    return null;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > (multipart ? 57 : 4) * 1024 * 1024) {
      sendJSON(res, 413, { error: '请求内容过长' });
      return null;
    }
    chunks.push(chunk);
  }
  if (multipart) {
    try {
      const form = await new Response(Buffer.concat(chunks), { headers: { 'content-type': type } }).formData();
      const meta = form.get('note');
      if (typeof meta !== 'string' || meta.length > 4 * 1024 * 1024) throw new Error();
      return { ...JSON.parse(meta), uploads: form.getAll('file'), screenshot: form.get('screenshot') };
    } catch {
      sendJSON(res, 400, { error: '无法读取图片或批注，请重新选择。' });
      return null;
    }
  }
  return { ...JSON.parse(Buffer.concat(chunks).toString('utf8')), uploads: [], screenshot: null };
}

const isId = (value) => typeof value === 'string' && idPattern.test(value);
const isPoint = (value) => Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);

async function publishLatest(state) {
  const args = [
    path.join(root, 'publish.py'), state.source, `--title=${state.title}`,
    '--port', String(port), '--expected-revision', state.revision,
  ];
  const { stdout } = await runFile(process.env.RHINO_PREVIEW_PYTHON || 'python', args, {
    cwd: root, env: { ...process.env, RHINO_PREVIEW_RUNTIME: runtime, PYTHONUTF8: '1' },
    timeout: 180000, windowsHide: true,
  });
  const { revision, reused } = JSON.parse(stdout);
  return { revision, changed: !reused && revision !== state.revision };
}

async function syncModel(req, res) {
  if (req.method !== 'POST') return sendJSON(res, 405, { error: 'Method not allowed' });
  const input = await readJSONBody(req, res);
  if (!input) return;
  if (!isId(input.revision)) return sendJSON(res, 400, { error: '请先载入模型再同步。' });
  const { state } = await readState();
  if ((await liveSync.status()).mode === 'live')
    return sendJSON(res, 409, { error: '当前模型由 Rhino 实时连接负责同步。' });
  if (input.revision !== state.revision)
    return sendJSON(res, 409, { error: '预览已更新，请等待当前版本载入后重试。' });
  if (!state.source || state.demo || state.rhinoDocument)
    return sendJSON(res, 409, { error: '只有已保存的 Rhino 模型文件可以直接同步。' });
  if (syncJob && syncJob.revision !== state.revision)
    return sendJSON(res, 409, { error: '上一版模型正在同步，请稍后重试。' });
  if (!syncJob) {
    syncJob = {
      revision: state.revision,
      result: publishLatest(state).finally(() => { syncJob = undefined; }),
    };
  }
  try {
    return sendJSON(res, 200, await syncJob.result);
  } catch (error) {
    if ((await readState()).state.revision !== state.revision)
      return sendJSON(res, 409, { error: '同步期间发布了另一个版本，请等待它载入。' });
    console.error(error.stderr?.trim() || error.message);
    return sendJSON(res, 422, { error: '无法读取最新模型。请确认 Rhino 已完成保存后重试。' });
  }
}

function readTargets(input, requirePoint = false) {
  const targets = input.objects === undefined
    ? (input.objectId === null ? [] : [{ objectId: input.objectId, point: input.point ?? null }])
    : input.objects;
  if (!Array.isArray(targets)) return null;
  const seen = new Set();
  for (const item of targets) {
    if (typeof item?.objectId !== 'string' || seen.has(item.objectId) ||
        ((requirePoint || item.point != null) && !isPoint(item.point))) return null;
    seen.add(item.objectId);
  }
  return targets.map(({ objectId, point }) => ({ objectId, point: point ?? null }));
}

async function select(req, res, url) {
  if (req.method === 'GET') {
    const session = url.searchParams.get('session');
    if (!isId(session)) return sendJSON(res, 400, { error: '无效的点选会话' });
    const record = await optionalJSON(path.join(selections, `${session}.json`), null);
    const { state } = await readState();
    return sendJSON(res, 200, { selection: record?.revision === state.revision ? record : null });
  }
  if (req.method !== 'POST') return sendJSON(res, 405, { error: 'Method not allowed' });
  const input = await readJSONBody(req, res);
  if (input === null) return;
  const { session, revision, sequence } = input;
  const targets = readTargets(input);
  if (!isId(session) || !isId(revision) || !targets ||
      !Number.isSafeInteger(sequence) || sequence < 1) {
    return sendJSON(res, 400, { error: '无效的点选数据' });
  }
  const target = path.join(selections, `${session}.json`);
  return queueWrite(target, () => recordSelection(target, { session, revision, targets, sequence }, res));
}

const refRoot = path.join(runtime, 'state', 'references');
const refPattern = /^[a-f0-9]{32}\.(jpg|png|webp)$/;
const mime = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
const MB = 1024 * 1024;

function format(bytes) {
  if (bytes.length < 16) return null;
  if (bytes.readUInt32BE(0) === 0x89504e47 && bytes.readUInt32BE(4) === 0x0d0a1a0a) return 'png';
  if (bytes.readUIntBE(0, 3) === 0xffd8ff) return 'jpg';
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return null;
}

async function readImageFile(file) {
  const bytes = Buffer.from(await file.arrayBuffer());
  const ext = format(bytes);
  if (!ext || file.type !== mime[ext]) throw new Error('只支持有效的 JPG、PNG 和 WebP 图片。');
  const key = randomUUID().replaceAll('-', '') + '.' + ext;
  const name = path.basename(file.name).replace(/[\x00-\x1f]/g, '').slice(0, 160) || key;
  return { ref: { key, name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') },
    file: { key, bytes } };
}

async function prepareImages(input, previous) {
  const retained = input.retain ?? previous.map(r => r.key);
  const uploads = input.uploads;
  if (!Array.isArray(retained) || new Set(retained).size !== retained.length ||
      retained.length + uploads.length > 8) throw new Error('每条批注最多 8 张参考图。');
  const images = retained.map(key => previous.find(r => r.key === key && refPattern.test(key)));
  if (images.some(r => !r)) throw new Error('参考图已变更，请重新编辑。');
  let total = images.reduce((n, r) => n + r.size, 0);
  const files = [];
  for (const file of uploads) {
    if (typeof file === 'string' || file.size > 12 * MB || (total += file.size) > 48 * MB)
      throw new Error('每张图片不超过 12 MB，每条批注合计不超过 48 MB。');
    const prepared = await readImageFile(file);
    images.push(prepared.ref);
    files.push(prepared.file);
  }
  return { images, files };
}

function readRegion(input, state) {
  const { rect, frame, candidateObjectIds } = input.region || {};
  if (!rect || !frame || ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) ||
      rect.x < 0 || rect.y < 0 || rect.width <= 0 || rect.height <= 0 ||
      rect.x + rect.width > 1 + 1e-9 || rect.y + rect.height > 1 + 1e-9 ||
      ![frame.width, frame.height].every(value => Number.isFinite(value) && value > 0 && value <= 32768) ||
      !Array.isArray(candidateObjectIds) || candidateObjectIds.some(id => typeof id !== 'string' || !Object.hasOwn(state.objects, id))) return null;
  return { rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    frame: { width: frame.width, height: frame.height }, candidateObjectIds: [...new Set(candidateObjectIds)] };
}

function noteReferences(note) {
  return [...(note?.images || []), ...(note?.region?.screenshot ? [note.region.screenshot] : [])];
}

async function serveReference(res, session, key) {
  const data = await optionalJSON(path.join(annotations, session + '.json'), { notes: [] });
  if (!data.notes.some(n => noteReferences(n).some(img => img.key === key)))
    return sendJSON(res, 404, { error: '参考图不存在' });
  const file = await fs.open(path.join(refRoot, session, key));
  try {
    res.writeHead(200, { 'Content-Type': mime[key.split('.')[1]], 'Cache-Control': 'private, no-cache',
      'Cross-Origin-Resource-Policy': 'same-origin', 'X-Content-Type-Options': 'nosniff' });
    await pipeline(file.createReadStream(), res);
  } finally { await file.close(); }
}

async function reviewNotes(req, res, url) {
  if (req.method === 'GET') {
    const session = url.searchParams.get('session');
    if (!isId(session)) return sendJSON(res, 400, { error: '无效的批注会话' });
    const { notes } = await optionalJSON(path.join(annotations, `${session}.json`), { notes: [] });
    return sendJSON(res, 200, { notes });
  }
  const removing = req.method === 'DELETE';
  const editing = req.method === 'PATCH';
  if (!editing && !removing && req.method !== 'POST') return sendJSON(res, 405, { error: 'Method not allowed' });
  const input = await readJSONBody(req, res, !removing);
  if (!input) return;
  const { session, revision, id } = input;
  const text = typeof input.text === 'string' ? input.text.trim() : '';
  if (!isId(session) || !isId(revision) || ((editing || removing) && (typeof id !== 'string' || !/^A[0-9]{2,}$/.test(id))))
    return sendJSON(res, 400, { error: '无效的批注会话或版本' });
  const target = path.join(annotations, session + '.json');
  return queueWrite(target, async () => {
    const { state } = await readState();
    if (revision !== state.revision) return sendJSON(res, 409, { error: '模型已更新，请在当前版本重新定位' });
    const data = await optionalJSON(target, { session, next: 1, notes: [] });
    const index = (editing || removing) ? data.notes.findIndex(n => n.id === id && n.revision === revision) : -1;
    const old = data.notes[index];
    if ((editing || removing) && !old) return sendJSON(res, 404, { error: '当前版本没有这条批注' });
    if (old && (editing || input.version != null) && input.version !== (old.version || 1))
      return sendJSON(res, 409, { error: '批注已被更新。请先复制草稿，再重新打开批注。' });
    const folder = path.join(refRoot, session);
    const previous = old?.images || [];
    let files = [];
    if (removing) {
      data.notes.splice(index, 1);
    } else {
      const binding = editing && input.rebind !== true ? old : input;
      const kind = binding.kind || 'objects';
      if (!['objects', 'region'].includes(kind) || (editing && kind !== (old.kind || 'objects')) ||
          (editing && kind === 'region' && input.rebind === true))
        return sendJSON(res, 400, { error: '无效的批注类型或重新定位请求。' });
      const region = kind === 'region' ? readRegion(binding, state) : null;
      const targets = region ? [] : readTargets(binding, true);
      const { camera, section } = binding;
      if ((kind === 'region' ? !region || !text || !camera?.view : !targets?.length) ||
          !isPoint(camera?.position) || !isPoint(camera?.target) ||
          camera.position.every((v,i) => v === camera.target[i]) || text.length > 1000 ||
          (camera.view !== undefined && !['iso', 'top', 'front'].includes(camera.view)) ||
          (camera.projection !== undefined && camera.projection !== (camera.view === 'top' || camera.view === 'front' ? 'orthographic' : 'perspective')) ||
          (camera.fov !== undefined && (!Number.isFinite(camera.fov) || camera.fov <= 0 || camera.fov >= 180)) ||
          (['top', 'front'].includes(camera.view) && (!Number.isFinite(camera.height) || camera.height <= 0)) ||
          (section != null && (!['x', 'y', 'z'].includes(section.axis) || !Number.isFinite(section.position) ||
            typeof section.reversed !== 'boolean')) ||
          targets.some(o => !Object.hasOwn(state.objects, o.objectId)))
        return sendJSON(res, 400, { error: '请检查选集、视角和批注长度。' });
      let prepared;
      try {
        prepared = await prepareImages(input, previous);
        if (region) {
          if (editing) {
            region.screenshot = old.region.screenshot;
          } else {
            const file = input.screenshot;
            if (!file || typeof file === 'string' || file.size > 4 * MB)
              throw new Error('请重新圈选区域以生成截图。');
            const shot = await readImageFile(file);
            region.screenshot = shot.ref;
            prepared.files.push(shot.file);
          }
        }
      }
      catch (error) { return sendJSON(res, 400, { error: error.message }); }
      const { images } = prepared;
      if (!text && !images.length) return sendJSON(res, 400, { error: '请填写意见或添加参考图。' });
      files = prepared.files;
      const now = new Date().toISOString();
      const fields = { ...targetFields(targets, state),
        kind, camera: { position: camera.position, target: camera.target, view: camera.view, height: camera.height,
          projection: camera.projection, fov: camera.fov },
        section: section ?? null, text, images, ...(region && { region }),
      };
      if (editing) {
        data.notes[index] = { ...old, ...fields, updatedAt: now, version: (old.version || 1) + 1 };
      } else {
        data.notes.push({ id: 'A' + String(data.next++).padStart(2, '0'), revision, ...fields,
          source: state.source, sourceSha256: state.sourceSha256, createdAt: now, version: 1 });
      }
    }
    const created = [];
    let committed = false;
    try {
      if (files.length) await fs.mkdir(folder, { recursive: true });
      for (const {key, bytes} of files) {
        const filename = path.join(folder, key);
        const handle = await fs.open(filename, 'wx');
        created.push(filename);
        try { await handle.writeFile(bytes); } finally { await handle.close(); }
      }
      committed = await writeForRevision(target, data, revision);
      if (!committed) return sendJSON(res, 409, { error: '模型已更新，请在当前版本重新定位' });
    } finally {
      if (!committed) await Promise.allSettled(created.map(f => fs.unlink(f)));
    }
    // Only unlink managed copies no longer used by any note in this session.
    for (const {key} of noteReferences(old)) {
      if (refPattern.test(key) && !data.notes.some(n => noteReferences(n).some(img => img.key === key)))
        await fs.unlink(path.join(folder, key)).catch(error => console.warn(error.code, key));
    }
    return sendJSON(res, old ? 200 : 201, { notes: data.notes });
  });
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.headers.host !== host) return sendJSON(res, 403, { error: 'Local host only' });
    const url = new URL(req.url, origin);
    const photo = url.pathname.match(/^\/api\/references\/([a-f0-9]{32})\/([^/]+)$/);
    if (req.method === 'GET' && photo && refPattern.test(photo[2]))
      return await serveReference(res, photo[1], photo[2]);
    if (url.pathname === '/api/selection') {
      return await select(req, res, url);
    }
    if (url.pathname === '/api/sync') {
      return await syncModel(req, res);
    }
    if (url.pathname === '/api/live') {
      if (req.method === 'GET') return sendJSON(res, 200, await liveSync.status());
      if (req.method !== 'POST') return sendJSON(res, 405, { error: 'Method not allowed' });
      const input = await readJSONBody(req, res);
      if (!input) return;
      try { return sendJSON(res, 200, await liveSync.control(input.action, input.bindingId)); }
      catch (error) { return sendJSON(res, 409, { error: error.message }); }
    }
    if (url.pathname === '/api/annotations') {
      return await reviewNotes(req, res, url);
    }
    if (req.method !== 'GET') return sendJSON(res, 405, { error: 'Method not allowed' });
    if (url.pathname === '/api/health') {
      const { state } = await readState();
      return sendJSON(res, 200, { service: 'rhino-preview', protocol: 10, skillRoot, runtime, revision: state.revision });
    }
    if (url.pathname === '/api/current') {
      const { state, bytes } = await readState();
      const etag = `"${state.revision || 'empty'}"`;
      const headers = { 'Content-Type': types['.json'], 'Cache-Control': 'no-cache', ETag: etag };
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, headers);
        return res.end();
      }
      res.writeHead(200, headers);
      return res.end(bytes);
    }
    const asset = url.pathname.match(/^\/models\/([a-f0-9]{32}\.glb)$/);
    if (asset) {
      const file = await fs.open(path.join(runtime, 'models', asset[1]));
      try {
        const stat = await file.stat();
        res.writeHead(200, {
          'Content-Type': types['.glb'],
          'Content-Length': stat.size,
          'Cache-Control': 'private, max-age=31536000, immutable',
          'X-Content-Type-Options': 'nosniff',
        });
        await pipeline(file.createReadStream(), res);
      } finally {
        await file.close();
      }
      return;
    }
    let file;
    if (url.pathname === '/vendor/bvh.js') {
      file = path.join(skillRoot, 'vendor', 'three-mesh-bvh', 'index.module.js');
    } else if (url.pathname.startsWith('/vendor/')) {
      file = path.resolve(vendor, decodeURIComponent(url.pathname.slice(8)));
      if (!file.startsWith(vendor + path.sep) || !file.endsWith('.js')) return sendJSON(res, 403, {});
    } else if (pages.has(url.pathname)) {
      file = path.join(root, pages.get(url.pathname));
    } else {
      return sendJSON(res, 404, {});
    }
    const data = await fs.readFile(file);
    res.writeHead(200, {
      'Content-Type': types[path.extname(file)],
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(data);
  } catch (error) {
    if (res.headersSent) {
      res.destroy();
    } else if (error instanceof SyntaxError || error instanceof URIError) {
      sendJSON(res, 400, { error: '无效的请求或预览状态' });
    } else if (error.code === 'ENOENT') {
      sendJSON(res, 404, { error: '找不到预览文件，请重新发布' });
    } else {
      console.error(error);
      sendJSON(res, 500, { error: '预览服务出错，请查看服务日志' });
    }
  }
});

server.on('error', (error) => {
  console.error(error.code === 'EADDRINUSE' ? `Port ${port} is already in use (EADDRINUSE).` : error);
  process.exitCode = 1;
});
server.listen(port, '127.0.0.1', () => console.log(`Rhino Preview: ${origin}`));
liveSync.start();
