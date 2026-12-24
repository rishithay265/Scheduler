# Platform limits

Read from the official docs on 2026-12-24. Every number below has a source link. Where two official pages disagree, both figures are listed and the app uses the stricter one.

The limits the code enforces live in `src/lib/platforms/limits.ts`. Change them there when the docs change.

## Instagram

The app uses **Instagram API with Unified Login**. Meta's overview (updated 2026-10-29) recommends it for new integrations, and apps created since late October 2026 no longer get the "API setup with Instagram login" option in the dashboard. People sign in through a Facebook Login for Business configuration, pick the Instagram accounts to share, and the app receives a system-user access token. No Facebook Page is needed. The Meta app must belong to a business portfolio, and accounts must be Business or Creator accounts.

### Auth and permissions

| Item | Value | Source |
|---|---|---|
| Login options | Unified Login for new integrations, Instagram Login for existing ones, Facebook Login for Page-linked ones | [Instagram Platform overview](https://developers.facebook.com/documentation/instagram-platform/overview) |
| Login page | `https://www.facebook.com/dialog/oauth` with `client_id` (Meta app ID), `config_id`, `redirect_uri`, `response_type=code`, `state`. `config_id` replaces `scope` | [Facebook Login for Business](https://developers.facebook.com/documentation/facebook-login/facebook-login-for-business), the Login URL shown in the app dashboard |
| Permissions | `instagram_basic`, `instagram_content_publish`, set in the configuration. The dashboard's template also adds ads, comments and messages permissions, which this app does not use | [Instagram Platform overview](https://developers.facebook.com/documentation/instagram-platform/overview), [Content Publishing](https://developers.facebook.com/documentation/instagram-platform/content-publishing) |
| Code exchange | `GET https://graph.facebook.com/{version}/oauth/access_token?client_id&client_secret&redirect_uri&code` with the Meta app ID and secret | [Facebook Login for Business](https://developers.facebook.com/documentation/facebook-login/facebook-login-for-business) |
| Token | Business Integration System User access token. Never expires by default. A configuration can set 60 days instead | same |
| Refresh (60-day tokens only) | `GET /oauth/access_token?grant_type=fb_exchange_token&client_id&client_secret&set_token_expires_in_60_days=true&fb_exchange_token=`. Must happen within the 60 days. Tokens that never expire need none | [System user tokens](https://developers.facebook.com/docs/business-management-apis/system-users/install-apps-and-generate-tokens) |
| Granted permissions and expiry | `GET /debug_token?input_token=&access_token={app-id}|{app-secret}` | [Access tokens](https://developers.facebook.com/documentation/facebook-login/guides/access-tokens) |
| Accounts granted | `GET /me/assigned_instagram_accounts?fields=id,username,name,profile_picture_url`. `/me` is the system user, not the Instagram account. Meta's overview does not print this endpoint: it is taken from working integrations and is confirmed on the first live connection | [integration write-up](https://www.tryadeli.com/blog/instagram-api-unified-login-integration) |
| API host | `graph.facebook.com` | [Instagram Platform overview](https://developers.facebook.com/documentation/instagram-platform/overview) |
| Access level | Standard Access reaches only people with a role on the Meta app (Instagram Testers). Advanced Access (App Review, app Live) to serve other people's accounts | app dashboard, [Instagram Platform overview](https://developers.facebook.com/documentation/instagram-platform/overview) |

The app always gives Meta a URL to fetch media from, and does not use resumable uploads through `rupload.facebook.com`.

### Publishing flow

1. `POST /{ig-id}/media` creates a container (`image_url`, or `video_url` with `media_type=REELS`, or `media_type=CAROUSEL` with `children`).
2. `GET /{container-id}?fields=status_code` until `FINISHED`. Values: `IN_PROGRESS`, `FINISHED`, `PUBLISHED`, `ERROR`, `EXPIRED`.
3. `POST /{ig-id}/media_publish` with `creation_id`.

Source: [Content Publishing](https://developers.facebook.com/docs/instagram-platform/content-publishing/).

Meta fetches the media itself at publish time, so the file has to be on a public URL at that moment. The worker hands Meta a Supabase Storage signed URL.

Meta recommends polling the container once a minute for at most 5 minutes. The worker polls at 0, 5, 15, 30 and 60 seconds, then once a minute, and stops at 5 minutes. That is at most 9 status reads per post, and it lets an image go live inside the 2-minute target.

`status_code` is also how the worker resolves a publish call whose result is unknown. `PUBLISHED` means the post is live, `FINISHED` means it is not.

### Rate limits

| Limit | Value | Source |
|---|---|---|
| Published posts per account | 100 per rolling 24 hours, carousel counts as 1, enforced on `media_publish` | [Content Publishing](https://developers.facebook.com/docs/instagram-platform/content-publishing/) |
| Same limit, other pages | 50 per 24 hours (`quota_total: 50`, `quota_duration: 86400`) | [content_publishing_limit](https://developers.facebook.com/documentation/instagram-platform/instagram-graph-api/reference/ig-user/content_publishing_limit.md), carousel section of [Content Publishing](https://developers.facebook.com/docs/instagram-platform/content-publishing/) |
| Containers created per account | 400 per rolling 24 hours | [IG User Media](https://developers.facebook.com/documentation/instagram-platform/instagram-graph-api/reference/ig-user/media) |
| Container lifetime | 24 hours unpublished, then `EXPIRED` | same |

The docs give both 100 and 50 for the daily publish limit. The worker asks `GET /{ig-id}/content_publishing_limit?fields=quota_usage,config` before each publish and uses the `quota_total` Meta returns. If that call fails it falls back to 50.

### Media specs

Source for this section: [IG User Media](https://developers.facebook.com/documentation/instagram-platform/instagram-graph-api/reference/ig-user/media).

| Type | Spec |
|---|---|
| Image | JPEG only (no MPO, no JPS). Max 8 MB. Aspect ratio 4:5 to 1.91:1. Width 320 to 1440 px (outside that it is scaled). sRGB |
| Reel (any single video) | MP4 or MOV, moov atom at the front, no edit lists. H.264 or HEVC, progressive, closed GOP, 4:2:0. AAC audio, 48 kHz max, mono or stereo. 23 to 60 fps. Max width 1920 px. Aspect ratio 0.01:1 to 10:1, 9:16 recommended. Max 25 Mbps video. 3 seconds to 15 minutes. Max 300 MB |
| Carousel | Up to 20 items, images and videos can mix, no Reels. Images are cropped to the first image's aspect ratio |
| Story video | 3 to 60 seconds, max 100 MB. The app does not publish Stories |
| Caption | Max 2,200 characters, 30 hashtags, 20 @mentions. Not supported on carousel children |
| Alt text | Images only, up to 1,000 characters |

PNG, WebP and GIF are rejected for Instagram at upload validation. The app does not convert them.

### Not supported through the API

Shopping tags and filters ([Content Publishing](https://developers.facebook.com/docs/instagram-platform/content-publishing/)). Story stickers ([IG User Media](https://developers.facebook.com/documentation/instagram-platform/instagram-graph-api/reference/ig-user/media)).

### Pricing

The docs read for this file list no charge for the Instagram API. App Review is needed for Advanced Access.

## X

### Auth and scopes

| Item | Value | Source |
|---|---|---|
| Flow | OAuth 2.0 Authorization Code with PKCE, confidential client | [Authorization Code](https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code) |
| Authorize URL | `https://x.com/i/oauth2/authorize` | same |
| Token URL | `https://api.x.com/2/oauth2/token`, `Authorization: Basic base64(client_id:client_secret)` | [User Access Token](https://docs.x.com/fundamentals/authentication/oauth-2-0/user-access-token.md) |
| Revoke URL | `https://api.x.com/2/oauth2/revoke` | same |
| Scopes | `tweet.read`, `tweet.write`, `users.read`, `media.write`, `offline.access` | [Create Post](https://docs.x.com/x-api/posts/create-post.md), [Initialize Media Upload](https://docs.x.com/x-api/media/initialize-media-upload.md), [Authorization Code](https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code) |
| Auth code | Valid 30 seconds | [Authorization Code](https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code) |
| Access token | 2 hours | same |
| Refresh token | Issued only with `offline.access` | same |

The docs do not say whether a refresh token can be used twice. The worker assumes every refresh returns a new refresh token and that the old one is dead, and it saves the new pair in the same transaction that holds a row lock on the account.

### Publishing flow

1. `POST /2/media/upload/initialize` with `media_type`, `total_bytes`, `media_category`.
2. `POST /2/media/upload/{id}/append` with `segment_index` and the bytes, one call per chunk.
3. `POST /2/media/upload/{id}/finalize`.
4. If `processing_info` comes back, `GET /2/media/upload?command=STATUS&media_id={id}` every `check_after_secs` until `succeeded` or `failed`.
5. `POST /2/tweets` with `text` and `media.media_ids`.

Source: [Chunked Media Upload](https://docs.x.com/x-api/media/quickstart/media-upload-chunked). The old `command=INIT/APPEND/FINALIZE` form on `POST /2/media/upload` is deprecated on that page.

An uploaded `media_id` expires after 24 hours (`expires_after_secs: 86400`).

### Rate limits

Source: [Rate Limits](https://docs.x.com/x-api/fundamentals/rate-limits).

| Endpoint | Per user | Per app |
|---|---|---|
| `POST /2/tweets` | 100 per 15 min | 10,000 per 24 hours |
| `DELETE /2/tweets/:id` | 50 per 15 min | |
| `GET /2/users/me` | 75 per 15 min | |
| `GET /2/users/:id/tweets` | 900 per 15 min | 10,000 per 15 min |
| `POST /2/media/upload/initialize`, `append`, `finalize` | 1,875 per 15 min each | 180,000 per 24 hours each |
| `GET /2/media/upload` (status) | 1,000 per 15 min | 100,000 per 24 hours |

The [integration guide](https://docs.x.com/x-api/posts/manage-tweets/integrate.md) gives different numbers for creating posts: 200 per user per 15 minutes, and 300 per 3 hours shared with reposts. The worker holds each account to 100 per 15 minutes and 300 per 3 hours, and all accounts together to 10,000 per 24 hours.

Every response carries `x-rate-limit-limit`, `x-rate-limit-remaining` and `x-rate-limit-reset`. A 429 means wait until the reset time. The worker stores the reset time and does not call again before it.

### Media specs

Sources: [Media Best Practices](https://docs.x.com/x-api/media/quickstart/best-practices), [Chunked Media Upload](https://docs.x.com/x-api/media/quickstart/media-upload-chunked).

| Type | Spec |
|---|---|
| Image | JPG, PNG, GIF, WEBP. Max 5 MB |
| Animated GIF | Max 15 MB with chunked upload. Max 1280x1080, 350 frames, 300 million pixels total |
| Video | Use chunked upload. 0.5 seconds to 20 minutes and 512 MB by default, 6 hours and 16 GB for Premium or verified accounts. 32x32 to 1280x1024. Up to 60 fps. Aspect ratio 1:3 to 3:1. H.264 High Profile, YUV 4:2:0, AAC LC audio, mono or stereo, no open GOP, progressive scan |
| Chunk | Up to 8 MB per `append`, up to 10,000 chunks. The worker sends 4 MB chunks |
| Per post | 1 video, or 1 GIF, or several photos |

The docs disagree on photos per post. The [Create Post](https://docs.x.com/x-api/posts/create-post.md) schema allows 1 to 4 `media_ids`. [Media Best Practices](https://docs.x.com/x-api/media/quickstart/best-practices) and the [integration guide](https://docs.x.com/x-api/posts/manage-tweets/integrate.md) say up to 20 photos. The app allows 4.

Limits follow the posting account's Premium status, not the developer plan. An upload can finalize and the post can still be rejected, for example with a 403 "This user is not allowed to post a video longer than 20 minutes."

### Text

Source: [Counting Characters](https://docs.x.com/fundamentals/counting-characters.md).

280 weighted characters. Latin letters and punctuation count 1. Emoji and CJK count 2. Any URL counts 23. Length is measured after NFC normalization. The composer counts with the `twitter-text` library, which implements these rules.

That page says nothing about longer posts for Premium accounts, so the app holds every X caption to 280.

### Rules for self-serve apps

Source: [integration guide](https://docs.x.com/x-api/posts/manage-tweets/integrate.md).

- A post can carry one cashtag. More are rejected.
- A reply is rejected unless the original author mentioned or quoted the replying account. The app does not post replies.

### Pricing

Source: [Pricing](https://docs.x.com/x-api/getting-started/pricing). X bills per call from prepaid credits. There is no free tier on that page and no monthly subscription.

| Call | Price |
|---|---|
| Create a post | $0.015 per request |
| Create a post that contains a URL | $0.200 per request |
| Media metadata | $0.005 per request. The page has no line for the upload itself |
| Read your own posts (used only to check an unknown publish result) | $0.001 per post returned |
| Read a user (used once when an account connects) | $0.010 per user returned |

A post with a link costs 13 times a post without one. The composer shows a warning when an X caption contains a URL.

Thirty text or image posts cost about $0.45. Requests are blocked when the credit balance runs out or the spending limit for the billing cycle is reached, and the worker treats that as a failure it will not retry.

## What the worker does with these numbers

| Rule | Instagram | X |
|---|---|---|
| Publish limit | Live `quota_total` from Meta, else 50 per 24 hours | 100 per 15 min and 300 per 3 hours per account, 10,000 per 24 hours for the app |
| Other limit | 400 containers per 24 hours | Stored `x-rate-limit-reset` |
| Over the limit | The post waits for the window to free up. It does not fail and it does not use a retry | same |
| Token refresh | When the token is over 24 hours old and under 15 days from expiry | When the access token is under 10 minutes from expiry and a post is due, and once a week otherwise |
| Unknown publish result | Read the container's `status_code` | Read the account's recent posts and match the text |
