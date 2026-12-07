// SPDX-License-Identifier: AGPL-3.0-only
//
// The owner's view of the server, at the top of Settings → Advanced (GET /api/owner/status; members never see it and the
// server refuses them anyway): what runs and whether an update waits, who plays, today's minutes, the backups with a
// download, the updater's last lines, and the install check (install-check.ts). Read only, except the download, which asks
// for a passphrase in the page.

import { locale, onLang, t } from '../src/i18n/index.ts';
import { installChecks, type ConsoleFact, type RequestFacts } from './install-check.ts';
import { describeHolder, type Holder } from './player-logic.ts';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

interface Status {
  version: { number?: string; commit: string; subject: string; startedAt: string } | null;
  deploy: { supervised: boolean; log: string[]; refused: string[]; waiting: { commit: string; why: string } | null };
  playing: Holder | null;
  people: Array<{ name: string; role: string; usedSeconds: number; allowedMinutes: number | null; remainingSeconds: number | null }> | null;
  backups: { off: 'no-passphrase' | 'weak-passphrase' | null; last: string | null; count: number; keep: number } | null;
  consoles: ConsoleFact[];
  request: RequestFacts;
}

let status: Status | null = null;
/** Did a WebSocket to this page's own address open? null: not tried yet, or still trying. */
let websocket: boolean | null = null;
let shown = false;

const when = (iso: string): string => new Date(iso).toLocaleString(locale(), { dateStyle: 'medium', timeStyle: 'short' });

function row(dl: HTMLElement, label: string, value: string): void {
  const dt = document.createElement('dt');
  dt.textContent = label;
  const dd = document.createElement('dd');
  dd.textContent = value;
  dl.append(dt, dd);
}

/** What the update line says. */
export function describeUpdate(d: Status['deploy']): string {
  if (!d.supervised) return t('Not kept up to date by the updater on this computer.');
  if (d.waiting) return t('A new version ({commit}) waits until nobody is playing.', { commit: d.waiting.commit });
  return t('Nothing waiting.');
}

/** What the backup line says. */
export function describeBackups(b: Status['backups']): string {
  if (!b) return t('Backups are not set up here.');
  if (b.off === 'no-passphrase') return t('No automatic backups: GTP_BACKUP_PASSPHRASE is not set (docs/deploy-nas.md). You can still download one below.');
  if (b.off === 'weak-passphrase') return t('No automatic backups: GTP_BACKUP_PASSPHRASE is shorter than 10 characters.');
  if (!b.last) return t('Automatic backups are on; the first one is written within the hour.');
  return t('Last automatic backup {time} ({count} kept, at most {keep}).', { time: when(b.last), count: b.count, keep: b.keep });
}

function paint(): void {
  if (!status) return;
  const s = status;
  const facts = $<HTMLElement>('ownerFacts');
  facts.replaceChildren();
  row(facts, t('Version'), s.version ? `${s.version.number ?? ''} ${s.version.commit ? `(${s.version.commit})` : ''} · ${t('started {time}', { time: s.version.startedAt ? when(s.version.startedAt) : '-' })}` : '-');
  row(facts, t('Update'), describeUpdate(s.deploy));
  row(facts, t('Playing now'), s.playing ? describeHolder(s.playing) : t('Nobody'));
  row(facts, t('Backups'), describeBackups(s.backups));

  const list = $<HTMLElement>('ownerChecks');
  list.replaceChildren();
  for (const c of installChecks({ request: s.request, consoles: s.consoles, websocket })) {
    const li = document.createElement('li');
    li.dataset.level = c.level;
    const text = document.createElement('span');
    text.textContent = c.text;
    li.append(text);
    if (c.fix) {
      const fix = document.createElement('small');
      fix.className = 'muted';
      fix.textContent = c.fix;
      li.append(fix);
    }
    list.append(li);
  }

  const body = $<HTMLTableSectionElement>('ownerMinutes');
  body.replaceChildren();
  for (const p of s.people ?? []) {
    const tr = document.createElement('tr');
    const cells = [
      p.name,
      t('{minutes} min', { minutes: Math.round(p.usedSeconds / 60) }),
      p.allowedMinutes === null ? t('No limit') : t('{minutes} min', { minutes: p.allowedMinutes }),
      p.remainingSeconds === null ? '-' : t('{minutes} min', { minutes: Math.floor(p.remainingSeconds / 60) }),
    ];
    for (const v of cells) {
      const td = document.createElement('td');
      td.textContent = v;
      tr.append(td);
    }
    body.append(tr);
  }
  $<HTMLElement>('ownerMinutesBox').hidden = !s.people;

  $<HTMLElement>('ownerLog').textContent = s.deploy.log.length ? s.deploy.log.join('\n') : t('(no updater log on this computer)');
  $<HTMLElement>('ownerRefused').textContent = s.deploy.refused.length ? t('Refused commits: {list}', { list: s.deploy.refused.join(', ') }) : '';
}

/** Opens a WebSocket to this page's own address and closes it as soon as it is open: does the proxy let them through? */
function tryWebSocket(): void {
  if (websocket !== null) return;
  let done = false;
  const finish = (ok: boolean): void => {
    if (done) return;
    done = true;
    websocket = ok;
    paint();
  };
  try {
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
    ws.onopen = () => {
      finish(true);
      ws.close(1000, 'install check');
    };
    ws.onerror = () => finish(false);
    setTimeout(() => {
      if (!done) ws.close();
      finish(false);
    }, 6000);
  } catch {
    finish(false);
  }
}

async function refresh(): Promise<void> {
  const res = await fetch('/api/owner/status').catch(() => null);
  if (!res || res.status !== 200) return;
  status = (await res.json()) as Status;
  paint();
  tryWebSocket();
}

/** The download: the passphrase typed in the page encrypts this copy only, and leaves the page with the request. */
async function download(e: Event): Promise<void> {
  e.preventDefault();
  const input = $<HTMLInputElement>('ownerBackupPass');
  const msg = $<HTMLElement>('ownerBackupMsg');
  const passphrase = input.value;
  input.value = '';
  msg.dataset.kind = '';
  msg.textContent = t('Making the backup…');
  const res = await fetch('/api/owner/backup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ passphrase }) }).catch(() => null);
  if (!res || res.status !== 200) {
    msg.dataset.kind = 'err';
    msg.textContent = res?.status === 400 ? t('Use a passphrase of at least 10 characters.') : t('The backup could not be made.');
    return;
  }
  const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? 'gtp-backup.gtpbackup';
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  msg.dataset.kind = 'ok';
  msg.textContent = t('Downloaded {name}. Keep it and the passphrase apart; without the passphrase it cannot be opened.', { name });
}

function show(): void {
  shown = true;
  $<HTMLElement>('ownerStatusHead').hidden = false;
  $<HTMLElement>('ownerStatus').hidden = false;
  $<HTMLButtonElement>('ownerRefresh').addEventListener('click', () => void refresh());
  $<HTMLFormElement>('ownerBackupForm').addEventListener('submit', (e) => void download(e));
  // Asked when Settings opens, not on every page load: it asks the consoles too.
  document.addEventListener('gtp:view', (e) => {
    if ((e as CustomEvent<string>).detail === 'settings') void refresh();
  });
  if (location.hash.startsWith('#settings')) void refresh();
}

onLang(() => {
  if (shown) paint();
});

void (async () => {
  const res = await fetch('/api/me').catch(() => null);
  if (!res) return;
  const me = (await res.json().catch(() => null)) as { accounts?: boolean; user?: { role?: string } } | null;
  // Without logins the person at this page is the owner (the server says the same); with logins, only the owner.
  if (me && (me.accounts === false || me.user?.role === 'owner')) show();
})();
