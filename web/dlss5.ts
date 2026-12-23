// SPDX-License-Identifier: AGPL-3.0-only
//
// "DLSS 5" in the list of picture enhancements. A page cannot run DLSS: it needs the game's own motion vectors and NVIDIA's
// SDK, and no browser offers either. What can be done from here is to start NeuralScreen, a Windows program by someone else
// that lays DLSS 5's neural rendering over the whole screen of the PC the page is open on (docs/stream-research.md).
//
// A page starts a program through a link of its own kind (gtp-dlss5:), which the PC has to know. The setup file below,
// run once in NeuralScreen's folder, tells it: one entry in the registry of the Windows user. The link carries nothing the
// program would read: its command line has no "%1", and NeuralScreen's launcher does not look at what it is given
// (native/launcher.cpp, read 2026-12-23). So the worst another page can do with the link is to open NeuralScreen, and the
// browser asks first. Written from the documentation; **not yet run on a Windows PC**.

export const DLSS5_SCHEME = 'gtp-dlss5';
export const SETUP_FILE_NAME = 'gtp-dlss5-setup.cmd';

/**
 * The setup file. Plain ASCII with Windows line ends, as cmd.exe wants it. The folder's name is put in by delayed expansion
 * (!NS!), after the line has been read, so that a "&" or a bracket in it is a letter like any other.
 */
export function setupFile(): string {
  return [
    '@echo off',
    'rem SPDX-License-Identifier: AGPL-3.0-only',
    'rem Great Theft P.S: lets its page start NeuralScreen on this PC.',
    'rem It adds one registry entry for this Windows user. It downloads nothing and changes nothing else.',
    'setlocal DisableDelayedExpansion',
    'set "NS=%~dp0NeuralScreen.exe"',
    `set "KEY=HKCU\\Software\\Classes\\${DLSS5_SCHEME}"`,
    'setlocal EnableDelayedExpansion',
    'reg query "%KEY%" >nul 2>nul',
    'if errorlevel 1 goto add',
    'echo This PC is set up already.',
    'choice /c UR /n /m "Press U to set it up again for this folder, or R to remove it: "',
    'if errorlevel 2 goto remove',
    ':add',
    'if not exist "!NS!" goto missing',
    'reg add "%KEY%" /ve /d "URL:NeuralScreen (DLSS 5)" /f >nul || goto failed',
    'reg add "%KEY%" /v "URL Protocol" /d "" /f >nul || goto failed',
    'reg add "%KEY%\\shell\\open\\command" /ve /d "\\"!NS!\\"" /f >nul || goto failed',
    'echo Done. Go back to the page and choose DLSS 5 under Picture enhancement.',
    'goto end',
    ':remove',
    'reg delete "%KEY%" /f >nul || goto failed',
    'echo Removed. The page can no longer start NeuralScreen.',
    'goto end',
    ':missing',
    'echo NeuralScreen.exe is not in this folder. Put this file next to it and run it again.',
    'goto end',
    ':failed',
    'echo Windows did not let the registry entry be changed.',
    ':end',
    'pause',
    '',
  ].join('\r\n');
}

/** Hands the setup file to the browser's downloads. */
export function saveSetupFile(): void {
  const url = URL.createObjectURL(new Blob([setupFile()], { type: 'application/octet-stream' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = SETUP_FILE_NAME;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** How long the browser's question, or the program, has to take the focus from the page. */
export const OPEN_WAIT_MS = 2500;

/**
 * Asks the browser to start NeuralScreen. A browser does not tell a page whether a program knows the link, so this looks at
 * whether the page lost the focus: to the browser's question, or to the program. False means only "nothing seen yet": a
 * browser told to always allow the link asks nothing, and the program takes some seconds to show itself.
 */
export function startNeuralScreen(waitMs = OPEN_WAIT_MS): Promise<boolean> {
  return new Promise((resolve) => {
    const done = (opened: boolean): void => {
      clearTimeout(timer);
      window.removeEventListener('blur', onBlur);
      resolve(opened);
    };
    const onBlur = (): void => done(true);
    const timer = setTimeout(() => done(false), waitMs);
    window.addEventListener('blur', onBlur);
    const a = document.createElement('a');
    a.href = `${DLSS5_SCHEME}:start`;
    // Firefox may put an error page in the page's place for a link it does not know, which would end the game: a tab of its own.
    if (/firefox/i.test(navigator.userAgent)) a.target = '_blank';
    a.click();
  });
}
