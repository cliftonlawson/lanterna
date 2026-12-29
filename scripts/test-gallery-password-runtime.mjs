import { test } from 'node:test';
import assert from 'node:assert/strict';
import { onRequest } from '../functions/api/[[path]].js';
import { hashGalleryPassword, verifyGalleryPassword } from '../src/server/galleryPassword.js';

function limitWebCrypto(t) {
  const native = crypto.subtle.deriveBits.bind(crypto.subtle);
  return t.mock.method(crypto.subtle, 'deriveBits', (algorithm, key, length) => {
    if (algorithm.name === 'PBKDF2' && algorithm.iterations > 100000) {
      throw new DOMException(
        'Pbkdf2 failed: iteration counts above 100000 are not supported (requested ' + algorithm.iterations + ').',
        'NotSupportedError',
      );
    }
    return native(algorithm, key, length);
  });
}

test('a capped Pages runtime and native Web Crypto can read each other’s password records', async t => {
  const example = '  matinée ☀️  ';
  const native = await hashGalleryPassword(example);
  const cap = limitWebCrypto(t);
  const created = await hashGalleryPassword(example);
  assert.match(created, /^pbkdf2-sha256:210000:[0-9a-f]{32}:[0-9a-f]{64}$/);
  assert.notEqual(created.split(':')[2], native.split(':')[2]);
  assert.equal(await verifyGalleryPassword(example.trim(), native), true);
  assert.equal(await verifyGalleryPassword('different', native), false);
  assert.deepEqual(cap.mock.calls.map(c => c.arguments[0].iterations), [210000,210000,210000]);
  cap.mock.restore();
  assert.equal(await verifyGalleryPassword(example, created), true);
  assert.equal(await verifyGalleryPassword('different', created), false);
});

test('unrelated failures never select the compatibility path', async t => {
  const fail = t.mock.method(crypto.subtle, 'deriveBits', () => { throw new DOMException('Unavailable', 'NotSupportedError'); });
  await assert.rejects(hashGalleryPassword('local fixture'), /Unavailable/);
  await assert.rejects(hashGalleryPassword('  '), /Set a gallery password/);
  await assert.rejects(hashGalleryPassword('x'.repeat(201)), /200 characters/);
  assert.equal(fail.mock.callCount(), 1);
});

test('Pages creation, password change and viewer checks under the hosted iteration limit', async t => {
  limitWebCrypto(t);
  const env = { SUPABASE_URL:'https://test.invalid', SUPABASE_ANON_KEY:'test', SUPABASE_SERVICE_ROLE_KEY:'test' };
  const account = crypto.randomUUID();
  let gallery, allow = true;
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    const u = new URL(url);
    assert.equal(u.host, 'test.invalid');
    const table = u.pathname.replace('/rest/v1/', '');
    const ok = data => Response.json(data);
    if (table === '/auth/v1/user') return ok({ id:'operator' });
    if (table === 'account_members') return ok([{ account_id:account }]);
    if (table === 'galleries') {
      if (init.method === 'POST') {
        assert.equal(gallery, undefined);
        gallery = { ...JSON.parse(init.body), status:'draft' };
      }
      if (init.method === 'PATCH') {
        assert.equal(u.searchParams.get('id'), 'eq.' + gallery.id);
        assert.equal(u.searchParams.get('account_id'), 'eq.' + account);
        Object.assign(gallery, JSON.parse(init.body));
      }
      return ok(gallery ? [gallery] : []);
    }
    if (table === 'rpc/consume_public_rate_limit') return ok(allow);
    if (['gallery_design','videos','photos','stripe_connected_accounts','vendor_branding','subscriptions'].includes(table)) return ok([]);
    throw Error('Unexpected service ' + table);
  });
  async function api(path, body, expected) {
    const request = new Request('https://test.invalid/api/' + path, {
      method:body ? 'POST' : 'GET',
      headers:path.startsWith('public/') ? {} : {authorization:'Bearer synthetic'},
      body: body ? JSON.stringify(body) : undefined,
    });
    const response = await onRequest({ request, env });
    const data = await response.json();
    assert.equal(response.status, expected, path + ' ' + (data.error || response.status));
    assert.doesNotMatch(JSON.stringify(data), /password_hash|pbkdf2-sha256|fixture-pass/);
    return data;
  }
  const form = {name:'Private test', projectType:'wedding', accessType:'password'};
  await api('gallery/create', form, 422);
  const first = 'fixture-pass-initial';
  const changed = 'fixture-pass-replacement';
  const result = await api('gallery/create', {...form, password:first}, 201);
  assert.equal(result.gallery.passwordSet, true);
  assert.equal(result.gallery.status, 'draft');
  assert.equal(gallery.access_type, 'password');
  assert.equal(await verifyGalleryPassword(first, gallery.password_hash), true);
  const viewer = 'public/gallery/' + gallery.slug;
  await api(viewer, undefined, 404);
  await api(viewer + '/unlock', {password:first}, 404);
  await api('gallery/access', {galleryId:gallery.id,accessType:'password',password:changed}, 200);
  assert.equal(gallery.status, 'draft');
  gallery.status = 'published'; // Only the in-memory fixture is visible.
  await api(viewer, undefined, 401);
  await api(viewer + '/unlock', {password:first}, 403);
  await api(viewer + '/unlock', {password:changed}, 200);
  allow = false;
  await api(viewer + '/unlock', {password:changed}, 429);
});
