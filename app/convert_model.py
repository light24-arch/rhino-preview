"""Convert a stable Rhino file snapshot to a local-coordinate GLB."""
from array import array
from collections import Counter
import json
import math
from pathlib import Path
import struct
from tempfile import TemporaryDirectory

import rhino3dm as r
from preview_state import read_source

try:
    import numpy as np
except ImportError:
    np = None


TRIANGLES = 4
LINES = 1
CELL_SIZE = 2 ** 16
BATCH_INDEX_LIMIT = 450_000
LINEAR_CHANNEL = bytes(
    round(255 * (value / 12.92 if value <= 0.04045 else ((value + 0.055) / 1.055) ** 2.4))
    for value in (channel / 255 for channel in range(256))
)


def point_coordinates(point):
    return point.X, point.Y, point.Z


def append_curve(curve, positions, indices):
    is_polyline, polyline = curve.TryGetPolyline()
    if is_polyline:
        points = polyline
    else:
        domain = curve.Domain
        steps = min(2048, max(48, 8 * curve.SpanCount))
        points = (curve.PointAt(domain.T0 + (domain.T1 - domain.T0) * i / steps)
                  for i in range(steps + 1))
    previous = None
    previous_index = None
    for point in points:
        xyz = point_coordinates(point)
        if xyz == previous:
            continue
        index = len(positions) // 3
        positions.extend(xyz)
        if previous_index is not None:
            indices.extend((previous_index, index))
        previous, previous_index = xyz, index


def append_mesh(mesh, positions, indices):
    if mesh is None:
        return
    offset = len(positions) // 3
    vertices = mesh.Vertices
    if vertices.UseDoublePrecisionVertices:
        for vertex in vertices.ToPoint3dArray():
            positions.extend(point_coordinates(vertex))
    else:
        positions.extend(vertices.ToFloatArray())
    # Preserve the winding and diagonal of the historical preview for quads.
    faces = iter(mesh.Faces.ToIntArray(False))
    for a, b, c, d in zip(faces, faces, faces, faces):
        indices.extend((a + offset, b + offset, c + offset))
        if c != d:
            indices.extend((a + offset, c + offset, d + offset))


def geometry_parts(geom):
    positions, indices = array('d'), array('I')
    lines, line_indices = array('d'), array('I')
    warnings = []
    if isinstance(geom, r.Curve):
        append_curve(geom, lines, line_indices)
    elif isinstance(geom, r.Mesh):
        append_mesh(geom, positions, indices)
    elif isinstance(geom, (r.Brep, r.Extrusion, r.Surface)):
        mesh = geom.GetMesh(r.MeshType.Render) if isinstance(geom, r.Extrusion) else None
        if mesh is not None and mesh.Faces.Count:
            append_mesh(mesh, positions, indices)
        else:
            brep = geom if isinstance(geom, r.Brep) else geom.ToBrep()
            if brep is None:
                warnings.append(('missing_render_mesh', '曲面无法转换为 Brep'))
            else:
                missing = 0
                for face in brep.Faces:
                    cached = face.GetMesh(r.MeshType.Render)
                    if cached is not None and cached.Faces.Count:
                        append_mesh(cached, positions, indices)
                    else:
                        missing += 1
                if missing:
                    for edge in brep.Edges:
                        append_curve(edge, lines, line_indices)
                    warnings.append(('missing_render_mesh', f'{missing} 个面缺少渲染网格，已尝试显示边线'))
    else:
        warnings.append(('unsupported_geometry', '此几何类型暂时无法预览'))

    parts = []
    if indices:
        parts.append((TRIANGLES, positions, indices))
    if line_indices:
        parts.append((LINES, lines, line_indices))
    if not parts and not warnings:
        warnings.append(('empty_geometry', '对象没有可显示的三角面或线段'))
    return parts, warnings


def transform_point(transform, x, y, z):
    return (transform.M00 * x + transform.M01 * y + transform.M02 * z + transform.M03,
            transform.M10 * x + transform.M11 * y + transform.M12 * z + transform.M13,
            transform.M20 * x + transform.M21 * y + transform.M22 * z + transform.M23)


def valid_indices(positions, indices, mode):
    stride = 3 if mode == TRIANGLES else 2
    if np is not None and len(indices) >= 240:
        xyz = np.frombuffer(positions, dtype=np.float32).reshape(-1, 3)
        faces = np.frombuffer(indices, dtype=np.uint32).reshape(-1, stride)
        faces = faces[(faces < len(xyz)).all(axis=1)]
        # Match Python arithmetic on float32 preview coordinates.
        vertices = xyz[faces].astype(np.float64)
        u = vertices[:, 1] - vertices[:, 0]
        check = np.cross(u, vertices[:, 2] - vertices[:, 0]) if stride == 3 else u
        return array('I', faces[(check != 0).any(axis=1)].tobytes())
    result = array('I')
    for start in range(0, len(indices), stride):
        vertices = indices[start:start + stride]
        if max(vertices) >= len(positions) // 3:
            continue
        a, b = (index * 3 for index in vertices[:2])
        ux = positions[b] - positions[a]
        uy = positions[b + 1] - positions[a + 1]
        uz = positions[b + 2] - positions[a + 2]
        if mode == TRIANGLES:
            c = vertices[2] * 3
            vx = positions[c] - positions[a]
            vy = positions[c + 1] - positions[a + 1]
            vz = positions[c + 2] - positions[a + 2]
            if uy * vz == uz * vy and uz * vx == ux * vz and ux * vy == uy * vx:
                continue
        elif ux == uy == uz == 0:
            continue
        result.extend(vertices)
    return result


def write_glb(target, batches, origin):
    gltf = {'asset': {'version': '2.0', 'generator': 'Rhino Preview'}, 'scene': 0,
            'scenes': [{'nodes': list(range(len(batches))), 'extras': {'rhinoOrigin': origin}}],
            'nodes': [], 'meshes': [],
            'materials': [{'doubleSided': True, 'pbrMetallicRoughness': {'metallicFactor': 0, 'roughnessFactor': 0.85}}],
            'buffers': [], 'bufferViews': [], 'accessors': []}
    binary = bytearray()

    def accessor(data, component, kind, count, **extra):
        binary.extend(b'\0' * (-len(binary) % 4))
        view = len(gltf['bufferViews'])
        gltf['bufferViews'].append({'buffer': 0, 'byteOffset': len(binary), 'byteLength': len(data)})
        binary.extend(data)
        gltf['accessors'].append({'bufferView': view, 'componentType': component, 'count': count, 'type': kind, **extra})
        return len(gltf['accessors']) - 1

    for i, batch in enumerate(batches):
        pos = batch['positions']
        count = len(pos) // 3
        p = accessor(memoryview(pos).cast('B'), 5126, 'VEC3', count,
                     min=[min(pos[j::3]) for j in range(3)], max=[max(pos[j::3]) for j in range(3)])
        c = accessor(batch['colors'], 5121, 'VEC3', count, normalized=True)
        indices = batch['indices']
        idx = accessor(memoryview(indices).cast('B'), 5125, 'SCALAR', len(indices))
        gltf['meshes'].append({'primitives': [{'attributes': {'POSITION': p, 'COLOR_0': c},
                                              'indices': idx, 'mode': batch['mode'], 'material': 0}]})
        gltf['nodes'].append({'name': f'preview_batch_{i}', 'mesh': i,
                              'translation': [local - scene for local, scene in zip(batch['origin'], origin)],
                              'extras': {'rhinoRanges': batch['ranges']}})
    gltf['buffers'] = [{'byteLength': len(binary)}]
    payload = json.dumps(gltf, separators=(',', ':')).encode('utf-8')
    payload += b' ' * (-len(payload) % 4)
    binary.extend(b'\0' * (-len(binary) % 4))
    with target.open('wb') as out:
        out.write(struct.pack('<4sII', b'glTF', 2, 28 + len(payload) + len(binary)))
        out.write(struct.pack('<I4s', len(payload), b'JSON'))
        out.write(payload)
        out.write(struct.pack('<I4s', len(binary), b'BIN\0'))
        out.write(binary)


def index_ranges(batch, spatial):
    """Aggregate only referenced vertices across cells, lines and nested blocks."""
    step = 3 if batch['mode'] == TRIANGLES else 2
    ranges = batch['ranges']
    positions, indices = batch['positions'], batch['indices']
    if np is not None:
        xyz = np.frombuffer(positions, dtype=np.float32).reshape(-1, 3)
        refs = xyz[np.frombuffer(indices, dtype=np.uint32)]
        starts = [start * step for start, _, _ in ranges]
        low = np.minimum.reduceat(refs, starts, axis=0).tolist()
        high = np.maximum.reduceat(refs, starts, axis=0).tolist()
    for n, (start, count, key) in enumerate(ranges):
        if np is None:
            ids = indices[start * step:(start + count) * step]
            axes = [[positions[i * 3 + axis] for i in ids] for axis in range(3)]
            lo, hi = list(map(min, axes)), list(map(max, axes))
        else:
            lo, hi = low[n], high[n]
        box = spatial[key]['bounds']
        for axis, base in enumerate(batch['origin']):
            box[axis] = min(box[axis], base + lo[axis])
            box[axis + 3] = max(box[axis + 3], base + hi[axis])


def convert(source, target, spatial=None, delta=None):
    source, target = Path(source), Path(target)
    if delta is None:
        with TemporaryDirectory(prefix='rhino-source-', dir=target.parent) as folder:
            snapshot = Path(folder) / 'source.3dm'
            with snapshot.open('wb') as out:
                source_sha256 = read_source(source, copy=out)
            doc = r.File3dm.Read(str(snapshot))
        if doc is None:
            raise ValueError('无法读取 3DM 文件')
        objects = {str(obj.Id): obj for obj in doc.Objects}
        definitions = {str(item.Id): [str(item_id) for item_id in item.GetObjectIds()]
                       for item in doc.InstanceDefinitions}
        layers = {layer.Index: layer for layer in doc.Layers}
        unit = str(doc.Settings.ModelUnitSystem)
    else:
        source_sha256 = read_source(source)
        objects, definitions, layers = {}, {}, {}
        unit = delta['unit']
    layer_ids = {str(layer.Id): layer for layer in layers.values()}
    cache, failures, visible_objects, current_batches = {}, {}, {}, {}
    batches = []
    stats = Counter()
    root_counts = {}

    def issue(key, kind, code, reason, root_id):
        failure = failures.setdefault((key, code), {'id': key, 'type': kind, 'code': code,
                                                     'reason': reason, 'roots': set()})
        failure['roots'].add(root_id)

    visibility = {}

    def visible(obj):
        if not obj.Attributes.Visible:
            return False
        index = obj.Attributes.LayerIndex
        if index in visibility:
            return visibility[index]
        layer = layers.get(index)
        seen = set()
        while layer is not None and str(layer.Id) not in seen:
            if not layer.IsVisible:
                visibility[index] = False
                return False
            seen.add(str(layer.Id))
            layer = layer_ids.get(str(layer.ParentLayerId))
        visibility[index] = True
        return True

    def color_for(obj, inherited):
        attributes = obj.Attributes
        if attributes.ColorSource == r.ObjectColorSource.ColorFromParent and inherited is not None:
            return inherited
        layer = layers.get(attributes.LayerIndex)
        by_layer = attributes.ColorSource in (r.ObjectColorSource.ColorFromLayer, r.ObjectColorSource.ColorFromParent)
        return tuple(layer.Color if layer and by_layer else attributes.ObjectColor)[:3]

    def append_part(mode, positions, indices, transform, root_id, color, key, kind):
        try:
            # Rebase in double precision before quantizing for GLB. A scene may span several cells.
            anchor = transform_point(transform, *positions[:3])
            origin = tuple(round(value / CELL_SIZE) * CELL_SIZE for value in anchor)
            placed = array('f')
            coordinates = iter(positions)
            triples = zip(coordinates, coordinates, coordinates)
            ox, oy, oz = origin
            if transform.IsIdentity:
                local_points = ((x - ox, y - oy, z - oz) for x, y, z in triples)
            else:
                m00, m01, m02 = transform.M00, transform.M01, transform.M02
                m10, m11, m12 = transform.M10, transform.M11, transform.M12
                m20, m21, m22 = transform.M20, transform.M21, transform.M22
                tx, ty, tz = transform.M03 - ox, transform.M13 - oy, transform.M23 - oz
                local_points = ((m00 * x + m01 * y + m02 * z + tx,
                                 m10 * x + m11 * y + m12 * z + ty,
                                 m20 * x + m21 * y + m22 * z + tz) for x, y, z in triples)
            if np is not None and len(positions) >= 240:
                coords = np.frombuffer(positions, dtype=np.float64).reshape(-1, 3)
                if transform.IsIdentity:
                    data = coords - origin
                else:
                    x, y, z = coords.T
                    data = np.column_stack((m00*x + m01*y + m02*z + tx,
                                            m10*x + m11*y + m12*z + ty,
                                            m20*x + m21*y + m22*z + tz))
                with np.errstate(over='ignore'):
                    data = data.astype(np.float32)
                if not np.isfinite(data).all():
                    raise ValueError('non-finite coordinates')
                placed.frombytes(data.tobytes())
                local_points = ()
            for x, y, z in local_points:
                if not (math.isfinite(x) and math.isfinite(y) and math.isfinite(z)):
                    raise ValueError('non-finite coordinates')
                placed.extend((x, y, z))
        except (ValueError, OverflowError):
            issue(key, kind, 'invalid_coordinates', '对象包含无效坐标或超出预览范围', root_id)
            return
        retained = valid_indices(placed, indices, mode)
        stride = 3 if mode == TRIANGLES else 2
        dropped = (len(indices) - len(retained)) // stride
        if dropped:
            stats['degenerate_primitives'] += dropped
            issue(key, kind, 'degenerate_geometry', '已跳过退化或无效的三角面或线段', root_id)
        if not retained:
            return
        batch_key = (origin, mode)
        batch = current_batches.get(batch_key)
        if batch is None or len(batch['indices']) + len(retained) > BATCH_INDEX_LIMIT:
            batch = {'origin': origin, 'mode': mode, 'positions': array('f'), 'indices': array('I'),
                     'colors': bytearray(), 'ranges': []}
            current_batches[batch_key] = batch
            batches.append(batch)
        offset = len(batch['positions']) // 3
        start = len(batch['indices']) // stride
        batch['positions'].extend(placed)
        if np is not None and len(retained) >= 240:
            batch['indices'].frombytes((np.frombuffer(retained, dtype=np.uint32) + offset).tobytes())
        else:
            batch['indices'].extend(index + offset for index in retained)
        batch['colors'].extend(bytes(color).translate(LINEAR_CHANNEL) * (len(placed) // 3))
        batch['ranges'].append([start, len(retained) // stride, root_id])
        visible_objects[root_id] = True
        stat = 'triangles' if mode == TRIANGLES else 'segments'
        stats[stat] += len(retained) // stride
        root_counts.setdefault(root_id, Counter())[stat] += len(retained) // stride

    def add(obj, transform, root_id, inherited, trail):
        if not visible(obj):
            stats['hidden'] += 1
            return
        key = str(obj.Id)
        geom = obj.Geometry
        color = color_for(obj, inherited)
        if isinstance(geom, r.InstanceReferenceGeometry):
            definition = str(geom.ParentIdefId)
            if definition in trail or definition not in definitions:
                issue(key, 'Block', 'missing_block', '块定义缺失或循环引用', root_id)
                return
            combined = r.Transform.Multiply(transform, geom.Xform)
            for child in definitions[definition]:
                if child in objects:
                    add(objects[child], combined, root_id, color, trail | {definition})
                else:
                    issue(child, 'Block', 'missing_block_member', '块定义中的子对象缺失', root_id)
            stats['block_instances'] += 1
            return
        if key not in cache:
            cache[key] = geometry_parts(geom)
        parts, warnings = cache[key]
        kind = type(geom).__name__
        for code, reason in warnings:
            issue(key, kind, code, reason, root_id)
        for mode, positions, indices in parts:
            append_part(mode, positions, indices, transform, root_id, color, key, kind)

    if delta is None:
        for key, obj in objects.items():
            if not obj.Attributes.IsInstanceDefinitionObject:
                add(obj, r.Transform.Identity, key, None, set())
    else:
        for root_id, root in delta['roots'].items():
            for leaf in root['leaves']:
                key = leaf['id']
                if key not in cache:
                    geom = r.CommonObject.Decode(delta['geometry'][key])
                    if geom is None:
                        raise ValueError('无法解析 Rhino 增量几何')
                    cache[key] = (*geometry_parts(geom), type(geom).__name__)
                parts, warnings, kind = cache[key]
                for code, reason in warnings:
                    issue(key, kind, code, reason, root_id)
                transform = r.Transform.Identity
                for row in range(4):
                    for column in range(4):
                        setattr(transform, f'M{row}{column}', leaf['transform'][row * 4 + column])
                for mode, positions, indices in parts:
                    append_part(mode, positions, indices, transform, root_id, leaf['color'], key, kind)

    labels = {}
    for key in visible_objects:
        if delta is None:
            obj = objects[key]
            layer = layers.get(obj.Attributes.LayerIndex)
            labels[key] = {'name': obj.Attributes.Name or (layer.Name if layer else '未命名构件'),
                           'color': list(color_for(obj, None))}
            layer_path, kind = layer.FullPath if layer else '', type(obj.Geometry).__name__
        else:
            root = delta['roots'][key]
            labels[key] = {'name': root['name'], 'color': root['color']}
            layer_path, kind = root['layer'], root['kind']
        if spatial is not None:
            spatial[key] = {'layer': layer_path,
                            'kind': kind,
                            'triangles': root_counts[key]['triangles'],
                            'segments': root_counts[key]['segments'],
                            'bounds': [math.inf] * 3 + [-math.inf] * 3}
            if delta is not None:
                spatial[key]['geometryCrc'] = root['crc']
    if spatial is not None:
        for batch in batches:
            index_ranges(batch, spatial)
    omitted = []
    for failure in failures.values():
        roots = failure.pop('roots')
        omitted.append({**failure, 'affectedObjectCount': len(roots), 'roots': sorted(roots)})
    origin = batches[0]['origin'] if batches else (0, 0, 0)
    report = {'source': str(source), 'source_sha256': source_sha256, 'output': str(target),
              'origin': origin, 'mesh_count': sum(batch['mode'] == TRIANGLES for batch in batches),
              'object_count': len(labels), 'triangles': stats['triangles'], 'segments': stats['segments'],
              'omitted': omitted, 'stats': dict(stats)}
    target.with_suffix('.report.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
    if not batches and delta is None:
        details = '、'.join(sorted({entry['type'] for entry in omitted}))
        if details:
            raise ValueError(f'模型没有可显示的几何（{details}）')
        raise ValueError('模型没有可显示的几何，请检查文档是否为空或对象是否隐藏')
    if batches:
        write_glb(target, batches, origin)
    return report, labels, unit
