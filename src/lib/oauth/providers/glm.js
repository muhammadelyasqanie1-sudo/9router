import crypto from "crypto";
import { GLM_OAUTH_CONFIG } from "../constants/oauth.js";

// Z.ai GLM Coding Plan OAuth via the official ZCode CLI polling flow.
// The model credential is a short-lived Project Access Token (PAT), never a
// copied API-key secret. The Z.ai OAuth access token is retained as the
// refresh credential so the PAT can be re-issued before it expires.
const glm = {
  config: GLM_OAUTH_CONFIG,
  flowType: "device_code",
  requestDeviceCode: async (config) => {
    const pollToken = crypto.randomBytes(32).toString("hex");
    const response = await fetch(config.cliInitUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${pollToken}`,
      },
      body: JSON.stringify({ provider: config.providerId || "zai" }),
    });
    if (!response.ok) {
      const error = await response.text();
      throw new Error(`ZCode OAuth init failed (HTTP ${response.status}): ${error.slice(0, 160)}`);
    }
    const payload = await response.json();
    if (!isSuccessCode(payload.code) || !payload.data) {
      throw new Error(payload.msg || "ZCode OAuth init returned no data");
    }
    const data = payload.data;
    if (!data.flow_id || !data.authorize_url) {
      throw new Error("ZCode OAuth init response missing flow_id/authorize_url");
    }
    return {
      device_code: data.flow_id,
      verification_uri: data.authorize_url,
      expires_in: relativeSeconds(data.expires_at) ?? 300,
      interval: data.poll_interval_sec || 3,
      _zcodePollToken: pollToken,
    };
  },
  pollToken: async (config, deviceCode, _codeVerifier, extraData) => {
    const pollToken = extraData?._zcodePollToken;
    if (!pollToken) {
      return { ok: true, data: { error: "access_denied", error_description: "Missing ZCode poll token — restart the login flow" } };
    }
    const response = await fetch(`${config.cliPollUrl}/${encodeURIComponent(deviceCode)}`, {
      headers: { Authorization: `Bearer ${pollToken}` },
    });
    if (!response.ok) {
      return { ok: true, data: { error: "access_denied", error_description: `ZCode poll failed (HTTP ${response.status})` } };
    }
    const payload = await response.json();
    if (!isSuccessCode(payload.code)) {
      return { ok: true, data: { error: "access_denied", error_description: payload.msg || "ZCode poll failed" } };
    }
    const data = payload.data || {};
    if (data.status === "pending") return { ok: true, data: { error: "authorization_pending" } };
    if (data.status === "failed") {
      return { ok: true, data: { error: "access_denied", error_description: "ZCode authorization failed or was cancelled" } };
    }
    if (data.status !== "ready") {
      return { ok: true, data: { error: "authorization_pending", error_description: `Unknown status: ${data.status}` } };
    }

    const providerData = data[config.providerId] || data[data.providerId] || {};
    const zaiAccessToken =
      providerData.access_token || providerData.accessToken || data.accessToken || data.access_token;
    if (!zaiAccessToken) {
      return { ok: true, data: { error: "access_denied", error_description: "ZCode poll response missing access token" } };
    }

    const resolved = await resolveCodingPlanProjectToken(config, zaiAccessToken);
    return {
      ok: true,
      data: {
        access_token: resolved.token,
        _zaiAccessToken: zaiAccessToken,
        _planTokenExpiresIn: resolved.expiresIn,
        _zaiKeyLocation: resolved.location,
        _zcodeJwtToken: data.token || "",
        _zcodeUser: data.user || {},
      },
    };
  },
  mapTokens: (tokens) => {
    const user = tokens._zcodeUser || {};
    const displayName = user.name || user.email || null;
    return {
      accessToken: tokens.access_token,
      // This field carries the Z.ai OAuth session token for PAT renewal. It is
      // not a conventional OAuth refresh_token; Z.ai requires re-login if it expires.
      refreshToken: tokens._zaiAccessToken || null,
      expiresIn: tokens._planTokenExpiresIn,
      email: user.email || null,
      ...(displayName ? { displayName } : {}),
      providerSpecificData: {
        authMethod: "cli_poll",
        username: user.name || undefined,
        userId: user.user_id || undefined,
        zcodeJwtToken: tokens._zcodeJwtToken || undefined,
        zaiOrganizationId: tokens._zaiKeyLocation?.organizationId,
        zaiProjectId: tokens._zaiKeyLocation?.projectId,
        zaiApiKeyId: tokens._zaiKeyLocation?.apiKeyId,
      },
    };
  },
};

const CLIENT_VERSION = "3.18.2";

// Re-issue a short-lived Project Access Token using the saved Z.ai OAuth session.
// Only non-secret project/key identifiers are read from providerSpecificData.
export async function refreshGlmProjectAccessToken(credentials) {
  const config = GLM_OAUTH_CONFIG;
  const zaiAccessToken = credentials?.refreshToken;
  if (!zaiAccessToken) return null;
  const location = {
    organizationId: credentials?.providerSpecificData?.zaiOrganizationId,
    projectId: credentials?.providerSpecificData?.zaiProjectId,
    apiKeyId: credentials?.providerSpecificData?.zaiApiKeyId,
  };
  if (!location.organizationId || !location.projectId || !location.apiKeyId) {
    throw new Error("Z.ai project access token location is missing; reconnect the account");
  }
  const businessToken = await exchangeBusinessToken(config, zaiAccessToken);
  const token = await issueProjectAccessToken(config, businessToken, location);
  return {
    accessToken: token.token,
    expiresIn: token.expiresIn,
    providerSpecificData: {
      zaiOrganizationId: location.organizationId,
      zaiProjectId: location.projectId,
      zaiApiKeyId: location.apiKeyId,
    },
  };
}

async function resolveCodingPlanProjectToken(config, zaiAccessToken) {
  const businessToken = await exchangeBusinessToken(config, zaiAccessToken);
  const authHeaders = {
    Authorization: `Bearer ${businessToken}`,
    "Content-Type": "application/json",
  };
  const customerInfo = await fetchBusinessJson(
    `${config.apiBaseUrl}/api/biz/customer/getCustomerInfo`,
    { headers: authHeaders },
    "customer info",
  );
  const location = pickOrgAndProject(customerInfo);
  if (!location) throw new Error("Unable to resolve Z.ai organization and project for the coding plan");

  const listUrl =
    `${config.apiBaseUrl}/api/biz/v1/organization/${encodeURIComponent(location.organizationId)}` +
    `/projects/${encodeURIComponent(location.projectId)}/api_keys`;
  const keys = (await fetchBusinessJson(listUrl, { headers: authHeaders }, "api keys")) || [];
  let keyEntry = Array.isArray(keys)
    ? keys.find((item) => item?.name === config.planApiKeyName && item?.apiKey)
    : null;
  if (!keyEntry) {
    keyEntry = await fetchBusinessJson(
      listUrl,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ name: config.planApiKeyName, usageScene: 1 }),
      },
      "api key create",
    );
  }
  const apiKeyId = String(keyEntry?.apiKey || "").trim();
  if (!apiKeyId) throw new Error("Z.ai api_keys response is missing the API key ID");

  const keyLocation = { ...location, apiKeyId };
  const token = await issueProjectAccessToken(config, businessToken, keyLocation);
  return { ...token, location: keyLocation };
}

async function issueProjectAccessToken(config, businessToken, location) {
  const url =
    `${config.apiBaseUrl}/api/biz/v1/organization/${encodeURIComponent(location.organizationId)}` +
    `/projects/${encodeURIComponent(location.projectId)}/api_keys/${encodeURIComponent(location.apiKeyId)}/access_tokens`;
  const data = await fetchBusinessJson(
    url,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${businessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ clientType: "zcode", clientVersion: CLIENT_VERSION }),
    },
    "project access token",
  );
  if (data?.enable === false) throw new Error("Z.ai Project Access Token is disabled for this account");
  const token = String(data?.accessToken || data?.access_token || "").trim();
  const expiresIn = Number(data?.expiresIn || data?.expires_in);
  if (!token || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    throw new Error("Z.ai Project Access Token response is missing token or expiry");
  }
  return { token, expiresIn };
}

async function exchangeBusinessToken(config, zaiAccessToken) {
  const payload = await fetchBusinessJson(
    config.businessLoginUrl,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: zaiAccessToken }),
    },
    "business login",
  );
  const token = payload?.access_token?.trim() || payload?.accessToken?.trim();
  if (!token) throw new Error("Z.ai business login response is missing access_token");
  return token;
}

async function fetchBusinessJson(url, options, label) {
  const response = await fetch(url, { ...options, signal: options.signal || AbortSignal.timeout(15000) });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Z.ai ${label} request failed (HTTP ${response.status}): ${text.slice(0, 160)}`);
  }
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error(`Z.ai ${label} response is not valid JSON`);
  }
  if (!isSuccessCode(payload?.code) || payload?.success === false) {
    throw new Error(payload?.msg || `Z.ai ${label} returned business error ${payload?.code}`);
  }
  return payload?.data ?? payload ?? null;
}

function pickOrgAndProject(customerInfo) {
  const organizations = Array.isArray(customerInfo?.organizations) ? customerInfo.organizations : [];
  const candidates = organizations
    .map((organization) => ({
      organization,
      projects: (organization?.projects || []).filter(
        (project) => String(project?.projectType ?? "").trim() !== "2",
      ),
    }))
    .filter(({ organization, projects }) => Boolean(organization?.organizationId && projects.length));
  if (!candidates.length) return null;
  const org = candidates.find(({ organization }) => isDefaultName(organization.organizationName)) || candidates[0];
  const project = org.projects.find((item) => isDefaultName(item?.projectName)) || org.projects[0];
  if (!project?.projectId) return null;
  return { organizationId: org.organization.organizationId, projectId: project.projectId };
}

function isDefaultName(name) {
  const normalized = String(name || "").trim().toLowerCase();
  return normalized.includes("默认机构") || normalized.includes("默认项目") || normalized === "default";
}
function isSuccessCode(code) {
  return code === undefined || code === null || code === 0 || code === 200 || code === "0" || code === "200";
}
function relativeSeconds(expiresAt) {
  const raw = Number(expiresAt);
  if (!Number.isFinite(raw) || raw <= 0) return null;
  const ms = raw > 1e12 ? raw : raw * 1000;
  const seconds = Math.floor((ms - Date.now()) / 1000);
  return seconds > 0 ? seconds : null;
}

export default glm;
