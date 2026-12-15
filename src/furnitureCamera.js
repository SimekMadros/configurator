import { CurvePath, LineCurve3, Matrix4, QuadraticBezierCurve3, Vector3 } from "three";

const AXES = ["x", "y", "z"];
const EPS = 1e-5;

export function layoutRebase(before, after, beforeOrientation, afterOrientation) {
  const turns = { front: 0, right: 1, back: 2, left: -1 };
  const preferred = (4 + (turns[beforeOrientation] ?? 0) - (turns[afterOrientation] ?? 0)) % 4;
  const sample = layout => layout.parts.flatMap(({ box, front }) => {
    const points = [];
    const nx = Math.max(1, Math.ceil((box.max.x - box.min.x) / 0.14));
    const nz = Math.max(1, Math.ceil((box.max.z - box.min.z) / 0.14));
    for (let x = 0; x < nx; x++) {
      for (let z = 0; z < nz; z++) {
        points.push({
          point: new Vector3(
            box.min.x + (box.max.x - box.min.x) * (x + 0.5) / nx, 0,
            box.min.z + (box.max.z - box.min.z) * (z + 0.5) / nz,
          ),
          front,
        });
      }
    }
    return points;
  });
  const score = (points, layout, transform) => {
    const world = new Vector3();
    const direction = new Vector3();
    let total = 0;
    for (const { point, front } of points) {
      world.copy(point).applyMatrix4(transform);
      if (front) direction.copy(front).transformDirection(transform);
      let best = Infinity;
      for (const part of layout.parts) {
        const { min, max } = part.box;
        const dx = Math.max(min.x - world.x, world.x - max.x, 0);
        const dz = Math.max(min.z - world.z, world.z - max.z, 0);
        const facing = front && part.front ? 0.025 * (1 - direction.dot(part.front)) : 0;
        best = Math.min(best, dx * dx + dz * dz + facing);
      }
      total += best;
    }
    return points.length && layout.parts.length ? total / points.length : 0;
  };
  const beforePoints = sample(before);
  const afterPoints = sample(after);
  let best = null;
  for (const quarterTurns of [preferred, (preferred + 1) % 4, (preferred + 2) % 4, (preferred + 3) % 4]) {
    const matrix = new Matrix4().makeRotationY(quarterTurns * Math.PI / 2);
    const translation = after.center.clone().sub(before.center.clone().applyMatrix4(matrix));
    matrix.setPosition(translation.x, 0, translation.z);
    const error = score(beforePoints, after, matrix) + score(afterPoints, before, matrix.clone().invert());
    if (!best || error < best.error - 1e-6) best = { matrix, quarterTurns, error };
  }
  return best;
}

export function insideCameraBox(point, box) {
  return AXES.every(axis => point[axis] > box.min[axis] + EPS && point[axis] < box.max[axis] - EPS);
}

function firstContact(origin, delta, boxes) {
  let time = 1;
  const axes = new Set();
  for (const box of boxes) {
    let entry = -Infinity;
    let exit = Infinity;
    const entered = [];
    for (const axis of AXES) {
      if (Math.abs(delta[axis]) < EPS) {
        if (origin[axis] <= box.min[axis] + EPS || origin[axis] >= box.max[axis] - EPS) {
          exit = -Infinity;
          break;
        }
        continue;
      }
      const a = (box.min[axis] - origin[axis]) / delta[axis];
      const b = (box.max[axis] - origin[axis]) / delta[axis];
      const near = Math.min(a, b);
      if (near > entry + EPS) {
        entry = near;
        entered.length = 0;
      }
      if (Math.abs(near - entry) <= EPS) entered.push(axis);
      exit = Math.min(exit, Math.max(a, b));
    }
    if (entry < -EPS || entry >= exit - EPS || entry >= 1 || entry > time + EPS) continue;
    if (entry < time - EPS) axes.clear();
    time = Math.min(time, Math.max(0, entry));
    entered.forEach(axis => axes.add(axis));
  }
  return { time, axes };
}

export function cameraPathBlocked(from, to, boxes) {
  return boxes.some(box => insideCameraBox(from, box) || insideCameraBox(to, box)) ||
    firstContact(from, new Vector3().subVectors(to, from), boxes).time < 1;
}

export function clearCameraPosition(point, boxes) {
  if (!boxes.some(box => insideCameraBox(point, box))) return point.clone();
  let nearest = null;
  for (const axis of AXES) {
    for (const box of boxes) {
      for (const edge of [box.min, box.max]) {
        const candidate = point.clone();
        candidate[axis] = edge[axis];
        if (candidate.y < 0.12 || boxes.some(other => insideCameraBox(candidate, other))) continue;
        if (!nearest || candidate.distanceToSquared(point) < nearest.distanceToSquared(point)) nearest = candidate;
      }
    }
  }
  return nearest || point.clone().setY(Math.max(...boxes.map(box => box.max.y)));
}

export function slideCamera(from, to, boxes) {
  const position = clearCameraPosition(from, boxes);
  const remaining = new Vector3().subVectors(to, position);
  for (let pass = 0; pass < AXES.length; pass++) {
    const { time, axes } = firstContact(position, remaining, boxes);
    position.addScaledVector(remaining, time);
    if (!axes.size) break;
    remaining.multiplyScalar(1 - time);
    for (const axis of axes) remaining[axis] = 0;
  }
  return position;
}

export function cameraRoute(from, to, boxes) {
  if (!cameraPathBlocked(from, to, boxes)) return [to];
  const height = Math.max(from.y, to.y, ...boxes.map(box => box.max.y + 0.08));
  return [from.clone().setY(height), to.clone().setY(height), to];
}

export function cameraGlide(from, to, boxes) {
  const points = [from, ...cameraRoute(from, to, boxes)];
  const path = new CurvePath();
  let start = from;
  for (let i = 1; i < points.length - 1; i++) {
    const corner = points[i];
    const previous = points[i - 1];
    const next = points[i + 1];
    const radius = Math.min(0.35, corner.distanceTo(previous) * 0.4, corner.distanceTo(next) * 0.4);
    if (radius < EPS) continue;
    const approach = corner.clone().addScaledVector(previous.clone().sub(corner).normalize(), radius);
    const departure = corner.clone().addScaledVector(next.clone().sub(corner).normalize(), radius);
    const bend = new QuadraticBezierCurve3(approach, corner, departure);
    const samples = bend.getPoints(12);
    const safe = samples.slice(1).every((point, index) => !cameraPathBlocked(samples[index], point, boxes));
    path.add(new LineCurve3(start, safe ? approach : corner));
    if (safe) path.add(bend);
    start = safe ? departure : corner;
  }
  path.add(new LineCurve3(start, to));
  return path;
}

export function raiseObstructedModuleView(position, target, obstacles) {
  const sightBlocked = candidate => {
    const end = target.clone().lerp(candidate, 0.06);
    return cameraPathBlocked(candidate, end, obstacles);
  };
  if (!sightBlocked(position)) return position;
  const top = Math.max(position.y, ...obstacles.map(box => box.max.y));
  const step = 0.15;
  for (let y = position.y + step; y <= top + 3; y += step) {
    const candidate = position.clone().setY(y);
    if (!sightBlocked(candidate)) return candidate;
  }
  // An adjoining module can hide the aim point from the whole front column.
  return position.clone().lerp(target, 0.5).setY(top + 1.2);
}
