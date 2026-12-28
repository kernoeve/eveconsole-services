# EVE Console services

The server behind the online services in [EVE Console](https://github.com/kernoeve/EveConsole): signing in with an EVE character, comments on items and places, shared articles, fits and layouts, articles in folders to browse, chat, connecting the phone app to EVE Console from anywhere, and hosting images so a Slack incoming webhook can show them.

eveconsole.com runs one that is open to everyone. A corporation or an alliance can run its own, for its members only, and nothing on it goes through eveconsole.com. See [Running your own](#running-your-own).

There is no website here: EVE Console is what shows it all. It is a Cloudflare Worker with D1 for the records, R2 for the images and Durable Objects for live chat and for phones, and also runs [in a container](#in-a-container) on any computer, with a SQLite file and a folder in their place.

| eveconsole.com's address | What it does |
|---|---|
| `api.eveconsole.com` | The calls below |
| `img.eveconsole.com` | Serves stored images and nothing else |

A server can also have one address for both.

## Signing in

Signing in is optional in the app, and the services are unavailable until it is done. It belongs to the app's database, not to one machine: every client on that database shares one character and one key.

1. The app runs the EVE sign-in itself, with PKCE, using an EVE application that has no scopes.
   Each server has an application of its own, since EVE's tokens belong to the one that asked; `GET /v1/server` says which.
2. It sends the access token to `POST /v1/auth/eve`. The token is checked against EVE's published keys and thrown away. A token issued to another application, or one carrying scopes, is refused.
3. The answer holds a key. It stands for that character until signed out, and only its hash is stored here. It has no end date. When a character has changed hands, the new owner's first sign-in ends every key the old one had.

Every other call sends `Authorization: Bearer <key>`.

## Who may sign in, and who runs it

A server is open to every EVE character when `SIGN_IN` is `everyone`. ⚠️ With anything else, or nothing, only its **members** may sign in, so a setting left out never opens one.

Members, **admins** and any group of your own are lists of characters, corporations and alliances.

- **A corporation on a list means whoever is in it now,** from EVE's public list, asked again at most once an hour. Somebody who leaves is refused within the hour, on a key they already have too. The key works again if they come back.
- **While EVE is down,** the last answer counts for up to a day.
- **Admins are characters, never a corporation:** otherwise whoever was let into it would run the server.
- `ADMIN_CHARACTERS` names characters that are always admins, so nobody can lock the owner out.

Admins make the folders and the groups, move articles, and can make the [admin calls](#admin-calls).

## Folders

Articles, and links to articles on other sites, can be put in a tree of folders to browse. One that is in no folder is still found by searching, and on what it is about.

- **Only admins make folders,** and each says who may add to it: `everyone`, `groups` it names, or `admins`. One that says nothing goes by the folder above.
- **The root is for admins,** always.
- **`sharedEdit`** lets whoever may add to a folder also change what others put there, like a wiki. Without it only its author changes an article. Every version is kept, with who wrote it.
- **Everyone who may use the server can read every folder.** The rules are about adding.
- Only an empty folder can be deleted, so no article goes with one.

## Links

A link is an article on another site: its address, a title and a few words. The page is never fetched or copied; its own site serves it to whoever opens it. A link can carry the site's icon, which the app reads from the site and sends with it. The address must be a page on the web, not a number or a machine on a network.

## Calls

[openapi.yaml](openapi.yaml) describes every call the app makes, and the tests hold every answer to it. In short:

| Call | What it does |
|---|---|
| `GET /v1/server` | What this server is: `name`, `version`, `eveClientId`, and whether it is `open`. Needs no key |
| `POST /v1/auth/eve` `{"accessToken": "…"}` | Signs in. Answers `key`, `character`, `limits`, `usage` |
| `POST /v1/auth/sign-out` | Ends this key. The character's images stay |
| `GET /v1/me` | `character`, `admin`, `limits`, `usage` |
| `POST /v1/images?expiresInDays=30` | Uploads the request body. Answers `201` with the image's fields below and `usage` |
| `GET /v1/images?limit=100&cursor=…` | This character's active images, newest first, with `nextCursor`, `limits`, `usage` |
| `POST /v1/images/delete` `{"ids": ["…"]}` | Deletes up to 90 of this character's images. Answers `deleted`, `notFound`, `usage` |
| `POST /v1/presence` `{"version": "…"}` | Says the app is running. Answers `nextInSeconds` |
| `GET /v1/subjects/{kind}` | Every subject of a kind that has anything, with how many comments and documents |
| `GET /v1/comments?subject=type:587` | The comments on one subject, newest first |
| `POST /v1/comments`, `PUT` and `DELETE /v1/comments/{id}` | Posts, changes and removes the character's own |
| `GET /v1/documents?type=&subject=&author=&tag=&q=&folder=&browsable=` | Shared articles, fits, layouts and links, without their text |
| `GET`, `PUT`, `DELETE /v1/documents/{id}`, `POST /v1/documents` | One document with its text, and the character's own |
| `PUT /v1/documents/{id}/folder` `{"folderId": "…"}` | Moves it, or takes it out of the folders with `null`. Its author or an admin |
| `PUT /v1/documents/{id}/icon` `{"icon": "…"}` | Sets the small PNG a link is listed with, in base64, or takes it away with `null` |
| `GET /v1/folders` | The whole tree, and what the caller may do in each |
| `POST /v1/folders`, `PUT` and `DELETE /v1/folders/{id}` | Makes, changes and deletes a folder. Admins |
| `GET`, `POST /v1/groups`, `PUT` and `DELETE /v1/groups/{id}` | The lists of who may sign in, who runs it, and who may add to a folder. Admins |
| `PUT /v1/content/{id}/reactions` `{"emoji": "👍", "on": true}` | Puts an emoji to a comment or a document, or takes the character's own back. Answers `reactions` |
| `POST /v1/content/{id}/report` | Puts somebody else's comment or document in the review queue |
| `GET /v1/chat`, `/v1/chat/changes`, `/v1/chat/socket`, `/v1/chat/threads`, `/v1/chat/people` | See [Chat](#chat) |
| `GET`, `POST /v1/chat/channels/{id}/messages`, `PUT …/read`, `POST …/typing` | A channel's messages, or a direct conversation's |
| `PUT`, `DELETE /v1/chat/messages/{id}`, `PUT …/reactions`, `PUT …/read`, `POST …/report` | One message |
| `POST /v1/chat/directs`, `GET /v1/chat/blocks`, `PUT /v1/chat/blocks/{id}` | Direct messages, and whom to take none from |
| `POST /v1/chat/images`, `GET /v1/chat/images/{id}` | Pictures in messages |
| `GET`, `PUT /v1/chat/mutes` | Who may not post. Moderators and admins |
| `PUT /v1/chat/settings`, `POST /v1/chat/channels`, `PUT` and `DELETE /v1/chat/channels/{id}` | Chat's settings and its channels. Admins |
| `GET /v1/chat/reports`, `POST /v1/chat/reports/{id}`, `GET …/images/{image}` | What has been reported in chat. Admins |
| `DELETE /v1/content/mine` | Removes every comment and document the character has posted |

An image's fields are `id`, `url`, `type`, `size`, `width`, `height`, `createdAt` and `expiresAt`.

`usage` is `storedBytes`, `activeImages` and `uploadsToday`. `limits` is `maxImageBytes`, `maxStoredBytes`, `maxUploadsPerDay` and `maxExpiresInDays`.

A refusal answers `{"error": "<code>", "message": "…"}`:

| Status | Code | Meaning |
|---|---|---|
| 400 | `bad_request`, `bad_expiry`, `token_has_scopes`, `bad_subject`, `empty`, `too_long`, `too_many_links`, `no_title`, `bad_tags`, `not_a_fit`, `not_a_layout`, `outside_picture`, `own_content`, `bad_folder`, `bad_address`, `bad_icon`, `bad_reaction`, `too_many_reactions`, `bad_image` | The request is wrong |
| 401 | `not_signed_in`, `invalid_token` | Sign in, or sign in again |
| 403 | `banned`, `not_member` | This character may not use the service |
| 403 | `folder_closed`, `not_admin`, `not_moderator`, `read_only`, `muted`, `blocked`, `you_blocked` | This character may not do that here |
| 403 | `chat_off`, `directs_off` | An admin has turned that off |
| 404 | `not_found` | Not there, removed, or not this character's to change |
| 409 | `storage_limit` | Delete some images first. Carries `limits` and `usage` |
| 409 | `changed` | Edited somewhere else since it was read |
| 409 | `not_empty`, `in_use`, `too_many` | About a folder or a group |
| 413 | `image_too_large` | Over the size limit |
| 415 | `not_an_image` | Not a real PNG or JPEG |
| 429 | `daily_limit` | Over one of the day's limits, with `Retry-After`. Deleting does not give any back |
| 429 | `too_fast`, `slow_mode` | Too many messages in a short time, with `Retry-After` |
| 502 | `eve_unavailable` | EVE's keys, or who a character flies for, could not be read. Try again |

## Limits

Per character, set in `wrangler.jsonc`:

- 5 MB an image
- 100 MB held at once
- 50 uploads a UTC day
- 365 days at most before an image expires, which is also the default
- 50 comments, 20 documents, 100 edits, 300 reactions and 20 reports a UTC day
- 2,000 characters and 3 links a comment; 50,000 characters an article

On a server open to everyone, any EVE character may sign in, and characters are free to create, so signing in gives tracking rather than a gate. The limits and bans do that job.

## Images

- **PNG and JPEG only,** judged from the bytes. The stored type comes from there, never from the request, and images are served with `nosniff` and a sandbox policy so a browser treats them only as pictures. A Worker cannot decode an image, so this checks the file's structure rather than its pixels.
- **URLs are public** to anyone who has one, ⚠️ on a server for members too: Slack has to be able to fetch them. The address holds 128 random bits, so it cannot be guessed.
- **Expiry:** an image stops being served the moment it expires, and a daily job deletes it. Expired images do not count against the limit.

## Comments and documents

- **A subject is an EVE id with its kind:** an item type, a system, a constellation, a region or an NPC station. A player's structure is refused, since a comment on one would tell every reader it exists.
- **Everyone who may use the server can read everything on it.** Reading needs a sign-in as well. A narrower audience is a server of its own.
- **One table holds every type,** so removing, reporting and banning are written once.
- **An edit keeps the text it replaced.** A report names the version it was about.
- **Removed is a mark first.** What its author removed is deleted for good after 30 days, unless a report on it is still open. What an admin or a ban removed is kept as the record of why.
- **A report removes nothing by itself,** or a few characters could silence anyone. It waits for a decision.
- **An article's pictures come from the image service only,** so they can be taken down, and so that opening an article tells no other site who is reading.
- Search is by words in the title. D1 has full-text tables, but a database holding one cannot be exported.

## Chat

Channels, direct messages between two characters, and threads under a message. An admin can turn it off.

- **Admins make the channels.** Each says who may read it and who may post: `everyone`, `groups` it names, or `admins`. A channel somebody may not read is not there for them, in any call. `modGroups` may delete others' messages and mute people in it. With `openThreads`, whoever may read may answer in threads, for announcements.
- **A thread is one level deep.** A reply can also be shown in the channel with `alsoInChannel`.
- **Messages are deleted by age:** after a year unless `PUT /v1/chat/settings` says another number of days, or `null` to keep them. A thread goes whole, once its last reply is old enough. What is deleted by hand is hidden at once and gone for good after 30 days, and its pictures at once when its author deletes it. ⚠️ Neither goes while a report on it is open.
- **Direct messages** cannot be read by an admin through any call. ⚠️ They are not encrypted end to end: whoever holds the database could read them. When somebody reports one, the admins are given that message, its earlier versions and the five before it, and nothing else. Anybody can block a character. A character that is sold takes none of its direct messages along: its new owner is given only what is written from then on.
- **Pictures** are PNG or JPEG and, unlike the [image service's](#images), have no public address: `GET /v1/chat/images/{id}` gives one only to somebody who may read the message it is in.
- **Who is connected** is told on a server for members. ⚠️ On one open to everyone it is not, unless an admin turns it on: in EVE, who is playing is intelligence.
- **Limits** for each character: 30 messages a minute, 2,000 a day, 100 pictures a day and 100 MB of them held at once; and in a day 500 edits, 500 reactions and 500 people named, 20 at most in one message. A channel's `slowSeconds` sets a slower pace for whoever does not moderate it.
- **Text** is a little Markdown, drawn by the app: bold, italic, strikethrough, code, quotes, lists and links. Somebody named is `<@id>`, and `<!everyone>` calls the whole channel when a moderator writes it.

### Following it live

`GET /v1/chat` answers with the caller's channels and conversations, what is unread, and `seq`, which goes up with every change to any message. A WebSocket at `GET /v1/chat/socket`, with the same `Authorization` header, then says what happens:

| `type` | What it is |
|---|---|
| `messages` | `messages` that are new or have changed: put each in the place of the one with its `id`, unless that one's `changed` is higher |
| `changed` | Many messages have changed at once: read `/changes` |
| `read` | The caller has read `channelId`, or its thread `threadId`, up to `readId` in another of their apps |
| `typing` | `character` is writing in `channelId`, or in its thread `threadId` |
| `presence` | `characterId` has connected or gone, by `online`, where that is told |
| `reports` | How many reported messages wait for a decision, `reports`. Admins only |

Everything an app does is a call. Over the connection it says only `ping`, and hears `pong`.

- **Connect again at once when it closes with 4001,** and read `GET /v1/chat` again: what the character may read has changed, or an hour has passed and it has to be asked again. 4003 means the key has ended.
- **After any other gap,** `GET /v1/chat/changes?since=` with the last `seq` gives everything that happened to messages in between. ⚠️ Take `seq` from the last answer to that call or to `GET /v1/chat`, never from what came over the connection: that can come out of order, or not at all. `tooMany` says to read again what is on screen instead.
- **`clientId`** is the app's own for each message. Sending the same one again answers with the message that was kept, so a lost answer never posts twice.

The live part keeps nothing. On Cloudflare it is one Durable Object, asleep between messages; in a container it is part of the server.

## Phones

EVE Console's phone app talks to the PC directly at home or over a VPN. When its owner turns it on, the two can also meet here: both connect out to this server, and what one sends comes out at the other.

- **This server cannot read it.** What passes is the connection the two have at home, TLS between phone and PC, to a key the phone was shown on the PC's screen. The server holds no part of that key, so it can neither read what is said, nor change it, nor pass itself off as either.
- **What it does see:** which EVE Console it is, by the hash of its public key; which character signed in for it; when; and how many bytes went by. The last two are kept as one figure for the last day it was used, for a month.
- **An EVE Console signs in** as for anything else, and proves it holds its key by signing the server's address and the time.
- **A phone does not sign in.** It brings a word its EVE Console gave it at home. The server is told only the hash of each phone's word, so nobody else gets as far as the PC; and the PC still asks the phone to prove who it is.
- **Limits:** 200 MB a UTC day for each character (`MAX_RELAY_BYTES_PER_DAY`), five EVE Consoles, and twelve connections at once to each.
- **`PHONE_RELAY` set to `off`** turns it off for a server. `GET /v1/server` says so in `relay`.

| Close code | Said to | Why |
|---|---|---|
| 4002 | The EVE Console | Another process of the same one has connected |
| 4003 | The EVE Console | Its key has ended, or its character may not use this server any more |
| 4004 | A phone | Its EVE Console has gone, or does not know it any more |
| 4005 | The EVE Console | The day's bytes are used up |

[src/relay.ts](src/relay.ts) says what goes over the wire. On Cloudflare each EVE Console has a Durable Object of its own, asleep between messages; in a container it is part of the server.

## Presence

A running app calls `POST /v1/presence` and is told when to call again. It is for the admin's list only; no character is ever told about another.

⚠️ Each is a row written, and D1 meters those for the whole account, the store sites included. `PRESENCE_SECONDS` sets the interval without a new release of the app.

## Admin calls

These need `Authorization: Bearer` with the server's `ADMIN_TOKEN`, or with the key of an admin character. To anybody else they answer as if they did not exist. Every decision is written down with who made it.

| Call | What it does |
|---|---|
| `GET /v1/admin/stats` | Totals: characters, online, banned, waiting reports (`openChatReports` for chat's), posts, images |
| `GET /v1/admin/characters?q=&show=&sort=&cursor=` | Who has signed in. `show` is `online`, `banned`, `noted` or `reported`; `sort` is `seen`, `name` or `first`, and `order` `asc` or `desc` |
| `GET /v1/admin/characters/{id}` | One character, with their images and what was decided about them |
| `PUT /v1/admin/characters/{id}/note` `{"note": "…"}` | Keeps a note. The character is never sent it |
| `POST /v1/admin/characters/{id}/ban` `{"reason": "…", "until": "…"}` | Ends their keys, takes down their posts, deletes their images and refuses new sign-ins, until a time or, with `null`, for good. When the time is up the posts come back within the day. Again on a banned character changes the reason and the end |
| `POST /v1/admin/characters/{id}/unban` | Lifts the ban and puts the posts back. The images are gone |
| `GET /v1/admin/reports` | What is waiting for a decision, the longest wait first |
| `GET /v1/admin/content?type=&state=&author=&q=&cursor=` | Everything posted. `state` is `live`, `removed` or `all` |
| `GET /v1/admin/content/{id}` | One piece, with its reports and earlier versions |
| `POST /v1/admin/content/{id}/dismiss` | Closes its reports and leaves it up |
| `POST /v1/admin/content/{id}/take-down` `{"reason": "…"}` | Removes it and upholds its reports |
| `POST /v1/admin/content/{id}/restore` | Puts back what an admin or a ban removed |
| `GET /v1/admin/images/{id}`, `POST …/take-down` | Who uploaded an image, and removing it |
| `GET /v1/admin/log?before=` | Every admin action, newest first; `nextBefore` is where the next page starts |

## Running your own

There are three ways, and each needs an EVE application of its own: register one at [developers.eveonline.com](https://developers.eveonline.com/applications) with **no scopes** and the callback `http://localhost:5052/callback`, which is where EVE Console listens. ⚠️ It must be this server's alone: EVE Console refuses a server that names an application another one uses.

- **From EVE Console,** on your own Cloudflare account: **Settings ▸ Online Services ▸ Set Up Your Own…** does all of it, and updates it later.
- [In a container](#in-a-container), on a computer of yours. Nothing of it is at Cloudflare.
- [On Cloudflare by hand](#on-cloudflare-by-hand), from a copy of this repository.

Whichever it is, sign in to it from EVE Console afterwards, then add your corporation or alliance to **Members**: open **Articles**, select the server and click **Groups**. Until then only the character that runs it can sign in.

### In a container

It needs a computer that is always on, with [Docker](https://docs.docker.com/get-docker/), and a domain that leads to it. EVE Console only talks to a server over `https`, so [docker/compose.yaml](docker/compose.yaml) runs [Caddy](https://caddyserver.com) in front of it, which gets the certificate and renews it. For that, ports 80 and 443 have to be reachable from the internet.

1. Put `docker/compose.yaml` and `docker/settings.env.example` in a folder, and name the second one `.env`.
2. Fill in `.env`: `SERVER_HOST` (the domain), `SERVER_NAME`, `EVE_CLIENT_ID` and `ADMIN_CHARACTERS` (your character's id). If something is missing or wrong, `docker compose logs server` says what.
3. `docker compose up -d`

To update: `docker compose pull && docker compose up -d`. It brings its tables up to date when it starts. ⚠️ An older version refuses to open a database that a newer one has changed, so make a backup first if you may want to go back.

Everything it keeps is in the volume `data`: `server.db` and a folder of images. To back it up, stop it and copy that:

```bash
docker compose stop server
docker compose cp server:/data ./backup
docker compose start server
```

To use a reverse proxy or a tunnel you already have, leave Caddy out and send it to port 8080 of `ghcr.io/kernoeve/eveconsole-services`. ⚠️ That port is plain `http`, so don't open it to the internet by itself. Anything in front has to pass WebSockets on, which chat uses, and should refuse a request over 10 MB.

The [limits](#limits) can be set in `.env` too, under their names in `wrangler.jsonc`. As anywhere, ⚠️ only `SIGN_IN=everyone` opens a server to every EVE character.

Without Docker, `npm ci && npm run bundle && npm start` runs the same on Node 24, with the settings in the environment and `DATA` naming a folder.

### On Cloudflare by hand

It needs a Cloudflare account; the free plan is enough for a corporation. R2 asks for a card on file even on the free plan. Run these from a copy of this repository.

1. In `wrangler.jsonc`:
   - give it a `name` and routes of your own, or remove `routes` and set `workers_dev` to `true` for a free `workers.dev` address
   - put that address in `API_HOST` and `IMAGE_HOST`; the two may be the same
   - put the application's Client ID in `EVE_CLIENT_ID`, and a name in `SERVER_NAME`
   - ⚠️ **remove `SIGN_IN`**, so that only members may sign in
   - add `ADMIN_CHARACTERS` with your character's id
2. `npm ci`, then `npx wrangler d1 create eveconsole-services`, and put the id in `database_id`.
3. `npx wrangler r2 bucket create eveconsole-images`, then `npx wrangler r2 bucket lifecycle add eveconsole-images expire-images i/ --expire-days 366` as a backstop behind the daily job. ⚠️ With `i/`: pictures in chat are kept in the same bucket for as long as chat keeps its messages, and a rule without it deletes those too. A server from before 0.5.0 has such a rule: `npx wrangler r2 bucket lifecycle remove eveconsole-images --name expire-all`, then the line above. Bucket names are per account, so change them here and in `wrangler.jsonc` if one is taken.
4. `npm run deploy`. It applies the [migrations](migrations) and then deploys.

`npx wrangler secret put ADMIN_TOKEN` is only for a tool that makes the admin calls without a character. Leave it out and there is no such token.

A change to the tables is a new file in `migrations/`. ⚠️ Never edit one that has been deployed: D1 runs each once.

## Checking it

```bash
npm ci
npm run typecheck
npm test
npm run test:node
npm run bundle
```

The tests run in the Workers runtime against local D1 and R2, with the real migrations. Tokens are signed with real keys and checked the real way; only what EVE answers is faked. `test:node` runs the same tests on Node with the container's SQLite file and folder, and tries its server.

## Licence

[GPL-3.0](LICENSE), as EVE Console itself.
