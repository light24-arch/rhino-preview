import * as THREE from 'three';

const defaultDirection = new THREE.Vector3(1, -1.4, 0.9).normalize();
const directions = { top: new THREE.Vector3(0, 0, 1), front: new THREE.Vector3(0, -1, 0) };

export function createNavigation() {
  const perspective = new THREE.PerspectiveCamera(36);
  const orthographic = new THREE.OrthographicCamera();
  const target = new THREE.Vector3();
  const offset = new THREE.Vector3();
  const direction = new THREE.Vector3();
  const center = new THREE.Vector3();
  const halfSize = new THREE.Vector3();
  const screenAxis = new THREE.Vector3();
  const translation = new THREE.Vector3();
  const ray = new THREE.Raycaster();
  const focusPlane = new THREE.Plane();
  let fovScale = Math.tan(THREE.MathUtils.degToRad(perspective.fov / 2));
  let camera = perspective;
  let view = 'iso', aspect = 1, halfHeight = 10, diagonal = 30;

  function update() {
    camera.up.set(0, view === 'top' ? 1 : 0, view === 'top' ? 0 : 1);
    camera.lookAt(target);
    direction.copy(target).sub(camera.position).normalize();
    const depth = offset.copy(center).sub(camera.position).dot(direction);
    const extent = Math.abs(direction.x) * halfSize.x + Math.abs(direction.y) * halfSize.y +
      Math.abs(direction.z) * halfSize.z;
    const padding = diagonal * 0.01;
    camera.near = Math.max(diagonal / 1e7, depth - extent - padding);
    camera.far = Math.max(camera.near + padding, depth + extent + padding * 2,
      camera.position.distanceTo(target) + padding);
    if (camera === perspective) camera.aspect = aspect;
    else {
      camera.left = -halfHeight * aspect;
      camera.right = halfHeight * aspect;
      camera.bottom = -halfHeight;
      camera.top = halfHeight;
    }
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
  }

  function scale() {
    return camera === perspective ? camera.position.distanceTo(target) * fovScale : halfHeight;
  }

  function onFocusPlane(ndc, point = target) {
    camera.getWorldDirection(offset);
    focusPlane.setFromNormalAndCoplanarPoint(offset, point);
    ray.setFromCamera(ndc, camera);
    return ray.ray.intersectPlane(focusPlane, new THREE.Vector3());
  }

  function shift(delta) {
    target.add(delta);
    camera.position.add(delta);
    update();
  }

  function setView(next) {
    if (next === view) return;
    halfHeight = scale();
    view = next;
    camera = next === 'iso' ? perspective : orthographic;
    const distance = next === 'iso' ? halfHeight / fovScale : diagonal * 3;
    camera.position.copy(target).addScaledVector(directions[next] || defaultDirection, distance);
    update();
  }

  perspective.position.copy(defaultDirection).multiplyScalar(diagonal);
  update();
  return {
    get camera() { return camera; },
    get view() { return view; },
    get target() { return target; },
    setView,
    shift,
    resize(width, height) {
      aspect = width / height;
      update();
    },
    setBounds(bounds) {
      bounds.getCenter(center);
      bounds.getSize(halfSize).multiplyScalar(0.5);
      diagonal = halfSize.length() * 2 || 1;
      update();
    },
    unitsPerPixel(height) { return 2 * scale() / height; },
    fit(bounds) {
      const direction = offset.copy(camera.position).sub(target).normalize();
      bounds.getCenter(target);
      const radius = diagonal / 2;
      const shortSide = Math.min(1, aspect);
      halfHeight = radius * 1.12 / shortSide;
      const distance = camera === perspective
        ? radius / Math.sin(Math.atan(fovScale * shortSide)) * 1.12
        : diagonal * 3;
      camera.position.copy(target).addScaledVector(direction, distance);
      update();
    },
    drag(dx, dy, height, pan, surface) {
      if (pan || camera === orthographic) {
        const surfaceHeight = surface && camera === perspective
          ? offset.copy(surface).sub(camera.position).dot(direction) * fovScale : 0;
        const unitsPerPixel = 2 * (surfaceHeight > 0 ? surfaceHeight : scale()) / height;
        translation.setFromMatrixColumn(camera.matrixWorld, 0).multiplyScalar(-dx * unitsPerPixel);
        translation.addScaledVector(screenAxis.setFromMatrixColumn(camera.matrixWorld, 1), dy * unitsPerPixel);
        shift(translation);
        return;
      }
      offset.copy(camera.position).sub(target);
      const radius = offset.length();
      const azimuth = Math.atan2(offset.y, offset.x) - dx * Math.PI / height;
      const elevation = THREE.MathUtils.clamp(Math.asin(offset.z / radius) + dy * Math.PI / height,
        -Math.PI / 2 + 0.002, Math.PI / 2 - 0.002);
      camera.position.copy(target).addScaledVector(offset.set(
        Math.cos(elevation) * Math.cos(azimuth), Math.cos(elevation) * Math.sin(azimuth), Math.sin(elevation),
      ), radius);
      update();
    },
    zoom(ndc, amount, surface) {
      const anchor = onFocusPlane(ndc, surface) || onFocusPlane(ndc);
      const factor = Math.exp(THREE.MathUtils.clamp(amount, -1000, 1000) * 0.002);
      const limit = (height) => THREE.MathUtils.clamp(height, diagonal / 100000, diagonal * 25);
      if (camera === perspective) {
        const current = offset.copy(anchor).sub(camera.position).dot(direction) * fovScale;
        const next = limit(current * factor);
        camera.position.lerp(anchor, 1 - next / current);
        target.copy(camera.position).addScaledVector(direction, next / fovScale);
        update();
        return;
      }
      target.addScaledVector(direction, offset.copy(anchor).sub(target).dot(direction));
      halfHeight = limit(halfHeight * factor);
      update();
      shift(anchor.sub(onFocusPlane(ndc, anchor)));
    },
    capture(origin) {
      return {
        position: camera.position.clone().add(origin).toArray(), target: target.clone().add(origin).toArray(),
        view, projection: camera === orthographic ? 'orthographic' : 'perspective',
        ...(camera === orthographic ? { height: halfHeight * 2 } : { fov: camera.fov }),
      };
    },
    restore(saved, origin) {
      perspective.fov = saved.fov ?? 36;
      fovScale = Math.tan(THREE.MathUtils.degToRad(perspective.fov / 2));
      setView(saved.view || 'iso');
      camera.position.fromArray(saved.position).sub(origin);
      target.fromArray(saved.target).sub(origin);
      if (camera === orthographic) halfHeight = saved.height / 2;
      update();
    },
  };
}
