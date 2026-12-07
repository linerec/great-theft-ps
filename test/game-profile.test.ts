// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { consoleProfile, gta6Profile, validateProfile, type Profile } from '../src/engine/profile.ts';
import { claimTitle, profileForTitle, runningTitleOf } from '../web/game-profile.ts';

const forGame = (make: () => Profile, id: string | null): Profile => {
  const p = make();
  p.game.id = id;
  return p;
};

describe('the game the console is running', () => {
  it('is read from an answer of /api/discover', () => {
    assert.deepEqual(runningTitleOf({ titleId: 'PPSA01234_00', title: 'Some Game' }), { id: 'PPSA01234_00', name: 'Some Game' });
    assert.deepEqual(runningTitleOf({ titleId: 'CUSA00001', title: '  ' }), { id: 'CUSA00001', name: 'CUSA00001' }, 'no name: the id stands for it');
  });

  it('is nothing for a console in rest mode or on its home screen, or for an id this does not trust', () => {
    assert.equal(runningTitleOf({ titleId: '', title: '' }), null);
    assert.equal(runningTitleOf({}), null);
    assert.equal(runningTitleOf(null), null);
    assert.equal(runningTitleOf({ titleId: '../../etc', title: 'x' }), null);
    assert.equal(runningTitleOf({ titleId: 42 }), null);
  });
});

describe('a profile per game', () => {
  it('finds the saved profile that was saved for the game, and none for another game', () => {
    const saved = { 'My GTA': forGame(gta6Profile, 'PPSA01234_00'), Plain: forGame(consoleProfile, null) };
    assert.equal(profileForTitle(saved, 'PPSA01234_00'), 'My GTA');
    assert.equal(profileForTitle(saved, 'PPSA99999_00'), null);
  });

  it('gives a game to one saved profile only: the one saved last for it', () => {
    let saved: Record<string, Profile> = {};
    saved = claimTitle(saved, 'First', forGame(consoleProfile, 'PPSA01234_00'));
    saved = claimTitle(saved, 'Second', forGame(gta6Profile, 'PPSA01234_00'));
    assert.equal(profileForTitle(saved, 'PPSA01234_00'), 'Second');
    assert.equal(saved.First!.game.id, null, 'the other one stays, without the game');
    assert.ok(validateProfile(saved.First).ok);
  });

  it('leaves the others alone when the profile is for no game, or for another one', () => {
    const before = { A: forGame(consoleProfile, 'CUSA00001') };
    const after = claimTitle(before, 'B', forGame(consoleProfile, null));
    assert.equal(after.A!.game.id, 'CUSA00001');
    assert.equal(claimTitle(before, 'C', forGame(consoleProfile, 'CUSA00002')).A!.game.id, 'CUSA00001');
    assert.equal(claimTitle(before, 'A', forGame(consoleProfile, 'CUSA00001')).A!.game.id, 'CUSA00001', 'saving it again under its own name keeps it');
  });
});
