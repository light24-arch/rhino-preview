"""Publish a Rhino file to the local preview. Source files are read only."""
import argparse
from contextlib import contextmanager
from hashlib import sha256
import json
import msvcrt
import os
import re
import sys
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from tempfile import TemporaryDirectory

from preview_state import ROOT, RUNTIME, STATE, read_json, write_json, read_source, source_signature

sys.path.insert(0, str(ROOT / 'vendor' / 'python'))
# Keep verified cache hits free of the native Rhino and NumPy imports.
CONVERTER_KEY = sha256(Path(__file__).with_name('convert_model.py').read_bytes()
                       + (ROOT / 'vendor/python/rhino3dm/__init__.py').read_bytes()).hexdigest()


def demo(path):
    import rhino3dm as r
    doc = r.File3dm()
    doc.Settings.ModelUnitSystem = r.UnitSystem.Meters
    for name, x, y, z, w, d, h, color in [
        ('场地基座', -12, -10, -0.6, 24, 20, 0.6, (190, 189, 180, 255)),
        ('主楼', -7, -4, 0, 8, 9, 8, (219, 210, 193, 255)),
        ('东侧展厅', 1, -4, 0, 6, 6, 3.5, (162, 181, 181, 255)),
        ('入口雨棚', -3, -7, 2.5, 7, 3, 0.3, (106, 125, 122, 255)),
        ('屋顶采光体', -5.5, -2.5, 8, 5, 5, 0.5, (157, 177, 183, 255)),
    ]:
        mesh = r.Mesh()
        for vx, vy, vz in [(0,0,0),(1,0,0),(1,1,0),(0,1,0),(0,0,1),(1,0,1),(1,1,1),(0,1,1)]:
            mesh.Vertices.Add(x+vx*w, y+vy*d, z+vz*h)
        for face in [(0,3,2,1),(0,1,5,4),(1,2,6,5),(2,3,7,6),(3,0,4,7),(4,5,6,7)]:
            mesh.Faces.AddFace(*face)
        attr = r.ObjectAttributes()
        attr.Name = name
        attr.ObjectColor = color
        doc.Objects.AddMesh(mesh, attr)
    if not doc.Write(str(path), 8):
        raise ValueError('无法创建演示模型')


@contextmanager
def publication_lock():
    """Serialize commits while allowing independent conversions to run in parallel."""
    with (STATE / 'publish.lock').open('a+b') as lock:
        lock.seek(0)
        msvcrt.locking(lock.fileno(), msvcrt.LK_LOCK, 1)
        try:
            yield
        finally:
            lock.seek(0)
            msvcrt.locking(lock.fileno(), msvcrt.LK_UNLCK, 1)


def prune_history(models, active):
    """Keep the current version, recent history and a short grace period for readers."""
    cutoff = time.time() - 120
    history = []
    for path in models.glob('*.glb'):
        if re.fullmatch(r'[0-9a-f]{32}', path.stem):
            try:
                history.append((path.stat().st_mtime, path))
            except FileNotFoundError:
                pass
    history.sort(reverse=True)
    for age_order, (modified, path) in enumerate(history):
        if path.stem != active and age_order >= 3 and (modified < cutoff or age_order >= 8):
            path.unlink(missing_ok=True)
            path.with_suffix('.spatial.json').unlink(missing_ok=True)
            path.with_suffix('.report.json').unlink(missing_ok=True)
    failures = []
    for path in models.glob('*.report.json'):
        revision = path.name.removesuffix('.report.json')
        if revision != active and re.fullmatch(r'[0-9a-f]{32}', revision) and not (models / f'{revision}.glb').exists():
            failures.append((path.stat().st_mtime, path))
    for _, path in sorted(failures, reverse=True)[8:]:
        path.unlink(missing_ok=True)


def reusable_preview(models, source, identity):
    """Reuse only the current preview and retain its revision and selections."""
    current = STATE / 'current.json'
    try:
        state = read_json(current)
        if not isinstance(state, dict) or any(state.get(key) != value for key, value in identity.items()):
            return None
        revision = state.get('revision', '')
        cache = state.get('conversionCache')
        if (not isinstance(cache, dict) or cache.get('converter') != CONVERTER_KEY
                or not isinstance(revision, str) or not re.fullmatch(r'[0-9a-f]{32}', revision)
                or state.get('url') != f'/models/{revision}.glb'):
            return None
        asset = models / f'{revision}.glb'
        report = asset.with_suffix('.report.json')
        if (not report.is_file() or read_source(asset) != cache.get('assetSha256')
                or read_source(report) != cache.get('reportSha256')
                or read_source(asset.with_suffix('.spatial.json')) != cache.get('spatialSha256')):
            return None
        source_stamp = source_signature(source.stat())
        if read_source(source) != state.get('sourceSha256'):
            return None
        # The bytes were checked outside the lock so publishing a different model can proceed.
        with publication_lock():
            latest = read_json(current)
            if (isinstance(latest, dict) and latest.get('revision') == revision
                    and source_signature(source.stat()) == source_stamp):
                return state, report
    except (OSError, ValueError):
        # A missing, invalid or replaced cache uses the normal conversion path.
        return None
    return None


def print_publication(state, report_path, port, reused):
    print(json.dumps({'viewer': f'http://127.0.0.1:{port}/', 'revision': state['revision'],
                      'objects': state['objectCount'], 'triangles': state['triangles'],
                      'segments': state['segments'], 'omittedCount': len(state['omitted']),
                      'report': str(report_path), 'reused': reused}, indent=2))


def check_revision(current, expected):
    if expected is not None and (current.get('revision') or 'empty') != expected:
        raise ValueError('同步期间预览已切换到另一个版本')


def publish(source, title=None, is_demo=False, port=2776, rhino_document=None,
            expected_revision=None, live_binding=None):
    models = RUNTIME / 'models'
    STATE.mkdir(parents=True, exist_ok=True)
    models.mkdir(exist_ok=True)
    identity = {'source': str(source.resolve()), 'title': title or source.stem,
                'demo': is_demo, 'rhinoDocument': rhino_document}
    if live_binding:
        from live_state import require_live
        binding_id, generation = live_binding
        connection, snapshot = require_live(binding_id, generation, source)
        document_path = connection['documentPath']
        identity.update(source=document_path or str(snapshot.parent / 'document.3dm'),
                        title=connection['title'], rhinoDocument={
                            'slot': connection['slot'], 'runtimeSerialNumber': connection['documentSerial'],
                            'documentPath': document_path,
                        }, liveBinding={'id': binding_id, 'generation': generation},
                        snapshotPath=str(snapshot))
    if expected_revision is not None:
        try:
            original = read_json(STATE / 'current.json')
        except FileNotFoundError:
            original = {}
        check_revision(original, expected_revision)
    cached = reusable_preview(models, source, identity)
    if cached is not None:
        state, report_path = cached
        check_revision(state, expected_revision)
        if live_binding:
            require_live(*live_binding, source)
        print_publication(state, report_path, port, reused=True)
        return
    from convert_model import convert
    revision = uuid.uuid4().hex
    target = models / f'{revision}.glb'
    report_path = target.with_suffix('.report.json')
    with TemporaryDirectory(prefix='rhino-publish-', dir=RUNTIME) as folder:
        pending = Path(folder) / target.name
        try:
            spatial = {}
            stamp = source_signature(source.stat())
            report, objects, unit = convert(source, pending, spatial)
        except ValueError as error:
            pending_report = pending.with_suffix('.report.json')
            if pending_report.exists():
                with publication_lock():
                    failure = read_json(pending_report)
                    failure['output'] = str(target)
                    write_json(report_path, failure)
                raise ValueError(f'{error}。详情见 {report_path}') from error
            raise
        state = {**identity, 'revision': revision, 'url': f'/models/{revision}.glb',
                 'sourceSha256': report['source_sha256'],
                 'updatedAt': datetime.now(timezone.utc).isoformat(),
                 'unit': unit, 'triangles': report['triangles'], 'segments': report['segments'],
                 'objectCount': report['object_count'], 'objects': objects, 'omitted': report['omitted']}
        report['output'] = str(target)
        asset_hash = read_source(pending)
        with publication_lock():
            if source_signature(source.stat()) != stamp:
                raise ValueError('转换期间源文件发生变化，请保存完成后重新发布')
            # Keep live tabs and annotations on an identical model during upgrades.
            previous = STATE / 'current.json'
            try:
                old = read_json(previous)
            except (FileNotFoundError, ValueError):
                old = {}
            check_revision(old if isinstance(old, dict) else {}, expected_revision)
            if live_binding:
                require_live(*live_binding, source)
            old_id = old.get('revision') if isinstance(old, dict) else None
            if (isinstance(old_id, str) and re.fullmatch(r'[0-9a-f]{32}', old_id)
                    and all(old.get(k) == v for k, v in identity.items())
                    and old.get('sourceSha256') == state['sourceSha256']
                    and old.get('objects') == objects):
                original = models / f'{old_id}.glb'
                if original.is_file() and read_source(original) == asset_hash:
                    target, revision = original, old_id
                    report_path = target.with_suffix('.report.json')
                    report['output'] = str(target)
                    state.update(revision=revision, url=f'/models/{revision}.glb',
                                 updatedAt=old.get('updatedAt', state['updatedAt']))
            if target.name == pending.name:
                pending.replace(target)
            write_json(report_path, report)
            index_path = target.with_suffix('.spatial.json')
            write_json(index_path, {'revision': revision, 'sourceSha256': state['sourceSha256'],
                                    'unit': unit, 'objects': spatial})
            state['conversionCache'] = {'converter': CONVERTER_KEY, 'assetSha256': asset_hash,
                                        'reportSha256': read_source(report_path),
                                        'spatialSha256': read_source(index_path)}
            if live_binding:
                require_live(*live_binding, source)
            else:
                from live_state import enter_file_mode
                enter_file_mode(old if isinstance(old, dict) else {})
            write_json(STATE / 'current.json', state)
            try:
                prune_history(models, revision)
            except OSError as error:
                print(f'预览已发布，历史缓存清理失败：{error}', file=sys.stderr)
    print_publication(state, report_path, port, reused=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('source', type=Path, nargs='?')
    parser.add_argument('--demo', action='store_true')
    parser.add_argument('--title')
    parser.add_argument('--port', type=int, default=os.environ.get('RHINO_PREVIEW_PORT') or 2776)
    parser.add_argument('--rhino-slot')
    parser.add_argument('--rhino-doc-serial', type=int)
    parser.add_argument('--expected-revision')
    parser.add_argument('--live-binding')
    parser.add_argument('--live-generation', type=int)
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error('端口必须介于 1 和 65535 之间')
    if (args.rhino_slot is None) != (args.rhino_doc_serial is None):
        parser.error('Rhino slot 与文档序列号需要一同提供')
    if args.demo == bool(args.source):
        parser.error('请指定 .3dm 文件或 --demo')
    if args.expected_revision is not None and (args.demo or
            not re.fullmatch(r'(?:[0-9a-f]{32}|empty)', args.expected_revision)):
        parser.error('请提供有效的预览版本')
    if ((args.live_binding is None) != (args.live_generation is None) or
            (args.live_binding is not None and (args.demo or args.rhino_slot is not None
                                               or args.live_generation < 1))):
        parser.error('请提供有效的实时绑定和代次')
    try:
        if args.demo:
            RUNTIME.mkdir(parents=True, exist_ok=True)
            source = RUNTIME / 'demo.3dm'
            demo(source)
            publish(source, args.title or '庭院展馆 · 建筑体块示例', True, args.port)
        else:
            source = args.source.resolve()
            if source.suffix.lower() != '.3dm' or not source.is_file():
                parser.error('请提供可以读取的 .3dm 文件')
            rhino_document = (None if args.rhino_slot is None else
                              {'slot': args.rhino_slot, 'runtimeSerialNumber': args.rhino_doc_serial})
            publish(source, args.title, port=args.port, rhino_document=rhino_document,
                    expected_revision=args.expected_revision,
                    live_binding=(args.live_binding, args.live_generation) if args.live_binding else None)
    except (ValueError, OSError) as error:
        parser.exit(1, f'{error}\n')
