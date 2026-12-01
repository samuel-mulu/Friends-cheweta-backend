# Live voice (LiveKit) on our VPS — step by step

Players in a match can talk to each other (audio only). The voice itself goes
through **LiveKit**, a free, ready-made voice server we run on our own VPS next
to the API, admin and database. Our backend only hands each player a "ticket"
(token) for their match's voice room.

```
Phone A ──voice──► LiveKit (voice.friendschewata.io) ──► Phone B, C, D
          ▲
          └─ ticket from our API (voice:ticket), only for players of that match
```

Nothing that already runs changes: LiveKit is one Docker container and one new
nginx site on its own subdomain. To undo everything: `docker rm -f livekit` and
remove the nginx site.

You need: SSH access to the VPS, Docker, nginx, certbot (already used for the API).

---

## Step 1 — DNS

In your domain's DNS add an **A record**:

| Name | Type | Value |
|---|---|---|
| `voice` | A | the VPS IP (same as `api`) |

Wait until `ping voice.friendschewata.io` shows the VPS IP (usually minutes).

## Step 2 — Make the key and secret

On the VPS:

```bash
docker run --rm livekit/livekit-server generate-keys
```

It prints an **API Key** and an **API Secret**. Keep them; you need them in
steps 3 and 7. Never put them in git.

## Step 3 — The config file

```bash
sudo mkdir -p /opt/livekit
sudo nano /opt/livekit/livekit.yaml
```

Paste the content of `livekit.yaml.example` (this folder) and replace
`YOUR_API_KEY: YOUR_API_SECRET` with your key and secret from step 2, e.g.

```yaml
keys:
  APIabc123: xyzLongSecret...
```

## Step 4 — Start LiveKit

```bash
docker run -d --name livekit --restart unless-stopped --network host \
  -v /opt/livekit/livekit.yaml:/livekit.yaml \
  livekit/livekit-server --config /livekit.yaml
```

Check it runs: `docker logs livekit` — the last lines should say it is
listening (no errors). It starts again by itself after a reboot.

## Step 5 — nginx and HTTPS

```bash
sudo nano /etc/nginx/sites-available/voice      # paste nginx-voice.conf (this folder)
sudo ln -s /etc/nginx/sites-available/voice /etc/nginx/sites-enabled/voice
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d voice.friendschewata.io
```

Check: open `https://voice.friendschewata.io` in a browser — it should show `OK`.

## Step 6 — Firewall

Open only these two (in `ufw` **and** in Hostinger's panel → VPS → Firewall):

```bash
sudo ufw allow 7881/tcp
sudo ufw allow 7882/udp
```

Do **not** open 7880 (nginx talks to it locally).

## Step 7 — Tell the backend

In the backend `.env` on the VPS:

```
LIVEKIT_URL=wss://voice.friendschewata.io
LIVEKIT_API_KEY=APIabc123
LIVEKIT_API_SECRET=xyzLongSecret...
```

Restart the backend (the same way you restart it after a deploy). Without these
three values voice stays off and the app hides it — nothing breaks.

## Step 8 — Try it

1. Two phones with the new app, both signed in, start a 1v1 match.
2. Tap the **mic** on one phone, allow the microphone, speak — the other phone
   hears it and shows a green speaking mark next to the name.
3. Admin → **Voice chat** turns voice on/off per game (3–4 player Ludo rooms
   are off by default).

---

## If something does not work

| Problem | Check |
|---|---|
| `https://voice…` does not open | DNS (step 1), `sudo nginx -t`, certbot (step 5) |
| App says voice is not set up | The three `.env` values (step 7) and that the backend was restarted |
| Connects but nobody hears anything | Firewall ports 7881/tcp and 7882/udp (step 6), both in ufw and the Hostinger panel |
| `docker logs livekit` shows `"state": "failed"` with `requestsReceived: 0`, then `JOIN_TIMEOUT` | The phones' voice traffic never reaches the server: open **7882/udp** (and 7881/tcp) in the Hostinger panel firewall **and** ufw |
| Works on Wi-Fi but not on **mobile data** (the phone's `"network": "cellular"`, `requestsReceived: 0`) | The mobile network blocks 7881/7882: turn on the relay on UDP 443 (`turn:` in `livekit.yaml.example`), `sudo ufw allow 443/udp`, `docker restart livekit` |
| Many `172.16.x.x` / `veth…` addresses in the log | Add `interfaces: includes: [eth0]` under `rtc:` (see `livekit.yaml.example`), then `docker restart livekit` |
| `docker logs livekit` shows a key error | The `keys:` line in `/opt/livekit/livekit.yaml` (step 3) |

Useful: `docker logs -f livekit` (live log), `docker stats livekit` (CPU/RAM),
`docker restart livekit`.

## Later (only if needed)

- Players on very strict networks (some offices, hotels) may need LiveKit's
  built-in TURN on port 443 with its own subdomain — a config change only.
- Lots of voice traffic: move LiveKit to its own small VPS and point the
  `voice` DNS record there. The app does not change.
