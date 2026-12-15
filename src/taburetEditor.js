import * as THREE from "three";
import { getTaburetCatalog, getTaburetPriceInfo } from "./catalogue.js";
import { clampTaburetInput, MAX_TABURETS, renderTaburetPrice, updateTaburetSizeHelp, temporaryTaburetNotice } from "./taburets.js";

export function bindTaburetEditor({ controller, canvas, camera, getFabricGroup, discountPrice, isActive, raycastMeshes, onChanged }) {
  const panel = document.getElementById("taburetEditor");
  const title = document.getElementById("taburetEditorTitle");
  const actions = document.getElementById("taburetSceneActions");
  const dimensions = document.getElementById("taburetDimensionFields");
  const moveHint = document.getElementById("taburetMoveHint");
  const footer = document.getElementById("taburetEditFooter");
  const sizeLabel = document.getElementById("taburetSelectedSize");
  const price = document.getElementById("taburetEditPrice");
  const sizeHelp = dimensions.querySelector(".taburetSizeHelp");
  const grip = panel.querySelector(".taburetEditorGrip");
  const stepBar = document.getElementById("stepBar");
  const header = document.querySelector(".topBar");
  const stepDock = stepBar.querySelector(".stepDock");
  const stepToggle = document.getElementById("stepToggle");
  const cameraControls = document.querySelector(".cameraControls");
  const message = document.getElementById("taburetEditorMessage");
  const undo = document.getElementById("taburetUndo");
  const notice = temporaryTaburetNotice(document.getElementById("taburetEditNotice"));
  const done = panel.querySelector("[data-taburet-done]");
  const cancel = panel.querySelector("[data-taburet-cancel]");
  const ground = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  const lit = new Map();
  let selected = null;
  let hovered = null;
  let mode = "actions";
  let startingSize = null;
  let startingPosition = null;
  let drag = null;
  let frame = null;
  let undoTimer = null;
  let marker = null;
  let panelPosition = null;
  let panelDrag = null;

  function placePanel(x, y) {
    const inset = 10;
    const minX = Math.ceil(cameraControls.getBoundingClientRect().right) + inset;
    const minY = Math.ceil(Math.max(...[header, stepDock, stepToggle].map(element => element.getBoundingClientRect().bottom))) + inset;
    panel.style.setProperty("--taburet-panel-min-x", `${minX}px`);
    panel.style.setProperty("--taburet-panel-min-y", `${minY}px`);
    const bounds = panel.getBoundingClientRect();
    const left = THREE.MathUtils.clamp(x, minX, Math.max(minX, window.innerWidth - bounds.width - inset));
    const top = THREE.MathUtils.clamp(y, minY, Math.max(minY, window.innerHeight - bounds.height - inset));
    if (!panelPosition && left === bounds.left && top === bounds.top) return;
    panelPosition = { x: left, y: top };
    panel.classList.add("is-detached");
    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;
  }

  function keepPanelVisible() {
    if (panel.hidden) return;
    const bounds = panel.getBoundingClientRect();
    placePanel(panelPosition?.x ?? bounds.left, panelPosition?.y ?? bounds.top);
  }

  grip.addEventListener("pointerdown", event => {
    if (event.button !== 0 || !event.isPrimary) return;
    const bounds = panel.getBoundingClientRect();
    panelDrag = { id: event.pointerId, x: event.clientX - bounds.left, y: event.clientY - bounds.top };
    grip.setPointerCapture(event.pointerId);
  });
  grip.addEventListener("pointermove", event => {
    if (panelDrag?.id === event.pointerId) placePanel(event.clientX - panelDrag.x, event.clientY - panelDrag.y);
  });
  grip.addEventListener("lostpointercapture", () => { panelDrag = null; });
  grip.addEventListener("keydown", event => {
    const direction = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
    if (!direction) return;
    event.preventDefault();
    const { left, top } = panel.getBoundingClientRect();
    placePanel(left + direction[0] * 16, top + direction[1] * 16);
  });
  const boundsObserver = new ResizeObserver(keepPanelVisible);
  for (const element of [panel, header, stepDock, cameraControls]) boundsObserver.observe(element);
  stepBar.addEventListener("transitionend", keepPanelVisible);
  window.addEventListener("resize", keepPanelVisible);

  function findRecord(object) {
    let node = object;
    while (node && !node.userData.isTaburet) node = node.parent;
    return node ? controller.records.find(record => record.mesh === node) || null : null;
  }

  function paintHighlight() {
    const active = new Set();
    const highlighted = mode === "actions" ? new Set([selected, hovered]) : [];
    for (const record of highlighted) {
      record?.mesh.traverseVisible(object => {
        if (object.isMesh && object.material?.emissive) active.add(object.material);
      });
    }
    for (const [material, original] of lit) {
      if (active.has(material)) continue;
      material.emissive.copy(original.color);
      material.emissiveIntensity = original.intensity;
      lit.delete(material);
    }
    for (const material of active) {
      if (lit.has(material)) continue;
      lit.set(material, { color: material.emissive.clone(), intensity: material.emissiveIntensity });
      material.emissive.setHex(0xffffff);
      material.emissiveIntensity = 0.08;
    }
  }

  function hover(record) {
    if (hovered === record) return;
    hovered = record;
    paintHighlight();
  }

  function updateInputs() {
    const { min, max } = getTaburetCatalog(selected.model);
    for (const input of dimensions.querySelectorAll("input")) {
      input.min = min;
      input.max = max;
      input.value = selected[input.dataset.axis];
      if (input.type === "range") {
        const progress = (input.valueAsNumber - Number(input.min)) / (Number(input.max) - Number(input.min));
        input.style.setProperty("--taburet-range-fill", `${100 * progress}%`);
      }
    }
  }

  function render() {
    panel.hidden = !selected;
    actions.hidden = mode !== "actions";
    dimensions.hidden = mode !== "resize";
    moveHint.hidden = mode !== "move";
    footer.hidden = mode === "actions";
    cancel.hidden = mode !== "resize";
    sizeLabel.textContent = selected ? `${selected.width} × ${selected.depth} cm` : "";
    if (selected) {
      const { name } = getTaburetPriceInfo(selected.model, selected, getFabricGroup());
      title.textContent = name;
      if (mode === "resize") {
        renderTaburetPrice(price, selected.model, selected, getFabricGroup(), discountPrice);
      }
      keepPanelVisible();
    }
    paintHighlight();
  }

  function removeMarker() {
    if (!marker) return;
    marker.removeFromParent();
    marker.geometry.dispose();
    marker.material.dispose();
    marker = null;
  }

  function showMarker() {
    const [width, depth] = selected.quarterTurns % 2
      ? [selected.depth, selected.width]
      : [selected.width, selected.depth];
    const halfWidth = width / 200 + 0.025;
    const halfDepth = depth / 200 + 0.025;
    const points = [];
    const addLine = (startX, startZ, endX, endZ) => {
      points.push(startX, 0.008, startZ, endX, 0.008, endZ);
    };
    addLine(-halfWidth, -halfDepth, halfWidth, -halfDepth);
    addLine(halfWidth, -halfDepth, halfWidth, halfDepth);
    addLine(halfWidth, halfDepth, -halfWidth, halfDepth);
    addLine(-halfWidth, halfDepth, -halfWidth, -halfDepth);
    for (const sign of [-1, 1]) {
      const tipX = sign * (halfWidth + 0.12);
      const tipZ = sign * (halfDepth + 0.12);
      addLine(sign * halfWidth, 0, tipX, 0);
      addLine(tipX, 0, tipX - sign * 0.045, 0.035);
      addLine(tipX, 0, tipX - sign * 0.045, -0.035);
      addLine(0, sign * halfDepth, 0, tipZ);
      addLine(0, tipZ, 0.035, tipZ - sign * 0.045);
      addLine(0, tipZ, -0.035, tipZ - sign * 0.045);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(points, 3));
    marker = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({ color: 0x16718c }));
    selected.mesh.add(marker);
  }

  function stopDrag() {
    if (!drag) return;
    const id = drag.id;
    drag = null;
    canvas.style.cursor = "";
    if (canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
  }

  function commitMove(immediate = false) {
    if (selected.mesh.position.equals(startingPosition)) return;
    controller.commit(selected, { moved: true });
    startingPosition.copy(selected.mesh.position);
    onChanged({ priceChanged: false, immediate });
  }

  function finish(keep) {
    if (!selected || mode === "actions") return;
    stopDrag();
    removeMarker();
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    if (keep && mode === "move") {
      commitMove();
    } else if (keep) {
      controller.commit(selected, { moved: !selected.mesh.position.equals(startingPosition) });
      onChanged();
    } else {
      selected.mesh.position.copy(startingPosition);
      if (mode === "resize") selected.resize(startingSize);
      selected.mesh.updateMatrixWorld(true);
    }
    startingPosition = null;
    startingSize = null;
    mode = "actions";
    message.textContent = "";
    notice("");
    render();
  }

  function select(record) {
    if (!record || record === selected) return;
    finish(false);
    selected = record;
    message.textContent = "";
    render();
  }

  function close() {
    finish(false);
    selected = null;
    hovered = null;
    render();
  }

  function rayFromEvent(event) {
    const bounds = canvas.getBoundingClientRect();
    pointer.set((event.clientX - bounds.left) / bounds.width * 2 - 1,
      1 - (event.clientY - bounds.top) / bounds.height * 2);
    raycaster.setFromCamera(pointer, camera());
  }

  function capture(event) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  canvas.addEventListener("pointerdown", event => {
    if (!isActive() || mode !== "move" || !selected || drag || event.button !== 0 || !event.isPrimary) return;
    rayFromEvent(event);
    if (!raycaster.intersectObjects(raycastMeshes(selected.mesh), false).length) return;
    const floorPoint = raycaster.ray.intersectPlane(ground, new THREE.Vector3());
    if (!floorPoint) return;
    drag = {
      id: event.pointerId,
      offset: selected.mesh.position.clone().sub(floorPoint),
      obstacles: controller.obstaclesFor(selected),
    };
    canvas.setPointerCapture(event.pointerId);
    canvas.style.cursor = "grabbing";
    capture(event);
  }, true);

  canvas.addEventListener("pointermove", event => {
    if (!drag || drag.id !== event.pointerId) return;
    capture(event);
    rayFromEvent(event);
    const floorPoint = raycaster.ray.intersectPlane(ground, new THREE.Vector3());
    if (floorPoint) controller.move(selected, floorPoint.add(drag.offset), drag.obstacles);
  }, true);

  for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
    canvas.addEventListener(type, event => {
      if (!drag || drag.id !== event.pointerId) return;
      capture(event);
      stopDrag();
      if (type === "pointerup") commitMove(true);
      else {
        selected.mesh.position.copy(startingPosition);
        selected.mesh.updateMatrixWorld(true);
      }
    }, true);
  }

  dimensions.addEventListener("submit", event => {
    event.preventDefault();
    done.click();
  });
  dimensions.addEventListener("keydown", event => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    done.click();
  });
  dimensions.addEventListener("input", event => {
    const input = event.target;
    const axis = input.dataset.axis;
    if (!axis || mode !== "resize" || !input.validity.valid) return;
    if (input.type === "range") {
      dimensions.querySelector(`input[type="number"][data-axis="${axis}"]`).value = input.value;
    }
    if (frame !== null) cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      frame = null;
      previewSize(input.type === "range");
    });
  });

  function correctSizeInput(input) {
    const correction = clampTaburetInput(input);
    if (correction) notice(correction);
    return correction;
  }

  dimensions.addEventListener("focusout", ({ target }) => {
    if (mode === "resize" && target.matches('input[type="number"]') && correctSizeInput(target)) {
      previewSize(false);
    }
  });

  function previewSize(resetOnBlocked) {
    const values = {};
    for (const input of dimensions.querySelectorAll('input[type="number"]')) {
      if (!input.validity.valid || !Number.isInteger(input.valueAsNumber)) {
        message.textContent = `Zadejte celý rozměr od ${input.min} do ${input.max} cm.`;
        return false;
      }
      values[input.dataset.axis] = input.valueAsNumber;
    }
    if (!controller.resize(selected, values)) {
      message.textContent = "Taburet je mezi překážkami. Přesuňte ho, aby se mohl zvětšit.";
      if (resetOnBlocked) updateInputs();
      return false;
    }
    message.textContent = "";
    updateInputs();
    render();
    return true;
  }

  function dismissUndo() {
    clearTimeout(undoTimer);
    undoTimer = null;
    undo.hidden = true;
    controller.discardUndo();
  }

  panel.querySelector("[data-taburet-close]").addEventListener("click", close);
  cancel.addEventListener("click", () => finish(false));
  done.addEventListener("click", () => {
    if (mode === "resize") {
      for (const input of dimensions.querySelectorAll('input[type="number"]')) correctSizeInput(input);
      if (!previewSize(false)) return;
    }
    finish(true);
  });
  panel.querySelector("[data-taburet-resize]").addEventListener("click", () => {
    startingSize = { width: selected.width, depth: selected.depth };
    startingPosition = selected.mesh.position.clone();
    mode = "resize";
    price.replaceChildren();
    updateTaburetSizeHelp(sizeHelp, getTaburetCatalog(selected.model));
    sizeHelp.querySelector("details").open = false;
    updateInputs();
    render();
    dimensions.querySelector('input[type="number"]').focus();
  });
  panel.querySelector("[data-taburet-move]").addEventListener("click", () => {
    startingPosition = selected.mesh.position.clone();
    mode = "move";
    showMarker();
    render();
  });
  panel.querySelector("[data-taburet-remove]").addEventListener("click", () => {
    const record = selected;
    close();
    dismissUndo();
    if (!controller.remove(record, true)) return;
    onChanged();
    undo.hidden = false;
    undoTimer = setTimeout(dismissUndo, 6500);
  });
  undo.querySelector("button").addEventListener("click", () => {
    const record = controller.undoRemove();
    dismissUndo();
    if (!record) return;
    onChanged();
    select(record);
  });
  document.getElementById("btnAddTaburet").addEventListener("click", close);
  window.addEventListener("keydown", event => {
    if (!selected || !isActive() || document.getElementById("taburetDialog").open) return;
    if (event.key === "Escape") {
      capture(event);
      if (mode === "actions") close();
      else finish(false);
      return;
    }
    if (mode !== "move" || drag || event.target === grip) return;
    const direction = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
    if (!direction) return;
    capture(event);
    const step = event.shiftKey ? 0.05 : 0.01;
    const { x, z } = selected.mesh.position;
    controller.move(selected, { x: x + direction[0] * step, z: z + direction[1] * step });
    commitMove();
  }, true);
  controller.subscribe(() => {
    if (undoTimer !== null && controller.records.length >= MAX_TABURETS) dismissUndo();
    if (selected && !controller.records.includes(selected)) {
      stopDrag();
      removeMarker();
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
      startingPosition = null;
      startingSize = null;
      mode = "actions";
      selected = null;
    }
    hover(null);
    render();
  });

  return {
    findRecord,
    hover,
    select,
    close,
    isMoving: record => mode === "move" && selected === record,
    deactivate: () => { close(); dismissUndo(); },
  };
}
