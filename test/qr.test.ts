// SPDX-License-Identifier: AGPL-3.0-only
//
// The QR encoder of the invitation (web/qr.ts) against what is known about QR codes from outside this project: the format
// and version words of the standard's tables, the Reed-Solomon example that every QR tutorial works through, and whole
// symbols made by another encoder (Apple's Core Image CIQRCodeGenerator, level M, written down here as hex rows; the
// mask it chose is also the one this encoder chooses). Then what a reader looks for first: finders, timing, the format
// information in both places.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { byteCapacity, dataBits, encodeQr, formatBits, interleave, reedSolomon, versionBits, type Qr } from '../web/qr.ts';

/** Rows of modules as hex numbers (the leftmost module the highest bit), the way the reference symbols are written. */
const rowsOf = (qr: Qr): string[] => qr.modules.map((row) => BigInt(`0b${row.map((d) => (d ? '1' : '0')).join('')}`).toString(16));

describe('the QR encoder against known values', () => {
  it('writes the format words of level M from the standard\'s table, for each mask', () => {
    const table = ['101010000010010', '101000100100101', '101111001111100', '101101101001011', '100010111111001', '100000011001110', '100111110010111', '100101010100000'];
    assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7].map((m) => formatBits(m).toString(2).padStart(15, '0')), table);
  });

  it('writes the version words of versions 7 to 10 from the standard\'s table', () => {
    assert.deepEqual([7, 8, 9, 10].map(versionBits), [0x07c94, 0x085bc, 0x09a99, 0x0a4d3]);
  });

  it('makes the error correction of the worked example (HELLO WORLD, version 1-M)', () => {
    const data = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17];
    assert.deepEqual([...reedSolomon(data, 10)], [196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
  });

  it('writes the data bits of byte mode: mode, count, bytes, terminator, then the two pad bytes in turn', () => {
    // 0100 00000101 'h' 'e' 'l' 'l' 'o' 0000, then EC 11 EC 11 ... to 16 codewords.
    assert.deepEqual([...dataBits(new TextEncoder().encode('hello'), 1)], [0x40, 0x56, 0x86, 0x56, 0xc6, 0xc6, 0xf0, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec]);
  });

  it('interleaves blocks of two sizes: data first column by column, then the error correction', () => {
    const data = Uint8Array.from({ length: 154 }, (_, i) => i); // version 8-M: 2 blocks of 38 and 2 of 39
    const out = interleave(data, 8);
    assert.equal(out.length, 242);
    assert.deepEqual([...out.subarray(0, 8)], [0, 38, 76, 115, 1, 39, 77, 116]);
    assert.deepEqual([...out.subarray(150, 154)], [113, 152, 114, 153], 'the last column only has the longer blocks');
    assert.deepEqual([...out.subarray(154, 158)], [reedSolomon(data.subarray(0, 38), 22)[0], reedSolomon(data.subarray(38, 76), 22)[0], reedSolomon(data.subarray(76, 115), 22)[0], reedSolomon(data.subarray(115), 22)[0]]);
  });

  it('makes the same symbol as another encoder: version 1', () => {
    const qr = encodeQr('hello');
    assert.equal(qr.version, 1);
    assert.equal(qr.mask, 0);
    assert.deepEqual(rowsOf(qr), '1fcc7f,105841,174b5d,17465d,17595d,104141,1fd57f,700,154a12,58443,a5d1f,190042,d6550,1ea7,1fc6e7,1047b0,1756e3,174866,175d15,104852,1fdd63'.split(','));
  });

  it('makes the same symbol as another encoder: version 4, an invitation link (two blocks)', () => {
    const qr = encodeQr('https://gtp.example.synology.me/#invite=abc');
    assert.equal(qr.version, 4);
    assert.equal(qr.mask, 2);
    assert.deepEqual(
      rowsOf(qr),
      '1fc313e7f,104f25841,175652c5d,17550495d,1750f945d,105046b41,1fd55557f,1853a00,17c3cb77c,7208f26d,d43f8596,928af29f,1d5853f38,db92c9c3,195db98ee,23a4fcc,36e785b1,11b916b6d,14b759f4,190b91dbf,45a6499b,141d39649,1263cad82,17b3d3fff,15deca5f9,1f1f715,1fc1b8754,105a1d31e,175cd3dfa,175a2c99d,175ff1be0,1044e481c,1fd7a87a2'.split(','),
    );
  });

  it('makes the same symbol as another encoder: version 9, with version information and five blocks', () => {
    const qr = encodeQr(`https://gtp.example.synology.me/#invite=${'Ab9_'.repeat(30)}`);
    assert.equal(qr.version, 9);
    assert.equal(qr.mask, 2);
    assert.deepEqual(
      rowsOf(qr),
      ('1fc999aefb347f,104238847fee41,175f6c6d9d725d,175a6011a20d5d,175835fff08c5d,105e5f91726441,1fd5555555557f,1e9e31ae3c00,17c8223f81487c,e9df0eee00ea5,12721c9441eb58,b19f439ae378a,13571625214c3f,1024ee2a00e33,1d65819851e3d8,a9e9839aa1798,f46a025614c36,7a76ee3e80e22,4614e8a11c3e8,1a63a18647799,94cf6a7ef8d35,4a2e420e18e22,e5686fa16a3e4,3276718572791,bfc1b3fe581fd,1510bad1d3951b,13582895395b50,1d1a41d1446d1b,3fb2cbff787fc,158c2146d39ffb,185b9b80399bb0,1a3f48d874656a,1c5013a0c781e6,1fb5b44b5394f2,249f48cc99b94,1c9440d8b475d1,1c5c7a88f819d,15254a47d7b4f0,fc8d040099ba4,179536d478e560,157b897007c1bf,1263abf5114f4,1bd1ffc1851ab8,c278e0459c248,274bb1f228dfb,1e6411608f19,1fc46c959eff50,10558b3169c71b,175d8abf03c7fd,1753cf016286bb,1759932c8e32fb,104be66299c2b2,1fd4a21523cd4c').split(','),
    );
  });
});

describe('the parts of a symbol a reader looks for', () => {
  const at = (qr: Qr, r: number, c: number): boolean => qr.modules[r]![c]!;

  for (const text of ['a', 'https://gtp.example.synology.me/#invite=abc', `https://ps5.gtp.example.synology.me/#invite=${'x7Kq-'.repeat(32)}`]) {
    const qr = encodeQr(text);
    it(`has the finders, timing, dark module and both copies of the format word (version ${qr.version})`, () => {
      const n = qr.size;
      assert.equal(n, 17 + 4 * qr.version);
      for (const [r0, c0] of [[0, 0], [0, n - 7], [n - 7, 0]]) {
        for (let r = 0; r < 7; r++) {
          for (let c = 0; c < 7; c++) {
            const ring = Math.max(Math.abs(r - 3), Math.abs(c - 3));
            assert.equal(at(qr, r0! + r, c0! + c), ring !== 2, `finder at ${r0},${c0}`);
          }
        }
      }
      for (let i = 8; i < n - 8; i++) {
        assert.equal(at(qr, 6, i), i % 2 === 0, `timing row at ${i}`);
        assert.equal(at(qr, i, 6), i % 2 === 0, `timing column at ${i}`);
      }
      assert.equal(at(qr, n - 8, 8), true, 'the dark module');
      let first = 0;
      let second = 0;
      for (let i = 0; i <= 5; i++) first |= +at(qr, i, 8) << i;
      first |= (+at(qr, 7, 8) << 6) | (+at(qr, 8, 8) << 7) | (+at(qr, 8, 7) << 8);
      for (let i = 9; i < 15; i++) first |= +at(qr, 8, 14 - i) << i;
      for (let i = 0; i < 8; i++) second |= +at(qr, 8, n - 1 - i) << i;
      for (let i = 8; i < 15; i++) second |= +at(qr, n - 15 + i, 8) << i;
      assert.equal(first, formatBits(qr.mask));
      assert.equal(second, formatBits(qr.mask));
      if (qr.version >= 7) {
        let a = 0;
        let b = 0;
        for (let i = 0; i < 18; i++) {
          a |= +at(qr, Math.floor(i / 3), n - 11 + (i % 3)) << i;
          b |= +at(qr, n - 11 + (i % 3), Math.floor(i / 3)) << i;
        }
        assert.equal(a, versionBits(qr.version));
        assert.equal(b, versionBits(qr.version));
      }
    });
  }

  it('picks the smallest version that holds the text, and refuses one too long for version 10', () => {
    assert.equal(byteCapacity(1), 14);
    assert.equal(byteCapacity(3), 42);
    assert.equal(byteCapacity(10), 213);
    assert.equal(encodeQr('x'.repeat(42)).version, 3);
    assert.equal(encodeQr('x'.repeat(43)).version, 4);
    assert.equal(encodeQr('x'.repeat(213)).version, 10);
    assert.throws(() => encodeQr('x'.repeat(214)), RangeError);
  });
});
