import { APP_CONFIG } from "../config.js?v=7";
import {
  clearSession,
  getRedirectUri,
  getSavedSession,
  handleOAuthCallback,
  normalizePortalUrl,
  startOAuthLogin,
} from "./auth.js?v=7";
import {
  addFeaturesBatch,
  inspectFeatureUrl,
  layerSupportsCreate,
  searchFeatureServices,
} from "./agol.js?v=7";
import {
  checkGeometryCompatibility,
  coerceAttributeValue,
  geoJsonToEsriGeometry,
  getFriendlyEsriGeometryName,
} from "./geometry.js?v=7";

const PREFS_KEY = "agol_appender_prefs";
const CONSTANT_SENTINEL = "__CONSTANT__";
const FILENAME_SENTINEL = "__FILENAME__";

const state = {
  session: null,
  targetLayerUrl: "",
  targetLayerInfo: null,
  editableFields: [],
  uploadedFileName: "",
  shapefileCollections: [], // Array of { name, geojson }
  activeShpIndex: 0,
  shpFieldNames: [],
  mappings: {}, // targetFieldName -> { mode: "skip"|"field"|"constant"|"filename", sourceField: "", constantValue: "" }
  lastErrors: [],
  map: null,
  previewLayer: null,
};

const $ = (id) => document.getElementById(id);

function loadPrefs() {
  try {
    return JSON.parse(localStorage.getItem(PREFS_KEY) || "{}");
  } catch {
    return {};
  }
}

function savePrefs(partial) {
  const next = { ...loadPrefs(), ...partial };
  localStorage.setItem(PREFS_KEY, JSON.stringify(next));
}

function showAlert(message, type = "error") {
  const el = $("globalAlert");
  el.textContent = message;
  el.className = `alert alert-${type}`;
}

function clearAlert() {
  const el = $("globalAlert");
  el.textContent = "";
  el.className = "alert hidden";
}

function formatFieldType(field) {
  const short = (field.type || "").replace("esriFieldType", "");
  if (field.type === "esriFieldTypeString" && field.length) {
    return `${short}(${field.length})`;
  }
  return short;
}

function normalizeName(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// ============================================================================
// Step 1: Authentication UI
// ============================================================================

function renderAuthState() {
  const signedIn = Boolean(state.session);
  $("authFormArea").classList.toggle("hidden", signedIn);
  $("authConnectedArea").classList.toggle("hidden", !signedIn);
  $("userBadge").classList.toggle("hidden", !signedIn);
  $("badgeAuth").classList.toggle("done", signedIn);

  if (signedIn) {
    const u = state.session.user;
    const label = u.fullName ? `${u.fullName} (${u.username})` : u.username;
    $("userDisplayName").textContent = u.username;
    $("connectedUserText").textContent = label;
    $("connectedPortalText").textContent = state.session.portalUrl;
  }
}

function handleSignOut() {
  clearSession();
  state.session = null;
  renderAuthState();
  $("agolBrowserPanel").classList.add("hidden");
  showAlert("Signed out of ArcGIS Online.", "warn");
}

// ============================================================================
// Step 2: Target Feature Layer
// ============================================================================

async function loadFeatureUrl(url) {
  clearAlert();
  const token = state.session?.accessToken || "";
  const portalUrl = state.session?.portalUrl || APP_CONFIG.portalUrl || "https://www.arcgis.com";
  $("inspectLayerBtn").disabled = true;
  $("inspectLayerBtn").textContent = "Loading...";

  try {
    const result = await inspectFeatureUrl(url, token, portalUrl);

    if (result.kind === "service") {
      renderSublayerPicker(result.serviceUrl, result.layers);
      $("layerMetaCard").classList.add("hidden");
      state.targetLayerInfo = null;
      state.editableFields = [];
      $("badgeLayer").classList.remove("done");
      refreshMappingSection();
      return;
    }

    $("sublayerPanel").classList.add("hidden");
    state.targetLayerUrl = result.layerUrl;
    state.targetLayerInfo = result.layerInfo;
    state.editableFields = result.editableFields;
    $("layerUrlInput").value = result.layerUrl;
    savePrefs({ lastLayerUrl: result.layerUrl });

    renderLayerMetadata(result.layerInfo, result.editableFields);
    $("badgeLayer").classList.add("done");

    // Cap default batch size to layer's maxRecordCount if lower
    const maxRec = Number(result.layerInfo.maxRecordCount);
    const batchInput = $("batchSizeInput");
    if (maxRec && Number(batchInput.value) > maxRec) {
      batchInput.value = String(maxRec);
    }

    updateGeometryCompatibilityBanner();
    autoMatchMappings();
    refreshMappingSection();
  } catch (err) {
    showAlert(`Could not load Feature Layer: ${err.message}`, "error");
  } finally {
    $("inspectLayerBtn").disabled = false;
    $("inspectLayerBtn").textContent = "Load Layer";
  }
}

function renderSublayerPicker(serviceUrl, layers) {
  const wrap = $("sublayerButtons");
  wrap.innerHTML = "";
  if (!layers.length) {
    wrap.textContent = "No layers found in this Feature Service.";
  } else {
    for (const lyr of layers) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn btn-secondary btn-sm";
      btn.textContent = `${lyr.id}: ${lyr.name}`;
      btn.addEventListener("click", () => {
        loadFeatureUrl(`${serviceUrl}/${lyr.id}`);
      });
      wrap.appendChild(btn);
    }
  }
  $("sublayerPanel").classList.remove("hidden");
}

function renderLayerMetadata(info, editableFields) {
  $("metaLayerName").textContent = info.name || "Unnamed Layer";
  $("metaGeomType").textContent = getFriendlyEsriGeometryName(info.geometryType);

  const sr = info.extent?.spatialReference || info.sourceSpatialReference;
  $("metaSrid").textContent = sr?.latestWkid
    ? `WKID ${sr.latestWkid}`
    : sr?.wkid
      ? `WKID ${sr.wkid}`
      : "Unknown";

  $("metaFieldCount").textContent = `${editableFields.length} writable`;

  const canCreate = layerSupportsCreate(info);
  const badge = $("metaCreateBadge");
  badge.textContent = canCreate ? "Enabled" : "Not Advertised";
  badge.className = `pill ${canCreate ? "pill-ok" : "pill-warn"}`;

  $("layerMetaCard").classList.remove("hidden");
}

async function runAgolSearch() {
  if (!state.session) {
    showAlert("Please sign in to ArcGIS Online first to browse your layers.", "warn");
    return;
  }

  const list = $("agolServiceList");
  const status = $("agolSearchStatus");
  list.innerHTML = "";
  status.textContent = "Searching ArcGIS Online...";

  try {
    const items = await searchFeatureServices({
      portalUrl: state.session.portalUrl,
      token: state.session.accessToken,
      query: $("agolSearchInput").value,
      ownerOnly: $("agolOwnerOnly").checked,
      username: state.session.user.username,
    });

    if (!items.length) {
      status.textContent = "No matching Feature Services found.";
      return;
    }

    status.textContent = `Found ${items.length} Feature Service(s). Click Select to inspect sublayers.`;
    for (const item of items) {
      const li = document.createElement("li");
      li.className = "service-item";
      li.innerHTML = `
        <div class="service-item-info">
          <div class="service-item-title">${escapeHtml(item.title)}</div>
          <div class="service-item-meta">Owner: ${escapeHtml(item.owner)}</div>
        </div>
      `;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn btn-secondary btn-sm";
      btn.textContent = "Select";
      btn.addEventListener("click", () => {
        $("layerUrlInput").value = item.url;
        $("agolBrowserPanel").classList.add("hidden");
        loadFeatureUrl(item.url);
      });
      li.appendChild(btn);
      list.appendChild(li);
    }
  } catch (err) {
    status.textContent = `Search failed: ${err.message}`;
  }
}

// ============================================================================
// Step 3: Zipped Shapefile Parsing & Leaflet Preview
// ============================================================================

function ensureMap() {
  if (state.map) return;
  const osm = L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    attribution: "&copy; OpenStreetMap contributors",
    maxZoom: 19,
  });
  const imagery = L.tileLayer(
    "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    {
      attribution: "Tiles &copy; Esri",
      maxZoom: 19,
    }
  );

  state.map = L.map("map", {
    center: [39.5, -98.35],
    zoom: 4,
    layers: [osm],
  });

  L.control.layers({ OpenStreetMap: osm, "Esri Imagery": imagery }).addTo(state.map);
}

function getActiveGeoJson() {
  return state.shapefileCollections[state.activeShpIndex]?.geojson || null;
}

function getActiveBaseFilename() {
  if (state.shapefileCollections.length > 1) {
    const rawName = state.shapefileCollections[state.activeShpIndex]?.name || "";
    const leaf = rawName.replace(/^.*[\\/]/, "");
    return leaf.replace(/\.[^.]+$/, "");
  }
  const leaf = (state.uploadedFileName || "").replace(/^.*[\\/]/, "");
  return leaf.replace(/\.[^.]+$/, "");
}

async function handleZipFile(file) {
  clearAlert();
  if (!file) return;
  if (!file.name.toLowerCase().endsWith(".zip")) {
    showAlert("Please select a .zip file containing a shapefile.", "error");
    return;
  }

  try {
    const buffer = await file.arrayBuffer();
    // shpjs global is `shp`
    const parsed = await window.shp(buffer);

    const collections = [];
    if (Array.isArray(parsed)) {
      for (let i = 0; i < parsed.length; i++) {
        collections.push({
          name: parsed[i].fileName || `Shapefile ${i + 1}`,
          geojson: parsed[i],
        });
      }
    } else if (parsed && parsed.type === "FeatureCollection") {
      collections.push({
        name: parsed.fileName || file.name.replace(/\.zip$/i, ""),
        geojson: parsed,
      });
    } else {
      throw new Error("Could not find a valid shapefile inside the zip archive.");
    }

    state.uploadedFileName = file.name;
    state.shapefileCollections = collections;
    state.activeShpIndex = 0;

    $("shpFileName").textContent = file.name;

    const selectWrap = $("shpLayerSelectWrap");
    const select = $("shpLayerSelect");
    select.innerHTML = "";
    if (collections.length > 1) {
      collections.forEach((col, idx) => {
        const opt = document.createElement("option");
        opt.value = String(idx);
        opt.textContent = `${col.name} (${col.geojson.features.length} features)`;
        select.appendChild(opt);
      });
      selectWrap.classList.remove("hidden");
    } else {
      selectWrap.classList.add("hidden");
    }

    $("shpSummaryArea").classList.remove("hidden");
    $("badgeShp").classList.add("done");

    activateShapefileCollection(0);
  } catch (err) {
    showAlert(`Failed to parse zipped shapefile: ${err.message}`, "error");
  }
}

function activateShapefileCollection(index) {
  state.activeShpIndex = index;
  const geojson = getActiveGeoJson();
  if (!geojson) return;

  const features = geojson.features || [];
  $("shpFeatureCount").textContent = String(features.length);

  // Gather unique attribute names across features (inspect up to first 500)
  const fieldSet = new Set();
  const limit = Math.min(features.length, 500);
  for (let i = 0; i < limit; i++) {
    const props = features[i]?.properties || {};
    for (const key of Object.keys(props)) {
      fieldSet.add(key);
    }
  }
  state.shpFieldNames = Array.from(fieldSet);

  renderMapPreview(geojson);
  renderSampleTable(features, state.shpFieldNames);
  updateGeometryCompatibilityBanner();
  autoMatchMappings();
  refreshMappingSection();
}

function renderMapPreview(geojson) {
  ensureMap();
  if (state.previewLayer) {
    state.map.removeLayer(state.previewLayer);
  }

  state.previewLayer = L.geoJSON(geojson, {
    style: { color: "#00619b", weight: 2, fillOpacity: 0.25 },
    pointToLayer: (_feature, latlng) =>
      L.circleMarker(latlng, {
        radius: 5,
        color: "#00619b",
        fillColor: "#1d9bf0",
        fillOpacity: 0.85,
        weight: 1.5,
      }),
    onEachFeature: (feature, layer) => {
      const props = feature.properties || {};
      const rows = Object.entries(props)
        .slice(0, 12)
        .map(([k, v]) => `<tr><td><strong>${escapeHtml(k)}</strong></td><td>${escapeHtml(v)}</td></tr>`)
        .join("");
      if (rows) {
        layer.bindPopup(`<table style="font-size:12px">${rows}</table>`);
      }
    },
  }).addTo(state.map);

  setTimeout(() => {
    state.map.invalidateSize();
    const bounds = state.previewLayer.getBounds();
    if (bounds.isValid()) {
      state.map.fitBounds(bounds, { padding: [20, 20], maxZoom: 16 });
    }
  }, 60);
}

function renderSampleTable(features, fieldNames) {
  const table = $("sampleTable");
  if (!features.length || !fieldNames.length) {
    table.innerHTML = "<tbody><tr><td class='muted'>No attributes found.</td></tr></tbody>";
    return;
  }

  const headerHtml = `<thead><tr>${fieldNames.map((f) => `<th>${escapeHtml(f)}</th>`).join("")}</tr></thead>`;
  const rowsHtml = features
    .slice(0, 10)
    .map((feat) => {
      const props = feat.properties || {};
      return `<tr>${fieldNames.map((f) => `<td>${escapeHtml(props[f])}</td>`).join("")}</tr>`;
    })
    .join("");

  table.innerHTML = `${headerHtml}<tbody>${rowsHtml}</tbody>`;
}

function updateGeometryCompatibilityBanner() {
  const banner = $("geomCompatBanner");
  const geojson = getActiveGeoJson();
  if (!geojson || !state.targetLayerInfo) {
    banner.classList.add("hidden");
    return;
  }

  const check = checkGeometryCompatibility(geojson.features || [], state.targetLayerInfo.geometryType);
  banner.textContent = check.message;
  banner.className = `compat-banner ${check.compatible ? "compat-ok" : "compat-err"}`;
}

// ============================================================================
// Step 4: Field Mapping & Batch Append
// ============================================================================

function autoMatchMappings() {
  if (!state.editableFields.length) return;
  const normalizedShp = new Map();
  for (const shpField of state.shpFieldNames) {
    normalizedShp.set(shpField.toLowerCase(), shpField);
    normalizedShp.set(normalizeName(shpField), shpField);
  }

  const next = {};
  for (const field of state.editableFields) {
    const exact = normalizedShp.get(field.name.toLowerCase());
    const fuzzy = normalizedShp.get(normalizeName(field.name));
    const aliasMatch = field.alias ? normalizedShp.get(normalizeName(field.alias)) : null;
    const matched = exact || fuzzy || aliasMatch || "";

    next[field.name] = matched
      ? { mode: "field", sourceField: matched, constantValue: "" }
      : { mode: "skip", sourceField: "", constantValue: "" };
  }

  state.mappings = next;
}

function refreshMappingSection() {
  const ready = Boolean(state.targetLayerInfo && getActiveGeoJson());
  $("mappingPlaceholder").classList.toggle("hidden", ready);
  $("mappingArea").classList.toggle("hidden", !ready);

  if (!ready) return;

  renderMappingTable();
  const count = (getActiveGeoJson()?.features || []).length;
  $("appendBtn").textContent = `Append ${count} Feature${count === 1 ? "" : "s"} to AGOL`;
}

function updateMappedCountText() {
  const mapped = Object.values(state.mappings).filter((m) => m.mode !== "skip").length;
  $("mappedCountText").textContent = `${mapped} of ${state.editableFields.length} target fields mapped`;
}

function renderMappingTable() {
  const tbody = $("mappingTableBody");
  tbody.innerHTML = "";
  const baseFilename = getActiveBaseFilename();

  for (const field of state.editableFields) {
    const mapping = state.mappings[field.name] || {
      mode: "skip",
      sourceField: "",
      constantValue: "",
    };

    const tr = document.createElement("tr");

    // Target field name + alias
    const tdName = document.createElement("td");
    const reqMark = field.nullable === false ? '<span class="field-req" title="Required (non-nullable)">*</span>' : "";
    const aliasHtml =
      field.alias && field.alias !== field.name
        ? `<div class="muted small">${escapeHtml(field.alias)}</div>`
        : "";
    tdName.innerHTML = `<strong>${escapeHtml(field.name)}</strong>${reqMark}${aliasHtml}`;

    // Field type
    const tdType = document.createElement("td");
    tdType.innerHTML = `<span class="type-badge">${escapeHtml(formatFieldType(field))}</span>`;

    // Source select
    const tdSource = document.createElement("td");
    const select = document.createElement("select");
    select.innerHTML = `
      <option value="">-- Do not map --</option>
      <option value="${FILENAME_SENTINEL}">Filename (no extension)</option>
      <option value="${CONSTANT_SENTINEL}">Constant value...</option>
      ${state.shpFieldNames
        .map((sf) => `<option value="${escapeHtml(sf)}">${escapeHtml(sf)}</option>`)
        .join("")}
    `;
    select.value =
      mapping.mode === "filename"
        ? FILENAME_SENTINEL
        : mapping.mode === "constant"
          ? CONSTANT_SENTINEL
          : mapping.mode === "field"
            ? mapping.sourceField
            : "";

    // Constant value input (only editable when Source === "Constant value...")
    const tdConst = document.createElement("td");
    const constInput = document.createElement("input");
    constInput.type = "text";

    const syncConstInputState = (mode, value = "") => {
      const editable = mode === "constant";
      constInput.disabled = !editable;
      constInput.readOnly = !editable;
      constInput.placeholder = editable ? "Enter constant value" : "—";
      constInput.value = mode === "filename" ? getActiveBaseFilename() : editable ? value : "";
    };

    syncConstInputState(mapping.mode, mapping.constantValue || "");

    select.addEventListener("change", () => {
      const val = select.value;
      if (!val) {
        state.mappings[field.name] = { mode: "skip", sourceField: "", constantValue: "" };
        syncConstInputState("skip");
      } else if (val === FILENAME_SENTINEL) {
        state.mappings[field.name] = { mode: "filename", sourceField: "", constantValue: "" };
        syncConstInputState("filename");
      } else if (val === CONSTANT_SENTINEL) {
        const prevConst =
          state.mappings[field.name]?.mode === "constant"
            ? state.mappings[field.name].constantValue
            : "";
        state.mappings[field.name] = {
          mode: "constant",
          sourceField: "",
          constantValue: prevConst,
        };
        syncConstInputState("constant", prevConst);
        constInput.focus();
      } else {
        state.mappings[field.name] = { mode: "field", sourceField: val, constantValue: "" };
        syncConstInputState("field");
      }
      updateMappedCountText();
    });

    constInput.addEventListener("input", () => {
      if (state.mappings[field.name]?.mode === "constant") {
        state.mappings[field.name].constantValue = constInput.value;
      }
    });

    tdSource.appendChild(select);
    tdConst.appendChild(constInput);

    tr.appendChild(tdName);
    tr.appendChild(tdType);
    tr.appendChild(tdSource);
    tr.appendChild(tdConst);
    tbody.appendChild(tr);
  }

  updateMappedCountText();
}

function buildEsriFeatures() {
  const geojson = getActiveGeoJson();
  const targetType = state.targetLayerInfo.geometryType;
  const truncateStrings = $("truncateStringsCheck").checked;
  const features = geojson?.features || [];
  const baseFilename = getActiveBaseFilename();

  const converted = [];
  const conversionErrors = [];

  for (let i = 0; i < features.length; i++) {
    const feat = features[i];
    try {
      const geometry = geoJsonToEsriGeometry(feat.geometry, targetType);
      const attributes = {};
      const props = feat.properties || {};

      for (const field of state.editableFields) {
        const m = state.mappings[field.name];
        if (!m || m.mode === "skip") continue;

        const rawVal =
          m.mode === "constant"
            ? m.constantValue
            : m.mode === "filename"
              ? baseFilename
              : props[m.sourceField];
        attributes[field.name] = coerceAttributeValue(rawVal, field, { truncateStrings });
      }

      converted.push({ sourceIndex: i, esriFeature: { geometry, attributes } });
    } catch (err) {
      conversionErrors.push({
        featureIndex: i,
        stage: "convert",
        error: err.message,
      });
    }
  }

  return { converted, conversionErrors };
}

function appendLogLine(text) {
  const log = $("appendLog");
  log.textContent += `${text}\n`;
  log.scrollTop = log.scrollHeight;
}

function setProgress(pct, label, countsText = "") {
  $("progressArea").classList.remove("hidden");
  $("progressBar").style.width = `${Math.max(0, Math.min(100, pct))}%`;
  $("progressLabel").textContent = label;
  $("progressCounts").textContent = countsText;
}

function runDryRun() {
  clearAlert();
  if (!state.targetLayerInfo || !getActiveGeoJson()) return;

  $("appendLog").textContent = "";
  $("errorReportRow").classList.add("hidden");

  const compat = checkGeometryCompatibility(
    getActiveGeoJson().features || [],
    state.targetLayerInfo.geometryType
  );
  const { converted, conversionErrors } = buildEsriFeatures();

  setProgress(100, "Dry Run Complete", `${converted.length} valid / ${conversionErrors.length} error(s)`);
  appendLogLine(`[Dry Run] Target layer: ${state.targetLayerInfo.name} (${state.targetLayerUrl})`);
  appendLogLine(`[Dry Run] Geometry check: ${compat.message}`);
  appendLogLine(`[Dry Run] Features ready to upload: ${converted.length}`);
  if (conversionErrors.length) {
    appendLogLine(`[Dry Run] Conversion errors: ${conversionErrors.length}`);
    for (const err of conversionErrors.slice(0, 10)) {
      appendLogLine(`  - Feature #${err.featureIndex + 1}: ${err.error}`);
    }
  }

  const missingReq = state.editableFields
    .filter((f) => f.nullable === false && (!state.mappings[f.name] || state.mappings[f.name].mode === "skip"))
    .map((f) => f.name);
  if (missingReq.length) {
    appendLogLine(`[Dry Run] Warning — non-nullable field(s) not mapped: ${missingReq.join(", ")}`);
  }

  if (converted.length > 0) {
    appendLogLine(`[Dry Run] Sample Esri JSON feature #1:`);
    appendLogLine(JSON.stringify(converted[0].esriFeature.attributes, null, 2));
  }
}

async function runAppend() {
  clearAlert();
  if (!state.session) {
    showAlert("Please sign in to ArcGIS Online (Step 1) before appending features.", "warn");
    return;
  }
  if (!state.targetLayerInfo || !getActiveGeoJson()) return;

  const compat = checkGeometryCompatibility(
    getActiveGeoJson().features || [],
    state.targetLayerInfo.geometryType
  );
  if (!compat.compatible) {
    showAlert(compat.message, "error");
    return;
  }

  const { converted, conversionErrors } = buildEsriFeatures();
  if (!converted.length) {
    showAlert("No valid features to append.", "error");
    return;
  }

  const batchSize = Math.max(1, Math.min(2000, Number($("batchSizeInput").value) || 200));
  const rollbackOnFailure = $("rollbackCheck").checked;
  const total = converted.length;

  $("appendBtn").disabled = true;
  $("dryRunBtn").disabled = true;
  $("appendLog").textContent = "";
  $("errorReportRow").classList.add("hidden");
  state.lastErrors = [...conversionErrors];

  let succeeded = 0;
  let failed = conversionErrors.length;
  const totalBatches = Math.ceil(total / batchSize);

  setProgress(0, `Appending ${total} features in ${totalBatches} batch(es)...`, `0 / ${total}`);
  appendLogLine(`Starting append of ${total} feature(s) to ${state.targetLayerUrl}`);

  for (let b = 0; b < totalBatches; b++) {
    const start = b * batchSize;
    const slice = converted.slice(start, start + batchSize);
    const esriFeatures = slice.map((item) => item.esriFeature);

    try {
      const results = await addFeaturesBatch({
        layerUrl: state.targetLayerUrl,
        token: state.session.accessToken,
        features: esriFeatures,
        rollbackOnFailure,
      });

      let batchOk = 0;
      let batchFail = 0;
      results.forEach((res, idx) => {
        if (res.success) {
          batchOk++;
        } else {
          batchFail++;
          state.lastErrors.push({
            featureIndex: slice[idx]?.sourceIndex ?? start + idx,
            stage: "addFeatures",
            code: res.error?.code,
            error: res.error?.description || "Unknown AGOL error",
          });
        }
      });

      succeeded += batchOk;
      failed += batchFail;
      appendLogLine(`Batch ${b + 1}/${totalBatches}: ${batchOk} added, ${batchFail} failed.`);
    } catch (err) {
      failed += slice.length;
      state.lastErrors.push({
        batch: b + 1,
        featureRange: `${start + 1}-${start + slice.length}`,
        stage: "request",
        error: err.message,
      });
      appendLogLine(`Batch ${b + 1}/${totalBatches} ERROR: ${err.message}`);
    }

    const doneCount = Math.min(total, start + slice.length);
    const pct = Math.round((doneCount / total) * 100);
    setProgress(pct, `Uploading batch ${b + 1} of ${totalBatches}...`, `${succeeded} ok, ${failed} failed`);
  }

  setProgress(100, "Append Finished", `${succeeded} succeeded, ${failed} failed`);
  appendLogLine(`Done. Total succeeded: ${succeeded}, total failed: ${failed}.`);

  if (state.lastErrors.length > 0) {
    $("errorReportRow").classList.remove("hidden");
    showAlert(`Append finished with ${succeeded} succeeded and ${failed} failed. Download the error report for details.`, "warn");
  } else {
    $("badgeAppend").classList.add("done");
    showAlert(`Successfully appended all ${succeeded} feature(s) to "${state.targetLayerInfo.name}"!`, "success");
  }

  $("appendBtn").disabled = false;
  $("dryRunBtn").disabled = false;
}

function downloadErrorReport() {
  const blob = new Blob([JSON.stringify(state.lastErrors, null, 2)], {
    type: "application/json",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `agol-append-errors-${new Date().toISOString().slice(0, 19).replace(/:/g, "-")}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

// ============================================================================
// Bootstrap & Event Listeners
// ============================================================================

async function copyText(text, btn) {
  try {
    await navigator.clipboard.writeText(text);
    const orig = btn.textContent;
    btn.textContent = "Copied!";
    setTimeout(() => {
      btn.textContent = orig;
    }, 1500);
  } catch {
    showAlert("Could not copy automatically. Please copy the Redirect URI manually.", "warn");
  }
}

async function init() {
  const redirectUri = getRedirectUri();
  $("redirectUriDisplay").textContent = redirectUri;
  $("modalRedirectUri").textContent = redirectUri;

  const prefs = loadPrefs();
  $("portalUrlInput").value = APP_CONFIG.portalUrl || prefs.portalUrl || "https://www.arcgis.com";
  $("clientIdInput").value = APP_CONFIG.clientId || prefs.clientId || "";
  $("layerUrlInput").value = prefs.lastLayerUrl || APP_CONFIG.defaultLayerUrl || "";
  $("batchSizeInput").value = String(APP_CONFIG.defaultBatchSize || 200);

  // Only show Portal URL / Client ID / Redirect URI inputs if no Client ID is configured
  if (!APP_CONFIG.clientId) {
    $("authConfigFields").classList.remove("hidden");
  }

  // Check for OAuth redirect callback first
  try {
    const callbackSession = await handleOAuthCallback();
    if (callbackSession) {
      state.session = callbackSession;
      showAlert(`Signed in to ArcGIS Online as ${callbackSession.user.username}.`, "success");
    } else {
      state.session = getSavedSession();
    }
  } catch (err) {
    showAlert(err.message, "error");
    state.session = getSavedSession();
  }

  renderAuthState();

  // Auto-load default layer if configured and signed in
  if (state.session && $("layerUrlInput").value.trim()) {
    loadFeatureUrl($("layerUrlInput").value.trim());
  }

  // Auth listeners
  $("signInBtn").addEventListener("click", async () => {
    clearAlert();
    const portalUrl = normalizePortalUrl($("portalUrlInput").value);
    const clientId = $("clientIdInput").value.trim();
    savePrefs({ portalUrl, clientId });
    try {
      await startOAuthLogin({ portalUrl, clientId });
    } catch (err) {
      showAlert(err.message, "error");
    }
  });

  $("signOutBtn").addEventListener("click", handleSignOut);
  $("signOutBtnInline").addEventListener("click", handleSignOut);
  $("copyRedirectBtn").addEventListener("click", () => copyText(redirectUri, $("copyRedirectBtn")));
  $("modalCopyRedirectBtn").addEventListener("click", () =>
    copyText(redirectUri, $("modalCopyRedirectBtn"))
  );

  // Setup guide modal
  $("openGuideBtn").addEventListener("click", () => $("guideModal").classList.remove("hidden"));
  $("closeGuideBtn").addEventListener("click", () => $("guideModal").classList.add("hidden"));
  $("guideModal").addEventListener("click", (e) => {
    if (e.target === $("guideModal")) $("guideModal").classList.add("hidden");
  });

  // Layer listeners
  $("inspectLayerBtn").addEventListener("click", () => {
    loadFeatureUrl($("layerUrlInput").value);
  });
  $("layerUrlInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") loadFeatureUrl($("layerUrlInput").value);
  });

  $("toggleBrowserBtn").addEventListener("click", () => {
    if (!state.session) {
      showAlert("Please sign in to ArcGIS Online first to browse your layers.", "warn");
      return;
    }
    const panel = $("agolBrowserPanel");
    const willOpen = panel.classList.contains("hidden");
    panel.classList.toggle("hidden");
    if (willOpen && !$("agolServiceList").children.length) {
      runAgolSearch();
    }
  });

  $("agolSearchBtn").addEventListener("click", runAgolSearch);
  $("agolSearchInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") runAgolSearch();
  });

  // Shapefile drop zone listeners
  const dropZone = $("dropZone");
  const fileInput = $("zipFileInput");

  dropZone.addEventListener("click", () => fileInput.click());
  dropZone.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      fileInput.click();
    }
  });
  dropZone.addEventListener("dragover", (e) => {
    e.preventDefault();
    dropZone.classList.add("dragover");
  });
  dropZone.addEventListener("dragleave", () => dropZone.classList.remove("dragover"));
  dropZone.addEventListener("drop", (e) => {
    e.preventDefault();
    dropZone.classList.remove("dragover");
    const file = e.dataTransfer?.files?.[0];
    if (file) handleZipFile(file);
  });

  fileInput.addEventListener("change", () => {
    const file = fileInput.files?.[0];
    if (file) handleZipFile(file);
  });

  $("shpLayerSelect").addEventListener("change", (e) => {
    activateShapefileCollection(Number(e.target.value));
  });

  // Field mapping & append listeners
  $("autoMatchBtn").addEventListener("click", () => {
    autoMatchMappings();
    renderMappingTable();
  });

  $("clearMappingBtn").addEventListener("click", () => {
    for (const field of state.editableFields) {
      state.mappings[field.name] = { mode: "skip", sourceField: "", constantValue: "" };
    }
    renderMappingTable();
  });

  $("dryRunBtn").addEventListener("click", runDryRun);
  $("appendBtn").addEventListener("click", runAppend);
  $("downloadErrorsBtn").addEventListener("click", downloadErrorReport);
}

init();
