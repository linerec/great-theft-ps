# Running the bridge on a server at home (a NAS or a small PC)

The bridge is the part that talks to the console. Run on a computer that is always on, in the same network as the
console, it lets the family open **one address from anywhere** (a phone on mobile data, a laptop at a hotel), log in, and
play. Nothing else has to be started.

What the server needs: Docker (on a Synology: *Container Manager*), a name that reaches it from outside with HTTPS
(a reverse proxy, see below), and the console in the same home network.

## What runs

`deploy/compose.yaml` runs the stock `node:24-bookworm` image. It builds nothing: it clones this repository into a
folder, and `tools/supervise.mjs` keeps the bridge running from it and takes new versions by itself:

- every minute it asks git for the head of `main`;
- a newer commit is checked out **on the side**, started on another port with an empty home folder, and its page is
  asked for. Only if that works, and **nobody is playing**, is the running copy moved to it and restarted (a few
  seconds). A stream is never cut for an update; it waits;
- a commit that does not start is written to `bad-commits.txt` and left alone until `main` moves on; the old version
  keeps running. `deploy.log` (next to it) says what happened and why.

So the way to work is: push to `main`, and about a minute later the server runs it. The page's bottom line and `GET /api/version` say which
version runs (`0.2.<number of commits>`, then the commit and when it started): if the number is the one that was
announced, the update arrived.

## Setting it up

1. Copy `deploy/compose.yaml` to a folder on the server (it makes `data/` and `app/` next to itself), set `TZ`,
   `GTP_TIMEZONE` and the name after `--trust-host`, and start it. On a Synology: Container Manager → Project → Create,
   paste the file.
2. **First start.** With no people yet, the bridge invites the owner and prints the link in the container's log:
   `FIRST START: open one of these ...  https://<your name>/#invite=...`. Open it and choose the owner's password in
   the page. The link works once, for 48 hours. (Nobody ever types a password for somebody else.)
3. **Reverse proxy (HTTPS).** A browser decodes video only on a secure page, so the address must be `https://`. In
   Synology DSM: Control Panel → Login Portal → Advanced → Reverse Proxy → Create. Source: HTTPS, your name, port 443.
   Destination: HTTP, `localhost`, port 8788. In *Custom Header* add the WebSocket headers (the *WebSocket* preset), and
   `X-Real-IP` = `$remote_addr`. The name needs a certificate (DSM can get one from Let's Encrypt for a
   `synology.me` name). Open ports 80 and 443 on the router to the server.

   *A short address with no port.* A Synology DDNS name also answers to everything under it
   (`ps5.<name>.synology.me`). If DSM already holds the wildcard certificate for the name (*Control Panel → Security →
   Certificate*: its subject alternative names list `*.<name>.synology.me`), make the rule's source hostname that
   subdomain on port 443, then open *Certificate → Settings*, find the new rule in the list and give it the wildcard
   certificate (DSM restarts its web services for a few seconds). Add the subdomain to the container as a second
   `--trust-host` (the flag may be repeated; a port is ignored). Without the wildcard certificate a subdomain shows a
   certificate warning, and the same name on an odd port (for example 8788 with the base name) is the way around it.

   *People who type `http://`.* Port 80 of that name otherwise lands on DSM's own "Welcome to Web Station" page, which
   looks like the address is broken. Add a second rule with the same source name, but HTTP and port 80, and the same
   destination and headers (`X-Forwarded-Proto` = `$scheme` is the one that matters). The bridge answers those requests
   with a redirect to the `https://` address of the same page and never serves anything over plain HTTP, so a password is
   not typed in the open. It only does that for a name given with `--trust-host`.
4. **Move the console registration here** (once; never register twice): on a computer that has it,
   `GTP_PASSPHRASE=<a long random phrase> npm run consoles -- export consoles.gtpbackup`, serve the file for a minute
   on the home network (`python3 -m http.server 8099` in its folder), and give the container `GTP_IMPORT_URL` and the same
   `GTP_PASSPHRASE` for one start. It imports the copy, writes a marker so that it does not do it twice, and logs it.
   Remove both variables afterwards and delete the copy.
5. **Inside the house** the same address should not go out to the internet and back. In the router's local DNS
   (Verizon: Network settings → DNS server → Add DNS entry) make the name point at the server's address; the same
   HTTPS address then reaches it directly, which is steadier and faster. Some routers (the Verizon one included) keep
   **one name per IP address** in that table: a second entry for the same server address replaces the first, so give
   the name people actually use to play.

## People

Log in as the owner, then **Manage users** (in the account menu in the header): invite someone with a name and minutes per day; they get
a link (with a QR code for a phone's camera, and the phone's Share sheet where the browser has one) and choose their own
password. After that the page tells them once how to put it on the home screen (on an iPhone the copy on the home screen
keeps its own login, so it may ask for the password once more). The owner has no limit. A member's play time is counted
from the moment the picture starts, shown in their header, and the stream ends when it runs out (a day ends at midnight in
`GTP_TIMEZONE`). Members cannot register consoles, change measurements or manage people. The files are in
`data/accounts/` (hashes only).

The owner's finer controls, in the same window, per member:

- **+15 min / +30 min**: extra minutes for today only. They count at once, also during a game, and are gone at midnight.
- **Weekend and hours**: one-click schedules (*Weekdays 30 min, weekend 2 h*, *Weekdays 1 h, weekend 3 h*, *Weekdays 2 h,
  weekend 4 h*) that fill in the minutes per day and the weekend's (*Save* keeps them, the minutes per day included); other minutes on Saturdays and Sundays (empty: the same as other days), and the hours in which the
  member may *start* playing (for example 16:00 to 21:00; `to` before `from` goes past midnight). Outside them the game does
  not start and the page says when it may. A game that is running is not stopped when the hours end, unless **End a
  running game when the hours end** is ticked (bedtime; off by default): then the game gets the same warnings as for
  minutes running out (10, 5 and 1 min before) and ends at the end of the hours, and the time left the member sees is
  the smaller of their minutes and the time until bedtime.
- **Last 7 days**: under the list, the minutes each person played on each of the last seven days and the week's total
  (from the per-day record in `usage.json`, which keeps 40 days; days before it existed show as nothing played).
- **Requests**: a member can press *Ask for more time* in their account menu. The owner sees a badge on the account button
  and the request at the top of the window, and answers with +15 / +30 or *Dismiss*. Asking gives nothing by itself.

- **Notifications**: in the account menu, *Turn on notifications on this device* (on an iPhone or iPad only in the copy
  on the home screen, iOS 16.4 or later). The owner's devices then show a member's request for more time, and tapping it
  opens the requests; a member's devices are told when they get more time. *Send a test notification* checks it. The
  server sends them itself (Web Push with its own key, kept in `data/accounts/push.json`), only to the push services of
  Apple, Google, Mozilla and Microsoft, so the container needs to reach the internet over HTTPS.
- **Logins and plays** (button in each person's row): every browser the person is logged in on, with the kind of
  browser and device, when it logged in and was last used, and from which address (marked *same place as you now*,
  *home network* or *somewhere else*); each with a *Log out* button, and *Log out everywhere*. Below it, the games of the
  last 40 days with start, length, browser and address. Recorded from version 0.2.155 on; older logins show "before this
  was recorded". The browser name comes from what the browser says about itself, so it is a hint. To keep someone out
  who knows a password, make a new invite link for that person: it sets a new password and logs out every browser.

All of it is kept in `data/accounts/` (`accounts.json`, `family.json` for today's extra minutes and the requests, `sessions.json` for the logins, `plays.json` for the games played and `push.json` for notifications);
files written by an older version are read as "the same minutes every day, at any time".

Somebody who finds the console taken is told who plays, since when, and how many minutes that person has left.

Wrong logins are slowed down per address and per name. Behind the proxy the address is the one `X-Real-IP` gives.

## Backups

The registration (the keys the PS5 gave this server) and the accounts cannot be made again without the console and the
family, so keep copies:

- **Every day, by itself**, when the container has `GTP_BACKUP_PASSPHRASE` (at least 10 characters; add it under
  `environment:` in `compose.yaml`): an encrypted copy in `data/backups/gtp-backup-<day>.gtpbackup`, the newest 7 kept. It is
  not written while somebody plays (it waits for the next hour). Without the variable there are no automatic copies, and the
  owner's status view says so: nothing unencrypted is ever written. Keep the passphrase somewhere else than the server.
- **By hand, from the page**: Settings → Advanced → *Download a backup* (owner only). The passphrase is typed in the page
  for that copy only.

A copy is the same kind of file as `npm run consoles -- export` writes (scrypt and AES-256-GCM), with the accounts added. To
restore it on a new server, with the copy and its passphrase, in the app folder with `GTP_HOME` pointing at the data:

```sh
GTP_HOME=./data GTP_PASSPHRASE='<passphrase>' npm run consoles -- import gtp-backup-2026-12-07.gtpbackup
GTP_HOME=./data GTP_PASSPHRASE='<passphrase>' npm run consoles -- import-accounts gtp-backup-2026-12-07.gtpbackup
```

The first adds the console registrations, the second the accounts (refused if accounts are already set up there; add
`--force` to replace them). Then restart the container. Everybody logs in again: sessions are not in a copy. In a
container: `docker exec -it gtp sh -c 'cd /app && GTP_HOME=/data npm run consoles -- import-accounts /data/<file>'`.

## The owner's status view

Settings → Advanced, for the owner only (the server refuses everybody else): the running version and whether a newer one
waits (and why: somebody is playing), the last lines of `deploy.log` and the refused commits, whether the console answers,
who plays now, today's minutes of each person, and the last backup. It only reads; the updater is not touched.

Under it, an **install check** from the owner's own request: did the page come over HTTPS (`X-Forwarded-Proto`), does the
proxy send `X-Real-IP`, does a WebSocket get through, is the name one given with `--trust-host`, does the console answer,
can it be woken from rest mode. Each amber line says the fix and the step above. Open the page under its HTTPS name for the
check to mean anything (opened on the server itself, the proxy is not in the way).

## Rolling back, and looking

- `data/deploy.log`: every update, and why one was refused (also in the owner's status view).
- To stay on an older version: `git -C app reset --hard <commit>` and add the newer commits to `data/bad-commits.txt`
  (one hash per line), or stop the project.
- To update by hand: restart the container; it keeps the code that is there.
- Back up `data/`: it holds the console registration and the accounts. Treat it as a secret (see Backups above).

## What this does to the network

Only HTTPS on the name you chose is reachable from outside (through the proxy). The bridge itself listens on the
server's loopback address; the proxy is what talks to it. The console is reached from the server on the home network
(UDP 9302 to wake, TCP 9295 and UDP 9296 for the session), and from nothing else.
