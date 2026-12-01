import { timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const clientId = 'agilframe-dashboard';
const adminGroup = 'agilframe-dashboard-admins';
const inviteActions = ['VERIFY_EMAIL', 'UPDATE_PROFILE', 'UPDATE_PASSWORD', 'CONFIGURE_TOTP'];
const realmPattern = /^[a-z0-9][a-z0-9-]{0,62}$/;

export function httpsOrigin(raw) {
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Expected an HTTPS origin without credentials, a path, or query parameters');
  }
  return url.origin;
}

function realmName(value) {
  if (!realmPattern.test(value ?? '')) throw new Error('Set a valid IDENTITY_REALM');
  return value;
}

export function coreIdentitySettings(origin, realm, coreOrigin) {
  const issuer = `${httpsOrigin(origin)}/realms/${realmName(realm)}`;
  return { integrations: { identity: {
    mode: 'oidc', issuer, discovery: true, discoveryUrl: '', audience: clientId, clientId,
    authorizationEndpoint: '', tokenEndpoint: '', jwksUrl: '', endSessionEndpoint: '',
    redirectUri: `${httpsOrigin(coreOrigin)}/v1/auth/oidc/callback`,
    userIdClaim: 'sub', nameClaim: 'name', verifiedClaim: 'email_verified', roleClaim: '', permissionsClaim: '',
    groupsClaim: 'groups', dashboardAdminGroups: [`/${adminGroup}`], groupRoleMap: [],
    emailClaim: 'email', emailVerifiedClaim: 'email_verified', requireEmailVerified: true,
    allowedEmails: [], allowedEmailDomains: [], tenantClaim: '',
    tokenEndpointAuthMethod: 'client_secret_post', responseMode: 'query', postLogoutRedirectUri: '',
    scopes: ['openid', 'profile', 'email'], maxTokenAgeSec: 0, clockSkewSec: 60,
    clientSecretEnv: 'AGIL_OIDC_CLIENT_SECRET_LOCAL_IDENTITY',
  } } };
}

export async function applyCoreIdentity(origin, realm, coreOrigin, apiKey, request = fetch) {
  if (!apiKey?.trim()) throw new Error('Set AGIL_CORE_SETUP_API_KEY to the installation key for this organization');
  const core = httpsOrigin(coreOrigin);
  const patch = coreIdentitySettings(origin, realm, core);
  const route = `${core}/v1/tenants/${realmName(realm)}/config`;
  const headers = { 'x-api-key': apiKey.trim() };
  const backup = await request(`${route}/backup`, { headers, redirect: 'error', signal: AbortSignal.timeout(10_000) });
  if (!backup.ok) throw new Error(`Core configuration lookup failed with HTTP ${backup.status}`);
  const { config, etag } = await backup.json();
  const current = config?.integrations?.identity;
  if (!current || !/^[a-f0-9]{64}$/.test(etag ?? '')) throw new Error('Core returned no compatible organization configuration');
  const desired = patch.integrations.identity;
  if (current.mode === 'oidc') {
    if (Object.entries(desired).every(([key, value]) => JSON.stringify(current[key]) === JSON.stringify(value))) return;
    throw new Error('OIDC is already configured differently. Review the existing configuration before changing providers.');
  }
  const response = await request(route, { method: 'PATCH', headers: { ...headers, 'if-match': `"${etag}"`, 'content-type': 'application/json' },
    body: JSON.stringify(patch), redirect: 'error', signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`Core configuration update failed with HTTP ${response.status}`);
}

function makeApi(origin, accessToken) {
  return async (method, route, body) => {
    const response = await fetch(`${origin}/admin/realms${route}`, {
      method, headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: 'error', signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw Object.assign(new Error(`Keycloak ${method} failed with HTTP ${response.status}`), { status: response.status });
    return response.headers.get('content-type')?.includes('application/json') ? await response.json() : undefined;
  };
}

async function getOrMissing(api, url) {
  try { return await api('GET', url); } catch (error) {
    if (error.status === 404) return undefined;
    throw error;
  }
}

export async function provision(api, realm, coreOrigin, secret) {
  if (typeof secret !== 'string' || !/^[A-Za-z0-9_-]{43,128}$/.test(secret)) {
    throw new Error('Set IDENTITY_APP_CLIENT_SECRET to a randomly generated base64url secret of at least 32 bytes');
  }
  const tenant = realmName(realm);
  const base = `/${tenant}`;
  const core = httpsOrigin(coreOrigin);
  const callback = `${core}/v1/auth/oidc/callback`;
  const realmDefaults = {
    realm: tenant, displayName: 'AgilFrame', enabled: true, sslRequired: 'all',
    registrationAllowed: false, verifyEmail: true, resetPasswordAllowed: true,
    loginWithEmailAllowed: true, duplicateEmailsAllowed: false, bruteForceProtected: true,
    passwordPolicy: 'length(14) and passwordHistory(5) and notUsername',
    actionTokenGeneratedByAdminLifespan: 86_400,
  };
  const existing = await getOrMissing(api, base);
  if (!existing) await api('POST', '', realmDefaults);
  else if (!existing.enabled || existing.registrationAllowed || !existing.verifyEmail || !existing.bruteForceProtected ||
      existing.sslRequired !== 'all' || existing.duplicateEmailsAllowed) {
    throw new Error('The existing realm does not meet the closed registration policy');
  }

  const groups = await api('GET', `${base}/groups?search=${adminGroup}&exact=true`);
  if (!groups.some((group) => group.path === `/${adminGroup}`)) await api('POST', `${base}/groups`, { name: adminGroup });

  const mapper = {
    name: 'agilframe-groups', protocol: 'openid-connect', protocolMapper: 'oidc-group-membership-mapper',
    config: { 'claim.name': 'groups', 'full.path': 'true', 'id.token.claim': 'true',
      'access.token.claim': 'false', 'userinfo.token.claim': 'false' },
  };
  const defaults = {
    clientId, enabled: true, protocol: 'openid-connect', publicClient: false, clientAuthenticatorType: 'client-secret',
    directAccessGrantsEnabled: false, implicitFlowEnabled: false, serviceAccountsEnabled: false,
    standardFlowEnabled: true, redirectUris: [callback], webOrigins: [core],
    defaultClientScopes: ['profile', 'email'],
    attributes: { 'pkce.code.challenge.method': 'S256',
      'post.logout.redirect.uris': `${core}/v1/auth/oidc/logout/callback` },
  };
  const clients = await api('GET', `${base}/clients?clientId=${clientId}`);
  const client = clients.find((entry) => entry.clientId === clientId);
  if (!client) {
    await api('POST', `${base}/clients`, { ...defaults, secret, protocolMappers: [mapper] });
    return;
  }
  if (!client.enabled || client.publicClient || !client.standardFlowEnabled || client.directAccessGrantsEnabled ||
      client.implicitFlowEnabled || client.serviceAccountsEnabled ||
      client.protocol !== defaults.protocol || client.clientAuthenticatorType !== defaults.clientAuthenticatorType ||
      !defaults.defaultClientScopes.every((scope) => client.defaultClientScopes?.includes(scope)) ||
      client.redirectUris?.length !== 1 ||
      client.redirectUris[0] !== callback || client.webOrigins?.length !== 1 || client.webOrigins[0] !== core ||
      client.attributes?.['pkce.code.challenge.method'] !== 'S256' ||
      client.attributes?.['post.logout.redirect.uris'] !== defaults.attributes['post.logout.redirect.uris']) {
    throw new Error('The existing AgilFrame client does not match the expected callback and PKCE policy');
  }
  const clientRoute = `${base}/clients/${encodeURIComponent(client.id)}`;
  const stored = (await api('GET', `${clientRoute}/client-secret`))?.value;
  const expectedSecret = Buffer.from(secret);
  const actualSecret = Buffer.from(typeof stored === 'string' ? stored : '');
  if (actualSecret.length !== expectedSecret.length || !timingSafeEqual(actualSecret, expectedSecret)) {
    throw new Error('The existing AgilFrame client secret differs from IDENTITY_APP_CLIENT_SECRET');
  }
  const mapperRoute = `${clientRoute}/protocol-mappers/models`;
  const mappers = await api('GET', mapperRoute);
  const current = mappers.find((entry) => entry.name === mapper.name);
  if (!current) await api('POST', mapperRoute, mapper);
  else if (current.protocolMapper !== mapper.protocolMapper || Object.entries(mapper.config).some(([k, v]) => current.config?.[k] !== v)) {
    throw new Error('The existing AgilFrame group mapping differs from the closed registration policy');
  }
}

async function getAdminGroup(api, base) {
  const groups = await api('GET', `${base}/groups?search=${adminGroup}&exact=true`);
  const group = groups.find((entry) => entry.path === `/${adminGroup}`);
  if (!group?.id) throw new Error('Run provision before managing accounts');
  return encodeURIComponent(group.id);
}

async function findAccount(api, base, email) {
  const users = await api('GET', `${base}/users?${new URLSearchParams({ email, exact: 'true' })}`);
  return users.find((user) => user.email?.toLowerCase() === email);
}

export async function inviteAccount(api, realm, coreOrigin, rawEmail, resend = false) {
  const email = rawEmail?.trim().toLowerCase();
  if (!email || email.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('Supply a valid work email');
  const base = `/${realmName(realm)}`;
  const core = httpsOrigin(coreOrigin);
  const group = await getAdminGroup(api, base);
  let user = await findAccount(api, base, email);
  if (resend) {
    if (!user?.enabled || user.emailVerified || !user.requiredActions?.includes('UPDATE_PASSWORD')) {
      throw new Error('No pending invitation exists for this address');
    }
    const groups = await api('GET', `${base}/users/${encodeURIComponent(user.id)}/groups`);
    if (!groups.some((entry) => encodeURIComponent(entry.id) === group)) throw new Error('No pending administrator invitation');
  } else {
    if (user) throw new Error('An account already exists. Use resend only for a pending invitation.');
    await api('POST', `${base}/users`, {
      username: email, email, enabled: true, emailVerified: false, requiredActions: inviteActions,
      groups: [`/${adminGroup}`],
    });
    user = await findAccount(api, base, email);
    if (!user?.id) throw new Error('Created account was not found');
  }
  // Core's exact OAuth callback is intentionally not used as an activation
  // redirect. It expects state and an authorization code. Users open the
  // dashboard after completing Keycloak's account actions.
  await api('PUT', `${base}/users/${encodeURIComponent(user.id)}/execute-actions-email?lifespan=86400`, inviteActions);
  return `${core}/dashboard/?tenant=${encodeURIComponent(realm)}`;
}

export async function disableAccount(api, realm, rawEmail) {
  const base = `/${realmName(realm)}`;
  const group = await getAdminGroup(api, base);
  const user = await findAccount(api, base, rawEmail.trim().toLowerCase());
  if (!user?.id) throw new Error('Account was not found');
  const route = `${base}/users/${encodeURIComponent(user.id)}`;
  const membership = await api('GET', `${route}/groups`);
  if (!membership.some((entry) => encodeURIComponent(entry.id) === group)) {
    throw new Error('Account does not belong to the AgilFrame admin group');
  }
  const pageSize = 100;
  let backupExists = false;
  for (let first = 0; !backupExists; first += pageSize) {
    const members = await api('GET', `${base}/groups/${group}/members?first=${first}&max=${pageSize}&briefRepresentation=false`);
    backupExists = members.some((member) => member.id !== user.id && member.enabled && member.emailVerified &&
      Array.isArray(member.requiredActions) && member.requiredActions.length === 0);
    if (members.length < pageSize) break;
  }
  if (!backupExists) throw new Error('Activate a second administrator before disabling this account');
  await api('PUT', route, { enabled: false });
  await api('POST', `${route}/logout`);
}

async function adminAccessToken(origin, env) {
  const realm = realmName(env.IDENTITY_ADMIN_REALM || 'master');
  const form = env.IDENTITY_ADMIN_CLIENT_SECRET
    ? new URLSearchParams({ grant_type: 'client_credentials', client_id: env.IDENTITY_ADMIN_CLIENT_ID ?? '', client_secret: env.IDENTITY_ADMIN_CLIENT_SECRET })
    : new URLSearchParams({ grant_type: 'password', client_id: 'admin-cli', username: env.IDENTITY_BOOTSTRAP_USER ?? '',
      password: env.IDENTITY_BOOTSTRAP_PASSWORD ?? '' });
  if (!(form.has('client_secret') ? form.get('client_id') : form.get('username') && form.get('password'))) {
    throw new Error('Supply service account credentials or temporary bootstrap credentials');
  }
  const response = await fetch(`${origin}/realms/${realm}/protocol/openid-connect/token`, {
    method: 'POST', body: form, redirect: 'error', signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Keycloak authentication failed with HTTP ${response.status}`);
  const { access_token: token } = await response.json();
  if (typeof token !== 'string' || !token) throw new Error('Keycloak returned no admin access token');
  return token;
}

async function main([command, email], env) {
  const origin = httpsOrigin(env.IDENTITY_ORIGIN);
  const core = httpsOrigin(env.AGIL_PUBLIC_ORIGIN);
  const realm = realmName(env.IDENTITY_REALM);
  if (command === 'core-config') {
    process.stdout.write(`${JSON.stringify(coreIdentitySettings(origin, realm, core), null, 2)}\n`);
    return;
  }
  if (command === 'apply-core') {
    await applyCoreIdentity(origin, realm, core, env.AGIL_CORE_SETUP_API_KEY);
    process.stdout.write('Core identity configuration applied\n');
    return;
  }
  if (!['provision', 'invite', 'resend', 'disable'].includes(command)) throw new Error('Commands: provision, core-config, apply-core, invite EMAIL, resend EMAIL, disable EMAIL');
  const api = makeApi(origin, await adminAccessToken(origin, env));
  if (command === 'provision') await provision(api, realm, core, env.IDENTITY_APP_CLIENT_SECRET);
  else if (command === 'disable') await disableAccount(api, realm, email ?? '');
  else await inviteAccount(api, realm, core, email, command === 'resend');
  process.stdout.write(`Completed ${command}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2), process.env).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : 'Identity operation failed'}\n`);
    process.exitCode = 1;
  });
}
