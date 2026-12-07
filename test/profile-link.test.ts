// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { consoleProfile, gta6Profile } from '../src/engine/profile.ts';
import { decodeProfileLink, encodeProfileLink, profileFromHash, profileLink } from '../web/profile-link.ts';

const b64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');

async function deflate(text: string): Promise<Uint8Array> {
  const out = new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('deflate-raw')));
  return new Uint8Array(await out.arrayBuffer());
}

describe('a profile in a link', () => {
  it('comes back exactly, deflated', async () => {
    const p = gta6Profile();
    const payload = await encodeProfileLink(p);
    assert.match(payload, /^d\.[A-Za-z0-9_-]+$/, 'only characters that survive being pasted');
    const back = await decodeProfileLink(payload);
    assert.ok(back.ok, back.ok ? '' : back.errors.join('; '));
    assert.deepEqual(back.profile, p);
  });

  it('comes back exactly in the plain form too (a browser without CompressionStream), and the deflated one is shorter', async () => {
    const p = consoleProfile();
    const plain = await encodeProfileLink(p, { compress: false });
    assert.match(plain, /^j\./);
    const back = await decodeProfileLink(plain);
    assert.ok(back.ok);
    assert.deepEqual(back.profile, p);
    assert.ok((await encodeProfileLink(p)).length < plain.length * 0.6, 'deflating is worth it');
  });

  it('keeps Unicode in names', async () => {
    const p = consoleProfile();
    p.game.name = 'Ünïcødé ✕ △';
    const back = await decodeProfileLink(await encodeProfileLink(p));
    assert.ok(back.ok && back.profile.game.name === 'Ünïcødé ✕ △');
  });

  it('refuses what is not a profile link', async () => {
    for (const bad of ['', 'x.abc', 'd.', 'd.!!!!', 'j.a', 'd.' + b64url(new TextEncoder().encode('not deflate at all'))]) {
      const r = await decodeProfileLink(bad);
      assert.equal(r.ok, false, bad);
    }
  });

  it('refuses data that is not a valid profile, with the checker\'s reasons', async () => {
    const notJson = await decodeProfileLink('j.' + b64url(new TextEncoder().encode('{nope')));
    assert.ok(!notJson.ok && notJson.errors.some((e) => /JSON/.test(e)));
    const evil = { ...consoleProfile(), layers: [{ name: 'default', holdKey: null, bindings: { KeyW: 'exec:rm -rf /' } }] };
    const r = await decodeProfileLink('d.' + b64url(await deflate(JSON.stringify(evil))));
    assert.ok(!r.ok && r.errors.some((e) => /invalid action/.test(e)), r.ok ? '' : r.errors.join('; '));
  });

  it('refuses a small link that inflates into a huge one', async () => {
    const bomb = await deflate(' '.repeat(2_000_000));
    assert.ok(bomb.length < 5000, 'small as a link');
    const r = await decodeProfileLink('d.' + b64url(bomb));
    assert.ok(!r.ok && r.errors.some((e) => /too large/.test(e)));
  });

  it('is made on the page\'s address without its own hash (which may hold a token), and found again in a hash', async () => {
    const link = await profileLink(consoleProfile(), { origin: 'https://gtp.example.synology.me', pathname: '/' });
    assert.match(link, /^https:\/\/gtp\.example\.synology\.me\/#profile=d\./);
    assert.doesNotMatch(link, /token/);
    const payload = profileFromHash(new URL(link).hash);
    assert.ok(payload);
    assert.ok((await decodeProfileLink(payload)).ok);
    assert.equal(profileFromHash('#settings/keys'), null);
    assert.equal(profileFromHash('#profile='), null);
    assert.equal(profileFromHash('#token=abc'), null);
  });
});
