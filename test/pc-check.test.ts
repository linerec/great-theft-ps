// SPDX-License-Identifier: AGPL-3.0-only
//
// The NeuralScreen guide's check of the PC the page is open on (web/pc-check.ts).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { gpuName, isWindows, neuralScreenCheck, rtxGeneration } from '../web/pc-check.ts';

const angle = (card: string): string => `ANGLE (NVIDIA, NVIDIA GeForce ${card} (0x00002820) Direct3D11 vs_5_0 ps_5_0, D3D11)`;

describe('gpuName', () => {
  it('takes the card out of what Chrome on Windows says', () => {
    assert.equal(gpuName(angle('RTX 4070 Laptop GPU')), 'NVIDIA GeForce RTX 4070 Laptop GPU');
    assert.equal(gpuName('ANGLE (Apple, ANGLE Metal Renderer: Apple M3 Pro, Unspecified Version)'), 'ANGLE Metal Renderer: Apple M3 Pro');
  });
  it('keeps a plain name as it is', () => {
    assert.equal(gpuName('NVIDIA GeForce RTX 5080/PCIe/SSE2'), 'NVIDIA GeForce RTX 5080/PCIe/SSE2');
  });
});

describe('rtxGeneration', () => {
  it('reads the generation of a GeForce card, laptops too', () => {
    assert.equal(rtxGeneration('NVIDIA GeForce RTX 5090'), 50);
    assert.equal(rtxGeneration('NVIDIA GeForce RTX 4060 Laptop GPU'), 40);
    assert.equal(rtxGeneration('NVIDIA GeForce RTX 3080 Ti'), 30);
    assert.equal(rtxGeneration('NVIDIA GeForce RTX 2050'), 20);
  });
  it('does not take a professional card\'s number for a generation', () => {
    assert.equal(rtxGeneration('NVIDIA RTX 6000 Ada Generation'), 40);
    assert.equal(rtxGeneration('NVIDIA RTX A4000'), null);
    assert.equal(rtxGeneration('NVIDIA GeForce GTX 1080'), null);
  });
});

describe('neuralScreenCheck', () => {
  it('says yes on Windows with RTX 50, likely with RTX 40, doubtful with RTX 30', () => {
    assert.equal(neuralScreenCheck('Windows', angle('RTX 5070 Ti')).fit, 'yes');
    assert.equal(neuralScreenCheck('Win32', angle('RTX 4080 SUPER')).fit, 'likely');
    assert.equal(neuralScreenCheck('Windows', angle('RTX 3070')).fit, 'doubtful');
  });
  it('says no off Windows whatever the card, and with older or other cards', () => {
    assert.equal(neuralScreenCheck('macOS', 'ANGLE (Apple, ANGLE Metal Renderer: Apple M3 Pro, Unspecified Version)').fit, 'no');
    assert.equal(neuralScreenCheck('Linux', angle('RTX 5090')).fit, 'no');
    assert.equal(neuralScreenCheck('Windows', angle('RTX 2080')).fit, 'no');
    assert.equal(neuralScreenCheck('Windows', 'ANGLE (AMD, AMD Radeon RX 7900 XTX Direct3D11 vs_5_0 ps_5_0, D3D11)').fit, 'no');
  });
  it('does not take the browser\'s own name for a card (Chrome\'s plain RENDERER, whatever the card is)', () => {
    assert.equal(gpuName('WebKit WebGL'), '');
    assert.equal(neuralScreenCheck('Windows', 'WebKit WebGL').fit, 'unknown');
  });
  it('does not rule out a laptop that draws the page on the processor\'s graphics', () => {
    assert.equal(neuralScreenCheck('Windows', 'ANGLE (Intel, Intel(R) Iris(R) Xe Graphics (0x0000A7A0) Direct3D11 vs_5_0 ps_5_0, D3D11)').fit, 'unknown');
    assert.equal(neuralScreenCheck('Windows', 'ANGLE (AMD, AMD Radeon(TM) 780M Graphics (0x000015BF) Direct3D11 vs_5_0 ps_5_0, D3D11)').fit, 'unknown');
    assert.equal(neuralScreenCheck('Windows', 'ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)').fit, 'unknown');
  });
  it('tells Windows from a Mac that calls itself Darwin', () => {
    assert.deepEqual(['Windows', 'Win32', 'macOS', 'MacIntel', 'Darwin', 'iPhone', 'Linux x86_64'].map(isWindows), [true, true, false, false, false, false, false]);
  });
  it('does not guess when the browser hides the card', () => {
    const c = neuralScreenCheck('Windows', '');
    assert.equal(c.fit, 'unknown');
    assert.match(c.say, /does not say/);
  });
});
