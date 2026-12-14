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

/**
 * Org-specific *.maps.arcgis.com subdomains often enforce an admin CORS allowlist,
 * whereas www.arcgis.com allows CORS for all ArcGIS Online org tokens and items.
 */
function toCorsSafeAgolPortal(portalUrl) {
  const cleaned = (portalUrl || "https://www.arcgis.com").trim().replace(/\/+$/, "");
  try {
    const u = new URL(cleaned);
    if (u.hostname.toLowerCase().endsWith(".maps.arcgis.com")) {
      return "https://www.arcgis.com";
    }
    return u.origin;
  } catch {
    return "https://www.arcgis.com";
  }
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

  const apiPortal = toCorsSafeAgolPortal(portalUrl);
  const data = await fetchJson(`${apiPortal}/sharing/rest/search?${params.toString()}`);
  return (data.results || []).filter((item) => item.url);
}

/**
 * Detects whether the user entered an AGOL Item URL (e.g. .../home/item.html?id=...),
 * a REST item URL (.../content/items/<id>), or a bare 32-char hex Item ID.
 * Returns { itemId, portalOrigin } or null.
 */
function parseAgolItemReference(rawInput, defaultPortalUrl) {
  const trimmed = (rawInput || "").trim();
  if (!trimmed) return null;

  // Bare 32-character hex item ID
  if (/^[0-9a-f]{32}$/i.test(trimmed)) {
    return {
      itemId: trimmed,
      portalOrigin: (defaultPortalUrl || "https://www.arcgis.com").replace(/\/+$/, ""),
    };
  }

  try {
    const u = new URL(trimmed);
    const idParam = u.searchParams.get("id");
    if (idParam && /^[0-9a-f]{32}$/i.test(idParam)) {
      return { itemId: idParam, portalOrigin: u.origin };
    }
    const pathMatch = u.pathname.match(/\/content\/items\/([0-9a-f]{32})/i);
    if (pathMatch) {
      return { itemId: pathMatch[1], portalOrigin: u.origin };
    }
  } catch {
    // Not a valid URL
  }

  return null;
}

/**
 * Fetches metadata for either an AGOL Item URL / Item ID, a FeatureServer root,
 * or a specific Feature Layer (/FeatureServer/0).
 * Returns:
 *   { kind: "service", serviceUrl, serviceInfo, layers }
 *   or
 *   { kind: "layer", layerUrl, layerInfo, editableFields }
 */
export async function inspectFeatureUrl(rawUrl, token, portalUrl = "https://www.arcgis.com") {
  const input = (rawUrl || "").trim();
  if (!input) {
    throw new Error("Please enter a Feature Layer URL, AGOL Item URL, or Item ID.");
  }

  let url = "";
  const itemRef = parseAgolItemReference(input, portalUrl);
  if (itemRef) {
    const itemParams = new URLSearchParams({ f: "json" });
    if (token) itemParams.set("token", token);

    const apiPortal = toCorsSafeAgolPortal(itemRef.portalOrigin);
    const itemInfo = await fetchJson(
      `${apiPortal}/sharing/rest/content/items/${itemRef.itemId}?${itemParams.toString()}`
    );

    if (!itemInfo.url) {
      throw new Error(
        `AGOL item "${itemInfo.title || itemRef.itemId}" (${itemInfo.type || "unknown type"}) does not have a Feature Service URL.`
      );
    }
    url = normalizeUrl(itemInfo.url);
  } else {
    url = normalizeUrl(input);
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
