import * as THREE from 'three';

const shader = {
  vertexShader: `
    attribute vec3 pickColor;
    varying vec3 objectColor;
    #include <common>
    #include <logdepthbuf_pars_vertex>
    #include <clipping_planes_pars_vertex>
    void main() {
      objectColor = pickColor;
      vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
      gl_Position = projectionMatrix * mvPosition;
      #include <logdepthbuf_vertex>
      #include <clipping_planes_vertex>
    }
  `,
  fragmentShader: `
    varying vec3 objectColor;
    #include <logdepthbuf_pars_fragment>
    #include <clipping_planes_pars_fragment>
    void main() {
      #include <clipping_planes_fragment>
      #include <logdepthbuf_fragment>
      gl_FragColor = vec4(objectColor, 1.0);
    }
  `,
};

function rangeId(ranges, primitive) {
  let lo = 0, hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const [start, count, id] = ranges[mid];
    if (primitive < start) hi = mid - 1;
    else if (primitive >= start + count) lo = mid + 1;
    else return id;
  }
  return null;
}

function vertex(part, index, out) {
  return out.fromBufferAttribute(part.position, part.index ? part.index.getX(index) : index);
}

// Clip segments or triangles against a half-space. The new intersection points
// are needed for window selection when a cut crosses a primitive.
function clip(points, distance) {
  const result = [];
  let previous = points.at(-1), before = distance(previous);
  for (const current of points) {
    const after = distance(current);
    if ((before >= 0) !== (after >= 0)) result.push(previous.clone().lerp(current, before / (before - after)));
    if (after >= 0) result.push(current);
    previous = current;
    before = after;
  }
  return result;
}

export function createPicking(renderer, planes) {
  const ray = new THREE.Raycaster();
  const pickScene = new THREE.Scene();
  const target = new THREE.WebGLRenderTarget(1, 1);
  target.scissorTest = true;
  const material = new THREE.ShaderMaterial({ ...shader, side: THREE.DoubleSide, clipping: true, clippingPlanes: planes });
  const scratch = new THREE.Vector3();
  const size = new THREE.Vector2();
  const parts = [];
  const objects = new Map();
  let ids = [];

  function setModel(model) {
    for (const child of pickScene.children) child.geometry.dispose();
    pickScene.clear();
    parts.length = 0;
    objects.clear();
    model.updateMatrixWorld(true);
    model.traverse((node) => {
      if ((!node.isMesh && !node.isLineSegments) || node.userData.outline) return;
      const { index } = node.geometry;
      const position = node.geometry.getAttribute('position');
      const stride = node.isMesh ? 3 : 2;
      const ranges = node.userData.rhinoRanges || [[0, (index?.count || position.count) / stride, node.userData.objectId]];
      const part = { node, stride, index, position, ranges };
      parts.push(part);
      for (const [start, count, id] of ranges) {
        if (!id) continue;
        if (!objects.has(id)) objects.set(id, { parts: [], bounds: new THREE.Box3() });
        objects.get(id).parts.push({ part, start: start * stride, end: (start + count) * stride });
      }
    });
    ids = [null, ...objects.keys()];
  }

  function objectBounds(object) {
    if (!object.bounds.isEmpty()) return object.bounds;
    for (const { part, start, end } of object.parts) {
      for (let i = start; i < end; i++) {
        object.bounds.expandByPoint(vertex(part, i, scratch).applyMatrix4(part.node.matrixWorld));
      }
    }
    return object.bounds;
  }

  function survives(id) {
    const object = objects.get(id);
    if (!object) return false;
    if (!planes.length) return true;
    const { normal, constant } = planes[0];
    const { min, max } = objectBounds(object);
    return normal.x * (normal.x < 0 ? min.x : max.x) + normal.y * (normal.y < 0 ? min.y : max.y) +
      normal.z * (normal.z < 0 ? min.z : max.z) + constant >= 0;
  }

  function hitsAt(ndc, camera, tolerance, surfacesOnly = false) {
    ray.firstHitOnly = !planes.length;
    ray.params.Line.threshold = tolerance;
    ray.setFromCamera(ndc, camera);
    const cosine = ray.ray.direction.dot(camera.getWorldDirection(scratch));
    ray.near = camera.near / cosine;
    ray.far = camera.far / cosine;
    const nodes = parts.filter(({ node }) => !surfacesOnly || node.isMesh).map(({ node }) => node);
    return ray.intersectObjects(nodes, false).filter(({ point }) =>
      planes.every((plane) => plane.distanceToPoint(point) >= 0));
  }

  function pointPick(ndc, camera, tolerance) {
    for (const hit of hitsAt(ndc, camera, tolerance)) {
      const z = scratch.copy(hit.point).project(camera).z;
      if (z < -1 || z > 1) continue;
      const node = hit.object;
      const primitive = node.isMesh ? hit.faceIndex : Math.floor(hit.index / 2);
      const id = node.userData.rhinoRanges ? rangeId(node.userData.rhinoRanges, primitive) : node.userData.objectId;
      if (id) return { id, point: hit.point };
    }
    return null;
  }

  function buildPickScene() {
    const codes = new Map(ids.map((id, value) => [id, value]));
    for (const part of parts) {
      const count = part.index?.count || part.position.count;
      const positions = new Float32Array(count * 3);
      const colors = new Uint8Array(count * 3);
      for (let i = 0; i < count; i++) vertex(part, i, scratch).toArray(positions, i * 3);
      for (const [start, length, id] of part.ranges) {
        const code = codes.get(id) || 0;
        const end = (start + length) * part.stride;
        for (let i = start * part.stride; i < end; i++) {
          colors[i * 3] = code & 255;
          colors[i * 3 + 1] = (code >> 8) & 255;
          colors[i * 3 + 2] = (code >> 16) & 255;
        }
      }
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
      geometry.setAttribute('pickColor', new THREE.BufferAttribute(colors, 3, true));
      const mesh = part.node.isMesh ? new THREE.Mesh(geometry, material) : new THREE.LineSegments(geometry, material);
      mesh.matrixAutoUpdate = false;
      mesh.matrix.copy(part.node.matrixWorld);
      pickScene.add(mesh);
    }
  }

  function visibleIds(box, camera) {
    if (!pickScene.children.length) buildPickScene();
    renderer.getDrawingBufferSize(size);
    const { x: width, y: height } = size;
    const x = Math.max(0, Math.floor((box.left + 1) * width / 2));
    const y = Math.max(0, Math.floor((box.bottom + 1) * height / 2));
    const w = Math.min(width, Math.ceil((box.right + 1) * width / 2)) - x;
    const h = Math.min(height, Math.ceil((box.top + 1) * height / 2)) - y;
    if (w <= 0 || h <= 0) return new Map();
    target.setSize(width, height);
    target.scissor.set(x, y, w, h);
    const pixels = new Uint8Array(w * h * 4);
    const previous = renderer.getRenderTarget();
    try {
      renderer.setRenderTarget(target);
      renderer.render(pickScene, camera);
      renderer.readRenderTargetPixels(target, x, y, w, h, pixels);
    } finally { renderer.setRenderTarget(previous); }
    const visible = new Map();
    for (let i = 0; i < pixels.length; i += 4) {
      const code = pixels[i] | pixels[i + 1] << 8 | pixels[i + 2] << 16;
      const id = ids[code];
      if (id && !visible.has(id)) {
        const pixel = i / 4;
        visible.set(id, new THREE.Vector2(2 * (x + pixel % w + 0.5) / width - 1,
          2 * (y + Math.floor(pixel / w) + 0.5) / height - 1));
      }
    }
    return visible;
  }

  function fullyContained(id, box, camera) {
    const inside = (p) => p.x >= box.left && p.x <= box.right && p.y >= box.bottom && p.y <= box.top;
    const object = objects.get(id);
    const { min, max } = objectBounds(object);
    let safe = true;
    for (const x of [min.x, max.x]) for (const y of [min.y, max.y]) for (const z of [min.z, max.z]) {
      const p = scratch.set(x, y, z).project(camera);
      if (p.z < -1 || p.z > 1 || !inside(p)) safe = false;
    }
    if (safe) return true;
    const depth = (p) => -scratch.copy(p).applyMatrix4(camera.matrixWorldInverse).z;
    for (const { part, start, end } of object.parts) {
      for (let i = start; i < end; i += part.stride) {
        let points = [];
        for (let j = 0; j < part.stride; j++) points.push(vertex(part, i + j, new THREE.Vector3()).applyMatrix4(part.node.matrixWorld));
        for (const plane of planes) points = clip(points, (p) => plane.distanceToPoint(p));
        if (points.length) points = clip(points, (p) => depth(p) - camera.near);
        if (points.length) points = clip(points, (p) => camera.far - depth(p));
        if (points.some((p) => !inside(p.project(camera)))) return false;
      }
    }
    return true;
  }

  function highlight(selected, overlay) {
    const grouped = new Map();
    for (const id of selected) {
      for (const { part, start, end } of objects.get(id)?.parts || []) {
        if (!grouped.has(part)) grouped.set(part, []);
        grouped.get(part).push({ start, end });
      }
    }
    for (const [part, ranges] of grouped) {
      const data = new Float32Array(ranges.reduce((sum, { start, end }) => sum + end - start, 0) * 3);
      let offset = 0;
      for (const { start, end } of ranges) {
        for (let i = start; i < end; i++, offset += 3) vertex(part, i, scratch).toArray(data, offset);
      }
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.BufferAttribute(data, 3));
      const options = { color: '#62bd96', depthWrite: false, clippingPlanes: planes };
      const node = part.node.isMesh ? new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({
        ...options, opacity: 0.78, transparent: true, side: THREE.DoubleSide,
        polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1,
      })) : new THREE.LineSegments(geometry, new THREE.LineBasicMaterial(options));
      node.matrixAutoUpdate = false;
      node.matrix.copy(part.node.matrixWorld);
      overlay.add(node);
    }
  }

  return {
    setModel, pointPick, survives, highlight,
    surfacePoint(ndc, camera) { return hitsAt(ndc, camera, 0, true)[0]?.point; },
    isCut(id) {
      if (!planes.length || !objects.has(id)) return false;
      const { normal, constant } = planes[0];
      const { min, max } = objectBounds(objects.get(id));
      return normal.x * (normal.x < 0 ? max.x : min.x) + normal.y * (normal.y < 0 ? max.y : min.y) +
        normal.z * (normal.z < 0 ? max.z : min.z) + constant < 0;
    },
    boxPick(box, camera, crossing) {
      const visible = visibleIds(box, camera);
      return crossing ? visible : new Map([...visible].filter(([id]) => fullyContained(id, box, camera)));
    },
    anchor(id) {
      const plane = planes[0];
      for (const { part, start, end } of objects.get(id)?.parts || []) {
        for (let i = start; i < end; i++) {
          const point = vertex(part, i, scratch).applyMatrix4(part.node.matrixWorld);
          if (!plane || plane.distanceToPoint(point) >= 0) return point.clone();
        }
      }
      return null;
    },
  };
}
