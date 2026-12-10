// PAP digitizer (edits the "Redlands PAPs with ZIP" layer): click to add, snap to the parcel boundary, auto-fill address + APN,
// edit in the side panel, drag to move, Delete to remove, undo deletes.
export const behavior = {
  label: "PAP digitizer",
  mounts: ["basemap-switch", "pap-panel"],
  interactions: [{ id: "pap-map-click", trigger: { type: "map-click" }, actionId: "pap-map-click" }],
  config: {
    papLayerId: "1a24f1aa780-layer-68",
    parcelLayerId: "1a18f2b4cc1-layer-2",
  },
};

const MAP_STYLES = {
  streets: {
    parcelLine: [0, 86, 214, 1],
    parcelWidth: 1.4,
    parcelText: [0, 48, 140, 1],
    parcelHalo: [255, 255, 255, 0.95],
    papText: [90, 10, 30, 1],
    papHalo: [255, 255, 255, 1],
  },
  imagery: {
    parcelLine: [255, 214, 0, 1],
    parcelWidth: 1.4,
    parcelText: [255, 255, 255, 1],
    parcelHalo: [0, 0, 0, 0.85],
    papText: [255, 255, 255, 1],
    papHalo: [0, 0, 0, 0.9],
  },
};
const NOT_VALIDATED = "Not Validated";
const VALIDATED = "Validated";
const PARCEL_FIELDS = ["APN", "SiteNumber", "PreDir", "StreetName", "StreetType", "PostDir", "City", "State", "Zip"];
const PICK_TOLERANCE_PX = 14;
const SNAP_SEARCH_METERS = 25;
// Hover inside this edge band to pan. The rate scales with the view, so it stays useful as users zoom.
const EDGE_PAN_ZONE_PX = 84;
const EDGE_PAN_MAX_RATE = 54;

const clean = (v) => (v === null || v === undefined ? "" : String(v).trim());
const round6 = (n) => Math.round(n * 1e6) / 1e6;

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "text") node.textContent = value;
    else if (key === "class") node.className = value;
    else if (value === true) node.setAttribute(key, "");
    else if (value !== false && value !== null && value !== undefined) node.setAttribute(key, String(value));
  }
  for (const child of children) node.append(child);
  return node;
}

export default async function install(app) {
  const [Graphic, GraphicsLayer, Polyline, Point, Basemap, webMercatorUtils, proximity, Polygon] = await Promise.all([
    app.import("esri/Graphic"),
    app.import("esri/layers/GraphicsLayer"),
    app.import("esri/geometry/Polyline"),
    app.import("esri/geometry/Point"),
    app.import("esri/Basemap"),
    app.import("esri/geometry/support/webMercatorUtils"),
    app.import("esri/geometry/operators/proximityOperator"),
    app.import("esri/geometry/Polygon"),
  ]);

  const view = app.view;
  const pap = app.layers[app.config.papLayerId];
  const parcels = app.layers[app.config.parcelLayerId];
  app.assert(pap && parcels, "The PAPs or Redlands Parcels layer is missing from the map.");
  await Promise.all([pap.load(), parcels.load()]);

  const oidField = pap.objectIdField;
  const fieldName = (name) => pap.fields.find((f) => f.name.toLowerCase() === name.toLowerCase())?.name;
  const zipField = pap.fields.find((f) => /^zip/i.test(f.name))?.name || null;
  const F = {
    x: fieldName("X"),
    y: fieldName("Y"),
    num: fieldName("STREET_NUM"),
    name: fieldName("STREET_NAME"),
    type: fieldName("STREET_TYPE"),
    city: fieldName("CITY"),
    state: fieldName("STATE"),
    apn: fieldName("APN"),
    status: fieldName("STATUS"),
  };

  // ---- state ----
  const cache = new Map(); // oid -> { oid, point, attrs }
  const undoStack = [];
  let selectedOid = null;
  let busy = false;
  let dragging = null;
  let multi = []; // object ids selected with the Ctrl + drag lasso
  let lasso = null; // { points: [[x, y], ...], last: { x, y } } while the freehand shape is drawn
  let ctrlHeld = false;
  let styleMode = "streets";
  const timers = new Set();

  // ---- map look ----
  const markerSymbol = (color) => ({
    type: "simple-marker",
    style: "circle",
    size: 13,
    color,
    outline: { color: [255, 255, 255, 1], width: 2.25 },
  });
  const labelExpression =
    'var parts = [DefaultValue($feature.STREET_NUM, ""), DefaultValue($feature.STREET_NAME, ""), DefaultValue($feature.STREET_TYPE, "")];\nreturn Trim(Concatenate(parts, " "));';

  function applyMapStyle(mode) {
    styleMode = mode;
    const s = MAP_STYLES[mode];
    parcels.renderer = {
      type: "simple",
      symbol: { type: "simple-fill", color: [0, 0, 0, 0], outline: { color: s.parcelLine, width: s.parcelWidth } },
    };
    parcels.labelingInfo = [
      {
        labelExpressionInfo: { expression: "$feature.APN" },
        labelPlacement: "always-horizontal",
        minScale: 3700,
        maxScale: 0,
        symbol: {
          type: "text",
          color: s.parcelText,
          haloColor: s.parcelHalo,
          haloSize: 1.5,
          font: { size: 9.5, weight: "bold" },
        },
      },
    ];
    parcels.labelsVisible = true;
    parcels.popupEnabled = false;

    pap.renderer = {
      type: "unique-value",
      field: F.status || "STATUS",
      defaultSymbol: markerSymbol([255, 61, 0, 1]),
      uniqueValueInfos: [
        { value: NOT_VALIDATED, label: NOT_VALIDATED, symbol: markerSymbol([255, 61, 0, 1]) },
        { value: VALIDATED, label: VALIDATED, symbol: markerSymbol([0, 190, 80, 1]) },
      ],
    };
    pap.labelingInfo = [
      {
        labelExpressionInfo: { expression: labelExpression },
        labelPlacement: "above-center",
        symbol: {
          type: "text",
          color: s.papText,
          haloColor: s.papHalo,
          haloSize: 2,
          font: { size: 11, weight: "bold" },
        },
      },
    ];
    pap.labelsVisible = true;
    pap.popupEnabled = false;
  }

  const previousPopupEnabled = view.popupEnabled;
  view.popupEnabled = false;
  view.closePopup?.();

  // The app always opens on imagery.
  app.map.basemap = Basemap.fromId("satellite");
  applyMapStyle("imagery");

  // selection ring (runtime only)
  const ringLayer = new GraphicsLayer({ title: "PAP selection", listMode: "hide" });
  app.map.add(ringLayer);
  const ringSymbol = {
    type: "simple-marker",
    style: "circle",
    size: 28,
    color: [0, 200, 255, 0.22],
    outline: { color: [0, 200, 255, 1], width: 3 },
  };
  function setRing(point) {
    ringLayer.removeAll();
    if (point) ringLayer.add(new Graphic({ geometry: point, symbol: ringSymbol }));
  }
  function setRings(points) {
    ringLayer.removeAll();
    for (const point of points) ringLayer.add(new Graphic({ geometry: point, symbol: ringSymbol }));
  }

  // Immediate acknowledgement while the parcel lookup and hosted-layer add complete.
  const pendingLayer = new GraphicsLayer({ title: "PAP pending", listMode: "hide" });
  app.map.add(pendingLayer);
  // New PAPs start as Not Validated, so use that exact live PAP marker symbol.
  const pendingSymbol = markerSymbol([255, 61, 0, 1]);
  function showPending(point) {
    pendingLayer.removeAll();
    pendingLayer.add(new Graphic({ geometry: point, symbol: pendingSymbol }));
  }
  function clearPending() {
    pendingLayer.removeAll();
  }

  // freehand selection shape (runtime only)
  const lassoLayer = new GraphicsLayer({ title: "PAP lasso", listMode: "hide" });
  app.map.add(lassoLayer);
  const lassoFill = {
    type: "simple-fill",
    color: [0, 200, 255, 0.18],
    outline: { color: [0, 200, 255, 1], width: 2, style: "dash" },
  };
  const lassoLine = { type: "simple-line", color: [0, 200, 255, 1], width: 2, style: "dash" };
  function drawLasso() {
    lassoLayer.removeAll();
    if (!lasso || lasso.points.length < 2) return;
    const sr = view.spatialReference;
    if (lasso.points.length < 3) {
      lassoLayer.add(new Graphic({ geometry: new Polyline({ paths: [lasso.points], spatialReference: sr }), symbol: lassoLine }));
      return;
    }
    const ring = [...lasso.points, lasso.points[0]];
    lassoLayer.add(new Graphic({ geometry: new Polygon({ rings: [ring], spatialReference: sr }), symbol: lassoFill }));
  }
  function pointInRing(x, y, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i];
      const [xj, yj] = ring[j];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }

  // ---- hover edge-pan ----
  // This operates only while the pointer is within the map's outer 42 pixels.
  // A short cadence keeps the map responsive without queuing navigation animations.
  let edgePointer = null;
  let edgePanTimer = null;
  let edgePanInFlight = false;
  function edgePanVector(x, y) {
    const zone = EDGE_PAN_ZONE_PX;
    const horizontal = x < zone ? -(zone - x) / zone : x > view.width - zone ? (x - (view.width - zone)) / zone : 0;
    const vertical = y < zone ? (zone - y) / zone : y > view.height - zone ? -(y - (view.height - zone)) / zone : 0;
    return { x: Math.max(-1, Math.min(1, horizontal)), y: Math.max(-1, Math.min(1, vertical)) };
  }
  function stopEdgePan() {
    edgePointer = null;
    if (edgePanTimer !== null) {
      clearInterval(edgePanTimer);
      edgePanTimer = null;
    }
  }
  async function performEdgePan(pointer) {
    if (!pointer || edgePanInFlight || view.width <= 0 || view.height <= 0) return false;
    const direction = edgePanVector(pointer.x, pointer.y);
    if (!direction.x && !direction.y) return false;
    const extent = view.extent;
    if (!extent) return false;
    const rate = EDGE_PAN_MAX_RATE * Math.max(Math.abs(direction.x), Math.abs(direction.y));
    const target = extent.clone().offset(
      direction.x * extent.width * rate / Math.max(view.width, 1),
      direction.y * extent.height * rate / Math.max(view.height, 1),
    );
    edgePanInFlight = true;
    try {
      await view.goTo({ center: target.center, scale: view.scale }, { animate: false });
      return true;
    } catch {
      return false;
    } finally {
      edgePanInFlight = false;
    }
  }
  function startEdgePan() {
    if (edgePanTimer !== null) return;
    edgePanTimer = setInterval(() => {
      if (!edgePointer) return;
      performEdgePan(edgePointer).then((moved) => {
        if (!moved && !edgePanVector(edgePointer.x, edgePointer.y).x && !edgePanVector(edgePointer.x, edgePointer.y).y) stopEdgePan();
      });
    }, 100);
  }
  const edgeMoveHandle = view.on("pointer-move", (event) => {
    if (dragging !== null || lasso !== null) {
      stopEdgePan();
      return;
    }
    const direction = edgePanVector(event.x, event.y);
    if (!direction.x && !direction.y) {
      stopEdgePan();
      return;
    }
    edgePointer = { x: event.x, y: event.y };
    startEdgePan();
  });
  const edgeLeaveHandle = view.on("pointer-leave", stopEdgePan);
  app.onCleanup(() => {
    stopEdgePan();
    edgeMoveHandle.remove();
    edgeLeaveHandle.remove();
  });

  // ---- data helpers ----
  async function refreshCache() {
    const query = pap.createQuery();
    query.where = "1=1";
    query.outFields = ["*"];
    query.returnGeometry = true;
    query.outSR = view.spatialReference;
    const { features } = await pap.queryFeatures(query);
    cache.clear();
    for (const f of features) {
      const oid = f.attributes[oidField];
      cache.set(oid, { oid, point: f.geometry, attrs: { ...f.attributes } });
    }
    if (selectedOid !== null && !cache.has(selectedOid)) selectedOid = null;
    renderPanel();
  }

  function nearestPap(screenX, screenY) {
    let best = null;
    let bestDistance = PICK_TOLERANCE_PX;
    for (const rec of cache.values()) {
      const sp = view.toScreen(rec.point);
      if (!sp) continue;
      const d = Math.hypot(sp.x - screenX, sp.y - screenY);
      if (d <= bestDistance) {
        best = rec.oid;
        bestDistance = d;
      }
    }
    return best;
  }

  // Closest parcel to the pointer (the parcel under it when there is one), the closest point on its
  // boundary, and the address / APN attributes derived from it.
  async function resolve(mapPoint) {
    const query = parcels.createQuery();
    query.geometry = mapPoint;
    query.spatialRelationship = "intersects";
    query.outFields = PARCEL_FIELDS;
    query.returnGeometry = true;
    query.outSR = view.spatialReference;
    let { features } = await parcels.queryFeatures(query);
    if (!features.length) {
      query.distance = SNAP_SEARCH_METERS;
      query.units = "meters";
      ({ features } = await parcels.queryFeatures(query));
    }
    let best = null;
    for (const f of features) {
      if (!f.geometry?.rings?.length) continue;
      const boundary = new Polyline({ paths: f.geometry.rings, spatialReference: f.geometry.spatialReference });
      const result = proximity.proximityGetNearestCoordinate(boundary, mapPoint);
      if (!result?.coordinate) continue;
      if (!best || result.distance < best.distance) best = { feature: f, coordinate: result.coordinate, distance: result.distance };
    }
    if (!best) return null;

    const snapped = new Point({ x: best.coordinate.x, y: best.coordinate.y, spatialReference: view.spatialReference });
    const geographic = webMercatorUtils.webMercatorToGeographic(snapped);
    const a = best.feature.attributes;
    const streetName = [clean(a.PreDir), clean(a.StreetName), clean(a.PostDir)].filter(Boolean).join(" ");
    const attrs = {};
    if (F.x) attrs[F.x] = round6(geographic.x);
    if (F.y) attrs[F.y] = round6(geographic.y);
    if (F.num) attrs[F.num] = a.SiteNumber === null || a.SiteNumber === undefined ? "" : String(a.SiteNumber);
    if (F.name) attrs[F.name] = streetName;
    if (F.type) attrs[F.type] = clean(a.StreetType);
    if (F.city) attrs[F.city] = clean(a.City);
    if (F.state) attrs[F.state] = clean(a.State);
    if (F.apn) attrs[F.apn] = clean(a.APN);
    if (zipField) attrs[zipField] = clean(a.Zip);
    return { point: snapped, attrs };
  }

  async function lookupZip(apn) {
    if (!apn) return "";
    const query = parcels.createQuery();
    query.where = `APN = '${apn.replace(/'/g, "''")}'`;
    query.outFields = ["Zip"];
    query.returnGeometry = false;
    query.num = 1;
    const { features } = await parcels.queryFeatures(query);
    return clean(features[0]?.attributes?.Zip);
  }

  function assertEdit(results, label) {
    const failed = results.find((r) => r && r.error);
    if (failed) throw new Error(`${label} failed: ${failed.error.message || failed.error.name || "unknown error"}`);
  }

  // ---- edits ----
  async function addPap(mapPoint) {
    const resolved = await resolve(mapPoint);
    if (!resolved) {
      flash("No parcel found near that spot. Click closer to a parcel.", "warning");
      return;
    }
    const attributes = { ...resolved.attrs };
    if (F.status) attributes[F.status] = NOT_VALIDATED;
    const result = await pap.applyEdits({ addFeatures: [new Graphic({ geometry: resolved.point, attributes })] });
    assertEdit(result.addFeatureResults, "Adding the PAP");
    const oid = result.addFeatureResults[0].objectId;
    // applyEdits returned the authoritative object id, geometry and attributes we just wrote.
    // Keep the local cache current rather than re-querying the entire PAP layer after every click.
    cache.set(oid, { oid, point: resolved.point, attrs: { ...attributes, [oidField]: oid } });
    select(oid);
  }

  async function movePap(oid, cursorPoint) {
    const resolved = await resolve(cursorPoint);
    if (!resolved) {
      flash("No parcel found near that spot. The PAP was not moved.", "warning");
      select(oid);
      return;
    }
    const attributes = { ...resolved.attrs, [oidField]: oid };
    const result = await pap.applyEdits({ updateFeatures: [new Graphic({ geometry: resolved.point, attributes })] });
    assertEdit(result.updateFeatureResults, "Moving the PAP");
    await refreshCache();
    select(oid);
    flash("PAP moved. Address and APN were recalculated.", "success");
  }

  async function updateAttribute(field, value) {
    if (selectedOid === null || !field) return;
    const oid = selectedOid;
    const result = await pap.applyEdits({
      updateFeatures: [new Graphic({ attributes: { [oidField]: oid, [field]: value } })],
    });
    assertEdit(result.updateFeatureResults, "Saving the change");
    const rec = cache.get(oid);
    if (rec) rec.attrs[field] = value;
    updateSummary();
    if (field === F.status) updateStatusChip();
  }

  async function deleteSelected() {
    if (selectedOid === null || busy) return;
    const rec = cache.get(selectedOid);
    if (!rec) return;
    busy = true;
    try {
      const result = await pap.applyEdits({ deleteFeatures: [{ objectId: rec.oid }] });
      assertEdit(result.deleteFeatureResults, "Deleting the PAP");
      const attrs = { ...rec.attrs };
      delete attrs[oidField];
      undoStack.push({ x: rec.point.x, y: rec.point.y, attrs });
      selectedOid = null;
      setRing(null);
      await refreshCache();
      flash("PAP deleted. Press Ctrl+Z or Undo to bring it back.", "info");
    } finally {
      busy = false;
    }
  }

  async function undoDelete() {
    if (!undoStack.length || busy) return;
    busy = true;
    try {
      const item = undoStack[undoStack.length - 1];
      const point = new Point({ x: item.x, y: item.y, spatialReference: view.spatialReference });
      const result = await pap.applyEdits({ addFeatures: [new Graphic({ geometry: point, attributes: item.attrs })] });
      assertEdit(result.addFeatureResults, "Restoring the PAP");
      undoStack.pop();
      const oid = result.addFeatureResults[0].objectId;
      await refreshCache();
      select(oid);
      flash("PAP restored.", "success");
    } finally {
      busy = false;
    }
  }

  function select(oid) {
    multi = [];
    selectedOid = oid !== null && cache.has(oid) ? oid : null;
    setRing(selectedOid !== null ? cache.get(selectedOid).point : null);
    renderPanel();
  }

  function selectMany(oids) {
    multi = oids.filter((oid) => cache.has(oid));
    selectedOid = null;
    setRings(multi.map((oid) => cache.get(oid).point));
    renderPanel();
  }

  // Ends the Ctrl + drag freehand shape and selects the PAPs inside it.
  function finishLasso(points) {
    lassoLayer.removeAll();
    if (!points || points.length < 3) {
      flash("Draw a larger shape around the PAPs to select them.", "warning");
      return [];
    }
    const ring = [...points, points[0]];
    const inside = [];
    for (const rec of cache.values()) {
      if (pointInRing(rec.point.x, rec.point.y, ring)) inside.push(rec.oid);
    }
    if (!inside.length) {
      flash("No PAPs inside that shape.", "warning");
      select(null);
      return [];
    }
    selectMany(inside);
    return inside;
  }

  // Applies a status to every PAP selected with the lasso, then clears the selection.
  async function applyStatusToMany(status) {
    if (!multi.length || !F.status || busy) return;
    busy = true;
    try {
      const oids = [...multi];
      const result = await pap.applyEdits({
        updateFeatures: oids.map((oid) => new Graphic({ attributes: { [oidField]: oid, [F.status]: status } })),
      });
      assertEdit(result.updateFeatureResults, "Saving the status");
      multi = [];
      selectedOid = null;
      setRing(null);
      await refreshCache();
      flash(`${oids.length} PAP${oids.length === 1 ? "" : "s"} set to ${status}.`, "success");
    } finally {
      busy = false;
    }
  }

  // ---- basemap switch ----
  const switchMount = app.getMount("basemap-switch");
  const basemapControl = el("calcite-segmented-control", { width: "full", scale: "m", label: "Basemap" });
  const streetsItem = el("calcite-segmented-control-item", { value: "streets", text: "Streets" });
  const imageryItem = el("calcite-segmented-control-item", { value: "imagery", text: "Imagery" });
  basemapControl.append(streetsItem, imageryItem);
  (styleMode === "imagery" ? imageryItem : streetsItem).setAttribute("checked", "");
  const onBasemapChange = (event) => {
    const mode = event.target.value === "imagery" ? "imagery" : "streets";
    if (mode === styleMode) return;
    app.map.basemap = Basemap.fromId(mode === "imagery" ? "satellite" : "streets-vector");
    applyMapStyle(mode);
  };
  basemapControl.addEventListener("calciteSegmentedControlChange", onBasemapChange);
  switchMount.replaceChildren(el("div", { class: "pap-stack" }, [basemapControl]));
  app.onCleanup(() => {
    basemapControl.removeEventListener("calciteSegmentedControlChange", onBasemapChange);
    switchMount.replaceChildren();
  });

  // ---- attribute panel ----
  const panelMount = app.getMount("pap-panel");
  const notice = el("calcite-notice", { scale: "s", icon: true, closable: true });
  const noticeMessage = el("div", { slot: "message" });
  notice.append(noticeMessage);

  const howTo = el("calcite-notice", { open: true, kind: "info", icon: "information", scale: "s" }, [
    el("div", { slot: "title", text: "How it works" }),
    el("div", { slot: "message" }, [
      el(
        "ul",
        { class: "pap-howto" },
        [
          "Click the map to add a PAP. It snaps to the closest parcel boundary and fills in the address and APN.",
          "Click a PAP to edit it.",
          "Drag a PAP to move it.",
          "Press Delete to remove the selected PAP.",
          "Hold Ctrl and drag to draw a shape around several PAPs, then set their status together.",
        ].map((text) => el("li", { text })),
      ),
    ]),
  ]);

  const summaryChip = el("calcite-chip", { scale: "s", appearance: "outline-fill", text: "0 PAPs" });
  const undoButton = el("calcite-button", { appearance: "outline", kind: "neutral", scale: "s", "icon-start": "undo", text: "Undo delete", disabled: true });
  const toolbar = el("div", { class: "pap-row" }, [summaryChip, undoButton]);

  const statusControl = el("calcite-segmented-control", { width: "full", scale: "s", label: "Status" });
  const notValidatedItem = el("calcite-segmented-control-item", { value: NOT_VALIDATED, text: NOT_VALIDATED });
  const validatedItem = el("calcite-segmented-control-item", { value: VALIDATED, text: VALIDATED });
  statusControl.append(notValidatedItem, validatedItem);

  const inputs = {};
  const listeners = [];
  function field(key, label, attr, options = {}) {
    const input = el("calcite-input-text", { scale: "s", placeholder: options.placeholder || "" });
    if (options.readonly) input.setAttribute("read-only", "");
    inputs[key] = { input, attr, baseReadonly: !!options.readonly };
    if (attr && !options.readonly) {
      const handler = (event) => {
        if (multi.length) return;
        const value = clean(event.target.value);
        const rec = cache.get(selectedOid);
        if (!rec || clean(rec.attrs[attr]) === value) return;
        updateAttribute(attr, value).catch((error) => flash(error.message, "danger"));
      };
      input.addEventListener("calciteInputTextChange", handler);
      listeners.push(() => input.removeEventListener("calciteInputTextChange", handler));
    }
    return el("calcite-label", { text: label, scale: "s" }, [input]);
  }

  const multiNote = el("calcite-notice", { open: true, kind: "brand", icon: "selection", scale: "s", hidden: true }, [
    el("div", { slot: "message", text: "" }),
  ]);
  const multiNoteMessage = multiNote.querySelector('[slot="message"]');

  const form = el("div", { class: "pap-form" }, [
    multiNote,
    el("calcite-label", { text: "Status", scale: "s" }, [statusControl]),
    el("div", { class: "pap-grid" }, [
      field("num", "Street number", F.num),
      field("type", "Street type", F.type),
    ]),
    field("name", "Street name", F.name),
    field("city", "City", F.city),
    el("div", { class: "pap-grid" }, [
      field("state", "State", F.state),
      field("zip", "ZIP code", zipField, { readonly: !zipField }),
    ]),
    field("apn", "APN", F.apn),
  ]);
  const zipNote = el("p", { class: "pap-hint", text: "" });
  if (!zipField) {
    zipNote.textContent = "ZIP is read from the parcel. The PAPs layer has no ZIP field yet, so it is shown but not saved.";
    form.append(zipNote);
  }
  const deleteButton = el("calcite-button", { kind: "danger", appearance: "outline", width: "full", "icon-start": "trash", text: "Delete PAP" });
  form.append(deleteButton);

  const onStatusChange = (event) => {
    const value = event.target.value;
    if (multi.length) {
      applyStatusToMany(value).catch((error) => flash(error.message, "danger"));
      return;
    }
    const rec = cache.get(selectedOid);
    if (!rec || !F.status || clean(rec.attrs[F.status]) === value) return;
    updateAttribute(F.status, value).catch((error) => flash(error.message, "danger"));
  };
  statusControl.addEventListener("calciteSegmentedControlChange", onStatusChange);
  const onDeleteClick = () => deleteSelected().catch((error) => flash(error.message, "danger"));
  deleteButton.addEventListener("click", onDeleteClick);
  const onUndoClick = () => undoDelete().catch((error) => flash(error.message, "danger"));
  undoButton.addEventListener("click", onUndoClick);
  const onNoticeClose = () => notice.removeAttribute("open");
  notice.addEventListener("calciteNoticeClose", onNoticeClose);

  panelMount.replaceChildren(el("div", { class: "pap-stack" }, [toolbar, notice, howTo, form]));
  app.onCleanup(() => {
    for (const off of listeners) off();
    statusControl.removeEventListener("calciteSegmentedControlChange", onStatusChange);
    deleteButton.removeEventListener("click", onDeleteClick);
    undoButton.removeEventListener("click", onUndoClick);
    notice.removeEventListener("calciteNoticeClose", onNoticeClose);
    panelMount.replaceChildren();
  });

  function flash(message, kind = "info") {
    noticeMessage.textContent = message;
    notice.setAttribute("kind", kind);
    notice.setAttribute("open", "");
    const timer = setTimeout(() => {
      notice.removeAttribute("open");
      timers.delete(timer);
    }, 6000);
    timers.add(timer);
  }
  app.onCleanup(() => {
    for (const t of timers) clearTimeout(t);
    timers.clear();
  });

  function updateStatusChip() {
    const rec = cache.get(selectedOid);
    const status = clean(rec?.attrs[F.status]) || NOT_VALIDATED;
    statusControl.value = status;
    (status === VALIDATED ? validatedItem : notValidatedItem).checked = true;
  }

  function updateSummary() {
    const total = cache.size;
    const validated = [...cache.values()].filter((r) => clean(r.attrs[F.status]) === VALIDATED).length;
    summaryChip.textContent = `${total} PAP${total === 1 ? "" : "s"} · ${validated} validated`;
    undoButton.disabled = undoStack.length === 0;
    undoButton.textContent = undoStack.length > 1 ? `Undo delete (${undoStack.length})` : "Undo delete";
  }

  // Several PAPs selected with the lasso: every field is read-only except Status.
  function renderMultiPanel() {
    const recs = multi.map((oid) => cache.get(oid)).filter(Boolean);
    form.hidden = false;
    howTo.hidden = true;
    deleteButton.hidden = true;
    zipRequest += 1;
    multiNote.hidden = false;
    multiNoteMessage.textContent = `${recs.length} PAP${recs.length === 1 ? "" : "s"} selected. Only Status can be changed; the change applies to all of them and clears the selection.`;
    for (const { input, attr } of Object.values(inputs)) {
      input.setAttribute("read-only", "");
      if (!attr) {
        input.value = "";
        input.placeholder = "";
        continue;
      }
      const values = new Set(recs.map((r) => clean(r.attrs[attr])));
      input.value = values.size === 1 ? [...values][0] : "";
      input.placeholder = values.size === 1 ? "" : "Multiple values";
    }
    if (!zipField) {
      inputs.zip.input.value = "";
      inputs.zip.input.placeholder = "";
    }
    const statuses = new Set(recs.map((r) => clean(r.attrs[F.status]) || NOT_VALIDATED));
    const common = statuses.size === 1 ? [...statuses][0] : null;
    notValidatedItem.checked = common === NOT_VALIDATED;
    validatedItem.checked = common === VALIDATED;
    if (common === null) statusControl.value = "";
  }

  let zipRequest = 0;
  function renderPanel() {
    updateSummary();
    if (multi.length) {
      renderMultiPanel();
      return;
    }
    multiNote.hidden = true;
    deleteButton.hidden = false;
    for (const { input, attr, baseReadonly } of Object.values(inputs)) {
      input.placeholder = "";
      if (baseReadonly) input.setAttribute("read-only", "");
      else input.removeAttribute("read-only");
    }
    const rec = selectedOid !== null ? cache.get(selectedOid) : null;
    form.hidden = !rec;
    howTo.hidden = !!rec;
    if (!rec) return;
    for (const { input, attr } of Object.values(inputs)) {
      if (attr) input.value = rec.attrs[attr] === null || rec.attrs[attr] === undefined ? "" : String(rec.attrs[attr]);
    }
    if (!zipField) {
      inputs.zip.input.value = "";
      const current = ++zipRequest;
      lookupZip(clean(rec.attrs[F.apn]))
        .then((zip) => {
          if (current === zipRequest) inputs.zip.input.value = zip;
        })
        .catch(() => {});
    }
    updateStatusChip();
  }

  // ---- gestures ----
  app.actions.register("pap-map-click", async ({ event }) => {
    const mapPoint =
      event?.mapPoint || (typeof event?.x === "number" && typeof event?.y === "number" ? view.toMap({ x: event.x, y: event.y }) : null);
    if (!mapPoint) return;
    if (event?.native?.ctrlKey || event?.native?.metaKey) return; // Ctrl is reserved for the lasso
    const screen = view.toScreen(mapPoint);
    const hit = screen ? nearestPap(screen.x, screen.y) : null;
    if (hit !== null) {
      select(hit);
      return;
    }
    if (busy) return;
    // Draw before awaiting the parcel lookup, so the click has immediate visible feedback.
    showPending(mapPoint);
    busy = true;
    try {
      await addPap(mapPoint);
    } catch (error) {
      flash(error.message, "danger");
      throw error;
    } finally {
      clearPending();
      busy = false;
    }
  });

  const dragHandle = view.on("drag", (event) => {
    // Hold Ctrl and drag to draw a freehand shape that selects the PAPs inside it.
    if (event.action === "start" && lasso === null && dragging === null && !busy) {
      if (ctrlHeld || event.native?.ctrlKey || event.native?.metaKey) {
        event.stopPropagation();
        stopEdgePan();
        select(null);
        const origin = view.toMap({ x: event.origin.x, y: event.origin.y });
        const current = view.toMap({ x: event.x, y: event.y });
        lasso = { points: [[origin.x, origin.y], [current.x, current.y]], last: { x: event.x, y: event.y } };
        drawLasso();
        return;
      }
    }
    if (lasso !== null) {
      event.stopPropagation();
      if (event.action === "update") {
        if (Math.hypot(event.x - lasso.last.x, event.y - lasso.last.y) >= 3) {
          const p = view.toMap({ x: event.x, y: event.y });
          lasso.points.push([p.x, p.y]);
          lasso.last = { x: event.x, y: event.y };
          drawLasso();
        }
      } else if (event.action === "end") {
        const points = lasso.points;
        lasso = null;
        finishLasso(points);
      }
      return;
    }
    if (event.action === "start") {
      if (busy) return;
      const hit = nearestPap(event.origin.x, event.origin.y);
      if (hit === null) return;
      event.stopPropagation();
      dragging = hit;
      select(hit);
      return;
    }
    if (dragging === null) return;
    event.stopPropagation();
    const cursor = view.toMap({ x: event.x, y: event.y });
    if (event.action === "update") {
      setRing(cursor);
    } else if (event.action === "end") {
      const oid = dragging;
      dragging = null;
      setRing(cursor);
      busy = true;
      movePap(oid, cursor)
        .catch((error) => {
          flash(error.message, "danger");
          select(oid);
        })
        .finally(() => {
          busy = false;
        });
    }
  });
  app.onCleanup(() => dragHandle.remove());

  const onKeyUp = (event) => {
    if (event.key === "Control" || event.key === "Meta") ctrlHeld = false;
  };
  const onWindowBlur = () => {
    ctrlHeld = false;
  };
  document.addEventListener("keyup", onKeyUp);
  window.addEventListener("blur", onWindowBlur);
  app.onCleanup(() => {
    document.removeEventListener("keyup", onKeyUp);
    window.removeEventListener("blur", onWindowBlur);
  });

  const onKeyDown = (event) => {
    if (event.key === "Control" || event.key === "Meta") ctrlHeld = true;
    const path = event.composedPath ? event.composedPath() : [];
    const typing = path.some((n) => {
      const tag = n && n.tagName ? n.tagName.toUpperCase() : "";
      return tag === "INPUT" || tag === "TEXTAREA" || tag === "CALCITE-INPUT-TEXT" || tag === "CALCITE-SELECT";
    });
    if (typing) return;
    if (event.key === "Delete" || event.key === "Backspace") {
      if (selectedOid === null) return;
      event.preventDefault();
      deleteSelected().catch((error) => flash(error.message, "danger"));
    } else if ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === "z") {
      if (!undoStack.length) return;
      event.preventDefault();
      undoDelete().catch((error) => flash(error.message, "danger"));
    } else if (event.key === "Escape") {
      if (lasso !== null) {
        lasso = null;
        lassoLayer.removeAll();
      } else if (selectedOid !== null || multi.length) {
        select(null);
      }
    }
  };
  document.addEventListener("keydown", onKeyDown);
  app.onCleanup(() => document.removeEventListener("keydown", onKeyDown));

  app.onCleanup(() => {
    view.popupEnabled = previousPopupEnabled;
    app.map.remove(ringLayer);
    app.map.remove(pendingLayer);
    app.map.remove(lassoLayer);
  });

  // exposed for verification scripts
  app.actions.register("pap-select", ({ oid }) => select(oid));
  app.actions.register("pap-delete-selected", () => deleteSelected());
  app.actions.register("pap-undo", () => undoDelete());
  app.actions.register("pap-state", () => ({
    multi: [...multi],
    selectedOid,
    undo: undoStack.length,
    count: cache.size,
    zipField,
    style: styleMode,
  }));

  await refreshCache();
}
