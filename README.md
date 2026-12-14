# AGOL Shapefile Appender

A 100% client-side web app (ready for **GitHub Pages** with zero build step) that parses zipped shapefiles (`.zip`) in the browser, previews them on a map, lets you map attributes to any editable **ArcGIS Online Feature Layer**, and appends features in batches via `addFeatures`.

## Features

- **ArcGIS Online OAuth 2.0 (PKCE)** — Users sign in with their own AGOL account; no client secret or backend server required.
- **Dynamic Target Layer Selection** — Paste any Feature Layer or FeatureServer URL (with automatic sublayer selection), or browse/search Feature Services from your AGOL account.
- **Client-Side Zipped Shapefile Parsing** — Uses `shpjs` to read `.shp`, `.dbf`, `.shx`, and `.prj` files locally and reproject to WGS84 (`EPSG:4326`). Supports zips containing multiple shapefiles.
- **Interactive Map & Attribute Preview** — Leaflet map with OpenStreetMap / Esri World Imagery basemaps, clickable feature popups, and a sample attribute table.
- **Field Mapping & Validation** — Auto-matches shapefile fields to editable AGOL fields, supports constant values, coerces data types (dates, numbers, string truncation), checks geometry compatibility, and offers a **Dry Run** validator.
- **Batched `addFeatures` Upload** — Configurable batch size, live progress bar and log, optional per-batch rollback, and downloadable JSON error report.

---

## 1. Host on GitHub Pages

1. Create a new repository on GitHub (e.g., `agol-shapefile-appender`).
2. Push the contents of this folder (`index.html`, `styles.css`, `config.js`, `js/`, `README.md`) to the `main` branch.
3. In your GitHub repository, go to **Settings → Pages**.
4. Under **Build and deployment**, set:
   - **Source**: `Deploy from a branch`
   - **Branch**: `main` / `/ (root)`
5. Click **Save**. Your site will be live at:
   ```
   https://<your-username>.github.io/<your-repo-name>/
   ```

---

## 2. Register an ArcGIS Online OAuth 2.0 App

1. Sign in to **ArcGIS Online** and go to **Content → New item → Application**.
2. Select **Other application**, give it a title (e.g., `AGOL Shapefile Appender`), and click **Save**.
3. Open the new item's **Settings** tab, scroll to **App Registration**, and click **Register** (or **Update**).
4. Add your GitHub Pages URL under **Redirect URIs**, for example:
   - `https://<your-username>.github.io/<your-repo-name>/`
   - (Optional for local testing) `http://localhost:8000/`
5. Copy the **App ID (Client ID)**.
6. Open `config.js` in this repo and set `clientId` (and optionally `portalUrl` and `defaultLayerUrl`):
   ```js
   export const APP_CONFIG = {
     portalUrl: "https://www.arcgis.com", // or "https://yourorg.maps.arcgis.com"
     clientId: "YOUR_AGOL_CLIENT_ID",
     defaultLayerUrl: "",
     defaultBatchSize: 200,
   };
   ```
7. Commit and push `config.js` — users can now sign in with one click!

---

## 3. Local Testing

Because the app uses ES modules (`type="module"`), serve it over HTTP rather than opening `index.html` via `file://`:

```powershell
python -m http.server 8000
```

Then open `http://localhost:8000/` in your browser (make sure `http://localhost:8000/` is listed in your AGOL app's Redirect URIs).
