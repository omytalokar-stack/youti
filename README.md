# Dimag AI

Dimag AI includes a Vite frontend and an Express/MongoDB backend for channel memory, Gemini-assisted Shorts, headless video rendering, scheduled YouTube publishing, and analytics.

## Setup

1. Install Node.js and MongoDB, then run `npm install`.
2. Copy `.env.example` to `.env` and set MongoDB, Gemini, and Google OAuth credentials.
3. Configure the OAuth client in Google Cloud with the redirect URI in `YOUTUBE_REDIRECT_URI`, and enable YouTube Data API v3 and YouTube Analytics API. The user must reconnect after upload scope is added.
4. Start the backend with `npm run dev` or `npm start`; start the frontend separately with `npm run dev:client`. Vite proxies `/api` and `/renders` to `http://localhost:5000`; set `BACKEND_URL` to use another backend during frontend development. For separate production hosting, set `VITE_API_URL` to the backend URL during the frontend build (for example, `https://your-backend.onrender.com`; `/api` is added automatically if omitted). Set the backend's `FRONTEND_URL` to the exact deployed frontend origin (for example, `https://your-app.vercel.app`) so browser requests pass CORS. Use **Preview Video (No Upload)** in the dashboard to render a Short without consuming a YouTube upload.
5. Install FFmpeg and FFprobe with the `drawtext` and `ass` filters on the backend host. Optional licensed whoosh/impact SFX go in `assets/sfx/`; ambient/tension music goes in `assets/audio/` (use a filename containing `ambient`, `bgm`, `music`, `suspense`, or `tension`). A Storyboard Director plans four voiceover-aligned acts before a second Gemini call writes story-specific Canvas 2D animation. `@napi-rs/canvas` renders code locally in a restricted `node:vm` context; if Gemini is unavailable, illustrated vector scenes are selected from spoken Hindi/Hinglish keywords without extra in-scene text. Set `GEMINI_API_KEY` and optionally `GEMINI_API_KEY_2`/`GEMINI_API_KEYS`; never expose them in the frontend. Missing music and hook SFX are synthesized locally for each render and cleaned up afterward.

## Install on mobile or desktop

- The frontend is an installable Progressive Web App (PWA). Open the deployed site over HTTPS, then go to **Settings → Open install page → Install Dimag AI**. Supported browsers show their native install prompt; if the prompt is unavailable, use the browser menu's **Install app** or **Add to Home screen** action.
- On iPhone/iPad, open the site in Safari, tap **Share → Add to Home Screen → Add**.
- The PWA uses the pink app icon and can cache the app shell/static assets for offline launch. API actions still require an internet connection and the backend.
- This creates a browser-installed web app, not an APK or a Play Store/App Store package.

The OAuth encryption key must be 32 random bytes encoded as 64 hex characters. The OAuth state secret should be a separate random secret. Never commit `.env`.
Set `FRONTEND_URL` to the frontend origin and set `YOUTUBE_REDIRECT_URI` to the exact callback registered in Google Cloud. The video table includes the 10 latest uploads and their YouTube Data API view counts immediately; subscriber changes and watch hours are from the latest 90 days of YouTube Analytics and may take 24–48 hours to process. Channel totals are lifetime totals from the Data API. Brain learning uses the last 10 uploaded videos' views, average view duration, and average view percentage from YouTube Analytics.

## Automatic video publishing

- Before each automated script or draft, the backend fetches YouTube Analytics for the channel's ten newest uploads (views, average view duration, and average view percentage), asks Gemini for an evidence-based diagnosis and next experiment, and stores the metrics, diagnosis, and experiment notes in channel brain memory. The top performers also contribute saved winning topics, hook patterns, and keywords. Gemini uses these winners for 70% of new concepts and explores a fresh angle inside the channel niche for the other 30%; `GET /api/brain/:channelId` exposes the learned fields. If a provider temporarily fails and saved learning exists, publishing reuses saved data and surfaces a warning instead of blocking the draft.
- The backend generates a tightly paced Hindi/Hinglish loopable script and timestamped beats with Gemini, generates Hindi speech with Gemini TTS (falling back to Microsoft Edge TTS `hi-IN-MadhurNeural` for Gemini quota/request errors), renders an 8 fps, 540x960 vertical MP4 from one contiguous vector frame sequence to keep free-tier encoding bounded, and uploads it to the authorized channel using that channel's saved Private/Public visibility.
- Spoken text is sanitized before synthesis; each 18-24 second narration is split into four ordered 4.5-6 second story scenes, with subtitle timing scaled to the voiceover and kept continuous across scene boundaries. The Director syncs exact spoken words, attention hooks, camera motion, and scene palettes; the Canvas animator creates expressive, scene-specific action through a restricted VM canvas facade with a 350 ms per-frame limit. Scene transitions crossfade over the dark `#071019` backdrop. Script-format validation failures continue through the configured Gemini model/key chain before using offline fallback. If Gemini is unavailable, multi-layer illustrated vector scenes use narration-driven motifs such as neural pathways, golden balance scales, spotlight-revealed keys and masks, chess stairways, and facing silhouettes, with no text inside the artwork. Fallback scripts are randomly selected while excluding the last five saved fallback titles/scripts and the five most recent published titles; they use complete 3-4 word hooks of at most 24 characters. Hooks show only during the first two seconds; captions stay in synchronized 2-3 word groups and highlight the active word in gold. No floating callout pills are used. Voiceover and the existing BGM ducking level (`volume=0.12`) are preserved. The complete temporary frame set is capped below 2 MB, and the single-pass FFmpeg encode pipeline is stopped within 45 seconds. Video encoding uses one FFmpeg thread, `ultrafast`, and CRF 28. Temporary vector frames, subtitle files, synthesized music, and hook files are removed even on failure. SEO metadata keeps titles under 55 characters, adds 12–15 niche tags, and uses the channel's five focused hashtags.
- The Agent Brain upload visibility toggle saves **Private** or **Public** per channel in MongoDB. Private is the default and creates an unpublished draft for review; Public uploads are immediately visible. Manual and scheduled uploads both use the same saved channel setting.
- Clicking **Create Private Draft** or **Create & Publish Short** in the dashboard or Agent Brain generates a channel-relevant script, voiceover, and video, then uploads it with the selected visibility. Confirm the selected channel and mode before switching to Public.
- By default, the scheduler starts one daily upload cycle at 4:00 PM in `Asia/Kolkata` (`0 16 * * *` in that timezone, equivalent to `30 10 * * *`). The cycle uses each channel's saved visibility (Private by default). A separate 30-minute schedule retries a pending cycle until it succeeds; after success it waits until 4:00 PM the next day. Set `AUTOMATION_CRON=disabled` to turn it off. Other `AUTOMATION_CRON` expressions are ignored so a stale expression cannot shift the daily run.
- A successful manual **Create & Publish Short** after the daily start time completes that day's pending cycle, preventing scheduled retries from creating a second upload. A manual upload before 4:00 PM does not cancel that day's scheduled run.
- `AUTOMATION_START_HOUR` selects the daily start hour from 0 to 23 in `AUTOMATION_TIMEZONE`; defaults are `16` and `Asia/Kolkata`. The daily schedule and its half-hour retry schedule are managed separately.
- `AUTOMATION_TIMEZONE` must be a valid IANA timezone, such as `Asia/Kolkata` or `America/Los_Angeles`; values like `Asia` are incomplete. If it is invalid, the backend still starts but scheduled publishing stays disabled until the value is corrected.
- Set `GEMINI_API_KEY`, `GEMINI_API_KEY_2`, and/or comma-separated `GEMINI_API_KEYS` in the backend environment. Keys are deduplicated and rotated across requests; retryable provider failures cascade through the configured key/model pairs. Text requests use a 25-second SDK timeout and default to `gemini-3.8-flash`, `gemini-3.5-flash`, and `gemini-3.5-flash-lite`; optionally override the chain with comma-separated `GEMINI_TEXT_MODELS`. TTS stays on the configured audio model and only rotates keys. Never expose API keys in the frontend or commit their values.
- `YOUTUBE_CATEGORY_ID=22` sets YouTube's category ID (22 = People & Blogs).
- `YOUTUBE_MADE_FOR_KIDS=false` must reflect the channel's actual audience; set it to `true` for content directed to children.
- `GEMINI_TTS_MODEL` and `GEMINI_TTS_VOICE` select the Gemini speech model and voice; defaults are `gemini-3.8-flash-tts` and `Puck`.
- The scheduled job skips channels whose saved OAuth grant does not include `youtube.upload`. Reconnect each existing channel in Settings and accept the additional YouTube upload permission. Refresh tokens cannot gain a new scope without user consent.
- `fluent-ffmpeg` does not bundle FFmpeg. Set `FFMPEG_PATH` and `FFPROBE_PATH` if executables are not on `PATH`; the renderer checks for the binary, `drawtext`, and `ass` filters before processing.
- Generated voiceover and visual temporaries are removed after the run. The latest rendered file is stored at `renders/short_output.mp4`; it is not exposed as a public download route.
- The backend must stay running at the scheduled time. Serverless or sleeping hosts need an external scheduler/always-on worker instead of an in-process cron.
- An external cron can issue `GET /api/automation/trigger` as a fallback. Configure `AUTOMATION_TRIGGER_SECRET` and send it in the `X-Automation-Trigger-Secret` header (or as a Bearer token); requests are rejected if the secret is unset or invalid. The endpoint returns `202 Accepted` immediately and the cycle check will skip a cycle that already succeeded for its IST date. For example, schedule this GET at 16:00 `Asia/Kolkata` in cron-job.org.
- Gemini TTS uses the configured Gemini API key and quota. On Gemini 400/429 or quota-exceeded errors, voiceover generation falls back to Microsoft Edge TTS; both providers produce MP3 for the renderer. Edge TTS requires an internet connection and can fail independently if Microsoft's service is unavailable.
- YouTube may restrict public uploads from API projects that have not completed YouTube's required API audit. The API's accepted privacy status does not guarantee public visibility for an unaudited project.

## Google OAuth and analytics troubleshooting

- In Google Cloud Console, enable **YouTube Data API v3** and **YouTube Analytics API** in the same project as the OAuth client. If the Analytics API was just enabled, wait a few minutes and refresh analytics.
- If the OAuth consent screen is in **Testing**, add each Google account that will connect a channel under **Google Auth Platform → Audience → Test users**. Otherwise Google can show `access_denied` because the app has not granted that account access.
- The authorized redirect URI must exactly match `YOUTUBE_REDIRECT_URI`, including protocol, host, port, and path.
- Publish failures now identify the failed pipeline stage in the UI and backend logs (for example, `generating-voiceover` or `uploading-to-youtube`). Use the backend log entry at the same time as the failed request to diagnose provider or infrastructure details.
- Gemini TTS models do not support the developer instruction used by text models; voiceover requests send only the sanitized script as spoken text. Gemini 400/429 and quota-exceeded errors use the Microsoft Edge TTS fallback; if both services fail, the backend logs both errors.
- If the UI says the failure happened while `saving-upload-record`, `saving-channel-memory`, or `cleaning-temporary-files`, check the connected YouTube channel before retrying; YouTube may already have accepted the video.

## API

- `GET /api/health` — process health, uptime, and the most recent automated cycle status, step, and error (if any).
- `GET /api/automation/trigger` — authenticated asynchronous daily-cycle fallback trigger; requires `AUTOMATION_TRIGGER_SECRET`.
- `GET /api/brain/:channelId` — get or initialize channel memory, including analytics, diagnosis, experiment notes, winning topics, hook patterns, and keywords.
- `POST /api/brain/cycle` — JSON body `{ "channelId": "..." }`; generate a text-only Short draft.
- `POST /api/brain/publish` — JSON body `{ "channelId": "..." }`; generate a Short, render voiceover and video, and upload using the channel's saved visibility. Returns the YouTube URL; rejects overlapping publishes for the same channel.
- `POST /api/brain/chat` — JSON body `{ "prompt": "..." }`; ask Gemini using the configured text model/key chain (defaults to Gemini 3.8 Flash, 3.5 Flash, and 3.5 Flash-Lite).
- `POST /api/brain/mistake` — JSON body `{ "channelId": "...", "videoId": "...", "issue": "...", "retentionDropAt": "...", "ruleUpdated": "..." }`.
- `POST /api/brain/tactic` — JSON body `{ "channelId": "...", "title": "...", "impact": "...", "description": "..." }`.
- `GET /api/youtube/auth-url` — obtain a Google consent URL; callback discovers channels owned by the account.
- `GET /api/youtube/oauth2callback` — Google OAuth callback; stores the refresh token encrypted in MongoDB and redirects to the frontend.
- `GET /api/youtube/channels` — list connected channels.
- `PATCH /api/youtube/channels/:channelId/privacy` — JSON body with `publishPrivacy` set to `"private"` or `"public"`; save the per-channel upload visibility mode.
- `DELETE /api/youtube/channels/:channelId` — remove a channel’s saved backend token.
- `GET /api/youtube/stats/:channelId` — channel totals and per-video analytics.
