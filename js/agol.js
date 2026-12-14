/**
 * ArcGIS Online REST API helpers for Feature Services & Layers.
 */

const SYSTEM_FIELD_TYPES = new Set([
  "esriFieldTypeOID",
  "esriFieldTypeGlobalID",
  "esriFieldTypeGeometry",
  "esriFieldTypeBlob",
  "esriFieldTypeRaster",
]);

function normalizeUrl(url) {
  return (url || "").trim().replace(/\?.*$/, "").replace(/\/+$/, "");
}

async function fetchJson(url, options = {}) {
  const resp = await fetch(url, options);
  const data = await resp.json();
  if (!resp.ok || data?.error) {
    const details = Array.isArray(data?.error?.details)
      ? ` (${data.error.details.join("; ")})`
      : "";
    const msg = data?.error?.message
      ? `${data.error.message}${details}`
      : `HTTP ${resp.status}`;
    throw new Error(msg);
  }
  return data;
}

/**
 * Searches the user's accessible Feature Services in ArcGIS Online.
 */
export async function searchFeatureServices({ portalUrl, token, query = "", ownerOnly = false, username = "" }) {
  const parts = ['type:"Feature Service"'];
  if (ownerOnly && username) {
    parts.push(`owner:${username}`);
  }
  const trimmed = query.trim();
  if (trimmed) {
    parts.push(`(title:${trimmed} OR tags:${trimmed})`);
  }

  const params = new URLSearchParams({
    f: "json",
    q: parts.join(" AND "),
    num: "50",
    sortField: "modified",
    sortOrder: "desc",
    token,
  });

  const data = await fetchJson(`${portalUrl}/sharing/rest/search?${params.toString()}`);
  return (data.results || []).filter((item) => item.url);
}

/**
 * Fetches metadata for either a FeatureServer root or a specific Feature Layer (/FeatureServer/0).
 * Returns:
 *   { kind: "service", serviceUrl, serviceInfo, layers }
 *   or
 *   { kind: "layer", layerUrl, layerInfo, editableFields }
 */
export async function inspectFeatureUrl(rawUrl, token) {
  const url = normalizeUrl(rawUrl);
  if (!url) {
    throw new Error("Please enter a Feature Layer or Feature Service URL.");
  }

  const params = new URLSearchParams({ f: "json" });
  if (token) params.set("token", token);

  const info = await fetchJson(`${url}?${params.toString()}`);

  // If the URL points to a FeatureServer root (has layers array and no fields array)
  if (Array.isArray(info.layers) && !Array.isArray(info.fields)) {
    return {
      kind: "service",
      serviceUrl: url,
      serviceInfo: info,
      layers: info.layers,
    };
  }

  if (!Array.isArray(info.fields)) {
    throw new Error("URL did not return valid ArcGIS Feature Layer metadata.");
  }

  return {
    kind: "layer",
    layerUrl: url,
    layerInfo: info,
    editableFields: extractEditableFields(info),
  };
}

/**
 * Filters a layer's fields down to user-writable attribute fields,
 * skipping OID, GlobalID, geometry, editor tracking, and non-editable fields.
 */
export function extractEditableFields(layerInfo) {
  const editorFields = new Set(
    Object.values(layerInfo.editFieldsInfo || {})
      .filter(Boolean)
      .map((f) => f.toLowerCase())
  );

  return (layerInfo.fields || []).filter((field) => {
    if (SYSTEM_FIELD_TYPES.has(field.type)) return false;
    if (field.editable === false) return false;
    if (editorFields.has(field.name.toLowerCase())) return false;
    const lower = field.name.toLowerCase();
    if (lower === "shape__area" || lower === "shape__length") return false;
    return true;
  });
}

/**
 * Checks whether the layer advertises Create capability.
 */
export function layerSupportsCreate(layerInfo) {
  const caps = (layerInfo?.capabilities || "")
    .split(",")
    .map((s) => s.trim().toLowerCase());
  return caps.includes("create") || caps.includes("editing");
}

/**
 * Sends a single batch of Esri JSON features to `<layerUrl>/addFeatures`.
 */
export async function addFeaturesBatch({ layerUrl, token, features, rollbackOnFailure = false }) {
  const body = new URLSearchParams({
    f: "json",
    features: JSON.stringify(features),
    rollbackOnFailure: rollbackOnFailure ? "true" : "false",
  });
  if (token) body.set("token", token);

  const data = await fetchJson(`${normalizeUrl(layerUrl)}/addFeatures`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });

  return data.addResults || [];
}
