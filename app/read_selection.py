"""Resolve one viewer tab's selections or annotations against the on-disk model."""
import argparse
import json
from pathlib import Path
import re
import heapq
import math

from preview_state import RUNTIME, STATE, read_json, read_source
from live_state import verify_live_snapshot


CURRENT = STATE / 'current.json'


def validate_session(session):
    if not re.fullmatch(r'[0-9a-f]{32}', session):
        raise ValueError('会话 ID 格式无效，请使用当前预览标签页 URL 中的 session')


def same_model(item, current):
    return all(item.get(key) == current[key] for key in ('revision', 'source', 'sourceSha256'))


def objects_for(item):
    if 'objects' in item:
        return item['objects']
    if not item.get('objectId'):
        return []
    return [{key: item.get(key) for key in ('objectId', 'name', 'point')}]


def valid_objects(item, current):
    objects = objects_for(item)
    return bool(objects) and all(obj['objectId'] in current['objects'] for obj in objects)


def valid_annotation(note, current):
    if note.get('kind') != 'region':
        return valid_objects(note, current)
    region = note.get('region') or {}
    ids = region.get('candidateObjectIds')
    return (not objects_for(note) and isinstance(ids, list)
            and all(isinstance(key, str) and key in current['objects'] for key in ids))


def verify_model(current, record_path, record, action):
    verify_live_snapshot(current)
    try:
        source_hash = read_source(Path(current.get('deltaPath') or current.get('snapshotPath') or current['source']))
    except FileNotFoundError as error:
        raise ValueError('预览源文件已移动或删除，请重新发布') from error
    if source_hash != current.get('deltaSha256', current['sourceSha256']):
        raise ValueError(f'源文件已更改，请重新发布并{action}')
    if current.get('baseSnapshotSha256') and read_source(Path(current['snapshotPath'])) != current['baseSnapshotSha256']:
        raise ValueError('增量基线快照已变化，请重新同步')
    if read_json(CURRENT)['revision'] != current['revision'] or read_json(record_path) != record:
        raise ValueError('核对期间预览或反馈发生变化，请重新读取')
    verify_live_snapshot(current)


def live_fields(current):
    return {key: current[key] for key in ('liveBinding', 'snapshotPath', 'deltaPath', 'deltaSha256') if key in current}


def add_context(result, current, neighbors, radius):
    """Read a revision-bound local index once, never reparse GLB for picks."""
    result['unit'] = current['unit']
    groups = result.get('notes') or [result]
    for group in groups:
        if group.get('kind') == 'region':
            group['candidateObjects'] = [
                {'objectId': key, 'name': current['objects'][key]['name']}
                for key in group['region']['candidateObjectIds']
            ]
    digest = current.get('conversionCache', {}).get('spatialSha256')
    if not digest:
        result['spatialWarning'] = '旧版预览无空间索引，保留原始点选。请用相同参数重新发布。'
        return
    revision = current['revision']
    if not re.fullmatch(r'[0-9a-f]{32}', revision):
        raise ValueError('预览版本无效')
    path = RUNTIME / 'models' / f'{revision}.spatial.json'
    try:
        data = path.read_bytes()
    except FileNotFoundError as error:
        raise ValueError('空间索引缺失，请重新发布') from error
    from hashlib import sha256
    if sha256(data).hexdigest() != digest:
        raise ValueError('空间索引校验失败，请重新发布')
    index = json.loads(data)
    if any(index.get(k) != current[k] for k in ('revision', 'sourceSha256', 'unit')):
        raise ValueError('空间索引不属于当前版本，请重新发布')
    entries = index['objects']
    picked = {obj['objectId'] for group in groups for obj in group['objects']}
    candidates = {obj['objectId'] for group in groups for obj in group.get('candidateObjects', [])}
    if entries.keys() != current['objects'].keys() or not (picked | candidates) <= entries.keys():
        raise ValueError('索引构件与当前预览不一致，请重新发布')

    def describe(key):
        entry = entries[key]
        b = entry['bounds']
        return {'layer': entry['layer'], 'kind': entry['kind'],
                **({'geometryCrc': entry['geometryCrc']} if 'geometryCrc' in entry else {}),
                'bounds': [round(x, 6) for x in b],
                'sizeXYZ': [round(b[i+3] - b[i], 6) for i in range(3)]}

    def distances(point, skip):
        x, y, z = point
        for key, entry in entries.items():
            if key in skip:
                continue
            a,b,c,d,e,f = entry['bounds']
            distance = math.hypot(max(a-x, x-d, 0), max(b-y, y-e, 0), max(c-z, z-f, 0))
            if radius is None or distance <= radius:
                # When several boxes contain the point, prefer the more local ones.
                yield distance, d-a + e-b + f-c, key

    catalog = {}
    result['nearbyObjects'] = catalog
    for group in groups:
        for candidate in group.get('candidateObjects', []):
            candidate.update(describe(candidate['objectId']))
        skip = {obj['objectId'] for obj in group['objects']}
        group['objects'] = [dict(obj) for obj in group['objects']]
        for obj in group['objects']:
            obj.update(describe(obj['objectId']))
            if not neighbors or not obj.get('point'):
                continue
            nearby = []
            for distance, _, key in heapq.nsmallest(neighbors, distances(obj['point'], skip)):
                if key not in catalog:
                    catalog[key] = {'name': current['objects'][key]['name'], **describe(key)}
                nearby.append({'objectId': key, 'boxDistance': round(distance, 6)})
            obj['nearby'] = nearby


def resolve_selection(session, neighbors=3, radius=None):
    validate_session(session)
    selection_path = STATE / 'selections' / f'{session}.json'
    try:
        current = read_json(CURRENT)
        selection = read_json(selection_path)
    except FileNotFoundError as error:
        raise ValueError('当前预览会话还没有选中构件，请在预览中点选') from error
    if selection['session'] != session or not same_model(selection, current):
        raise ValueError('模型已更新，请在当前预览中重新点选')
    if not valid_objects(selection, current):
        raise ValueError('当前预览会话没有有效选集，请重新点选')
    result = {**selection, 'objects': objects_for(selection), 'rhinoDocument': current.get('rhinoDocument'),
              **live_fields(current)}
    add_context(result, current, neighbors, radius)
    verify_model(current, selection_path, selection, '点选')
    return result


def resolve_annotations(session, ids, neighbors=3, radius=None):
    validate_session(session)
    notes_path = STATE / 'annotations' / f'{session}.json'
    try:
        current = read_json(CURRENT)
        record = read_json(notes_path)
    except FileNotFoundError as error:
        raise ValueError('当前预览会话没有已保存的批注') from error
    if record.get('session') != session:
        raise ValueError('批注会话与当前标签页不符')
    active = {note['id']: {**note, 'objects': objects_for(note)} for note in record['notes']
              if same_model(note, current) and valid_annotation(note, current)}
    if ids:
        unavailable = [note_id for note_id in ids if note_id not in active]
        if unavailable:
            raise ValueError(f"当前版本没有这些有效批注：{'、'.join(unavailable)}")
        notes = [active[note_id] for note_id in dict.fromkeys(ids)]
    else:
        notes = list(active.values())
    if not notes:
        raise ValueError('当前版本没有有效批注。请在正在预览的版本中添加批注。')
    result = {'session': session, 'revision': current['revision'], 'source': current['source'],
              'sourceSha256': current['sourceSha256'], 'rhinoDocument': current.get('rhinoDocument'),
              'notes': notes, **live_fields(current)}
    # Never trust client names as paths. Return only verified, session-local files.
    folder = (STATE / 'references' / session).resolve()

    def verified_image(ref, note_id):
        key = ref.get('key', '')
        if not isinstance(key, str) or not re.fullmatch(r'[a-f0-9]{32}\.(jpg|png|webp)', key):
            raise ValueError(f"{note_id} 图片标识无效")
        path = (folder / key).resolve()
        if (path.parent != folder or not path.is_file() or path.stat().st_size != ref.get('size')
                or read_source(path) != ref.get('sha256')):
            raise ValueError(f"{note_id} 图片缺失或内容已更改")
        return {**ref, 'path': str(path)}

    for note in notes:
        note['images'] = [verified_image(ref, note['id']) for ref in note.get('images', [])]
        if note.get('kind') == 'region':
            region = note['region']
            note['region'] = {**region, 'screenshot': verified_image(region.get('screenshot') or {}, note['id']),
                              'needsDepthReference': not region['candidateObjectIds']}
            note['scope'] = '区域位置和可见候选供核对，依据文字确定实际修改范围'
    add_context(result, current, neighbors, radius)
    verify_model(current, notes_path, record, '添加批注')
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('session', help='当前预览标签页 URL 中的 session 参数')
    parser.add_argument('--annotations', nargs='*', metavar='ID', help='读取当前版本的全部批注，或指定编号')
    parser.add_argument('--revision', help='若提供复制的预览版本，必须与实际读取的版本相同')
    parser.add_argument('--brief', action='store_true', help='省略重复元数据，保留全部选中 GUID 与空间信息')
    parser.add_argument('--neighbors', type=int, default=3, help='每个落点的邻近构件数，0 至 30')
    parser.add_argument('--radius', type=float, help='最大点到包围盒距离，模型单位')
    args = parser.parse_args()
    if not 0 <= args.neighbors <= 30 or (args.radius is not None and
                                         (not math.isfinite(args.radius) or args.radius < 0)):
        parser.error('邻近构件数应为 0 至 30，半径应为非负有限数')
    try:
        result = (resolve_selection(args.session, args.neighbors, args.radius) if args.annotations is None
                  else resolve_annotations(args.session, args.annotations, args.neighbors, args.radius))
        if args.revision is not None and args.revision != result['revision']:
            raise ValueError('复制的版本已过期，请从当前预览重新复制批注定位')
        if args.brief:
            for note in result.get('notes', []):
                note['images'] = [{'name': item['name'], 'path': item['path']} for item in note['images']]
                keys = ['source', 'revision', 'sourceSha256', 'createdAt', 'objectId', 'point', 'name']
                if note.get('kind') != 'region':
                    keys.append('camera')
                else:
                    shot = note['region']['screenshot']
                    note['region']['screenshot'] = {'name': shot['name'], 'path': shot['path']}
                for key in keys:
                    note.pop(key, None)
            # Short aliases reference candidates only. Do not use them as edit targets.
            catalog = result.get('nearbyObjects', {})
            aliases = {key: f'N{i}' for i, key in enumerate(catalog, 1)}
            for group in result.get('notes') or [result]:
                for obj in group['objects']:
                    if 'nearby' in obj:
                        obj['nearby'] = {aliases[n['objectId']]: n['boxDistance'] for n in obj['nearby']}
            result['nearbyObjects'] = {aliases[k]: [v['layer'], v['name'], v['bounds']] for k,v in catalog.items()}
        print(json.dumps(result, separators=(',', ':')))
    except (ValueError, OSError) as error:
        parser.exit(1, f'{error}\n')
