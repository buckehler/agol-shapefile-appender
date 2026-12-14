/**
 * ArcGIS Online OAuth 2.0 browser authentication module (Implicit / User Login flow).
 * Uses response_type=token (the same flow used by Esri's ArcGIS Maps SDK for JavaScript),
 * avoiding CORS issues on /sharing/rest/oauth2/token from static hosts like GitHub Pages.
 */

const STORAGE_KEYS = {
  session: "agol_appender_session",
  oauthState: "agol_appender_oauth_state",
  pendingConfig: "agol_appender_pending_oauth_cfg",
};

function generateRandomState(byteLength = 24) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function normalizePortalUrl(url) {
  const trimmed = (url || "https://www.arcgis.com").trim().replace(/\/+$/, "");
  return trimmed || "https://www.arcgis.com";
}

export function getRedirectUri() {
  return window.location.origin + window.location.pathname;
}

export function getSavedSession() {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEYS.session);
    if (!raw) return null;
    const session = JSON.parse(raw);
    if (!session.accessToken || !session.expiresAt) return null;
    // Expire 60 seconds early to avoid mid-request expiration
    if (Date.now() >= session.expiresAt - 60_000) {
      clearSession();
      return null;
    }
    return session;
  } catch {
    return null;
  }
}

export function clearSession() {
  sessionStorage.removeItem(STORAGE_KEYS.session);
}

/**
 * Starts the ArcGIS Online OAuth 2.0 browser sign-in redirect.
 */
export async function startOAuthLogin({ portalUrl, clientId }) {
  const normalizedPortal = normalizePortalUrl(portalUrl);
  const trimmedClientId = (clientId || "").trim();
  if (!trimmedClientId) {
    throw new Error("Please enter an ArcGIS Online OAuth Client ID first.");
  }

  const state = generateRandomState(24);
  sessionStorage.setItem(STORAGE_KEYS.oauthState, state);
  sessionStorage.setItem(
    STORAGE_KEYS.pendingConfig,
    JSON.stringify({ portalUrl: normalizedPortal, clientId: trimmedClientId })
  );

  const params = new URLSearchParams({
    client_id: trimmedClientId,
    response_type: "token",
    redirect_uri: getRedirectUri(),
    expiration: "120",
    state,
  });

  window.location.href = `${normalizedPortal}/sharing/rest/oauth2/authorize?${params.toString()}`;
}

/**
 * Parses the OAuth callback hash (#access_token=...) or query error (?error=...).
 * Returns the new session object, or null if this is not an OAuth callback.
 */
export async function handleOAuthCallback() {
  const url = new URL(window.location.href);
  const hashStr = url.hash.startsWith("#") ? url.hash.slice(1) : "";
  const hashParams = new URLSearchParams(hashStr);

  const accessToken = hashParams.get("access_token");
  const error = hashParams.get("error") || url.searchParams.get("error");
  const errorDescription =
    hashParams.get("error_description") || url.searchParams.get("error_description");
  const returnedState = hashParams.get("state") || url.searchParams.get("state");

  if (!accessToken && !error) {
    return null;
  }

  // Clean token/params from address bar immediately
  const cleanUrl = url.origin + url.pathname;
  window.history.replaceState({}, document.title, cleanUrl);

  if (error) {
    throw new Error(`ArcGIS OAuth error: ${errorDescription || error}`);
  }

  const expectedState = sessionStorage.getItem(STORAGE_KEYS.oauthState);
  const pendingRaw = sessionStorage.getItem(STORAGE_KEYS.pendingConfig);

  sessionStorage.removeItem(STORAGE_KEYS.oauthState);
  sessionStorage.removeItem(STORAGE_KEYS.pendingConfig);

  if (expectedState && returnedState && returnedState !== expectedState) {
    throw new Error("OAuth state mismatch. Please try signing in again.");
  }

  const { portalUrl, clientId } = pendingRaw
    ? JSON.parse(pendingRaw)
    : { portalUrl: "https://www.arcgis.com", clientId: "" };

  const expiresInSec = Number(hashParams.get("expires_in")) || 7200;
  let user = {
    username: hashParams.get("username") || "Signed-in User",
    fullName: "",
    orgId: "",
  };

  // Optional: enrich display name from community/self (use www.arcgis.com for *.maps.arcgis.com to avoid org CORS allowlists)
  try {
    const selfPortal = /\.maps\.arcgis\.com$/i.test(new URL(portalUrl).hostname)
      ? "https://www.arcgis.com"
      : portalUrl;
    const selfResp = await fetch(
      `${selfPortal}/sharing/rest/community/self?f=json&token=${encodeURIComponent(accessToken)}`
    );
    const selfData = await selfResp.json();
    if (selfData && !selfData.error) {
      user = {
        username: selfData.username || user.username,
        fullName: selfData.fullName || "",
        orgId: selfData.orgId || "",
      };
    }
  } catch {
    // Non-fatal: keep username returned in hash
  }

  const session = {
    accessToken,
    expiresAt: Date.now() + expiresInSec * 1000,
    portalUrl,
    clientId,
    user,
  };

  sessionStorage.setItem(STORAGE_KEYS.session, JSON.stringify(session));
  return session;
}
