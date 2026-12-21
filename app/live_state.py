"""Resolve the Rhino bridge's revision-bound snapshot."""
from pathlib import Path
import re
import time

from preview_state import STATE, read_json, write_json


LIVE = STATE / 'live'


def require_live(binding_id, generation, snapshot=None):
    if not re.fullmatch(r'[0-9a-f]{32}', binding_id) or not isinstance(generation, int):
        raise ValueError('实时同步标识无效')
    try:
        connection = read_json(LIVE / 'connection.json')
        control = read_json(LIVE / 'control.json')
    except FileNotFoundError as error:
        raise ValueError('Rhino 实时连接已断开') from error
    if (connection.get('bindingId') != binding_id or control.get('bindingId') != binding_id
            or not connection.get('connected')
            or time.time() * 1000 - connection.get('heartbeat', 0) > 8000):
        raise ValueError('Rhino 实时连接已断开')
    if control.get('mode') != 'running' or connection.get('paused'):
        raise ValueError('实时同步已暂停')
    if connection.get('generation') != generation or connection.get('snapshotGeneration') != generation:
        raise ValueError('Rhino 已有更新的改动，请等待最新预览')
    name = (f'delta-{generation}.json' if connection.get('snapshotKind') == 'delta'
            else f'snapshot-{generation}.3dm')
    expected = (LIVE / binding_id / name).resolve()
    if (connection.get('snapshotFile') != expected.name or
            (snapshot is not None and Path(snapshot).resolve() != expected)):
        raise ValueError('实时预览快照标识无效')
    return connection, expected


def verify_live_snapshot(current):
    live = current.get('liveBinding')
    if live:
        require_live(live['id'], live['generation'], current.get('deltaPath') or current.get('snapshotPath'))


def enter_file_mode(previous):
    live = previous.get('liveBinding')
    if not live:
        return
    control_path = LIVE / 'control.json'
    try:
        control = read_json(control_path)
    except FileNotFoundError:
        return
    if control.get('bindingId') == live['id']:
        control.update(mode='file', nonce=max(int(time.time() * 1000), control.get('nonce', 0) + 1))
        write_json(control_path, control)
