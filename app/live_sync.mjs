import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const bindingPattern = /^[a-f0-9]{32}$/;
const snapshotPattern = /^(?:snapshot-[1-9][0-9]*\.3dm|delta-[1-9][0-9]*\.json)$/;

export function createLiveSync({ runtime, readState, optionalJSON, runFile, root, port }) {
  const directory = path.join(runtime, 'state', 'live');
  const connectionPath = path.join(directory, 'connection.json');
  const controlPath = path.join(directory, 'control.json');
  const ackPath = path.join(directory, 'ack.json');
  let busy = false;
  let worker, request;

  function startWorker() {
    if (worker) return worker;
    const child = spawn(process.env.RHINO_PREVIEW_PYTHON || 'python', [
      path.join(root, 'publish_delta.py'), '--worker',
    ], { cwd: root, env: { ...process.env, RHINO_PREVIEW_RUNTIME: runtime, PYTHONUTF8: '1' },
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    worker = child;
    const output = createInterface({ input: child.stdout });
    output.on('line', (line) => {
      if (!request || worker !== child) return;
      const pending = request;
      request = null;
      clearTimeout(pending.timer);
      try {
        const result = JSON.parse(line);
        if (!result.ok) throw new Error(result.error);
        pending.resolve(result);
      } catch (error) { pending.reject(error); }
    });
    child.stderr.on('data', (chunk) => console.error('增量转换：', chunk.toString().trim()));
    function stopped(error) {
      if (worker !== child) return;
      worker = null;
      if (request) {
        const pending = request;
        request = null;
        clearTimeout(pending.timer);
        pending.reject(error);
      }
    }
    child.on('error', stopped);
    child.on('exit', () => stopped(new Error('增量转换进程已停止')));
    child.stdin.on('error', stopped);
    return child;
  }

  function runDelta(source, bindingId, generation, expected) {
    const child = startWorker();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        if (request) { request = null; reject(new Error('增量转换超时')); }
      }, 180000);
      request = { resolve, reject, timer };
      child.stdin.write(JSON.stringify({ source, bindingId, generation, expected }) + '\n');
    });
  }

  async function writeJSON(target, value) {
    const temporary = target + '.' + randomUUID() + '.tmp';
    await fs.mkdir(directory, { recursive: true });
    try {
      await fs.writeFile(temporary, JSON.stringify(value));
      for (const wait of [0, 25, 75, 200, 400]) {
        if (wait) await delay(wait);
        try { await fs.rename(temporary, target); return; }
        catch (error) {
          if (wait === 400 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
        }
      }
    } finally { await fs.rm(temporary, { force: true }); }
  }

  async function connectionState() {
    const connection = await optionalJSON(connectionPath, null);
    const control = await optionalJSON(controlPath, null);
    if (!connection || !bindingPattern.test(connection.bindingId) || control?.bindingId !== connection.bindingId)
      return { connection: null, control: null, alive: false };
    return { connection, control,
      alive: Number.isFinite(connection.heartbeat) && Date.now() - connection.heartbeat < 8000 };
  }

  async function status() {
    const { state } = await readState();
    const { connection, control, alive } = await connectionState();
    if ((!connection || control.mode === 'file') && !state.liveBinding) return { mode: 'file' };
    const current = state.liveBinding;
    if (!connection) return { mode: 'live', phase: 'disconnected', canReconnect: false };
    const matches = current?.id === connection.bindingId && current.generation === connection.generation;
    let phase;
    if (!alive || !connection.connected || control.mode === 'file') phase = 'disconnected';
    else if (control.mode === 'paused') phase = 'paused';
    else if (connection.error) phase = 'error';
    else if (!matches || connection.paused || connection.capturing) phase = 'syncing';
    else phase = 'synced';
    return {
      mode: 'live', phase, bindingId: connection.bindingId, generation: connection.generation,
      document: { name: connection.title, path: connection.documentPath,
        slot: connection.slot, serial: connection.documentSerial },
      revision: matches ? state.revision : null, canReconnect: alive && !connection.closed,
      error: connection.error || null, sync: matches ? { ...state.sync, captureMilliseconds: connection.captureMilliseconds } : null,
    };
  }

  async function control(action, bindingId) {
    const details = await connectionState();
    const { connection } = details;
    if (!details.alive || connection?.bindingId !== bindingId || connection.closed)
      throw new Error('Rhino 连接已关闭，需要重新绑定目标文档。');
    if (!['pause', 'resume', 'retry', 'reconnect'].includes(action)) throw new Error('无效的同步操作。');
    await writeJSON(controlPath, {
      bindingId, mode: action === 'pause' ? 'paused' : 'running',
      nonce: Math.max(Date.now(), (details.control.nonce || 0) + 1),
    });
    return status();
  }

  function usable(details, bindingId, generation) {
    const { connection, control, alive } = details;
    return alive && connection?.bindingId === bindingId && connection.connected &&
      !connection.paused && control.mode === 'running' &&
      connection.generation === generation && connection.snapshotGeneration === generation;
  }

  async function acknowledge(connection, result, error) {
    if ((await connectionState()).connection?.bindingId !== connection.bindingId) return;
    await writeJSON(ackPath, {
      bindingId: connection.bindingId, generation: connection.snapshotGeneration, result, error,
    });
    // Keep the published snapshot for feedback verification and the newest pending capture.
    const folder = path.join(directory, connection.bindingId);
    const { state } = await readState();
    for (const file of await fs.readdir(folder).catch(() => [])) {
      if (!snapshotPattern.test(file)) continue;
      const target = path.join(folder, file);
      if (target === state.snapshotPath || target === state.deltaPath || file === connection.snapshotFile && result === 'success') continue;
      if (Number(file.match(/-(\d+)\./)[1]) > connection.snapshotGeneration) continue;
      await fs.rm(target, { force: true }).catch(() => {});
    }
  }

  async function tick() {
    if (busy) return;
    busy = true;
    try {
      const details = await connectionState();
      const { connection, control, alive } = details;
      if (!connection || !alive || control.mode === 'file' || control.mode === 'paused') return;
      if (connection.paused) return;
      const incremental = connection.snapshotKind === 'delta';
      const expected = incremental ? 'delta-' + connection.snapshotGeneration + '.json'
        : 'snapshot-' + connection.snapshotGeneration + '.3dm';
      if (!Number.isSafeInteger(connection.snapshotGeneration) || connection.snapshotGeneration < 1 ||
          connection.snapshotFile !== expected) return;
      const generation = connection.snapshotGeneration, bindingId = connection.bindingId;
      const acknowledged = await optionalJSON(ackPath, null);
      if (acknowledged?.bindingId === bindingId && acknowledged.generation === generation) return;
      const { state } = await readState();
      if (state.liveBinding?.id === bindingId && state.liveBinding.generation === generation) {
        await acknowledge(connection, 'success');
      } else if (!usable(details, bindingId, generation)) {
        await acknowledge(connection, 'discarded');
      } else {
        const snapshot = path.join(directory, bindingId, connection.snapshotFile);
        try {
          if (incremental) {
            await runDelta(snapshot, bindingId, generation, state.revision || 'empty');
          } else {
            await runFile(process.env.RHINO_PREVIEW_PYTHON || 'python', [
              path.join(root, 'publish.py'), snapshot, '--port', String(port),
              '--expected-revision', state.revision || 'empty', '--live-binding', bindingId,
              '--live-generation', String(generation),
            ], { cwd: root, env: { ...process.env, RHINO_PREVIEW_RUNTIME: runtime, PYTHONUTF8: '1' },
              timeout: 180000, windowsHide: true });
          }
          await acknowledge(connection, 'success');
        } catch (error) {
          const latest = await connectionState();
          if (!usable(latest, bindingId, generation) || (await readState()).state.revision !== state.revision) {
            await acknowledge(connection, 'discarded');
          } else if (incremental) {
            console.error('增量同步回退：', error.stderr?.trim() || error.message);
            await acknowledge(connection, 'full');
          } else {
            console.error(error.stderr?.trim() || error.message);
            await acknowledge(connection, 'failed', '预览转换失败，可点击重试。');
          }
        }
      }
    } catch (error) { console.error('Live sync:', error.message); }
    finally { busy = false; }
  }

  function start() {
    startWorker();
    setInterval(() => void tick(), 150).unref();
  }
  return { status, control, start };
}
