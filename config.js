/**
 * Configuration for AGOL Shapefile Appender
 *
 * Edit these defaults before publishing to GitHub Pages.
 * Users can also override them in the browser UI (saved in localStorage).
 */
export const APP_CONFIG = {
  // ArcGIS Online Portal URL (e.g. "https://www.arcgis.com" or "https://yourorg.maps.arcgis.com")
  portalUrl: "https://utahdnr.maps.arcgis.com",

  // OAuth 2.0 App Client ID registered in ArcGIS Online.
  // Leave blank to let users enter it in the UI, or paste your org's Client ID here.
  clientId: "qbCGw7txsHoA1bpj",

  // Optional default Feature Layer URL (e.g. "https://services.arcgis.com/.../FeatureServer/0")
  defaultLayerUrl: "",

  // Default number of features sent per addFeatures request
  defaultBatchSize: 200,
};
