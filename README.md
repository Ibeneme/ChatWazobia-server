# ChatWazobia server

Express + TypeScript + Socket.IO + MongoDB. It handles sign-in by SMS code, contacts, messaging, uploads, translation, speech, the assistant, image creation and call signalling for the ChatWazobia mobile app.

The marketing site that used to sit at the root of this repository is now in `landing-page/`.

## Run it

```bash
npm install
```

```bash
cp .env.example .env
```

Fill in at least the three auth secrets (see below), then:

```bash
npm run dev
```

The server listens on `PORT` (default 1008) and prints the LAN address phones can reach.

To try it with no database installed:

```bash
npm run dev:memory
```

That uses an in-memory MongoDB; data is lost when the server stops.

| Script | What it does |
| --- | --- |
| `npm run dev` | Watch mode |
| `npm run dev:memory` | Watch mode with an in-memory database |
| `npm run build` / `npm start` | Compile to `dist/` and run it |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run smoke` | End-to-end test against a running server |

## Environment variables

All are listed in `.env.example`. `.env` is git-ignored; never commit it.

| Variable | Required | Notes |
| --- | --- | --- |
| `PORT` | no | Default 1008 |
| `MONGO_URI` | production | Empty in development means in-memory. |
| `USE_MEMORY_DB` | no | Forces the built-in development database |
| `CORS_ORIGINS` | production | Comma-separated origins, `*` only in development |
| `PUBLIC_BASE_URL` | no | Public URL used in links to locally stored uploads |
| `JWT_ACCESS_TOKEN_SECRET`, `JWT_REFRESH_TOKEN_SECRET`, `OTP_SECRET` | yes | Generate each with `openssl rand -hex 48` |
| `ACCESS_TOKEN_TTL_SECONDS`, `REFRESH_TOKEN_TTL_SECONDS`, `OTP_TTL_SECONDS`, `OTP_RESEND_COOLDOWN_SECONDS` | no | Lifetimes |
| `OTP_DEV_EXPOSE` | no | Development only: returns the code in the API response |
| `DEFAULT_PHONE_REGION` | no | Country assumed for numbers typed without a country code (default `NG`) |
| `SMS_PROVIDER` | production | `console`, `twilio` or `termii` |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM` | with twilio | |
| `TERMII_API_KEY`, `TERMII_SENDER_ID` | with termii | |
| `OPENAI_API_KEY` | for AI features | Stays on the server; the app never sees it |
| `OPENAI_TEXT_MODEL`, `OPENAI_TRANSCRIPTION_MODEL`, `OPENAI_TTS_MODEL`, `OPENAI_TTS_VOICE`, `OPENAI_IMAGE_MODEL` | no | Model choices |
| `B2_KEY_ID`, `B2_APPLICATION_KEY`, `B2_BUCKET_ID`, `B2_BUCKET_NAME` | production | See "Backblaze B2 storage" |
| `TURN_URLS`, `TURN_USERNAME`, `TURN_CREDENTIAL` | for calls across networks | Comma-separated TURN URLs |
| `EMAIL_USER`, `EMAIL_PASS`, `JWT_SECRET`, `ADMIN_REGISTRATION_KEY` | landing page only | Waitlist and admin routes |

With `SMS_PROVIDER=console` the verification code is printed in the server log instead of being sent.

## Backblaze B2 storage

Uploads (voice notes, chat images, avatars, AI images, spoken translations) go to Backblaze B2 when all four `B2_*` variables are set. With none of them set, files are written to `./uploads` on disk, which is fine for development only. Setting only some of them stops the server at startup.

The server talks to B2's native API with Node's `fetch`, so no SDK is installed. It authorizes with the application key, uploads with a SHA-1 checksum and fetches a new upload URL (with backoff) when B2 asks it to.

1. In the Backblaze console open **B2 Cloud Storage → Buckets** and create a bucket, or use an existing one. Note its **Bucket ID** and **Bucket Name**.
2. Open **Application Keys → Add a New Application Key**, restrict it to that bucket with **Read and Write** access, and copy the **keyID** and **applicationKey**. B2 shows the application key only once.
3. Put the four values in `.env` (git-ignored):

```
B2_KEY_ID=<keyID>
B2_APPLICATION_KEY=<applicationKey>
B2_BUCKET_ID=<bucket id>
B2_BUCKET_NAME=<bucket name>
```

4. Restart the server. The log should say `Uploads are stored in Backblaze B2 bucket <name>.` and `GET /health` should report `"storage":"b2"`.

The links the app receives are `https://f<NNN>.backblazeb2.com/file/<bucket>/<path>`. They open without a token only when the bucket is **Public**; every object name contains a random UUID, so links cannot be guessed, but anyone holding one can open the file. For a **Private** bucket the server can still read and delete files, but the app could not display them without signed download links.

Files are stored under `voice/<userId>/`, `image/<userId>/`, `avatar/<userId>/`, `creations/<userId>/` (AI images) and `speech/<conversation>/` (spoken translations).

## REST API

Every route except sign-in, refresh and `/health` needs `Authorization: Bearer <access token>`. Responses are `{ success, data, code, message }`.

| Area | Routes |
| --- | --- |
| Health | `GET /health` |
| Auth `/api/auth` | `POST /send-otp`, `POST /resend-otp`, `POST /verify-otp`, `POST /refresh-token`, `POST /logout`, `GET /me`, `PUT /update` |
| Contacts `/api/contacts` | `GET /:userId` (list, re-matched against registered users), `POST /` (sync device contacts), `POST /manual` (add by name and number), `DELETE /manual/:recordID` |
| Messages `/api/messages` | `GET /conversations`, `POST /conversations/direct`, `GET /get-messages/:messagesArrayID`, `POST /:messageId/translate`, `POST /:messageId/speech` |
| Uploads `/api/uploads` | `POST /` multipart: `kind` = `image`, `voice` or `avatar`, plus `file` |
| Calls `/api/calls` | `GET /` (history), `GET /ice-servers` |
| AI `/api/ai` | `POST /translate`, `GET`/`POST`/`DELETE /assistant`, `GET /images`, `POST /images/generate`, `POST /images/edit`, `DELETE /images/:id` |
| Landing page | `POST /api/waitlist/subscribe`, `POST /api/admin/register`, `POST /api/admin/login`, `PUT /api/admin/update-password` |

Contacts added through `POST /manual` get a `recordID` starting with `manual:`. A device sync replaces device contacts but keeps manual ones.

## Socket.IO events

Connect with `auth: { token: <access token> }`, websocket transport. Types for every payload are in `src/types/shared.ts` (the app has an identical copy).

Client → server: `updateContacts`, `joinGroup`, `leaveGroup`, `sendMessage`, `editMessage`, `deleteMessage`, `reactToMessage`, `translateMessage`, `markDelivered`, `markRead`, `typing`, `getPresence`, `call:initiate`, `call:accept`, `call:reject`, `call:cancel`, `call:end`, `call:signal`, `call:media`.

Server → client: `contactsUpdated`, `newMessage`, `messageDeleted`, `messageStatus`, `conversationUpdated`, `typing`, `presence`, `userUpdated`, `call:incoming`, `call:ringing`, `call:accepted`, `call:ended`, `call:signal`, `call:media`.

`call:signal` relays WebRTC offers, answers and ICE candidates between the two phones; media never passes through this server.

## Calls and TURN

`GET /api/calls/ice-servers` returns public STUN servers plus the TURN relay from `TURN_URLS`, `TURN_USERNAME` and `TURN_CREDENTIAL`. Without a TURN relay, calls work on the same network and across most home networks but fail behind strict NATs and many mobile carriers. Use a hosted TURN service or run coturn.

## Smoke test

Start a throwaway server:

```bash
USE_MEMORY_DB=true OTP_DEV_EXPOSE=true OTP_RESEND_COOLDOWN_SECONDS=0 npm run dev
```

Then, in another terminal:

```bash
BASE_URL=http://localhost:1008 npm run smoke
```

It signs up two users and exercises auth, contacts, messaging, reactions, edits, deletes, receipts, uploads, call signalling and, when `OPENAI_API_KEY` is set, translation, speech and the assistant. Pass `VOICE_FILE=/path/to/note.m4a` to include transcription and `TEST_IMAGES=true` to include image creation (slow, and it costs money).

## Scripted peer

To chat with the app without a second phone, run a peer that messages the number signed in on the app. The server must be running with `OTP_DEV_EXPOSE=true`.

```bash
BASE_URL=http://localhost:1008 TARGET_PHONE=+2348011112222 npx tsx scripts/peer.ts
```

The peer signs in as "Ada Obi" (`PEER_PHONE`, default `+2348033334444`), sends an opening message, and reacts and replies to whatever the app sends. Add `VOICE_FILE=/path/to/note.m4a` to have it send a voice note too.

## Security notes

- Secrets belong in `.env` only. Earlier history of this repository contained a committed `.env` and a hard-coded API key; rotate anything that was ever committed.
- Rate limits apply to the whole API and more tightly to the OTP routes.
- Set `CORS_ORIGINS` to real origins and `OTP_DEV_EXPOSE=false` in production.
