# Boss Lucy — Facebook Messenger + Instagram + WhatsApp + Telegram in one inbox

One dashboard where Facebook Page, Instagram DM, WhatsApp, and Telegram messages arrive, and your agents reply from one place. Facebook, Instagram, and WhatsApp use Meta (one Meta app + webhook URL), while Telegram uses its own bot token + webhook.

## Tech

- **Backend**: Node.js (Express) + SQLite (built-in `node:sqlite`, no DB install needed)
- **Frontend**: React + Vite
- **Realtime**: Server-Sent Events (messages arrive instantly)
- **Auth**: JWT (separate logins for agents)
- **Token storage**: AES-256-GCM encrypted (in the DB)

## Requirement

- Node.js **>= 22** (tested on 24)
- [ngrok](https://ngrok.com) or any public HTTPS URL (for the Meta webhook)
- Meta Developer account + App (not banned — free)

## Quick start

```bash
# 1) dependencies
npm install

# 2) create the env file (optional - tokens can also be added from the UI now)
copy .env.example .env      # Windows

# 3) server + client
npm run dev:server          # terminal 1 - backend (port 4000)
npm run dev:client          # terminal 2 - frontend (port 5173)

# or just the production build UI (production - single port)
npm run build
npm start                   # http://localhost:4000
```

Login:
- Owner: `Lucy@zeus.com` / `Zeus-9115` (created automatically on first run)
- Admin: set via `ADMIN_EMAIL` / `ADMIN_PASSWORD` in `.env` (default: `admin@bosslucy.local` / `ChangeMe-Admin-123`)

> In production, change both passwords in `.env` (`OWNER_PASSWORD`, `ADMIN_PASSWORD`) and restart the server.

---

## Channels page — adding API keys (recommended method)

No need to touch `.env`. After logging in, open **Channels** from the sidebar:

1. Choose the Facebook / Instagram / WhatsApp tab
2. Fill in the name, account ID, and access token
3. Click **Add connection**
4. Use **Test token** to verify that the token and account ID are correct
5. Use **Subscribe on Meta** to subscribe the webhook automatically

You can create **multiple** connections for each channel — different Pages,
different IG accounts, different WhatsApp numbers. All of them appear in one
place in the Inbox, and each conversation replies through the connection for the
Page/number it came from.

### Importing old conversations — "Old chats sync"

Only **new** messages arrive through the webhook. Meta does not provide an API
for the full message history, but you can import the **conversation list + the
latest messages (up to 20) of each thread** for a Facebook/Instagram account.
To import them:

1. Open the **Channels** page
2. Click the **"Old chats sync"** button on the Facebook/Instagram connection
3. The chats appear in the Inbox — with contact names, latest messages, and the
   correct connection

- The **content of the latest messages** of each thread is imported (with
  inbound/outbound direction and original timestamps preserved). Meta's limit:
  content is available for **only the 20 newest messages** — content of older
  messages is not returned by the API ("message has been deleted"). This is
  Meta's policy, and there is no workaround.
- Running sync again does **not** create duplicates (dedupe by meta_id)
- Imported chats keep **unread=0** (these are old conversations you are now
  viewing — new webhook messages remain unread as usual)
- **WhatsApp** has no history API — only new messages arrive there

### Ad attribution — "which ad did this client come from?"

When a customer clicks a **click-to-message / click-to-WhatsApp ad** and starts a
chat, Meta includes the ad referral in the webhook. The inbox captures it
automatically — no manual entry is needed:

- **Facebook / Instagram ads:** `referral` from the message or postback
  (`ad_id`, `ref`, `source`, and any ad title/campaign data Meta sends).
- **WhatsApp ads:** the CTWA referral (`source_id`, `source_type`, `ref`,
  `utm_campaign`, `utm_content`, etc.).

The first known source is kept for the chat, so follow-up messages do not erase
it. **Only the owner** sees the traffic source: the channel label and 📣
**violet ad badge** in the chat list and chat header, plus the full details
(ad name/ref, campaign, ad ID, source) under **Customer Details**. Admins and
agents do not see the channel or ad attribution.

> Old chats imported with "Old chats sync" do not have ad data — Meta's history
> API does not return referral information. Attribution starts working for new
> ad clicks after the webhook is connected.
>
> Existing connections: click **Subscribe on Meta** once more so the
> `messaging_referrals` webhook field is added to the subscription. If an
> Instagram app does not allow that field, the app automatically falls back to
> `messages` — inbox delivery is never lost because of ad attribution.
>
> WhatsApp does not need this (the referral arrives with the normal `messages` webhook).

### Tokens are secure

- Tokens are encrypted in the database with **AES-256-GCM** (the key is derived
  from `JWT_SECRET`) and are never written in plain text.
- The API always sends only a **masked** token (`EAABwz••••fXYZ`). The full token
  never reaches the browser — you can only write to the field where it is
  already present.
- Only users with the **admin** or **owner** role can view/edit connections.

> ⚠️ In production, `JWT_SECRET` must be strong and **stable**. If you change it,
> existing encrypted tokens cannot be decrypted and you will have to add those
> channels again.

### Public URL for the webhook

`Subscribe on Meta` only works when the server has a **public HTTPS URL** — Meta
cannot send requests to `localhost`. For local development:

```bash
ngrok http 4000
# you will get: https://xxxx.ngrok-free.app
```

Add the `/webhook` suffix to that URL and enter it in the "Webhook callback URL"
field on the Channels page, then click **Subscribe on Meta**. The server itself:

1. Links the Page/IG to the app (`/subscribed_apps`)
2. Sets the app's webhook at `/webhook` (with the `messages` field)

Both the callback URL and the Verify token must be the same as what you enter in the UI.

---

## Old method — connecting via `.env` (still works)

The UI method is better, but the `.env` fallback is still supported. There is
also **auto-bootstrap**: on server start, if `.env` contains a token/account and
no connection for that channel+account exists in the DB, the connection is
created automatically from it.

> If you previously used only `.env`, the first restart will create the
> connection. After that, it will appear on the Channels page, where you can
> click the **Old chats sync** button to import old FB/IG chats.
>
> **Import no longer runs automatically** — reading too many conversations at
> once makes Meta's rate limit block the request (it clears on its own after a
> few hours; existing data is already safe). For this reason, sync only runs
> from the manual button, with a short gap between pages, and if Meta blocks it
> the whole sync stops immediately — new daily messages arrive via the webhook,
> so they do not need syncing.

---

## 1) Connect Facebook Messenger

### a. Get a token (long-lived, required)

1. [developers.facebook.com](https://developers.facebook.com/) → your App → **Tools > Graph API Explorer**
2. Select the app and the permissions `pages_messaging`, `pages_show_list`, `pages_read_engagement`
3. To generate a token, choose `Get Token > Page Access Token` and select your Page
4. It is a short-lived token (1 hour) — convert it to a **long-lived** token (60 days):

```
GET https://graph.facebook.com/v21.0/oauth/access_token?grant_type=fb_exchange_token&client_id=YOUR_APP_ID&client_secret=YOUR_APP_SECRET&fb_exchange_token=SHORT_LIVED_TOKEN
```

5. Put this in `.env`:

```
PAGE_ACCESS_TOKEN=<long_lived_token>
PAGE_ID=<your_page_id>
APP_SECRET=<your_app_secret>
VERIFY_TOKEN=any_secret_of_your_choice
```

### b. Subscribe the webhook

1. **A public URL is required** — ngrok for the time being:

```bash
ngrok http 4000
# you will get: https://xxxx.ngrok-free.app  -> webhook URL = https://xxxx.ngrok-free.app/webhook
```

2. Meta App → **Webhooks** → **Add callback URL**:
   - Callback URL: `https://xxxx.ngrok-free.app/webhook`
   - Verify token: the `VERIFY_TOKEN` from `.env` (enter exactly what you set in .env)

3. **Facebook** tab → subscribe your Page, select the **`messages`** field, then click **Verify and save**.

> Whenever you change VERIFY_TOKEN in `.env`, you must also set the same token on Meta.

### c. Test

- Send a message to your Page from Messenger → the conversation will appear in the dashboard.
- When you send a reply, it will be sent as that Page.

---

## 2) Connect Instagram DM (optional)

1. With Page access, add the `instagram_basic` + `instagram_manage_messages` permissions to the App
2. Link the Instagram account to your Meta App's Business Portfolio
3. Graph API Explorer → **Instagram Graph API** → `Get Token` → choose the Instagram account,
   copy the permanent token → put it in `.env` as `IG_ACCESS_TOKEN`
4. Meta App → **Webhooks → Instagram** → same callback URL (`/webhook`) + verify token
   → subscribe to the **`messages`** field

### Instagram without Facebook (Instagram Login)

If the Facebook account/page is suspended or you don't want Instagram to depend
on Facebook, use a separate Meta app with the **Instagram** product and an
**Instagram Login** token (`IGAA...`):

1. Create a new Meta app (type **Business**) and add the **Instagram** product.
2. App Dashboard → **Instagram → API setup with Instagram business login**
   → **Generate token** for your Instagram professional account.
3. Channels → Instagram → paste the `IGAA...` token. **IG Account ID is
   optional** — it is detected automatically from the token.
4. Put that app's **App ID / App Secret** in the connection (or `IG_APP_ID` /
   `IG_APP_SECRET` in `.env`) so webhook signatures verify.
5. In the App Dashboard → **Instagram → Webhooks**, set the same callback URL
   (`/webhook`) + verify token and select the `messages` field.
6. On the connection card click **Subscribe on Meta** to enable notifications
   for the account.

> Instagram Login uses `graph.instagram.com`; Facebook Login (`EAA...`) uses
> `graph.facebook.com`. The app picks the right host from the token prefix, so
> both can live side by side.

---

## 3) Connect WhatsApp (optional)

1. [developers.facebook.com](https://developers.facebook.com/) → App → **WhatsApp** product
   → **Get started** → verify your phone number
2. You will get: `Phone number ID`, `WABA ID`, and an **Access token** → put them in `.env`:

```
WA_ACCESS_TOKEN=<token>
WA_PHONE_NUMBER_ID=<phone_number_id>
WA_OWN_NUMBER=<your_number_without_+55 e.g. 15551234567>
```

3. Meta App → **Webhooks → WhatsApp** → same callback URL + verify token → subscribe
   (select the WhatsApp Business Account, field `messages`)

---

## 4) Connect Telegram (optional)

1. Open [@BotFather](https://t.me/BotFather) in Telegram → `/newbot` → provide a name/username
2. Copy the **bot token** from BotFather (`123456789:AA...`)
3. Dashboard → **Channels** → **Telegram** tab → paste the bot token and click **Add connection**
4. Click **Set Telegram webhook** on the connection card (public HTTPS URL, e.g. Render URL)
5. Send `/start` to your bot in Telegram — the chat will appear in the Inbox and you can reply from there

> When the DB resets on Render, the connection is deleted. For a permanent setup,
> add `TELEGRAM_BOT_TOKEN=<bot token>` to the Render env — on server start the
> connection will be created automatically, and because the webhook URL (token
> hash) stays the same, you will not need to subscribe again.

---

## AI Knowledge Base (automatic replies)

Open the dashboard → **AI Knowledge Base** (owner only). Everything here is
stored in the real SQLite DB and used live by the AI — no code change or
redeploy is needed. The page and all of its APIs are hidden from admins and
agents; only the owner can manage the knowledge base, settings, and the
AI Receptionist on/off switch.

- **Questions & Answers** — add/edit/delete FAQs, enable/disable each answer,
  search, filter by category, assign categories.
- **Learn from Chats** — scans old conversations and pairs each customer
  question with the human agent reply that followed it. Suggestions appear in a
  review queue; the owner can edit, approve or reject them. Nothing goes live
  until approved. AI replies, notes, deleted messages, greetings and
  acknowledgements are ignored, and candidates that may contain personal info
  are flagged. Re-scanning updates existing suggestions instead of duplicating.
- **Categories** — organise FAQs (renaming a category keeps its questions).
- **Human Support Queue** — when the AI has no approved answer it politely says
  a human will help, marks the chat **Pending**, and adds the question here.
  A human reply in the Inbox automatically closes the queue item. Open items can
  be converted into a new FAQ.
- **AI Settings** — auto-reply on/off, per-channel toggles (Facebook, Instagram,
  Telegram, WhatsApp), provider, minimum confidence, fallback/greeting messages,
  and a **Test** box that runs the real matcher without messaging a customer.
- **Import / Export** — JSON and CSV. Import is merge-safe (an identical
  question updates instead of duplicating).

### How answers are kept safe

The AI **retrieves** an approved FAQ and sends its saved answer. The LLM is only a
router + translator: it may choose an FAQ id and translate that answer faithfully
into the customer's language, but it is explicitly forbidden from inventing
policies, prices, payment details, delivery times, task details or promises.
If no approved FAQ matches, the AI does **not** guess — it hands the chat to a
human.

### Free AI options

The AI works without paying for anything:

1. **No provider / offline** — built-in multilingual keyword + synonym matcher
   (including Roman Urdu). Zero cost. This is also the automatic fallback when a
   provider fails.
2. **Pollinations** — free, no signup and no API key. Used automatically when no
   key is configured (`AI_PROVIDER=auto`).
3. **Groq** or **Google Gemini** — free-tier API keys for better paraphrase
   understanding and translation.

Provider, key, model and behaviour can be set from the dashboard (the key is
stored AES-encrypted in the DB) or from `.env`:

```
AI_PROVIDER=auto          # auto | pollinations | groq | gemini | openrouter | none
AI_API_KEY=               # empty = free no-key Pollinations
AI_MODEL=                 # optional override
AI_AUTO_REPLY=true
AI_CHANNELS=facebook,instagram,telegram,whatsapp
AI_CONFIDENCE=0.5
```

---

## Roles

There are three roles — **owner** > **admin** > **agent**:

| Task | Owner | Admin | Agent |
|---|---|---|---|
| Inbox / assign / notes | ✅ | ✅ | only their assigned chats |
| AI Knowledge Base / auto-replies | ✅ | ❌ | ❌ |
| Channels / connections | ✅ | ✅ | ❌ |
| Create a new agent | ✅ | ✅ | ❌ |
| **Create a new admin** | ✅ | ❌ | ❌ |
| Promote/demote an admin | ✅ | ❌ | ❌ |
| Delete an admin | ✅ | ❌ | ❌ |
| Delete an agent | ✅ | ✅ | ❌ |
| WhatsApp QR / bulk send | ✅ | ❌ | ❌ |

- Owner account is created from `.env` (`OWNER_EMAIL`, `OWNER_PASSWORD`, `OWNER_NAME`) and cannot be deleted or demoted via API.
- Admins only manage agents; only the owner can create admins.
- Each agent gets their own login. Assign conversations, set the status to
  Open/Pending/Resolved, and the unread count is separate for each channel.

## Owner daily client report

**Daily Report** in the menu (owner only) is a summary of how many new clients
arrived on each channel every day.

- A client is counted on the day of their **first customer message** (not the
  day the row was created), so chats imported with "Old chats sync" land on the
  correct day.
- Per channel (Facebook / Instagram / WhatsApp / Telegram), plus daily totals,
  today's count, range total, daily average and the top channel.
- Range: last **7 / 14 / 30 / 90 days**, using the viewer's timezone.
- **Export CSV** downloads the same table.
- Deleted chats are excluded. Admins and agents cannot open the page or call
  the API.

## WhatsApp QR + bulk sender (owner only)

This is a **separate personal-number channel** next to the official WhatsApp Cloud
API connection. It links your own WhatsApp like WhatsApp Web does, and then sends
one message to a pasted list of contacts.

1. Menu → **WhatsApp QR / Bulk** → **Connect**.
2. Phone: WhatsApp → **Settings → Linked devices → Link a device** → scan the QR
   (the QR refreshes automatically).
3. Paste contacts (one per line or comma separated, e.g. `+92 300 1234567` or
   `Name 03001234567`), optionally set a **default country code** for local
   `0300…` numbers, type the message and choose the delay. Instead of pasting,
   you can **Import .vcf** — a contacts file exported from Phone / Google
   Contacts / WhatsApp. Names in the file are kept, duplicates are skipped.
4. Optional: **Attach image** (JPG / PNG / WEBP, max 16 MB). The same image goes
   to every contact and the message becomes its caption.
5. **Start bulk send** shows live progress; you can cancel, and copy/reload the
   numbers that failed.

Personalisation:

- Write `{name}` (or `{naam}`) anywhere in the message — each contact gets their
  own saved name, e.g. `Assalam o Alaikum {name}!` → `Assalam o Alaikum Ali Khan!`.
  Names come from the `.vcf` import or from `Name 0300...` lines. When a contact
  has no name the token is simply removed.
- The **+ {name}** button inserts the token at the cursor.

Inbox:

- Incoming messages on the linked personal number appear in the normal **Inbox**
  under the **WhatsApp QR** channel (text, images, stickers, video, audio,
  documents). Reply from the chat box like any other channel and the answer goes
  out over WhatsApp Web. The channel only appears after the first message; it is
  not a credentials-based connection on the Channels page.

Limits and safety:

- Max **500 contacts** per send, delay **3–60 s** (default 7 s, randomised),
  message up to **4096** characters, or **1024** characters when an image is
  attached (WhatsApp's caption limit). Invalid numbers are reported, duplicates are
  removed.
- One send runs at a time; progress survives a page reload and a server restart
  only keeps the final summary in memory.
- Session keys are stored **encrypted** in SQLite (`wa_qr_auth`), so the R2
  snapshot restores the linked device after a deploy and the QR does not have to
  be scanned again. If `JWT_SECRET` changes, scan the QR again.
- Bulk/unsolicited messages can get a personal number **limited or banned**. Only
  message people who agreed, keep a 5–10 s delay, and avoid identical text to
  hundreds of unknown numbers.
- Owner only: admins and agents get `403` from these endpoints.

## API (short)

| Method | Endpoint | Task |
|---|---|---|
| POST | `/webhook` | All Meta channel events arrive here |
| POST | `/webhook/telegram/:secret` | Telegram bot updates (secret = hash of the token) |
| GET | `/webhook?hub.verify_token=…` | Meta subscription verification |
| POST | `/api/auth/login` | agent login → JWT |
| GET | `/api/conversations?channel=&status=` | inbox list |
| GET | `/api/reports/daily-clients?days=14&tz_offset=300&format=csv` | daily new clients per channel (owner) |
| GET | `/api/wa-qr/status` | WhatsApp Web session + recent send jobs (owner) |
| POST | `/api/wa-qr/connect` | start the session, get a QR (owner) |
| POST | `/api/wa-qr/logout` | unlink the WhatsApp device (owner) |
| POST | `/api/wa-qr/bulk` | start a bulk send (owner): `{ numbers, message, default_country_code, delay_seconds, media_url?, media_type? }` |
| GET | `/api/wa-qr/bulk/:id` | send progress per contact (owner) |
| POST | `/api/wa-qr/bulk/:id/cancel` | cancel a running send (owner) |
| GET | `/api/conversations/:id` | thread |
| POST | `/api/conversations/:id/reply` | send a reply |
| POST | `/api/conversations/:id/status` | change status |
| POST | `/api/conversations/:id/assign` | assign an agent |
| GET | `/api/connections` | channels list (admin/owner, tokens masked) |
| POST | `/api/connections` | add a new connection (admin/owner) |
| PATCH | `/api/connections/:id` | update connection (admin/owner) |
| DELETE | `/api/connections/:id` | delete connection (admin/owner) |
| POST | `/api/connections/:id/verify` | verify token (admin/owner) |
| POST | `/api/connections/:id/subscribe` | subscribe webhook on Meta (admin/owner) |
| POST | `/api/connections/:id/sync` | import old conversations (admin/owner) |
| POST | `/api/auth/agents` | create a new agent (admin/owner); owner to create an admin |
| PATCH | `/api/auth/agents/:id` | update photo or role (role: owner only) |
| DELETE | `/api/auth/agents/:id` | delete an agent (admin/owner), delete an admin: owner only |
| GET | `/api/faqs?q=&category=&enabled=` | list/search FAQs + categories + stats (owner) |
| POST/PATCH/DELETE | `/api/faqs`, `/api/faqs/:id` | create/update/delete FAQ (owner) |
| GET/POST/PATCH/DELETE | `/api/faq-categories` | manage FAQ categories (owner) |
| GET | `/api/faqs/export?format=json\|csv` | export FAQs (owner) |
| POST | `/api/faqs/import` | import FAQs from JSON/CSV (owner) |
| GET/PATCH | `/api/faq-misses` | human-support queue (owner) |
| POST | `/api/faq-candidates/scan` | mine Q&A suggestions from old chats (owner) |
| GET | `/api/faq-candidates?status=` | list old-chat suggestions (owner) |
| PATCH/DELETE | `/api/faq-candidates/:id` | edit / approve / reject / remove suggestion (owner) |
| GET/PUT | `/api/ai/settings` | read/update AI settings (owner) |
| POST | `/api/ai/test` | test the answer engine without sending (owner) |
| GET | `/api/stream` | SSE realtime |

## Database backup

- On every **server start**, a consistent copy of SQLite is created in the
  `data/backups/` folder: `boss-lucy-YYYYMMDD-HHmmss.db` (including WAL data,
  via `VACUUM INTO` — so the backup is valid even while the database is in use)
- Keeps only the **last 10** backups (change with `BACKUP_KEEP`); older ones are
  deleted automatically
- To recover a backup, just put the old file back at `data/boss-lucy.db` (with
  the server stopped) or open it directly to view the data.
- From `.env`:
  ```
  BACKUP_DIR=data/backups
  BACKUP_KEEP=10
  ```

## Preserving data after deploy (R2 snapshot)

Render (free) has an ephemeral filesystem — the SQLite DB resets on every
deploy. This used to lose chats and **agent attribution** (which agent replied).
Now the DB is snapshotted to Cloudflare R2 automatically and restored on server
start:

- Whenever the DB changes (message, reply, edit, connection change), a
  consistent snapshot is written to `r2://<bucket>/db/boss-lucy.db` within ~10s
- On server start, if the local DB is absent, that snapshot is restored —
  **so agent IDs and chats survive deploys**
- R2 uses the same bucket that is configured for uploads
  (`R2_ENDPOINT`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME`)
- Manual check/force: `GET /api/db-status` (admin/owner) and
  `GET /api/db-status?snapshot=1`
- Env knobs:
  ```
  DB_SNAPSHOT_MS=10000          # check interval
  DB_SNAPSHOT_KEY=db/boss-lucy.db
  DB_SNAPSHOT=false             # disable snapshots
  DB_RESTORE_FROM_R2=false      # disable restore on boot
  DB_RESTORE_ALWAYS=true        # overwrite from R2 even if a local DB exists
  ```

> On the first deploy there is no snapshot in R2, so old chats are synced from
> Meta — Meta does not have agent attribution for those old messages, so they
> may show `Agent #—`. All replies after that are saved permanently.

## Security notes

- Never share `.env` with anyone (it is gitignored)
- Generate the Page token from a long-lived user token — once the app is Live,
  it is **never-expiring**. Short tokens expire within 24 hours/60 days.
- Facebook enforces a standard 24-hour reply window. To reply on an old thread
  (#10 "outside the allowed window"), the bot automatically tries the
  `HUMAN_AGENT` tag (7 days) — this allows only manual agent replies, not
  promotional content. Meta blocks replies on threads older than 7 days.
- Set `APP_SECRET` so the webhook signature can be verified (extra protection)
- Production: keep `JWT_SECRET` strong, and you must change the owner and admin passwords
- If you change `JWT_SECRET`, old encrypted tokens in the DB cannot be unlocked —
  you will have to add those channels again
- Only the admin/owner role can view/edit tokens, and the API sends a masked copy.
