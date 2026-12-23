import axios from 'axios';
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import { cloudServerUrl, serverAppId } from '../../Utils.js';

dotenv.config({ quiet: true });

// Atlas Governance SSO sign-in for self-hosted OpenSign (AGPL internal patch).
// Replaces the removed OpenSignLabs "Jackson" SaaS SSO flow with a standard
// OIDC authorization-code flow against Authentik (auth.agov.app).
// The client redirects to the IdP authorize endpoint with a server-signed
// state token; the IdP calls back to /sso with ?code=...&state=...; the
// browser then calls this cloud function, which exchanges the code, resolves
// the user's email, links/creates the Parse user and provisions
// contracts_Users + partners_Tenant exactly like usersignup does.

const STATE_TTL_MS = 10 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 15000;

const normalizeEmail = email =>
  typeof email === 'string' ? email.trim().toLowerCase().replace(/\s/g, '') : '';

function ssoConfig() {
  const cfg = {
    tokenUrl: process.env.SSO_TOKEN_URL,
    userinfoUrl: process.env.SSO_USERINFO_URL,
    clientId: process.env.SSO_CLIENT_ID,
    clientSecret: process.env.SSO_CLIENT_SECRET,
    redirectUri: process.env.SSO_REDIRECT_URI,
    emailDomains: (process.env.SSO_EMAIL_DOMAINS || 'atlasgov.com')
      .split(',')
      .map(d => d.trim().toLowerCase())
      .filter(Boolean),
  };
  const missing = ['tokenUrl', 'userinfoUrl', 'clientId', 'clientSecret', 'redirectUri'].filter(
    key => !cfg[key]
  );
  if (missing.length) {
    throw new Parse.Error(
      Parse.Error.VALIDATION_ERROR,
      `SSO is not configured (missing ${missing.join(', ')})`
    );
  }
  return cfg;
}

const signStateValue = timestamp =>
  crypto
    .createHmac('sha256', process.env.MASTER_KEY)
    .update(`atlas-sso-state:${timestamp}`)
    .digest('base64url');

export function createSsoState() {
  const timestamp = Date.now();
  return `${timestamp}.${signStateValue(timestamp)}`;
}

function verifySsoState(state) {
  const [timestampStr, signature] = String(state || '').split('.');
  const timestamp = Number(timestampStr);
  if (!timestampStr || !signature || !Number.isFinite(timestamp)) {
    return false;
  }
  const age = Math.abs(Date.now() - timestamp);
  return age <= STATE_TTL_MS && signature === signStateValue(timestamp);
}

async function exchangeCode(cfg, code) {
  const response = await axios.post(
    cfg.tokenUrl,
    new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      code,
      redirect_uri: cfg.redirectUri,
    }).toString(),
    {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      timeout: REQUEST_TIMEOUT_MS,
    }
  );
  if (!response.data?.access_token) {
    throw new Parse.Error(Parse.Error.OBJECT_NOT_FOUND, 'SSO token exchange failed');
  }
  return response.data.access_token;
}

async function fetchUserInfo(cfg, accessToken) {
  const response = await axios.get(cfg.userinfoUrl, {
    headers: { Authorization: `Bearer ${accessToken}` },
    timeout: REQUEST_TIMEOUT_MS,
  });
  const email = normalizeEmail(response.data?.email);
  if (!email) {
    throw new Parse.Error(Parse.Error.VALIDATION_ERROR, 'SSO userinfo did not include an email claim');
  }
  if (cfg.emailDomains.length && !cfg.emailDomains.some(d => email.endsWith(`@${d}`))) {
    throw new Parse.Error(Parse.Error.VALIDATION_ERROR, 'SSO email domain is not allowed');
  }
  const name =
    String(response.data?.name || '').trim() || email.split('@')[0];
  return { email, name };
}

const parseHeaders = () => ({
  'X-Parse-Application-Id': serverAppId,
  'X-Parse-Master-Key': process.env.MASTER_KEY,
});

async function linkOrCreateUser(cfg, email, name, accessToken) {
  const authData = { sso: { id: email, access_token: accessToken } };
  const userQuery = new Parse.Query(Parse.User);
  userQuery.equalTo('email', email);
  const existing = await userQuery.first({ useMasterKey: true });
  if (existing) {
    // Link (or re-link) the sso authData; harmless when already linked.
    await axios.put(
      `${cloudServerUrl}/users/${existing.id}`,
      { authData },
      { headers: parseHeaders(), timeout: REQUEST_TIMEOUT_MS }
    );
    return existing.id;
  }
  const [localPart, domain] = email.split('@');
  const createRes = await axios.post(
    `${cloudServerUrl}/users`,
    {
      username: email,
      email,
      name,
      normalizedEmail: `${localPart.replace(/\./g, '')}@${domain}`,
      authData,
    },
    {
      headers: { ...parseHeaders(), 'X-Parse-Revocable-Session': '1' },
      timeout: REQUEST_TIMEOUT_MS,
    }
  );
  return createRes.data?.objectId;
}

async function loginWithSsoAuthData(email, accessToken) {
  // parse-server's REST /login rejects authData-only bodies ("username/email
  // is required"); the documented authData login is the POST /users upsert
  // (insta-login), which returns the existing linked user with a session
  // token when the auth provider validates.
  const loginRes = await axios.post(
    `${cloudServerUrl}/users`,
    { authData: { sso: { id: email, access_token: accessToken } } },
    {
      headers: { 'X-Parse-Application-Id': serverAppId, 'X-Parse-Revocable-Session': '1' },
      timeout: REQUEST_TIMEOUT_MS,
    }
  );
  if (!loginRes.data?.sessionToken) {
    throw new Parse.Error(Parse.Error.OBJECT_NOT_FOUND, 'SSO login failed');
  }
  return loginRes.data.sessionToken;
}

async function provisionExtendedUser(email, name, userId) {
  const extQuery = new Parse.Query('contracts_Users');
  extQuery.equalTo('UserId', {
    __type: 'Pointer',
    className: '_User',
    objectId: userId,
  });
  const extUser = await extQuery.first({ useMasterKey: true });
  if (extUser) {
    return extUser;
  }
  const company = process.env.SSO_DEFAULT_COMPANY || 'Atlas Governance';
  const partnerCls = Parse.Object.extend('partners_Tenant');
  const tenant = new partnerCls();
  tenant.set('UserId', {
    __type: 'Pointer',
    className: '_User',
    objectId: userId,
  });
  tenant.set('TenantName', company);
  tenant.set('EmailAddress', email);
  tenant.set('IsActive', true);
  tenant.set('CreatedBy', {
    __type: 'Pointer',
    className: '_User',
    objectId: userId,
  });
  const tenantRes = await tenant.save(null, { useMasterKey: true });
  const newObj = new Parse.Object('contracts_Users');
  newObj.set('UserId', {
    __type: 'Pointer',
    className: '_User',
    objectId: userId,
  });
  // Signup cannot grant an administrator role from client-provided input.
  newObj.set('UserRole', 'contracts_User');
  newObj.set('Email', email);
  newObj.set('Name', name);
  newObj.set('TenantId', {
    __type: 'Pointer',
    className: 'partners_Tenant',
    objectId: tenantRes.id,
  });
  newObj.set('Company', company);
  return newObj.save(null, { useMasterKey: true });
}

export default async function ssoSignin(request) {
  const code = request.params?.code;
  const state = request.params?.state;
  if (!code || !state) {
    throw new Parse.Error(Parse.Error.VALIDATION_ERROR, 'code/state is missing');
  }
  if (!verifySsoState(state)) {
    throw new Parse.Error(Parse.Error.VALIDATION_ERROR, 'SSO state is invalid or expired');
  }
  const cfg = ssoConfig();
  try {
    const accessToken = await exchangeCode(cfg, code);
    const { email, name } = await fetchUserInfo(cfg, accessToken);
    const userId = await linkOrCreateUser(cfg, email, name, accessToken);
    const sessionToken = await loginWithSsoAuthData(email, accessToken);
    await provisionExtendedUser(email, name, userId);
    return { email, message: 'User sign in with SSO', sessionToken };
  } catch (err) {
    if (err instanceof Parse.Error) {
      throw err;
    }
    const errCode = err?.response?.status || err?.code || 400;
    const message = err?.response?.data?.error || err?.message || 'Internal server error.';
    console.log('err in ssoSign', errCode, message);
    throw new Parse.Error(Parse.Error.INTERNAL_SERVER_ERROR, 'SSO sign in failed.');
  }
}
