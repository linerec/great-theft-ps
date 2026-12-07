// SPDX-License-Identifier: AGPL-3.0-only
//
// The console store and the /api/ endpoints the page uses to register consoles. Discovery and registration are
// replaced by stubs here; the real registration flow is covered in regist.test.ts.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { FakeLink } from './support/fake-link.ts';
import { StreamResearch } from '../src/bridge/ps5-link.ts';
import { startBridge, type Bridge } from '../src/bridge/server.ts';
import { DEFAULT_TUNING } from '../src/console/streamconnection.ts';
import { StreamStats } from '../src/console/streamstats.ts';
import type { DiscoveredHost } from '../src/console/discovery.ts';
import { PsnAccountError } from '../src/console/psn-account.ts';
import { RegistError, type RegisterOptions, type RegisteredConsole } from '../src/console/regist.ts';
import { ConsoleStore } from '../src/console/store.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dirs: string[] = [];
const bridges: Bridge[] = [];
const tmp = (): string => {
  const d = mkdtempSync(path.join(tmpdir(), 'gtp-store-'));
  dirs.push(d);
  return d;
};
after(async () => {
  for (const b of bridges) await b.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const RP_KEY_HEX = '00112233445566778899aabbccddeeff';
const REGIST_KEY_HEX = '61626364656667680000000000000000';
const registered = (over: Partial<RegisteredConsole> = {}): RegisteredConsole => ({
  target: 'ps5-1',
  mac: '0123456789ab',
  nickname: 'Living room',
  registKey: Buffer.from(REGIST_KEY_HEX, 'hex'),
  rpKeyType: 2,
  rpKey: Buffer.from(RP_KEY_HEX, 'hex'),
  ...over,
});

describe('console store', () => {
  it('keeps secrets in the file and shows only the public part', () => {
    const file = path.join(tmp(), 'sub', 'consoles.json');
    const store = new ConsoleStore(file);
    assert.deepEqual(store.list(), []);
    const pub = store.put(registered(), '192.168.1.50');
    assert.deepEqual(Object.keys(pub).sort(), ['host', 'mac', 'nickname', 'registeredAt', 'target']);
    assert.deepEqual(Object.keys(store.list()[0]!).sort(), ['host', 'mac', 'nickname', 'registeredAt', 'target']);
    assert.equal(store.get('0123456789AB')?.rpKey, RP_KEY_HEX, 'lookup ignores case, and the full record has the key');
    assert.ok(readFileSync(file, 'utf8').includes(RP_KEY_HEX));
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600, 'owner-only file');
    assert.equal(new ConsoleStore(file).list().length, 1, 'survives a restart');
  });

  it('replaces a console registered again, forgets one on request, remembers the account id', () => {
    const file = path.join(tmp(), 'consoles.json');
    const store = new ConsoleStore(file);
    store.put(registered(), '192.168.1.50');
    store.put(registered({ nickname: 'Renamed' }), '192.168.1.51');
    assert.equal(store.list().length, 1);
    assert.equal(store.list()[0]!.nickname, 'Renamed');
    store.setAccountId('AQIDBAUGBwg=');
    assert.equal(new ConsoleStore(file).accountId, 'AQIDBAUGBwg=');
    assert.equal(store.remove('0123456789ab'), true);
    assert.equal(store.remove('0123456789ab'), false);
    assert.equal(store.list().length, 0);
  });

  it('refuses to silently overwrite a file it cannot read, and drops malformed entries', () => {
    const dir = tmp();
    const bad = path.join(dir, 'bad.json');
    writeFileSync(bad, '{ not json');
    assert.throws(() => new ConsoleStore(bad), /not valid JSON/);
    const partial = path.join(dir, 'partial.json');
    writeFileSync(partial, JSON.stringify({ version: 1, accountId: 'nonsense', consoles: [{ mac: 'zz' }, null, 5] }));
    const s = new ConsoleStore(partial);
    assert.deepEqual(s.list(), []);
    assert.equal(s.accountId, undefined);
  });
});

// ------------------------------------------------------------------ the endpoints

interface Reply {
  status: number;
  text: string;
  json: () => any;
}

function call(port: number, method: string, urlPath: string, o: { body?: unknown; headers?: Record<string, string>; json?: boolean } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const payload = o.body === undefined ? undefined : typeof o.body === 'string' ? o.body : JSON.stringify(o.body);
    const headers: Record<string, string> = { ...(payload !== undefined && o.json !== false ? { 'Content-Type': 'application/json' } : {}), ...o.headers };
    const req = request({ host: '127.0.0.1', port, path: urlPath, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode ?? 0, text, json: () => JSON.parse(text) });
      });
    });
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

const host = (over: Partial<DiscoveredHost> = {}): DiscoveredHost => ({
  address: '192.168.1.50', state: 'ready', statusCode: 200, hostName: 'PS5-TEST', hostType: 'PS5', hostId: '0123456789AB', isPs5: true, target: 'ps5-1', ...over,
});

async function apiBridge(o: { token?: string; register?: (r: RegisterOptions) => Promise<RegisteredConsole>; hosts?: DiscoveredHost[]; psn?: (code: string) => Promise<string> } = {}) {
  const store = new ConsoleStore(path.join(tmp(), 'consoles.json'));
  const calls: RegisterOptions[] = [];
  const lines: string[] = [];
  const bridge = await startBridge({
    host: '127.0.0.1', port: 0, root, store, createLink: () => new FakeLink(), log: (l) => lines.push(l),
    ...(o.token !== undefined ? { token: o.token } : {}),
    api: {
      ...(o.psn ? { psn: o.psn } : {}),
      discover: async () => ({ hosts: o.hosts ?? [host()] }),
      register: async (r) => {
        calls.push(r);
        return (o.register ?? (async () => registered()))(r);
      },
    },
  });
  bridges.push(bridge);
  return { bridge, store, calls, lines };
}

describe('/api/ endpoints', () => {
  it('registers a console, keeps the keys on this side and remembers the account id', async () => {
    const { bridge, store, calls, lines } = await apiBridge();
    const PIN = '24680135'; // must not occur inside the test MAC or keys, or the "not leaked" checks below would be meaningless
    const first = await call(bridge.port, 'POST', '/api/register', { body: { host: '192.168.1.50', pin: PIN, accountId: '258' } });
    assert.equal(first.status, 200);
    assert.equal(first.json().console.nickname, 'Living room');
    for (const secret of [RP_KEY_HEX, REGIST_KEY_HEX, PIN]) assert.ok(!first.text.includes(secret), `no secret in the response: ${secret.slice(0, 4)}...`);
    assert.equal(calls[0]!.pin, PIN, 'the PIN did reach the registration call');
    assert.equal(calls[0]!.target, 'ps5-1', 'the target comes from discovery when the page does not send one');
    assert.equal(store.get('0123456789ab')?.rpKey, RP_KEY_HEX);
    assert.equal(store.accountId, 'AgEAAAAAAAA=', 'saved normalised as base64 of the 8 bytes');
    assert.ok(!lines.join('\n').includes(PIN), 'the PIN is not logged');

    const second = await call(bridge.port, 'POST', '/api/register', { body: { host: '192.168.1.50', pin: '87654321' } });
    assert.equal(second.status, 200, 'the saved account id is used when none is sent');
    assert.equal(calls[1]!.accountId, 'AgEAAAAAAAA=');

    const list = await call(bridge.port, 'GET', '/api/consoles');
    assert.deepEqual(list.json().consoles.map((c: { mac: string }) => c.mac), ['0123456789ab']);
    assert.equal(list.json().accountIdSaved, true);
    assert.ok(!list.text.includes(RP_KEY_HEX));
  });

  it('needs an account id the first time', async () => {
    const { bridge, calls } = await apiBridge();
    const r = await call(bridge.port, 'POST', '/api/register', { body: { host: '192.168.1.50', pin: '12345678' } });
    assert.equal(r.status, 400);
    assert.equal(r.json().error, 'account-id-needed');
    assert.equal(calls.length, 0);
  });

  it('reports a rejection from the console and stores nothing', async () => {
    const { bridge, store } = await apiBridge({
      register: async () => {
        throw new RegistError('rejected', 'The console answered 403: Registration failed, most likely a wrong or expired PIN', 0x80108b09);
      },
    });
    const r = await call(bridge.port, 'POST', '/api/register', { body: { host: '192.168.1.50', pin: '00000000', accountId: '1' } });
    assert.equal(r.status, 403);
    assert.equal(r.json().reason, 0x80108b09);
    assert.match(r.json().message, /PIN/);
    assert.deepEqual(store.list(), []);
    assert.equal(store.accountId, undefined, 'a failed attempt does not save the account id');
  });

  it('marks discovered consoles that are already registered', async () => {
    const { bridge, store } = await apiBridge({ hosts: [host(), host({ hostId: 'FFEEDDCCBBAA', address: '192.168.1.51', hostName: 'OTHER' })] });
    store.put(registered(), '192.168.1.50');
    const r = await call(bridge.port, 'GET', '/api/discover');
    assert.deepEqual(r.json().hosts.map((h: { registered: boolean }) => h.registered), [true, false]);
    assert.equal((await call(bridge.port, 'GET', '/api/discover?host=not-an-ip')).status, 400);
  });

  it('says which game a console is running, and nothing for one that runs none', async () => {
    const { bridge } = await apiBridge({ hosts: [host({ runningAppTitleId: 'PPSA01234_00', runningAppName: 'Some Game' }), host({ hostId: 'FFEEDDCCBBAA', address: '192.168.1.51' })] });
    const hosts = (await call(bridge.port, 'GET', '/api/discover')).json().hosts as Array<{ titleId: string; title: string }>;
    assert.deepEqual(hosts.map((h) => [h.titleId, h.title]), [['PPSA01234_00', 'Some Game'], ['', '']]);
  });

  it('forgets a registration', async () => {
    const { bridge, store } = await apiBridge();
    store.put(registered(), '192.168.1.50');
    assert.equal((await call(bridge.port, 'DELETE', '/api/consoles/0123456789ab')).status, 200);
    assert.equal((await call(bridge.port, 'DELETE', '/api/consoles/0123456789ab')).status, 404);
    assert.deepEqual(store.list(), []);
  });

  it('keeps other web pages out and wants JSON', async () => {
    const { bridge, calls } = await apiBridge();
    const body = { host: '192.168.1.50', pin: '12345678', accountId: '1' };
    assert.equal((await call(bridge.port, 'POST', '/api/register', { body, headers: { Origin: 'https://evil.example' } })).status, 403, 'cross-origin page');
    assert.equal((await call(bridge.port, 'GET', '/api/consoles', { headers: { Origin: 'https://evil.example' } })).status, 403);
    assert.equal((await call(bridge.port, 'POST', '/api/register', { body: JSON.stringify(body), headers: { 'Content-Type': 'text/plain' }, json: false })).status, 415, 'a plain form post');
    assert.equal((await call(bridge.port, 'GET', '/api/consoles', { headers: { Host: 'evil.example' } })).status, 421, 'DNS rebinding');
    assert.equal((await call(bridge.port, 'GET', '/api/consoles', { headers: { Origin: `http://127.0.0.1:${bridge.port}` } })).status, 200, 'the page itself');
    assert.equal((await call(bridge.port, 'POST', '/api/register', { body: { ...body, host: 'example.com' } })).status, 400, 'host must be an IP address');
    assert.equal((await call(bridge.port, 'POST', '/api/register', { body: '{ nope' })).status, 500, 'garbage body does not crash it');
    assert.equal(calls.length, 0);
  });

  it('requires the token when one is configured', async () => {
    const { bridge } = await apiBridge({ token: 'secret-token' });
    assert.equal((await call(bridge.port, 'GET', '/api/consoles')).status, 401);
    assert.equal((await call(bridge.port, 'GET', '/api/consoles', { headers: { Authorization: 'Bearer wrong' } })).status, 401);
    assert.equal((await call(bridge.port, 'GET', '/api/consoles', { headers: { Authorization: 'Bearer secret-token' } })).status, 200);
  });

  describe('PSN account id', () => {
    const USER_ID = 1234567890123456789n;
    const idBytes = Buffer.alloc(8);
    idBytes.writeBigUInt64LE(USER_ID);
    const ACCOUNT_B64 = idBytes.toString('base64');
    const CODE = 'v3.OneTimeLoginCode-9876';
    const redirect = `https://remoteplay.dl.playstation.net/remoteplay/redirect?code=${CODE}&cid=x`;

    it('hands out Sony\'s login address, never the client secret', async () => {
      const { bridge } = await apiBridge();
      const r = await call(bridge.port, 'GET', '/api/psn/login-url');
      assert.equal(r.status, 200);
      assert.match(r.json().url, /^https:\/\/auth\.api\.sonyentertainmentnetwork\.com\/2\.0\/oauth\/authorize\?/);
      assert.ok(!r.text.includes('mvaiZ'));
    });

    it('needs the notice to be accepted before anything is sent to Sony', async () => {
      const seen: string[] = [];
      const { bridge } = await apiBridge({ psn: async (c) => (seen.push(c), ACCOUNT_B64) });
      const r = await call(bridge.port, 'POST', '/api/psn/account-id', { body: { redirectUrl: redirect } });
      assert.equal(r.status, 400);
      assert.equal(r.json().error, 'acknowledge-needed');
      const r2 = await call(bridge.port, 'POST', '/api/psn/account-id', { body: { redirectUrl: redirect, acknowledge: 'yes' } });
      assert.equal(r2.status, 400, 'only true counts');
      assert.deepEqual(seen, []);
    });

    it('saves the account id here and answers with its last digits only', async () => {
      const seen: string[] = [];
      const { bridge, store, lines } = await apiBridge({ psn: async (c) => (seen.push(c), ACCOUNT_B64) });
      const r = await call(bridge.port, 'POST', '/api/psn/account-id', { body: { redirectUrl: redirect, acknowledge: true } });
      assert.equal(r.status, 200);
      assert.deepEqual(r.json(), { accountIdSaved: true, hint: '6789' });
      assert.deepEqual(seen, [CODE], 'the bridge extracted the code and passed only that on');
      assert.equal(store.accountId, ACCOUNT_B64);
      for (const secret of [ACCOUNT_B64, USER_ID.toString(), CODE]) {
        assert.ok(!r.text.includes(secret), 'not in the answer');
        assert.ok(!lines.join('\n').includes(secret), 'not in the log');
      }
      assert.equal((await call(bridge.port, 'GET', '/api/consoles')).json().accountIdSaved, true);
    });

    it('refuses what is not a Sony redirect address, and reports Sony refusing, saving nothing', async () => {
      const { bridge, store } = await apiBridge({
        psn: async () => {
          throw new PsnAccountError('login-rejected', 'Sony did not accept the login code (HTTP 400, invalid_grant)');
        },
      });
      const wrong = await call(bridge.port, 'POST', '/api/psn/account-id', { body: { redirectUrl: 'https://example.com/?code=abcd1234', acknowledge: true } });
      assert.equal(wrong.status, 400);
      assert.equal(wrong.json().error, 'invalid-input');
      const rejected = await call(bridge.port, 'POST', '/api/psn/account-id', { body: { redirectUrl: redirect, acknowledge: true } });
      assert.equal(rejected.status, 403);
      assert.equal(rejected.json().error, 'login-rejected');
      assert.equal(store.accountId, undefined);
    });

    it('says why Sony stopped the login, in the answer and in the log', async () => {
      const { bridge, lines } = await apiBridge();
      const r = await call(bridge.port, 'POST', '/api/psn/account-id', { body: { redirectUrl: 'https://remoteplay.dl.playstation.net/remoteplay/redirect?error=access_denied&error_code=4165', acknowledge: true } });
      assert.equal(r.status, 403);
      assert.equal(r.json().error, 'sony-error');
      assert.match(r.json().message, /access_denied, 4165/);
      assert.ok(lines.some((l) => /PSN account id: sony-error/.test(l)));
    });

    it('limits how often it asks Sony', async () => {
      let asked = 0;
      const { bridge } = await apiBridge({ psn: async () => (asked++, ACCOUNT_B64) });
      let limited = 0;
      for (let i = 0; i < 12 && !limited; i++) {
        const r = await call(bridge.port, 'POST', '/api/psn/account-id', { body: { redirectUrl: redirect, acknowledge: true } });
        if (r.status === 429) limited = i + 1;
      }
      assert.ok(limited > 0, 'the limit kicked in');
      assert.ok(asked <= 6, `at most 6 requests reached Sony in a minute (${asked})`);
    });
  });

  describe('waking a console', () => {
    // A key a console can be woken with: the text "1f2e3d4c" (a hexadecimal number) padded with zero bytes.
    const WAKE_KEY = Buffer.concat([Buffer.from('1f2e3d4c', 'latin1'), Buffer.alloc(8)]);
    const start = async (over: { wake?: (host: string, credential: bigint, ps5: boolean) => Promise<void>; key?: Buffer } = {}) => {
      const store = new ConsoleStore(path.join(tmp(), 'consoles.json'));
      const lines: string[] = [];
      const sent: Array<{ host: string; credential: bigint; ps5: boolean }> = [];
      const wake = over.wake ?? (async (host: string, credential: bigint, ps5: boolean) => void sent.push({ host, credential, ps5 }));
      const bridge = await startBridge({ host: '127.0.0.1', port: 0, root, store, createLink: () => new FakeLink(), log: (l) => lines.push(l), api: { wake } });
      bridges.push(bridge);
      store.put(registered({ registKey: over.key ?? WAKE_KEY }), '192.168.1.50');
      return { bridge, store, lines, sent };
    };

    it('sends the datagram with the credential made from the stored key, and answers without any secret', async () => {
      const { bridge, lines, sent } = await start();
      const r = await call(bridge.port, 'POST', '/api/wake', { body: { mac: '0123456789AB' } });
      assert.equal(r.status, 200);
      assert.deepEqual(r.json(), { ok: true, sent: true });
      assert.deepEqual(sent, [{ host: '192.168.1.50', credential: 0x1f2e3d4cn, ps5: true }]);
      for (const secret of [RP_KEY_HEX, WAKE_KEY.toString('hex'), '1f2e3d4c', '523124044']) {
        assert.ok(!r.text.includes(secret), `no secret in the answer: ${secret.slice(0, 4)}`);
        assert.ok(!lines.join('\n').includes(secret), `no secret in the log: ${secret.slice(0, 4)}`);
      }
    });

    it('does not send again within a few seconds, so a held-down button is not a stream of datagrams', async () => {
      const { bridge, sent } = await start();
      assert.equal((await call(bridge.port, 'POST', '/api/wake', { body: { mac: '0123456789ab' } })).status, 200);
      assert.equal((await call(bridge.port, 'POST', '/api/wake', { body: { mac: '0123456789ab' } })).status, 429);
      assert.equal(sent.length, 1);
    });

    it('refuses an unknown console, missing input, and a key that cannot make a credential', async () => {
      const { bridge, sent } = await start();
      assert.equal((await call(bridge.port, 'POST', '/api/wake', { body: { mac: 'ffffffffffff' } })).status, 404);
      assert.equal((await call(bridge.port, 'POST', '/api/wake', { body: {} })).status, 400);
      const bad = await start({ key: Buffer.from(REGIST_KEY_HEX, 'hex') }); // "abcdefgh": not a hexadecimal number
      const r = await call(bad.bridge.port, 'POST', '/api/wake', { body: { mac: '0123456789ab' } });
      assert.equal(r.status, 409);
      assert.equal(r.json().error, 'key-unusable');
      assert.equal(bad.sent.length + sent.length, 0);
    });

    it('says so when the datagram cannot be sent', async () => {
      const { bridge } = await start({
        wake: async () => {
          throw Object.assign(new Error('unreachable'), { code: 'ENETUNREACH' });
        },
      });
      assert.equal((await call(bridge.port, 'POST', '/api/wake', { body: { mac: '0123456789ab' } })).status, 500);
    });
  });

  describe('session check and network', () => {
    const seen: Array<Record<string, unknown>> = [];
    const okSession = async (o: Record<string, unknown>): Promise<unknown> => (seen.push(o), { nonce: 'SECRET-NONCE' });

    it('asks the console for a session with the stored keys, remembers it worked, and returns no secret', async () => {
      const bridgeAndStore = await (async () => {
        const store = new ConsoleStore(path.join(tmp(), 'consoles.json'));
        const lines: string[] = [];
        const bridge = await startBridge({ host: '127.0.0.1', port: 0, root, store, createLink: () => new FakeLink(), log: (l) => lines.push(l), api: { session: okSession as never } });
        bridges.push(bridge);
        return { bridge, store, lines };
      })();
      const { bridge, store, lines } = bridgeAndStore;
      store.put(registered(), '192.168.1.50');
      const r = await call(bridge.port, 'POST', '/api/session-check', { body: { mac: '0123456789AB' } });
      assert.equal(r.status, 200);
      assert.equal(r.json().ok, true);
      assert.ok(r.json().console.verifiedAt, 'the page learns that it was verified');
      assert.equal(seen[0]!.host, '192.168.1.50');
      assert.equal(seen[0]!.target, 'ps5-1');
      assert.equal(Buffer.from(seen[0]!.rpKey as Uint8Array).toString('hex'), RP_KEY_HEX, 'the stored keys reached the request');
      for (const secret of [RP_KEY_HEX, REGIST_KEY_HEX, 'SECRET-NONCE']) {
        assert.ok(!r.text.includes(secret), 'no secret in the answer');
        assert.ok(!lines.join('\n').includes(secret), 'no secret in the log');
      }
      assert.ok(store.list()[0]!.verifiedAt);
      const moved = await call(bridge.port, 'POST', '/api/session-check', { body: { mac: '0123456789ab', host: '192.168.1.77' } });
      assert.equal(moved.status, 200);
      assert.equal(store.get('0123456789ab')?.host, '192.168.1.77', 'a new address is remembered once it works');
    });

    it('reports what the console said, and unknown consoles and bad input', async () => {
      const store = new ConsoleStore(path.join(tmp(), 'consoles.json'));
      const { SessionError } = await import('../src/console/session.ts');
      const bridge = await startBridge({
        host: '127.0.0.1', port: 0, root, store, createLink: () => new FakeLink(),
        api: {
          session: async () => {
            throw new SessionError('rejected', 'The console answered 403: The console does not accept this PSN account id (0x80108b02)', { reason: 0x80108b02 });
          },
        },
      });
      bridges.push(bridge);
      store.put(registered(), '192.168.1.50');
      const r = await call(bridge.port, 'POST', '/api/session-check', { body: { mac: '0123456789ab' } });
      assert.equal(r.status, 403);
      assert.equal(r.json().error, 'rejected');
      assert.equal(r.json().reason, 0x80108b02);
      assert.equal(store.list()[0]!.verifiedAt, undefined, 'a refusal is not recorded as verified');
      assert.equal((await call(bridge.port, 'POST', '/api/session-check', { body: { mac: 'ffffffffffff' } })).status, 404);
      assert.equal((await call(bridge.port, 'POST', '/api/session-check', { body: {} })).status, 400);
      assert.equal((await call(bridge.port, 'POST', '/api/session-check', { body: { mac: '0123456789ab', host: 'example.com' } })).status, 400);
    });

    it('lists this computer\'s network addresses', async () => {
      const store = new ConsoleStore(path.join(tmp(), 'consoles.json'));
      const bridge = await startBridge({
        host: '127.0.0.1', port: 0, root, store, createLink: () => new FakeLink(),
        api: { network: () => [{ iface: 'en0', address: '192.168.1.20', netmask: '255.255.255.0' }] },
      });
      bridges.push(bridge);
      const r = await call(bridge.port, 'GET', '/api/network');
      assert.deepEqual(r.json(), { interfaces: [{ iface: 'en0', address: '192.168.1.20', netmask: '255.255.255.0' }] });
    });
  });

  describe('stream measurements and settings (for studying how well the stream is delivered)', () => {
    async function researchBridge() {
      const research = new StreamResearch();
      const lines: string[] = [];
      const bridge = await startBridge({ host: '127.0.0.1', port: 0, root, store: new ConsoleStore(path.join(tmp(), 'consoles.json')), research, createLink: () => new FakeLink(), log: (l) => lines.push(l) });
      bridges.push(bridge);
      return { bridge, research, lines };
    }

    it('reports nothing before the first stream, then the stream as it runs', async () => {
      const { bridge, research } = await researchBridge();
      const idle = (await call(bridge.port, 'GET', '/api/stream/stats')).json();
      assert.equal(idle.state, 'idle');
      assert.equal(idle.stream, null);
      assert.deepEqual(idle.tuning, DEFAULT_TUNING);

      let now = 0;
      const stats = new StreamStats(() => now);
      research.stats = stats;
      research.state = 'streaming';
      research.video = { width: 960, height: 540, maxFps: 30, bitrateKbps: 4000, codec: 'h264' };
      stats.stage('session');
      now = 300;
      stats.frame(8000, { keyFrame: true, fecRecovered: false, framesLost: 0 });
      now = 333;
      stats.frame(600, { keyFrame: false, fecRecovered: true, framesLost: 0 });
      now = 2100;
      const live = (await call(bridge.port, 'GET', '/api/stream/stats')).json();
      assert.equal(live.state, 'streaming');
      assert.deepEqual(live.video, { width: 960, height: 540, maxFps: 30, bitrateKbps: 4000, codec: 'h264' });
      assert.equal(live.stream.totals.frames, 2);
      assert.equal(live.stream.totals.fecRecovered, 1);
      assert.deepEqual(live.stream.stages, { session: 0, 'first-frame': 300 });
      assert.equal(live.stream.samples.length, 2, 'one sample per second that has ended');
      assert.equal(live.stream.samples[0].frames, 2);
      assert.ok(Array.isArray(live.stream.events));

      const last = (await call(bridge.port, 'GET', '/api/stream/stats?samples=1')).json();
      assert.deepEqual(last.stream.samples.map((s: { t: number }) => s.t), [1]);
      assert.deepEqual((await call(bridge.port, 'GET', '/api/stream/stats?samples=0')).json().stream.samples, []);
    });

    it('changes settings for the next connection, and refuses what it does not understand without changing anything', async () => {
      const { bridge, research, lines } = await researchBridge();
      const before = (await call(bridge.port, 'GET', '/api/stream/tuning')).json();
      assert.deepEqual(before, { tuning: DEFAULT_TUNING, appliesTo: 'the next connection' });

      const ok = await call(bridge.port, 'POST', '/api/stream/tuning', { body: { enableIdrOnFecFailure: true, packetLossMax: 0.2 } });
      assert.equal(ok.status, 200);
      assert.deepEqual(ok.json().tuning, { ...DEFAULT_TUNING, enableIdrOnFecFailure: true, packetLossMax: 0.2 });
      assert.equal(research.tuning.packetLossMax, 0.2);
      assert.ok(lines.some((l) => /stream settings changed/.test(l)));

      const bad = await call(bridge.port, 'POST', '/api/stream/tuning', { body: { packetLossMax: 5, heartbeatIntervalMs: 250 } });
      assert.equal(bad.status, 400);
      assert.match(bad.json().message, /packetLossMax/);
      assert.equal(research.tuning.heartbeatIntervalMs, DEFAULT_TUNING.heartbeatIntervalMs, 'the valid half of a bad request is not applied');
      assert.equal((await call(bridge.port, 'POST', '/api/stream/tuning', { body: { turbo: true } })).status, 400);
      assert.equal((await call(bridge.port, 'POST', '/api/stream/tuning', { body: [1, 2] })).status, 400);
      assert.equal(research.tuning.packetLossMax, 0.2);
    });

    it('is absent on a bridge that keeps no measurements', async () => {
      const { bridge } = await apiBridge();
      assert.equal((await call(bridge.port, 'GET', '/api/stream/stats')).status, 404);
      assert.equal((await call(bridge.port, 'POST', '/api/stream/tuning', { body: { packetLossMax: 0.1 } })).status, 404);
    });
  });

  it('is simply absent when no store is given', async () => {
    const b = await startBridge({ host: '127.0.0.1', port: 0, root, createLink: () => new FakeLink() });
    bridges.push(b);
    assert.equal((await call(b.port, 'GET', '/api/consoles')).status, 404);
  });
});
