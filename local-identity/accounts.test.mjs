import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyCoreIdentity, coreIdentitySettings, disableAccount, inviteAccount, provision } from './accounts.mjs';

const realm = 'pilot';
const core = 'https://calls.example.test';
const issuer = 'https://identity.example.test';
const secret = 'a'.repeat(43);
const account = { id: 'user-id', email: 'test@example.test', enabled: true, emailVerified: false, requiredActions: ['UPDATE_PASSWORD'] };
const group = { id: 'group-id', path: '/agilframe-dashboard-admins' };

test('Core setup applies a tenant-scoped conditional update and preserves an existing provider', async () => {
  const etag = '2'.repeat(64);
  let identity = { mode: 'token' };
  const request = async (url, options) => {
    assert.equal(new URL(url).origin, core);
    assert.equal(options.redirect, 'error');
    if (url.endsWith('/backup')) return Response.json({ config: { integrations: { identity } }, etag });
    assert.equal(options.method, 'PATCH');
    assert.equal(options.headers['if-match'], `"${etag}"`);
    identity = JSON.parse(options.body).integrations.identity;
    return new Response(null, { status: 204 });
  };
  await applyCoreIdentity(issuer, realm, core, 'qa-key', request);
  assert.equal(identity.issuer, `${issuer}/realms/${realm}`);
  await applyCoreIdentity(issuer, realm, core, 'qa-key', async (url, options) => {
    assert.ok(url.endsWith('/backup'));
    return request(url, options);
  });
  await assert.rejects(() => applyCoreIdentity('https://other.example.test', realm, core, 'qa-key', request), /already configured differently/);
});

test('realm provisioning creates closed registration and an exactly scoped confidential PKCE client', async () => {
  const calls = [];
  const api = async (method, route, body) => {
    calls.push({ method, route, body });
    if (method === 'GET' && route === '/pilot') throw Object.assign(new Error(), { status: 404 });
    return [];
  };
  await provision(api, realm, core, secret);
  const [{ body: config }, { body: realmGroup }, { body: client }] = calls.filter((call) => call.method === 'POST');
  assert.equal(config.registrationAllowed, false);
  assert.equal(config.verifyEmail, true);
  assert.equal(config.bruteForceProtected, true);
  assert.equal(realmGroup.name, 'agilframe-dashboard-admins');
  assert.equal(client.publicClient, false);
  assert.equal(client.directAccessGrantsEnabled, false);
  assert.equal(client.attributes['pkce.code.challenge.method'], 'S256');
  assert.deepEqual(client.redirectUris, [`${core}/v1/auth/oidc/callback`]);
  assert.equal(client.protocolMappers[0].config['full.path'], 'true');
  const settings = coreIdentitySettings(issuer, realm, core).integrations.identity;
  assert.equal(settings.issuer, `${issuer}/realms/pilot`);
  assert.equal(settings.clientId, client.clientId);
  assert.equal(settings.redirectUri, client.redirectUris[0]);
  assert.equal(settings.requireEmailVerified, true);
  assert.equal(settings.verifiedClaim, 'email_verified');
  assert.deepEqual(settings.dashboardAdminGroups, [group.path]);
  assert.ok(!JSON.stringify(settings).includes(secret));
  assert.throws(() => coreIdentitySettings('http://identity.example.test', realm, core), /HTTPS/);
});

test('provision refuses to reuse a client with a different logout redirect', async () => {
  let savedClient;
  const setup = async (method, route, body) => {
    if (method === 'GET' && route === '/pilot') throw Object.assign(new Error(), { status: 404 });
    if (method === 'POST' && route === '/pilot/clients') savedClient = body;
    return [];
  };
  await provision(setup, realm, core, secret);
  const api = async (method, route) => {
    assert.equal(method, 'GET');
    if (route === '/pilot') return { enabled: true, verifyEmail: true, bruteForceProtected: true, sslRequired: 'all' };
    if (route.includes('/groups')) return [group];
    return [{ ...savedClient, attributes: { ...savedClient.attributes, 'post.logout.redirect.uris': '*' } }];
  };
  await assert.rejects(() => provision(api, realm, core, secret), /callback and PKCE policy/);
});

test('an invitation creates an account without credentials and sends time-limited activation', async () => {
  let created = false;
  const mutations = [];
  const api = async (method, route, body) => {
    if (method === 'GET' && route.includes('/groups')) return [group];
    if (method === 'GET' && route.includes('/users?')) return created ? [account] : [];
    mutations.push({ method, route, body });
    if (method === 'POST' && route.endsWith('/users')) created = true;
  };
  assert.equal(await inviteAccount(api, realm, core, 'TEST@example.test'), `${core}/dashboard/?tenant=pilot`);
  const [creation, mail] = mutations;
  assert.equal(creation.body.credentials, undefined);
  assert.equal(creation.body.emailVerified, false);
  assert.deepEqual(creation.body.groups, [group.path]);
  assert.match(mail.route, /execute-actions-email\?lifespan=86400$/);
  assert.ok(mail.body.includes('UPDATE_PASSWORD') && mail.body.includes('CONFIGURE_TOTP'));
  await assert.rejects(() => inviteAccount(api, realm, core, account.email), /already exists/);
});

test('only an outstanding invitation can be resent and the final administrator is protected', async () => {
  let active = false;
  let backup;
  const mutations = [];
  const api = async (method, route, body) => {
    if (method !== 'GET') return mutations.push({ method, route, body });
    if (route.includes('/members?')) {
      assert.match(route, /briefRepresentation=false/);
      if (backup && route.includes('first=100')) return [backup];
      return backup ? Array(100).fill(account) : [account];
    }
    if (route.includes('/groups')) return [group];
    return [{ ...account, emailVerified: active }];
  };
  await inviteAccount(api, realm, core, account.email, true);
  assert.equal(mutations.length, 1);
  active = true;
  await assert.rejects(() => inviteAccount(api, realm, core, account.email, true), /No pending/);
  await assert.rejects(() => disableAccount(api, realm, account.email), /second administrator/);
  backup = { id: 'other', enabled: true, emailVerified: true };
  await assert.rejects(() => disableAccount(api, realm, account.email), /second administrator/);
  backup.requiredActions = [];
  await disableAccount(api, realm, account.email);
  assert.deepEqual(mutations[1], { method: 'PUT', route: '/pilot/users/user-id', body: { enabled: false } });
  assert.match(mutations[2].route, /logout$/);
});
