/**
 * GeoJSON -> Esri JSON geometry conversion and compatibility helpers.
 *
 * shpjs outputs GeoJSON in WGS84 (EPSG:4326) when a .prj file is present
 * (or assumes WGS84 if omitted). Tagging Esri geometries with wkid: 4326
 * allows ArcGIS Online's addFeatures endpoint to project automatically
 * into the target layer's spatial reference.
 */

const WGS84 = { wkid: 4326 };

const COMPATIBILITY_MAP = {
  esriGeometryPoint: new Set(["Point"]),
  esriGeometryMultipoint: new Set(["Point", "MultiPoint"]),
  esriGeometryPolyline: new Set(["LineString", "MultiLineString"]),
  esriGeometryPolygon: new Set(["Polygon", "MultiPolygon"]),
};

export function getFriendlyEsriGeometryName(esriType) {
  switch (esriType) {
    case "esriGeometryPoint":
      return "Point";
    case "esriGeometryMultipoint":
      return "Multipoint";
    case "esriGeometryPolyline":
      return "Polyline";
    case "esriGeometryPolygon":
      return "Polygon";
    default:
      return esriType || "Unknown";
  }
}

/**
 * Summarizes the GeoJSON geometry types present in a FeatureCollection
 * and checks whether they match the target AGOL layer's geometryType.
 */
export function checkGeometryCompatibility(features, targetEsriType) {
  const counts = {};
  let nullCount = 0;

  for (const f of features) {
    const t = f?.geometry?.type;
    if (!t) {
      nullCount++;
    } else {
      counts[t] = (counts[t] || 0) + 1;
    }
  }

  const foundTypes = Object.keys(counts);
  const allowed = COMPATIBILITY_MAP[targetEsriType];

  if (!allowed) {
    return {
      compatible: false,
      foundTypes,
      counts,
      nullCount,
      message: `Unsupported target geometry type: ${targetEsriType}`,
    };
  }

  const incompatibleTypes = foundTypes.filter((t) => !allowed.has(t));
  // Allow MultiPoint -> Point only if every MultiPoint has 1 coordinate? Better to warn explicitly.
  const compatible = foundTypes.length > 0 && incompatibleTypes.length === 0;

  let message = "";
  if (foundTypes.length === 0) {
    message = "No valid geometries found in shapefile.";
  } else if (!compatible) {
    message = `Geometry mismatch: shapefile contains ${foundTypes.join(", ")}, but target layer expects ${getFriendlyEsriGeometryName(targetEsriType)}.`;
  } else if (nullCount > 0) {
    message = `Compatible (${foundTypes.join(", ")}), with ${nullCount} feature(s) having null geometry.`;
  } else {
    message = `Compatible (${foundTypes.join(", ")} -> ${getFriendlyEsriGeometryName(targetEsriType)}).`;
  }

  return { compatible, foundTypes, counts, nullCount, message };
}

/**
 * Computes signed shoelace area of a 2D ring.
 * In standard math coords (lon=x, lat=y):
 *   area > 0 => counter-clockwise
 *   area < 0 => clockwise
 */
function signedRingArea(ring) {
  let sum = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    const [x1, y1] = ring[i];
    const [x2, y2] = ring[i + 1];
    sum += (x2 - x1) * (y2 + y1);
  }
  // Shoelace: positive sum means clockwise in (x, y)
  return sum;
}

function ensureClosed(ring) {
  if (!ring || ring.length < 3) return ring || [];
  const first = ring[0];
  const last = ring[ring.length - 1];
  if (first[0] === last[0] && first[1] === last[1]) {
    return ring.map((pt) => [pt[0], pt[1]]);
  }
  return [...ring.map((pt) => [pt[0], pt[1]]), [first[0], first[1]]];
}

/**
 * Esri Polygon specification requires:
 *   - Outer rings: clockwise (signedRingArea > 0)
 *   - Hole (inner) rings: counter-clockwise (signedRingArea < 0)
 */
function orientRing(ring, wantClockwise) {
  const closed = ensureClosed(ring);
  const area = signedRingArea(closed);
  const isClockwise = area > 0;
  if (wantClockwise !== isClockwise) {
    return closed.slice().reverse();
  }
  return closed;
}

function polygonCoordsToEsriRings(polygonCoords) {
  const rings = [];
  for (let i = 0; i < polygonCoords.length; i++) {
    const isOuter = i === 0;
    rings.push(orientRing(polygonCoords[i], isOuter));
  }
  return rings;
}

/**
 * Converts a single GeoJSON geometry into an Esri JSON geometry object.
 */
export function geoJsonToEsriGeometry(geometry, targetEsriType) {
  if (!geometry) return null;

  switch (geometry.type) {
    case "Point": {
      const [x, y] = geometry.coordinates;
      if (targetEsriType === "esriGeometryMultipoint") {
        return { points: [[x, y]], spatialReference: WGS84 };
      }
      return { x, y, spatialReference: WGS84 };
    }

    case "MultiPoint": {
      const pts = geometry.coordinates.map(([x, y]) => [x, y]);
      if (targetEsriType === "esriGeometryPoint") {
        if (pts.length === 1) {
          return { x: pts[0][0], y: pts[0][1], spatialReference: WGS84 };
        }
        throw new Error("Cannot append MultiPoint with multiple points to a Point layer.");
      }
      return { points: pts, spatialReference: WGS84 };
    }

    case "LineString": {
      const path = geometry.coordinates.map(([x, y]) => [x, y]);
      return { paths: [path], spatialReference: WGS84 };
    }

    case "MultiLineString": {
      const paths = geometry.coordinates.map((line) => line.map(([x, y]) => [x, y]));
      return { paths, spatialReference: WGS84 };
    }

    case "Polygon": {
      const rings = polygonCoordsToEsriRings(geometry.coordinates);
      return { rings, spatialReference: WGS84 };
    }

    case "MultiPolygon": {
      const rings = [];
      for (const poly of geometry.coordinates) {
        rings.push(...polygonCoordsToEsriRings(poly));
      }
      return { rings, spatialReference: WGS84 };
    }

    default:
      throw new Error(`Unsupported GeoJSON geometry type: ${geometry.type}`);
  }
}

/**
 * Coerces a raw attribute value into the expected Esri field type.
 */
export function coerceAttributeValue(rawValue, field, { truncateStrings = true } = {}) {
  if (rawValue === undefined || rawValue === null || rawValue === "") {
    return null;
  }

  switch (field.type) {
    case "esriFieldTypeString": {
      let str = rawValue instanceof Date ? rawValue.toISOString() : String(rawValue);
      if (truncateStrings && field.length && str.length > field.length) {
        str = str.slice(0, field.length);
      }
      return str;
    }

    case "esriFieldTypeInteger":
    case "esriFieldTypeSmallInteger":
    case "esriFieldTypeBigInteger": {
      const num = Number(rawValue);
      if (!Number.isFinite(num)) return null;
      return Math.round(num);
    }

    case "esriFieldTypeDouble":
    case "esriFieldTypeSingle": {
      const num = Number(rawValue);
      return Number.isFinite(num) ? num : null;
    }

    case "esriFieldTypeDate": {
      if (rawValue instanceof Date) {
        return Number.isNaN(rawValue.getTime()) ? null : rawValue.getTime();
      }
      if (typeof rawValue === "number" && Number.isFinite(rawValue)) {
        return rawValue;
      }
      const parsed = Date.parse(String(rawValue));
      return Number.isNaN(parsed) ? null : parsed;
    }

    default:
      return rawValue;
  }
}
