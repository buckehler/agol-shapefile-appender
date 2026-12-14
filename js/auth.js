/**
 * ArcGIS Online OAuth 2.0 (Authorization Code + PKCE) authentication module.
 * Works purely client-side on static hosting such as GitHub Pages.
 */

const STORAGE_KEYS = {
  session: "agol_appender_session",
  pkceVerifier: "agol_appender_pkce_verifier",
  oauthState: "agol_appender_oauth_state",
  pendingConfig: "agol_appender_pending_oauth_cfg",
};

function base64UrlEncode(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function generateRandomString(byteLength = 48) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

async function sha256Base64Url(input) {
  const data = new TextEncoder().encode(input);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  return base64UrlEncode(new Uint8Array(hashBuffer));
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
 * Starts the OAuth 2.0 PKCE redirect flow to ArcGIS Online.
 */
export async function startOAuthLogin({ portalUrl, clientId }) {
  const normalizedPortal = normalizePortalUrl(portalUrl);
  const trimmedClientId = (clientId || "").trim();
  if (!trimmedClientId) {
    throw new Error("Please enter an ArcGIS Online OAuth Client ID first.");
  }

  const codeVerifier = generateRandomString(48);
  const codeChallenge = await sha256Base64Url(codeVerifier);
  const state = generateRandomString(24);

  sessionStorage.setItem(STORAGE_KEYS.pkceVerifier, codeVerifier);
  sessionStorage.setItem(STORAGE_KEYS.oauthState, state);
  sessionStorage.setItem(
    STORAGE_KEYS.pendingConfig,
    JSON.stringify({ portalUrl: normalizedPortal, clientId: trimmedClientId })
  );

  const params = new URLSearchParams({
    client_id: trimmedClientId,
    response_type: "code",
    redirect_uri: getRedirectUri(),
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    state,
  });

  window.location.href = `${normalizedPortal}/sharing/rest/oauth2/authorize?${params.toString()}`;
}

/**
 * Checks if the current URL contains an OAuth callback (?code=...) and exchanges
 * the authorization code for an access token.
 * Returns the new session object, or null if this is not an OAuth callback.
 */
export async function handleOAuthCallback() {
  const url = new URL(window.location.href);
  const code = url.searchParams.get("code");
  const error = url.searchParams.get("error");
  const errorDescription = url.searchParams.get("error_description");
  const returnedState = url.searchParams.get("state");

  if (!code && !error) {
    return null;
  }

  // Clean query parameters from address bar immediately
  const cleanUrl = url.origin + url.pathname + url.hash;
  window.history.replaceState({}, document.title, cleanUrl);

  if (error) {
    throw new Error(`ArcGIS OAuth error: ${errorDescription || error}`);
  }

  const expectedState = sessionStorage.getItem(STORAGE_KEYS.oauthState);
  const codeVerifier = sessionStorage.getItem(STORAGE_KEYS.pkceVerifier);
  const pendingRaw = sessionStorage.getItem(STORAGE_KEYS.pendingConfig);

  sessionStorage.removeItem(STORAGE_KEYS.oauthState);
  sessionStorage.removeItem(STORAGE_KEYS.pkceVerifier);
  sessionStorage.removeItem(STORAGE_KEYS.pendingConfig);

  if (!expectedState || returnedState !== expectedState) {
    throw new Error("OAuth state mismatch. Please try signing in again.");
  }
  if (!codeVerifier || !pendingRaw) {
    throw new Error("Missing PKCE session data. Please try signing in again.");
  }

  const { portalUrl, clientId } = JSON.parse(pendingRaw);

  const body = new URLSearchParams({
    client_id: clientId,
    grant_type: "authorization_code",
    code,
    redirect_uri: getRedirectUri(),
    code_verifier: codeVerifier,
  });

  const tokenResp = await fetch(`${portalUrl}/sharing/rest/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });

  const tokenData = await tokenResp.json();
  if (!tokenResp.ok || tokenData.error) {
    const msg =
      tokenData?.error?.message ||
      tokenData?.error_description ||
      tokenData?.error ||
      `HTTP ${tokenResp.status}`;
    throw new Error(`Failed to exchange OAuth token: ${msg}`);
  }

  // Fetch user profile for display
  let user = { username: tokenData.username || "Signed-in User", fullName: "", orgId: "" };
  try {
    const selfResp = await fetch(
      `${portalUrl}/sharing/rest/community/self?f=json&token=${encodeURIComponent(tokenData.access_token)}`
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
    // Non-fatal: keep username from token response
  }

  const expiresInSec = Number(tokenData.expires_in) || 1800;
  const session = {
    accessToken: tokenData.access_token,
    expiresAt: Date.now() + expiresInSec * 1000,
    portalUrl,
    clientId,
    user,
  };

  sessionStorage.setItem(STORAGE_KEYS.session, JSON.stringify(session));
  return session;
}
