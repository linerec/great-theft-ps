// SPDX-License-Identifier: AGPL-3.0-only
//
// The setup file that lets the page start NeuralScreen (web/dlss5.ts). It cannot be run here (it is for cmd.exe): what is
// checked is what would go wrong quietly on the PC, and that it keeps to what the page says it does.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { DLSS5_SCHEME, setupFile } from '../web/dlss5.ts';

const file = setupFile();
const lines = file.split('\r\n');

describe('the DLSS 5 setup file', () => {
  it('is plain ASCII with Windows line ends: cmd.exe misreads anything else', () => {
    assert.match(file, /^[\x20-\x7e\r\n]*$/);
    assert.equal(file.replaceAll('\r\n', '').includes('\n'), false);
  });

  it('jumps only to places that are there', () => {
    const labels = new Set(lines.filter((l) => l.startsWith(':')).map((l) => l.slice(1)));
    const jumps = [...file.matchAll(/\bgoto (\w+)/g)].map((m) => m[1]!);
    assert.ok(jumps.length >= 6);
    for (const j of jumps) assert.ok(labels.has(j), `goto ${j}`);
  });

  it('touches one key of the Windows user and nothing of the machine, and fetches nothing', () => {
    assert.ok(lines.includes(`set "KEY=HKCU\\Software\\Classes\\${DLSS5_SCHEME}"`));
    for (const l of lines.filter((x) => x.startsWith('reg '))) assert.match(l, /^reg (query|add|delete) "%KEY%/, l);
    assert.doesNotMatch(file, /HKLM|HKEY_LOCAL_MACHINE|powershell|curl|bitsadmin|certutil|https?:|runas/i);
  });

  it('starts the program by its full, quoted name and hands it nothing from the link', () => {
    const command = lines.find((l) => l.includes('shell\\open\\command'))!;
    assert.ok(command.includes('/d "\\"!NS!\\""'), command);
    assert.doesNotMatch(file, /%[1L*]/i, 'nothing from the link reaches a command line');
    assert.ok(lines.includes('set "NS=%~dp0NeuralScreen.exe"'));
  });

  it('reads the folder\'s name with delayed expansion off, so that a "!" in it stays', () => {
    const at = (l: string): number => lines.indexOf(l);
    assert.ok(at('setlocal DisableDelayedExpansion') < at('set "NS=%~dp0NeuralScreen.exe"'));
    assert.ok(at('set "NS=%~dp0NeuralScreen.exe"') < at('setlocal EnableDelayedExpansion'));
    for (const l of lines.filter((x) => /^(echo|choice)/.test(x))) assert.doesNotMatch(l, /!/, l);
  });

  it('can be taken back', () => {
    assert.ok(lines.includes('reg delete "%KEY%" /f >nul || goto failed'));
  });
});
