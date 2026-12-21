import * as THREE from 'three';

export function createSection(onChange) {
  const toggle = document.getElementById('section-toggle');
  const panel = document.getElementById('section-panel');
  const axisInput = document.getElementById('section-axis');
  const slider = document.getElementById('section-position');
  const reverse = document.getElementById('section-reverse');
  const output = document.getElementById('section-value');
  const close = document.getElementById('section-close');
  const plane = new THREE.Plane();
  const planes = [];
  let axis = 'z', reversed = false, active = false, positions = {};
  let bounds, unit, origin;

  function apply(notify = true) {
    if (!bounds) return;
    const position = positions[axis] ?? (bounds.min[axis] + bounds.max[axis]) / 2;
    const min = Math.min(bounds.min[axis], position);
    const max = Math.max(bounds.max[axis], position);
    positions[axis] = position;
    slider.min = min;
    slider.max = max;
    const step = (max - min) / 1000;
    slider.step = step || 'any';
    slider.value = position;
    slider.disabled = max === min;
    axisInput.value = axis;
    plane.normal.set(0, 0, 0);
    const sign = reversed ? 1 : -1;
    plane.normal[axis] = sign;
    plane.constant = -sign * position;
    if (active && !planes.length) planes.push(plane);
    if (!active) planes.length = 0;
    const decimals = step ? THREE.MathUtils.clamp(Math.ceil(-Math.log10(step)), 0, 8) : 3;
    const coordinate = `${axis.toUpperCase()} ${Number((position + origin[axis]).toFixed(decimals))} ${unit}`;
    output.value = coordinate;
    slider.setAttribute('aria-valuetext', coordinate);
    reverse.setAttribute('aria-pressed', String(reversed));
    toggle.setAttribute('aria-pressed', String(active));
    panel.hidden = !active;
    if (notify) onChange();
  }

  toggle.disabled = true;
  toggle.onclick = () => { active = !active; apply(); };
  close.onclick = () => { active = false; apply(); toggle.focus(); };
  axisInput.onchange = () => { axis = axisInput.value; apply(); };
  slider.oninput = () => { positions[axis] = slider.valueAsNumber; apply(); };
  reverse.onclick = () => { reversed = !reversed; apply(); };

  return {
    planes,
    setModel(nextBounds, nextUnit, nextOrigin, reset) {
      if (reset) {
        axis = 'z'; reversed = false; active = false; positions = {};
      } else {
        for (const key of Object.keys(positions)) positions[key] += origin[key] - nextOrigin[key];
      }
      bounds = nextBounds;
      unit = nextUnit;
      origin = nextOrigin;
      toggle.disabled = false;
      apply(false);
    },
    capture() {
      return active ? { axis, position: positions[axis] + origin[axis], reversed } : null;
    },
    restore(saved) {
      active = Boolean(saved);
      if (saved) {
        ({ axis, reversed } = saved);
        positions[axis] = saved.position - origin[axis];
      }
      apply(false);
    },
  };
}
