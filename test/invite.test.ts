// SPDX-License-Identifier: AGPL-3.0-only
//
// Handing an invitation over (web/invite.ts): the address, the steps to the home screen in the words of the device, and that
// the hint comes once, only after a password was chosen and not on a page already opened from the home screen.

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { setLang } from '../src/i18n/index.ts';
import { homeDevice, homeScreenSteps, inviteUrl, wantHomeHint } from '../web/invite.ts';

afterEach(() => setLang('en'));

describe('an invitation and the home screen', () => {
  it('puts the code after #invite=, where the page reads it', () => {
    assert.equal(inviteUrl('https://gtp.example.synology.me', 'abc_-1'), 'https://gtp.example.synology.me/#invite=abc_-1');
  });

  it('tells an iPhone, an iPad that says it is a Mac, and an Android phone their own steps', () => {
    const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
    const ipad = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15';
    const android = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36';
    assert.equal(homeDevice(iphone), 'ios');
    assert.equal(homeDevice(ipad, 5), 'ios');
    assert.equal(homeDevice(ipad, 0), 'other', 'a real Mac has no touch screen');
    assert.equal(homeDevice(android), 'android');
    assert.match(homeScreenSteps('ios'), /Share .*Add to Home Screen/);
    assert.match(homeScreenSteps('android'), /Add to Home screen or Install app/);
    setLang('ko');
    assert.match(homeScreenSteps('ios'), /홈 화면에 추가/);
  });

  it('shows the hint once, after a password was chosen, and never on a page opened from the home screen', () => {
    assert.equal(wantHomeHint('pending', false), true);
    assert.equal(wantHomeHint('pending', true), false);
    assert.equal(wantHomeHint('shown', false), false);
    assert.equal(wantHomeHint(null, false), false);
  });
});
