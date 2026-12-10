<p align="center">
  <img src="app/icon.svg" width="76" alt="Duo logo">
</p>

<h1 align="center">Duo</h1>

<p align="center">
  A private messenger for two people, end-to-end encrypted.<br>
  Plain HTML, CSS and JavaScript: no framework, no build step, no dependencies.
</p>

<p align="center">
  <a href="https://duo-matthias.github.io/duo-app/"><strong>Open the app</strong></a>
</p>

<p align="center">
  <img src="docs/preview.png" alt="Duo screens: a conversation, the safety code check, the conversation profile and the dark theme">
</p>

Text, photos, short videos, voice messages and files, disappearing messages, a
shared 24-hour story, streaks, reactions and a private gallery. The relay never
sees a message in clear: everything is encrypted on the phone before it leaves.
Duo installs on the home screen like a native app. The interface is in French.

## How it works

| Part | Role | Where |
|---|---|---|
| App | Interface and encryption | `app/`, served by GitHub Pages |
| Relay | Stores and forwards content that is already encrypted | Supabase, `supabase/schema.sql` |
| Test relay | Same role on your own computer, for development | `server/relay.py` |

### Encryption

- Each device has its own ECDH P-256 key pair, created and kept on the device.
- The conversation key combines the key exchange between the two devices with
  a shared password chosen together. Reading anything takes both.
- Messages and files use AES-GCM 256 with a random IV, bound to their context.
- Everything stored on the device (keys, gallery, settings, cache) is encrypted
  with a master key, itself protected by the user's passcode.
- Nobody can write until a safety code, compared out loud or side by side, has
  been confirmed.
- WebCrypto only, built into the browser. No home-made cryptography.

### What the relay sees

Identifiers, public keys, timestamps, sizes and how many messages each person
has sent. Never a text, a photo, a nickname or a key.

## Run it locally

1. In `app/config.js`, set `BACKEND` to `'local'`.
2. Start the test relay:

   ```bash
   python server/relay.py
   ```

3. Open http://localhost:8787. To play the second person, open
   http://127.0.0.1:8787 in another tab: each address has its own storage.

Set `BACKEND` back to `'supabase'` before pushing.

Tests:

```bash
python -m unittest discover -s tests
```

This runs the test relay suite. `tests/test_schema.py` installs
`supabase/schema.sql` twice in a throwaway local PostgreSQL and checks the
relay functions; it needs `pip install pgserver` and is skipped otherwise.
`tests/test_supabase.py` runs against the live
Supabase relay: it is skipped unless `DUO_LIVE_TESTS=1` is set, and it only
makes sense before `supabase/lock.sql` has been run.

## Set up the Supabase relay

1. Create a Supabase project.
2. Paste `supabase/schema.sql` into the SQL Editor and run it. The relay then
   accepts a single space. Running the script again later is safe: it never
   reopens the relay.
3. Put the project URL and its *publishable* key in `app/config.js`.
4. To run `tests/test_supabase.py` first, open the relay to test spaces with
   `update duo.config set max_rooms = 40 where id = 1;`. When testing is over,
   run `supabase/lock.sql`: it deletes every space and accepts a single one
   again.

The publishable key is meant to be public. It gives access to no table, only to
the `duo_*` functions, and each of them checks the shared password. The
*secret* key must never appear in this repository.

## Deployment

- `.github/workflows/deploy.yml` publishes `app/` to GitHub Pages on every push
  to `main` that changes it.
- `.github/workflows/keepalive.yml` calls the relay twice a week so that
  Supabase does not pause the free project.

## Project layout

```
app/            the app
  main.js       chat and interface
  crypto.js     all the encryption
  store.js      encrypted storage on the device
  api.js        picks the relay (local or Supabase)
  camera.js     in-app camera, short videos
  editor.js     caption, drawing, filters
supabase/       online relay (SQL)
server/         local test relay
tests/          automated tests for both relays
tools/          icon generation
docs/           images for this README
```

## License

[MIT](LICENSE)
