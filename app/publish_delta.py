"""Publish only the changed Rhino roots, keeping the full base GLB immutable."""
import argparse
from datetime import datetime, timezone
from hashlib import sha256
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import uuid

from publish import check_revision, publication_lock
from preview_state import RUNTIME, STATE, read_json, read_source, write_json
from live_state import require_live
from convert_model import convert


def publish_delta(source, binding_id, generation, expected):
    connection, actual = require_live(binding_id, generation, source)
    if connection.get('snapshotKind') != 'delta':
        raise ValueError('增量快照类型不符')
    delta = read_json(actual)
    current = read_json(STATE / 'current.json')
    check_revision(current, expected)
    if (delta['bindingId'] != binding_id or delta['generation'] != generation or
            current.get('liveBinding') != {'id': binding_id, 'generation': delta['baseGeneration']} or
            current['unit'] != delta['unit']):
        raise ValueError('增量基线不连续')
    patches = current.get('patches', [])
    if len(patches) >= 60:
        raise ValueError('增量基线需要重新生成')

    models = RUNTIME / 'models'
    index_path = models / f"{current['revision']}.spatial.json"
    if read_source(index_path) != current['conversionCache']['spatialSha256']:
        raise ValueError('基线空间索引校验失败')
    entries = read_json(index_path)['objects']
    ids = set(delta['ids'])
    moves = delta.get('moves', {})
    if (not ids or not (set(delta['roots']) | set(moves)) <= ids or
            set(delta['roots']) & set(moves)):
        raise ValueError('增量构件清单无效')
    if not set(moves) <= entries.keys():
        raise ValueError('平移构件缺少有效基线')
    if any('triangles' not in item or 'segments' not in item for item in entries.values()):
        raise ValueError('需要生成支持增量的基线')
    if any('roots' not in issue for issue in current['omitted']):
        raise ValueError('基线缺少构件诊断索引')

    revision = uuid.uuid4().hex
    changed_spatial = {}
    with TemporaryDirectory(prefix='rhino-delta-', dir=RUNTIME) as folder:
        pending = Path(folder) / f'{revision}.glb'
        report, labels, unit = convert(actual, pending, changed_spatial, delta)
        digest = report['source_sha256']
        next_entries = {key: value for key, value in entries.items() if key not in ids}
        next_entries.update(changed_spatial)
        objects = {key: value for key, value in current['objects'].items() if key not in ids}
        objects.update(labels)
        for key, move in moves.items():
            offset = move['offset']
            if len(offset) != 3:
                raise ValueError('平移坐标无效')
            previous = entries[key]
            next_entries[key] = {**previous, 'geometryCrc': move['crc'],
                                 'bounds': [coord + offset[i % 3] for i, coord in enumerate(previous['bounds'])]}
            objects[key] = current['objects'][key]
        if set(next_entries) != set(objects):
            raise ValueError('增量构件与空间索引不一致')

        failures = {}
        for issue in current['omitted']:
            roots = set(issue['roots']) - (ids - set(moves))
            if roots:
                failures[(issue['id'], issue['code'])] = {**issue, 'roots': roots}
        for issue in report['omitted']:
            key = (issue['id'], issue['code'])
            roots = set(issue['roots'])
            if key in failures:
                roots.update(failures[key]['roots'])
            failures[key] = {**issue, 'roots': roots}
        omitted = [{**issue, 'roots': sorted(issue['roots']),
                    'affectedObjectCount': len(issue['roots'])} for issue in failures.values()]
        triangles = sum(item['triangles'] for item in next_entries.values())
        segments = sum(item['segments'] for item in next_entries.values())
        patch = {'revision': revision, 'ids': sorted(ids),
                 'url': f'/models/{revision}.glb' if pending.is_file() else None,
                 'moves': {key: value['offset'] for key, value in moves.items()}}
        source_hash = sha256((current['sourceSha256'] + digest).encode('ascii')).hexdigest()
        updated = {**current, 'revision': revision, 'sourceSha256': source_hash,
                   'baseRevision': current.get('baseRevision', current['revision']),
                   'baseSnapshotSha256': current.get('baseSnapshotSha256', current['sourceSha256']),
                   'patches': [*patches, patch], 'deltaPath': str(actual), 'deltaSha256': digest,
                   'liveBinding': {'id': binding_id, 'generation': generation},
                   'updatedAt': datetime.now(timezone.utc).isoformat(), 'unit': unit,
                   'objects': objects, 'objectCount': len(objects), 'triangles': triangles,
                   'segments': segments, 'omitted': omitted,
                   'sync': {'kind': 'delta', 'changedObjects': len(ids), 'translatedObjects': len(moves),
                            'payloadBytes': actual.stat().st_size,
                            'assetBytes': pending.stat().st_size if pending.is_file() else 0}}
        with publication_lock():
            check_revision(read_json(STATE / 'current.json'), expected)
            require_live(binding_id, generation, actual)
            if read_source(actual) != digest:
                raise ValueError('增量快照发生变化')
            if pending.is_file():
                pending.replace(models / pending.name)
            index = models / f'{revision}.spatial.json'
            write_json(index, {'revision': revision, 'sourceSha256': source_hash,
                               'unit': unit, 'objects': next_entries})
            updated['conversionCache'] = {**current['conversionCache'], 'spatialSha256': read_source(index)}
            write_json(models / f'{revision}.report.json', {
                **report, 'source': current['source'], 'source_sha256': source_hash,
                'object_count': len(objects), 'triangles': triangles, 'segments': segments,
                'omitted': omitted, 'incremental': updated['sync']})
            require_live(binding_id, generation, actual)
            write_json(STATE / 'current.json', updated)
    return {'revision': revision, **updated['sync']}


def worker():
    """Keep the native geometry decoder and NumPy loaded across short edits."""
    for line in sys.stdin:
        try:
            request = json.loads(line)
            result = publish_delta(Path(request['source']).resolve(), request['bindingId'],
                                   request['generation'], request['expected'])
            print(json.dumps({'ok': True, **result}), flush=True)
        except Exception as error:
            print(json.dumps({'ok': False, 'error': str(error)}, ensure_ascii=False), flush=True)


if __name__ == '__main__':
    if sys.argv[1:] == ['--worker']:
        worker()
        sys.exit(0)
    parser = argparse.ArgumentParser()
    parser.add_argument('source', type=Path)
    parser.add_argument('--expected-revision', required=True)
    parser.add_argument('--live-binding', required=True)
    parser.add_argument('--live-generation', required=True, type=int)
    args = parser.parse_args()
    try:
        print(json.dumps(publish_delta(args.source.resolve(), args.live_binding, args.live_generation, args.expected_revision)))
    except (ValueError, OSError, KeyError) as error:
        parser.exit(1, f'{error}\n')
