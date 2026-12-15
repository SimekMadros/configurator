import * as THREE from "three";
import { formatCzk, getTaburetCatalog, getTaburetPriceInfo } from "./catalogue.js";
import { bindRepeatingButtons } from "./repeatingButtons.js";
import {
  fitTaburetResize, nearestTaburetPlacement, resolveTaburetPushes, slideTaburet, taburetEdgeAnchors,
  taburetFits, taburetPositionAfterSofaChange,
} from "./taburetPlacement.js";
import {
  applyFabricProjection,
  getBodyMountingBounds,
  getLegType,
  prepareLegGeometry,
  preparePiping,
  updateLegDimensions,
  updatePipingDimensions,
} from "./taburetGeometry.js";

const MODELS = {
  // Match the projected weave to the UV density on Manila's sofa seats.
  Manila: { leg: "N7", wood: true, density: 1.05 },
  Mendoza: { leg: "N8", wood: false, density: 2.80 },
  Melbourne: { leg: "N9", wood: true, density: 1.90 },
  Manchester: { leg: "N21", wood: false, density: 2.29 },
};

const DEFAULT_SIZE = 70;
const MIN_SIZE = 50;
const MAX_SIZE = 100;
export const MAX_TABURETS = 3;
const SOFA_CONTACT_ALLOWANCE = 0.005;

export function getTaburetModel(model) {
  const key = String(model || "").trim().toLowerCase();
  return Object.keys(MODELS).find(name => name.toLowerCase() === key) || "";
}

function getQuiltCount(size) {
  return size >= 85 ? 4 : size >= 60 ? 3 : 2;
}

function normalizeSize({ width, depth } = {}, { min = MIN_SIZE, max = MAX_SIZE } = {}) {
  if (![width, depth].every(value => Number.isInteger(value) && value >= min && value <= max)) {
    throw new Error(`Zadejte šířku a hloubku od ${min} do ${max} cm.`);
  }
  return { width, depth };
}

export function buildTaburet(source, model, dimensions, applyMaterials, quarterTurns = 0) {
  const { width, depth } = normalizeSize(dimensions);
  const info = MODELS[model];
  if (!info) throw new Error("Pro tento model není taburet dostupný.");
  source.updateMatrixWorld(true);
  const quilted = model === "Mendoza";
  const reference = source.getObjectByName(quilted ? "seat_3x3" : "seat");
  if (!reference || !source.getObjectByName("body")) throw new Error("V modelu taburetu chybí sedák nebo korpus.");

  const referenceBox = new THREE.Box3().setFromObject(reference, true);
  const sourceBox = new THREE.Box3().setFromObject(source, true);
  const origin = referenceBox.getCenter(new THREE.Vector3());
  const referenceSize = referenceBox.getSize(new THREE.Vector3());
  const normalizeX = DEFAULT_SIZE / 100 / referenceSize.x;
  const normalizeZ = DEFAULT_SIZE / 100 / referenceSize.z;
  const normalizeY = quilted ? 1 : (normalizeX + normalizeZ) / 2;
  const normalize = new THREE.Matrix4().makeScale(normalizeX, normalizeY, normalizeZ)
    .multiply(new THREE.Matrix4().makeTranslation(-origin.x, -sourceBox.min.y, -origin.z));
  const mesh = new THREE.Group();
  mesh.name = `${model}_taburet`;
  mesh.userData.moduleName = mesh.name;
  mesh.userData.isTaburet = true;
  const fabric = new THREE.Group();
  mesh.add(fabric);

  const legs = [];
  const legMeshes = [];
  const piping = [];
  const seatVariants = new Map();
  let seat = null;

  source.traverse(child => {
    if (!child.isMesh) return;
    const quiltedSeat = quilted && /^seat_[234]x[234]$/i.test(child.name);
    if (quiltedSeat) {
      seatVariants.set(child.name, { source: child });
      return;
    }
    const leg = getLegType(child, source);
    const pipe = model === "Melbourne" && /^paspule(?:$|[_. -])/i.test(child.name);
    let geometry = child.geometry.clone().applyMatrix4(child.matrixWorld);

    geometry.applyMatrix4(normalize);
    if (geometry.index && (leg || child.name === "body")) {
      const indexed = geometry;
      geometry = indexed.toNonIndexed();
      indexed.dispose();
    }
    if (pipe || leg) geometry.deleteAttribute("tangent");
    const object = new THREE.Mesh(geometry, child.material);
    object.name = child.name;
    if (!quilted && child === reference) {
      seat = object;
      mesh.add(object);
    } else if (leg) {
      legMeshes.push({ object, code: leg });
      legs.push(prepareLegGeometry(geometry, leg));
      mesh.add(object);
    } else {
      const pipeGeometry = pipe ? preparePiping(geometry) : null;
      if (pipeGeometry) {
        piping.push(pipeGeometry);
        mesh.add(object);
      } else {
        fabric.add(object);
      }
    }
  });

  const body = fabric.getObjectByName("body");
  const bodySize = new THREE.Box3().setFromObject(body, true).getSize(new THREE.Vector3());
  const mountingBounds = getBodyMountingBounds(body);
  const record = { mesh, model, width, depth, quarterTurns };
  mesh.rotation.y = quarterTurns * Math.PI / 2;
  record.setLegs = (requested) => {
    const code = legMeshes.some(part => part.code === requested) ? requested : info.leg;
    for (const part of legMeshes) part.object.visible = part.code === code;
  };
  record.setLegs(info.leg);

  function resize({ width, depth }) {
    const [nextWidth, nextDepth] = record.quarterTurns % 2 ? [depth, width] : [width, depth];
    if (quilted) {
      const columns = getQuiltCount(nextWidth);
      const rows = getQuiltCount(nextDepth);
      const rotated = rows > columns;
      const seatName = rotated ? `seat_${rows}x${columns}` : `seat_${columns}x${rows}`;
      const variant = seatVariants.get(seatName);
      if (!variant) throw new Error(`V modelu chybí sedák ${columns} × ${rows}.`);
      if (!variant.mesh) {
        const child = variant.source;
        const geometry = child.geometry.clone().applyMatrix4(child.matrixWorld);
        geometry.computeBoundingBox();
        const bounds = geometry.boundingBox;
        const center = bounds.getCenter(new THREE.Vector3());
        variant.size = bounds.getSize(new THREE.Vector3());
        geometry.translate(-center.x, -bounds.min.y, -center.z);
        variant.mesh = new THREE.Mesh(geometry, seat?.material || child.material);
        variant.mesh.name = child.name;
        variant.mesh.userData.materialRole = "upholstery";
        variant.mesh.castShadow = true;
        variant.mesh.receiveShadow = true;
        variant.mesh.position.y = referenceBox.min.y - sourceBox.min.y;
      }
      if (seat !== variant.mesh) {
        if (seat) {
          variant.mesh.material = seat.material;
          variant.mesh.userData.originalMaterial = seat.userData.originalMaterial;
          seat.removeFromParent();
        }
        seat = variant.mesh;
        mesh.add(seat);
      }
      seat.rotation.y = rotated ? Math.PI / 2 : 0;
      seat.scale.set(
        (rotated ? nextDepth : nextWidth) / 100 / variant.size.x, 1,
        (rotated ? nextWidth : nextDepth) / 100 / variant.size.z
      );
    } else {
      seat.scale.set(nextWidth / DEFAULT_SIZE, 1, nextDepth / DEFAULT_SIZE);
    }

    const scaleX = 1 + (nextWidth - DEFAULT_SIZE) / 100 / bodySize.x;
    const scaleZ = 1 + (nextDepth - DEFAULT_SIZE) / 100 / bodySize.z;
    fabric.scale.set(scaleX, 1, scaleZ);
    updateLegDimensions(legs, mountingBounds, scaleX, scaleZ);
    updatePipingDimensions(piping, nextWidth / DEFAULT_SIZE, nextDepth / DEFAULT_SIZE);
    record.width = width;
    record.depth = depth;
    mesh.updateMatrixWorld(true);
  }

  record.resize = resize;
  record.dispose = () => {
    for (const variant of seatVariants.values()) {
      if (variant.mesh && variant.mesh !== seat) variant.mesh.geometry.dispose();
    }
    disposeTaburet(mesh);
  };
  resize({ width, depth });
  applyMaterials(mesh, info);

  const density = info.density / (quilted ? 1 : Math.sqrt(normalizeX * normalizeZ));
  // Undo the rigid motion of the whole stool, while retaining the scale
  // of each upholstery piece so resizing keeps a consistent weave.
  const fabricWorldToLocal = { value: new THREE.Matrix4() };
  mesh.traverse(object => {
    if (!object.isMesh || object.userData.materialRole !== "upholstery") return;
    const tiles = { value: density };
    const material = object.material;
    material.onBeforeCompile = shader => applyFabricProjection(shader, tiles, fabricWorldToLocal);
    material.onBeforeRender = () => {
      tiles.value = density * (material.map?.repeat.x || 1);
      fabricWorldToLocal.value.copy(mesh.matrixWorld).invert();
    };
  });
  return record;
}

function disposeTaburet(mesh) {
  mesh.removeFromParent();
  mesh.traverse(object => {
    if (!object.isMesh) return;
    object.geometry.dispose();
    object.material.dispose();
    object.userData.originalMaterial?.dispose?.();
  });
}

export function createTaburetController({ getScene, getModules, getFrontOrientation = () => "front", loadModel, applyMaterials }) {
  const records = [];
  let generation = 0;
  let removed = null;
  let onRecordsChanged = () => {};

  function getModuleFootprints() {
    const footprints = [];
    const box = new THREE.Box3();
    const partBox = new THREE.Box3();
    for (const record of getModules()) {
      const { mesh } = record;
      if (!mesh) continue;
      box.makeEmpty();
      mesh.updateWorldMatrix(true, true);
      mesh.traverseVisible(object => {
        if (!object.isMesh || object.userData.ignoreFabric || !object.geometry) return;
        if (!object.geometry.boundingBox) object.geometry.computeBoundingBox();
        box.union(partBox.copy(object.geometry.boundingBox).applyMatrix4(object.matrixWorld));
      });
      if (!box.isEmpty()) footprints.push({
        minX: box.min.x, maxX: box.max.x, minZ: box.min.z, maxZ: box.max.z,
        contactAllowance: SOFA_CONTACT_ALLOWANCE,
        record,
      });
    }
    return footprints;
  }

  function footprint(record) {
    const { x, z } = record.mesh.position;
    const { width, depth } = record;
    return { minX: x - width / 200, maxX: x + width / 200,
      minZ: z - depth / 200, maxZ: z + depth / 200 };
  }

  function obstaclesFor(record) {
    return [...getModuleFootprints(), ...records
      .filter(item => item !== record && item.placed).map(footprint)];
  }

  function commit(record, { moved = false } = {}) {
    const { width, depth, mesh: { position: { x, z } } } = record;
    record.saved = { width, depth, position: [x, z] };
    if (record.quarterTurns) record.saved.rotationQuarterTurns = record.quarterTurns;
    if (moved) record.awaitingSofa = false;
  }

  function rebasePlacements(transform, quarterTurns) {
    for (const record of records) {
      record.mesh.position.applyMatrix4(transform);
      record.quarterTurns = (record.quarterTurns + quarterTurns) % 4;
      record.mesh.rotation.y = record.quarterTurns * Math.PI / 2;
      if (quarterTurns % 2) [record.width, record.depth] = [record.depth, record.width];
    }
    settlePlacements();
  }

  function settlePlacements(sofa = getModuleFootprints()) {
    for (const record of records) {
      const obstacles = [...sofa, ...records.filter(item => item !== record).map(footprint)];
      const position = nearestTaburetPlacement(record.mesh.position, record, obstacles);
      record.mesh.position.set(position.x, 0, position.z);
      record.mesh.updateMatrixWorld(true);
      commit(record, { moved: true });
    }
  }

  function captureNearbyEdges() {
    const sofa = getModuleFootprints();
    return {
      sofa,
      placements: records.map(record => ({
        record,
        origin: record.mesh.position.clone(),
        anchors: taburetEdgeAnchors(footprint(record), sofa),
      })),
    };
  }

  function restoreNearbyEdges(snapshot, previousModule, replacementModule) {
    if (!snapshot.placements.length) return;
    const sofa = getModuleFootprints();
    const currentModules = new Map(sofa.map(bounds => [bounds.record, bounds]));
    const replacementBounds = currentModules.get(replacementModule);
    if (replacementBounds) currentModules.set(previousModule, replacementBounds);
    const previousSofa = snapshot.sofa.map(box => replacementBounds && box.record === previousModule
      ? { ...box, record: replacementModule } : box);
    const placements = snapshot.placements.filter(({ record }) => records.includes(record))
      .map(({ record, origin, anchors }) => {
        const target = taburetPositionAfterSofaChange(origin, anchors, currentModules);
        const approaching = snapshot.sofa.filter(box => {
          const current = currentModules.get(box.record);
          return current && !taburetFits(target, record, [current]);
        });
        const missing = taburetEdgeAnchors(footprint(record), approaching, Infinity)
          .filter(anchor => !anchors.some(existing => existing.side.axis === anchor.side.axis));
        return {
          record,
          size: record,
          origin,
          target: missing.length ? taburetPositionAfterSofaChange(origin, [...anchors, ...missing], currentModules) : target,
        };
      });
    const shifted = resolveTaburetPushes(placements, sofa, previousSofa);
    for (const { record, position, ejected } of shifted) {
      if (ejected) continue;
      record.mesh.position.set(position.x, 0, position.z);
      record.mesh.updateMatrixWorld(true);
      commit(record, { moved: true });
    }
    const outside = shifted.filter(item => item.ejected).map(item => item.record);
    if (outside.length) {
      const setup = frontAxes(getFrontOrientation());
      const { across, forward, acrossSign, forwardSign } = setup;
      outside.sort((a, b) => acrossSign * (a.mesh.position[across] - b.mesh.position[across]) ||
        forwardSign * (a.mesh.position[forward] - b.mesh.position[forward]));
      placeFrontRow(outside, sofa, records.filter(record => !outside.includes(record)).map(footprint), setup, 0.48);
    }
  }

  function frontAxes(orientation) {
    return {
      front: { across: "x", forward: "z", acrossSign: 1, forwardSign: 1 },
      back: { across: "x", forward: "z", acrossSign: -1, forwardSign: -1 },
      left: { across: "z", forward: "x", acrossSign: -1, forwardSign: 1 },
      right: { across: "z", forward: "x", acrossSign: 1, forwardSign: -1 },
    }[orientation] ?? frontAxes("front");
  }

  function placeFrontRow(row, modules, occupied, { across, forward, acrossSign, forwardSign }, clearance) {
    const interval = (box, axis, sign) => {
      const [min, max] = axis === "x" ? [box.minX, box.maxX] : [box.minZ, box.maxZ];
      return sign > 0 ? [min, max] : [-max, -min];
    };
    const width = record => (across === "x" ? record.width : record.depth) / 100;
    const depth = record => (forward === "z" ? record.depth : record.width) / 100;
    const section = modules.map(box => interval(box, across, acrossSign));
    const center = section.length
      ? (Math.min(...section.map(([low]) => low)) + Math.max(...section.map(([, high]) => high))) / 2
      : 0;
    const gap = 0.12;
    const total = row.reduce((sum, item) => sum + width(item), gap * (row.length - 1));
    let edge = center - total / 2;
    const overlap = occupied.filter(box => {
      const [low, high] = interval(box, across, acrossSign);
      return high > edge && low < edge + total;
    });
    const sofaFront = modules.length ? Math.max(...modules.map(box => interval(box, forward, forwardSign)[1])) + clearance : 0;
    const front = Math.max(sofaFront, ...overlap.map(box => interval(box, forward, forwardSign)[1] + gap));
    for (const record of row) {
      const position = record.mesh.position;
      position[across] = (edge + width(record) / 2) * acrossSign;
      position[forward] = (front + depth(record) / 2) * forwardSign;
      position.y = 0;
      record.mesh.updateMatrixWorld(true);
      record.placed = true;
      record.awaitingSofa = !modules.length;
      commit(record);
      edge += width(record) + gap;
    }
  }

  function layout() {
    const modules = getModuleFootprints();
    const newcomers = records.filter(record => !record.placed || (record.awaitingSofa && modules.length));
    if (!newcomers.length) return;
    const occupied = records.filter(record => !newcomers.includes(record)).map(footprint);
    placeFrontRow(newcomers, modules, occupied, frontAxes("front"), 0.32);
  }

  async function add(model, dimensions, { restorePositions = false } = {}) {
    const key = getTaburetModel(model);
    if (!key || !dimensions.length) return false;
    const remaining = () => MAX_TABURETS - records.length;
    if (restorePositions) dimensions = dimensions.slice(0, remaining());
    if (!dimensions.length || dimensions.length > remaining()) return false;
    const request = generation;
    const { scene: source } = await loadModel(`/models/${key}/${key}_taburet.glb`);
    if (request !== generation || dimensions.length > remaining()) return false;
    const next = [];
    try {
      for (const input of dimensions) {
        const legacyRotation = restorePositions && input.rotationQuarterTurns == null && Number.isInteger(input.quarterTurns);
        const turns = restorePositions ? (input.rotationQuarterTurns ?? input.quarterTurns) : 0;
        const rotation = Number.isInteger(turns) ? ((turns % 4) + 4) % 4 : 0;
        // Earlier saves stored dimensions along the model's own axes.
        const size = legacyRotation && rotation % 2
          ? { width: input.depth, depth: input.width }
          : input;
        next.push(buildTaburet(source, key, normalizeSize(size, restorePositions ? undefined : getTaburetCatalog(key)), applyMaterials, rotation));
      }
    } catch (error) {
      next.forEach(item => item.dispose());
      throw error;
    }
    for (const [index, item] of next.entries()) {
      const position = dimensions[index].position;
      if (restorePositions && Array.isArray(position) && position.length === 2 && position.every(Number.isFinite)) {
        item.mesh.position.set(position[0], 0, position[1]);
        item.placed = true;
        commit(item);
      }
      getScene().add(item.mesh);
      records.push(item);
    }
    layout();
    onRecordsChanged();
    return true;
  }

  function discardUndo() {
    removed?.item.dispose();
    removed = null;
  }

  function remove(record, undoable = false) {
    const index = records.indexOf(record);
    if (index < 0) return false;
    const [item] = records.splice(index, 1);
    if (undoable) {
      discardUndo();
      item.mesh.removeFromParent();
      removed = { item, index };
    } else {
      item.dispose();
    }
    onRecordsChanged();
    return true;
  }

  function undoRemove() {
    if (!removed || records.length >= MAX_TABURETS) return null;
    const { item, index } = removed;
    removed = null;
    item.placed = taburetFits(item.mesh.position, item, obstaclesFor(item));
    getScene().add(item.mesh);
    records.splice(index, 0, item);
    layout();
    onRecordsChanged();
    return item;
  }

  function resize(record, values) {
    const size = normalizeSize(values, getTaburetCatalog(record.model));
    if (size.width === record.width && size.depth === record.depth) return true;
    const position = fitTaburetResize(record.mesh.position, record, size, obstaclesFor(record));
    if (!position) return false;
    record.mesh.position.set(position.x, 0, position.z);
    record.resize(size);
    record.mesh.updateMatrixWorld(true);
    return true;
  }

  function move(record, target, obstacles = obstaclesFor(record)) {
    const position = slideTaburet(record.mesh.position, target, record, obstacles);
    record.mesh.position.set(position.x, 0, position.z);
    record.mesh.updateMatrixWorld(true);
  }

  function clear() {
    generation++;
    discardUndo();
    while (records.length) records.pop().dispose();
    onRecordsChanged();
  }

  return {
    records,
    add,
    clear,
    layout,
    rebasePlacements,
    captureNearbyEdges,
    restoreNearbyEdges,
    remove,
    undoRemove,
    discardUndo,
    resize,
    move,
    commit,
    obstaclesFor,
    subscribe: listener => { onRecordsChanged = listener; },
    snapshot: () => records.map(record => ({ ...record.saved })),
  };
}

export function clampTaburetInput(input) {
  const { valueAsNumber: value } = input;
  const min = Number(input.min);
  const max = Number(input.max);
  if (!Number.isFinite(value)) return "";
  if (value >= min && value <= max) return "";
  input.value = value < min ? min : max;
  return value < min
    ? `Minimální rozměr je ${min} cm. Hodnota byla upravena.`
    : `Maximální rozměr je ${max} cm. Hodnota byla upravena.`;
}

export function updateTaburetSizeHelp(container, { min, standardMax, max }) {
  container.querySelector(".taburetDimensionRange").textContent = `Rozměry ${min}–${max} cm`;
  container.querySelector(".taburetPriceHelp").textContent =
    `Cenu určuje delší strana. Od ${min} do ${standardMax} cm platí cena taburetu. Od ${standardMax + 1} do ${max} cm platí cena velkého taburetu.`;
}

export function renderTaburetPrice(container, model, size, fabricGroup, discountPrice) {
  const info = size ? getTaburetPriceInfo(model, size, fabricGroup) : null;
  if (!info) {
    container.replaceChildren();
    return;
  }
  const amount = formatCzk(discountPrice(info.price));
  const previous = container.lastElementChild?.textContent;
  if (previous === amount && container.firstElementChild.textContent === `${info.name} `) return;

  const label = document.createElement("span");
  label.textContent = `${info.name} `;
  const value = document.createElement("strong");
  value.textContent = amount;
  container.replaceChildren(label, value);

  if (previous && previous !== amount && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    value.animate([{ backgroundColor: "#bce4ee" }, { backgroundColor: "transparent" }], 650);
  }
}

export function temporaryTaburetNotice(element) {
  let timer;
  return (message) => {
    clearTimeout(timer);
    element.textContent = message;
    if (message) timer = setTimeout(() => { element.textContent = ""; }, 4200);
  };
}

export function bindTaburetDialog({ controller, getModel, getFabricGroup, discountPrice, assetUrl, onChanged }) {
  const dialog = document.getElementById("taburetDialog");
  const button = document.getElementById("btnAddTaburet");
  const form = document.getElementById("taburetForm");
  const quantity = document.getElementById("taburetCount");
  const fields = document.getElementById("taburetSizes");
  const preview = document.getElementById("taburetPreview");
  const error = document.getElementById("taburetError");
  const capacity = document.getElementById("taburetCapacity");
  const controls = document.getElementById("taburetAddControls");
  const sizeHelp = controls.querySelector(".taburetSizeHelp");
  const notice = temporaryTaburetNotice(document.getElementById("taburetAddNotice"));
  const submit = form.querySelector('button[type="submit"]');
  const remaining = () => MAX_TABURETS - controller.records.length;
  let count = 1;

  function updatePrice(row) {
    const width = row.querySelector('[name="width"]');
    const depth = row.querySelector('[name="depth"]');
    for (const input of [width, depth]) {
      const stepper = input.nextElementSibling;
      stepper.querySelector('[data-size-step="up"]').disabled = input.valueAsNumber >= Number(input.max);
      stepper.querySelector('[data-size-step="down"]').disabled = input.valueAsNumber <= Number(input.min);
    }
    const size = width.validity.valid && depth.validity.valid
      ? { width: width.valueAsNumber, depth: depth.valueAsNumber }
      : null;
    renderTaburetPrice(row.querySelector(".taburetPrice"), getModel(), size, getFabricGroup(), discountPrice);
  }

  function updateRows() {
    count = Math.min(count, remaining());
    quantity.style.setProperty("--taburet-count-index", Math.max(0, count - 1));
    for (const option of quantity.children) {
      option.setAttribute("aria-pressed", Number(option.dataset.count) === count);
    }
    while (fields.children.length > count) fields.lastElementChild.remove();
    const catalog = getTaburetCatalog(getModel());
    const { min, max } = catalog;
    while (fields.children.length < count) {
      const index = fields.children.length + 1;
      const row = document.createElement("fieldset");
      const dimensionField = (axis, label, dimension) => `<div>
        <label for="taburet-add-${axis}-${index}">${label}</label>
        <div class="taburetValue">
          <input id="taburet-add-${axis}-${index}" name="${axis}" type="number" value="${DEFAULT_SIZE}" min="${min}" max="${max}" step="1" required>
          <div class="taburetValueStepper">
            <button type="button" data-size-step="up" aria-label="Zvětšit ${dimension} taburetu ${index} o 1 cm"></button>
            <button type="button" data-size-step="down" aria-label="Zmenšit ${dimension} taburetu ${index} o 1 cm"></button>
          </div>
          <span aria-hidden="true">cm</span>
        </div>
      </div>`;
      row.innerHTML = `<legend>Taburet ${index}</legend>
        ${dimensionField("width", "Šířka", "šířku")}
        ${dimensionField("depth", "Hloubka", "hloubku")}
        <p class="taburetPrice" aria-live="polite"></p>`;
      fields.append(row);
      updatePrice(row);
    }
  }

  button.addEventListener("click", () => {
    const model = getTaburetModel(getModel());
    if (!model || dialog.open || submit.disabled) return;
    error.textContent = "";
    notice("");
    const existing = controller.records.length;
    const slots = remaining();
    updateTaburetSizeHelp(sizeHelp, getTaburetCatalog(model));
    sizeHelp.querySelector("details").open = false;
    capacity.textContent = slots
      ? `V sestavě ${existing} ze ${MAX_TABURETS}`
      : `V sestavě už máte maximální počet taburetů (${MAX_TABURETS}).`;
    controls.hidden = submit.hidden = slots === 0;
    count = 1;
    quantity.replaceChildren(...Array.from({ length: slots }, (_, index) => {
      const option = document.createElement("button");
      option.type = "button";
      option.dataset.count = index + 1;
      option.textContent = existing ? `+${index + 1}` : String(index + 1);
      return option;
    }));
    fields.replaceChildren();
    updateRows();
    preview.src = assetUrl(`/thumbs/${model}/${model}_taburet.png`);
    dialog.showModal();
  });
  quantity.addEventListener("click", event => {
    const option = event.target.closest("button[data-count]");
    if (!option) return;
    count = Number(option.dataset.count);
    updateRows();
  });
  fields.addEventListener("input", ({ target }) => {
    if (target.closest("fieldset")) updatePrice(target.closest("fieldset"));
  });
  const stopStepping = bindRepeatingButtons(fields, "button[data-size-step]", step => {
    const input = step.parentElement.previousElementSibling;
    if (step.dataset.sizeStep === "up") input.stepUp();
    else input.stepDown();
    updatePrice(step.closest("fieldset"));
    return !step.disabled;
  });
  dialog.addEventListener("close", stopStepping);
  fields.addEventListener("focusout", ({ target }) => {
    if (!target.matches('input[type="number"]')) return;
    const message = clampTaburetInput(target);
    if (message) notice(message);
    updatePrice(target.closest("fieldset"));
  });
  dialog.querySelector("[data-close-taburet]").addEventListener("click", () => dialog.close());
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (!remaining()) return;
    for (const input of fields.querySelectorAll('input[type="number"]')) {
      const message = clampTaburetInput(input);
      if (message) notice(message);
    }
    if (!form.reportValidity()) return;
    submit.disabled = true;
    error.textContent = "";
    try {
      updateRows();
      const sizes = [...fields.children].map(row => ({
        width: row.querySelector('[name="width"]').valueAsNumber,
        depth: row.querySelector('[name="depth"]').valueAsNumber,
      }));
      if (await controller.add(getModel(), sizes)) {
        dialog.close();
        onChanged();
      } else {
        error.textContent = "Počet taburetů se mezitím změnil. Zavřete okno a zkuste to znovu.";
      }
    } catch (failure) {
      console.error("Přidání taburetu selhalo:", failure);
      error.textContent = failure.message || "Taburet se nepodařilo načíst. Zkuste to znovu.";
    } finally {
      submit.disabled = false;
    }
  });
}
