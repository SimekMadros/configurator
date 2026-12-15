const EPSILON = 1e-6;
const NEAR_SOFA_EDGE = 0.035;
const NEAR_TABURET_GAP = 0.40;
const SIDES = [
  { axis: "x", tangent: "z", low: "minX", high: "maxX", start: "minZ", end: "maxZ" },
  { axis: "z", tangent: "x", low: "minZ", high: "maxZ", start: "minX", end: "maxX" },
];

export function taburetEdgeAnchors(footprint, sofa, maxGap = NEAR_SOFA_EDGE) {
  return SIDES.flatMap(side => {
    let nearest = null;
    for (const module of sofa) {
      const overlap = Math.min(footprint[side.end], module[side.end])
        - Math.max(footprint[side.start], module[side.start]);
      if (overlap <= EPSILON) continue;

      const facing = [
        { edge: side.low, gap: module[side.low] - footprint[side.high] },
        { edge: side.high, gap: footprint[side.low] - module[side.high] },
      ];
      for (const { edge, gap } of facing) {
        if (gap < -(module.contactAllowance ?? 0) - EPSILON || gap > maxGap) continue;
        const distance = Math.abs(gap);
        if (nearest && (distance > nearest.distance + EPSILON ||
            (Math.abs(distance - nearest.distance) <= EPSILON && overlap <= nearest.overlap))) continue;
        const tangentMiddle = (footprint[side.start] + footprint[side.end]) / 2;
        const along = Math.abs(tangentMiddle - module[side.start]) <= Math.abs(tangentMiddle - module[side.end])
          ? side.start : side.end;
        nearest = { module, edge, side, distance, overlap, along };
      }
    }
    return nearest ? [nearest] : [];
  });
}

export function taburetPositionAfterSofaChange(origin, anchors, currentModules) {
  const position = { x: origin.x, z: origin.z };
  const matches = anchors.flatMap(anchor => {
    const updated = currentModules.get(anchor.module.record);
    return updated ? [{ ...anchor, updated }] : [];
  });
  for (const { module, updated, side, edge, along } of matches) {
    position[side.axis] += updated[edge] - module[edge];
    if (matches.length === 1) position[side.tangent] += updated[along] - module[along];
  }
  return position;
}

function halfExtent(size, axis) {
  return (axis === "x" ? size.width : size.depth) / 200;
}

function tangentOverlap(a, b, tangent) {
  return Math.abs(a.position[tangent] - b.position[tangent])
    < halfExtent(a.size, tangent) + halfExtent(b.size, tangent) - EPSILON;
}

function forwardLimit(item, side, sign, sofa, previousModules) {
  const { axis, tangent } = side;
  const along = item.position[axis] * sign;
  let limit = Infinity;
  for (const obstacle of sofa) {
    const expanded = expandObstacle(obstacle, item.size);
    if (item.position[tangent] <= expanded[tangent][0] + EPSILON ||
        item.position[tangent] >= expanded[tangent][1] - EPSILON) continue;
    const [low, high] = sign > 0 ? expanded[axis] : [-expanded[axis][1], -expanded[axis][0]];
    if (along >= high - EPSILON) continue;
    if (along <= low + EPSILON) {
      limit = Math.min(limit, low);
      continue;
    }

    // A wall that moved into the stool from the front still blocks this push.
    // A wall approaching from behind is what the stool is moving away from.
    const previous = previousModules.get(obstacle.record);
    const previousEdge = previous && (sign > 0 ? previous[side.low] : -previous[side.high]);
    if (previous
      ? item.origin[axis] * sign <= previousEdge - halfExtent(item.size, axis) + (previous.contactAllowance ?? 0) + EPSILON
      : along - low < high - along) {
      limit = Math.min(limit, low);
    }
  }
  return limit;
}

export function resolveTaburetPushes(placements, sofa, previousSofa) {
  const items = placements.map(item => ({
    ...item, target: { ...item.target }, position: { x: item.origin.x, z: item.origin.z },
  }));
  const ejected = new Set();
  const previousModules = new Map(previousSofa.map(box => [box.record, box]));
  const largestShift = axis => Math.max(0, ...items.map(item => Math.abs(item.target[axis] - item.origin[axis])));
  const axes = SIDES.slice().sort((a, b) => largestShift(b.axis) - largestShift(a.axis));
  for (const [axisIndex, side] of axes.entries()) {
    const { axis, tangent } = side;
    const byTravel = items.slice().sort((a, b) =>
      Math.abs(b.target[axis] - b.origin[axis]) - Math.abs(a.target[axis] - a.origin[axis]));
    for (const mover of byTravel) {
      if (ejected.has(mover)) continue;
      const sign = Math.sign(mover.target[axis] - mover.origin[axis]);
      if (!sign || (mover.target[axis] - mover.position[axis]) * sign <= EPSILON) continue;
      const ahead = items.filter(item => !ejected.has(item) && item !== mover &&
        (item.position[axis] - mover.position[axis]) * sign >= -EPSILON)
        .sort((a, b) => (a.position[axis] - b.position[axis]) * sign);
      const ordered = [mover, ...ahead];
      const wanted = new Map([[mover, mover.target[axis] * sign]]);
      const links = new Map();
      for (const [index, item] of ordered.entries()) {
        if (!wanted.has(item)) continue;
        const start = item.position[axis] * sign;
        const neighbors = [];
        for (const other of ordered.slice(index + 1)) {
          if (!tangentOverlap(item, other, tangent)) continue;
          const otherStart = other.position[axis] * sign;
          const separation = halfExtent(item.size, axis) + halfExtent(other.size, axis);
          const gap = Math.max(0, (other.origin[axis] - item.origin[axis]) * sign - separation);
          const advance = wanted.get(item) - start;
          if (gap > NEAR_TABURET_GAP && wanted.get(item) + separation <= otherStart + EPSILON) continue;
          const next = wanted.get(item) + separation + gap;
          if (advance <= EPSILON || next <= otherStart + EPSILON) continue;
          neighbors.push({ other, separation });
          wanted.set(other, Math.max(wanted.get(other) ?? otherStart, next));
        }
        links.set(item, neighbors);
      }

      const group = ordered.filter(item => wanted.has(item));
      const solved = new Map();
      // Start at the end of the row. If it hits the sofa, use up the gaps
      // before deciding that the group needs to move out to the front.
      for (const item of group.slice().reverse()) {
        const upper = Math.min(wanted.get(item), forwardLimit(item, side, sign, sofa, previousModules));
        const trailing = links.get(item).map(({ other, separation }) => solved.get(other) - separation);
        solved.set(item, Math.min(upper, ...trailing));
      }
      if (group.some(item => solved.get(item) < item.position[axis] * sign - EPSILON)) {
        group.forEach(item => ejected.add(item));
        continue;
      }
      for (const item of group) {
        item.position[axis] = solved.get(item) * sign;
        if (axisIndex === 0 && Math.abs(item.target[tangent] - item.origin[tangent]) <= EPSILON) {
          item.target[tangent] = item.origin[tangent] + mover.target[tangent] - mover.origin[tangent];
        }
      }
    }
  }

  // An edge with no clear direction can still engulf a stool after a module
  // swap. Recover it in front of the composition along with any trapped row.
  for (const item of items) {
    if (!taburetFits(item.position, item.size, sofa)) ejected.add(item);
  }
  for (const [index, item] of items.entries()) {
    if (ejected.has(item)) continue;
    for (const other of items.slice(index + 1)) {
      if (ejected.has(other) || !SIDES.every(side => tangentOverlap(item, other, side.axis))) continue;
      const displaced = [item, other].filter(part => part.position.x !== part.origin.x || part.position.z !== part.origin.z);
      (displaced.length ? displaced : [other]).forEach(part => ejected.add(part));
    }
  }
  return items.map(item => ({ record: item.record, position: item.position, ejected: ejected.has(item) }));
}

function expandObstacle(obstacle, size) {
  const allowance = obstacle.contactAllowance ?? 0;
  const halfWidth = size.width / 200 - allowance;
  const halfDepth = size.depth / 200 - allowance;
  return {
    x: [obstacle.minX - halfWidth, obstacle.maxX + halfWidth],
    z: [obstacle.minZ - halfDepth, obstacle.maxZ + halfDepth],
  };
}

export function taburetFits(position, size, obstacles) {
  return obstacles.every(obstacle => {
    const expanded = expandObstacle(obstacle, size);
    return ["x", "z"].some(axis => position[axis] <= expanded[axis][0] + EPSILON ||
      position[axis] >= expanded[axis][1] - EPSILON);
  });
}

export function fitTaburetResize(origin, current, size, obstacles) {
  // A growing axis may move by at most half its growth, so the edge beside
  // the sofa can stay put. Shrinking leaves the center unchanged on that axis.
  return nearestTaburetPlacement(origin, size, obstacles, {
    x: Math.max(0, size.width - current.width) / 200,
    z: Math.max(0, size.depth - current.depth) / 200,
  });
}

export function nearestTaburetPlacement(origin, size, obstacles, shifts = { x: Infinity, z: Infinity }) {
  if (taburetFits(origin, size, obstacles)) return origin;

  const candidates = { x: [origin.x], z: [origin.z] };
  for (const obstacle of obstacles) {
    const expanded = expandObstacle(obstacle, size);
    for (const axis of ["x", "z"]) {
      for (const edge of expanded[axis]) {
        if (Math.abs(edge - origin[axis]) <= shifts[axis] + EPSILON) {
          candidates[axis].push(edge);
        }
      }
    }
  }

  // The closest valid point lies on an obstacle boundary, at the intersection
  // of two boundaries, or on one of the axes through the original center.
  let closest = null;
  let distance = Infinity;
  for (const x of candidates.x) {
    for (const z of candidates.z) {
      const offset = (x - origin.x) ** 2 + (z - origin.z) ** 2;
      if (offset >= distance || !taburetFits({ x, z }, size, obstacles)) continue;
      closest = { x, z };
      distance = offset;
    }
  }
  return closest;
}

export function slideTaburet(origin, target, size, obstacles) {
  const position = { x: origin.x, z: origin.z };
  const remaining = { x: target.x - origin.x, z: target.z - origin.z };
  const expanded = obstacles.map(obstacle => expandObstacle(obstacle, size));
  for (let pass = 0; pass < 2; pass++) {
    let impact = 1;
    let blocked = [];
    for (const obstacle of expanded) {
      function interval(axis) {
        const [low, high] = obstacle[axis];
        const start = position[axis];
        const delta = remaining[axis];
        if (Math.abs(delta) < EPSILON) {
          return start > low + EPSILON && start < high - EPSILON ? [-Infinity, Infinity] : [Infinity, -Infinity];
        }
        return delta > 0
          ? [(low - start) / delta, (high - start) / delta]
          : [(high - start) / delta, (low - start) / delta];
      }

      const [inX, outX] = interval("x");
      const [inZ, outZ] = interval("z");
      const entry = Math.max(inX, inZ);
      if (entry < -EPSILON || entry >= 1 || entry > impact + EPSILON ||
          entry >= Math.min(outX, outZ) - EPSILON) continue;

      if (entry < impact - EPSILON) {
        impact = Math.max(0, entry);
        blocked = [];
      }
      if (Math.abs(inX - entry) <= EPSILON) blocked.push("x");
      if (Math.abs(inZ - entry) <= EPSILON) blocked.push("z");
    }

    position.x += remaining.x * impact;
    position.z += remaining.z * impact;
    if (!blocked.length) break;
    for (const axis of ["x", "z"]) {
      remaining[axis] = blocked.includes(axis) ? 0 : remaining[axis] * (1 - impact);
    }
  }
  return position;
}
