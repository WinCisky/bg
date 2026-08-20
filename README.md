# bkg-endpoint

A single-file Cloudflare Worker that returns one random **CC0 (public domain) landscape image** as JSON, sourced live from the [Wikimedia Commons API](https://commons.wikimedia.org/w/api.php).

Built to back a desktop/browser wallpaper or a site hero image: the URLs it hands out are at least 2560px wide, landscape-oriented, free of restrictions, and free of recognisable people.

## Response

Any path, any query string — every request returns the same shape:

```json
{
  "url": "https://upload.wikimedia.org/wikipedia/commons/thumb/e/ef/Landscape_of_Tabriz_03.jpg/3840px-Landscape_of_Tabriz_03.jpg",
  "title": "Landscape of Tabriz 03",
  "creator": "Mostafameraji",
  "license": "cc0",
  "licenseUrl": "https://creativecommons.org/publicdomain/zero/1.0/",
  "source": "wikimedia",
  "sourceUrl": "https://commons.wikimedia.org/w/index.php?curid=93447633"
}
```

`title`, `creator` and `sourceUrl` may be `null` when Commons has no usable metadata for the file. CC0 waives attribution, but the fields are there so consumers can credit anyway.

Two response headers matter:

| Header | Meaning |
| --- | --- |
| `Cache-Control` | `public, max-age=<seconds left in the current 3-minute slot>` — so no downstream cache pins one image past its rotation. |
| `X-Cache` | `HIT`, `STALE`, `MISS`, or `FALLBACK` (see below). |

## How it works

The Worker never calls Commons per request. It caches a **batch** of images and rotates through it on the wall clock:

1. **`HIT`** — a batch younger than 1 hour is in the [Cache API](https://developers.cloudflare.com/workers/runtime-apis/cache/); serve from it.
2. **`STALE`** — the batch is older than 1 hour: serve it immediately and refresh in the background via `ctx.waitUntil`. A failed refresh silently leaves the old batch in place.
3. **`MISS`** — nothing cached: fetch a fresh batch from Commons, store it, serve it.
4. **`FALLBACK`** — cache empty *and* Commons unreachable: serve one of five hard-coded URLs in `FALLBACK_IMAGES`.

Freshness is tracked by a `fetchedAt` timestamp inside the cached body, not by the cache entry's own TTL. The entry deliberately lives for 7 days so it survives as a stale fallback long after it stops counting as fresh.

Within a batch of 20, the served image advances every `3600 / 20 = 180` seconds, so one batch walks its images exactly once per hour. Every request landing in the same 3-minute slot gets the same image. Net effect: roughly **one upstream API call per hour per datacenter**, however busy the endpoint is.

### Choosing the images

The upstream query is a `generator=search` over the File namespace with `gsrsort=random`, intersecting `incategory:"CC-Zero"` with the two curated quality categories (`Quality_images` and `Featured_pictures_on_Wikimedia_Commons`) — a pool of roughly 11,950 files. One of ten `QUERY_TERMS` (`landscape`, `forest`, `coast`, …) is rotated in per fetch, since search relevance is per-term and rotating reaches far more of the pool than any single term does. If a narrow term comes back empty, it retries once on `landscape`.

Every returned file then has to survive `normalize()`:

- **License** — `LicenseShortName` must literally be `CC0`. The category search is only a pre-filter; this is the guarantee.
- **Restrictions** — any non-empty `Restrictions` field (personality rights, trademark, insignia) rejects the file. The search excludes the personality-rights category too, but that index lags and covers only that one restriction.
- **People** — `Categories` is matched against `PEOPLE_CATEGORY`, since personality-rights tagging is opt-in and plenty of photographs of people are untagged. `ARTWORK_CATEGORY` rescues paintings, statues and the like, which are categorised as portraits but depict no living subject.
- **Aspect ratio** — between 1.2 and 2.4, rejecting portrait images and panorama strips (Wikivoyage banners run 7:1).
- **Resolution** — files at or above 3840px get the rendered 3840px thumbnail; files between 2560px and 3840px are served as the untouched original if under 8 MB; anything narrower is dropped. This keys off the *original* width, never `thumbwidth`: MediaWiki upscales on demand rather than refusing, so asking a 2017px file for 3840px returns a real 3840px response that is pure interpolated mush.

Metadata is scrubbed on the way out — Commons returns HTML, not text (the `Artist` field is a full anchor tag), and `cleanText()` strips tags, hidden Wikidata qualifier blocks and entities, then truncates to 120 characters. These values go out as JSON that a consumer may well drop straight into a page.

## Configuration

All knobs are constants at the top of `worker.js`:

| Constant | Default | Notes |
| --- | --- | --- |
| `BATCH_SIZE` | `20` | Images cached per upstream call. |
| `FRESH_TTL` | `3600` | Seconds a batch is served as a `HIT`. |
| `CACHE_TTL` | `604800` | Seconds the batch survives as a stale fallback. |
| `ROTATE_TTL` | `FRESH_TTL / BATCH_SIZE` | Derived; one full walk of the batch per `FRESH_TTL`. |
| `THUMB_WIDTH` | `3840` | Must be one of Wikimedia's allowed thumbnail widths (20, 40, 60, 120, 250, 330, 500, 960, 1280, 1920, 3840) — anything else 400s. |
| `MIN_WIDTH` | `2560` | Floor for serving an original untouched. |
| `MAX_ORIGINAL_BYTES` | `8 MB` | Cap for originals served untouched. |
| `MIN_ASPECT` / `MAX_ASPECT` | `1.2` / `2.4` | |
| `CACHE_KEY_PATH` | `/cc0-batch-3` | Fixed path so every request maps to one cache entry. **Bump the suffix whenever the cached shape changes** — entries live for `CACHE_TTL`, so a stale batch outlives a deploy otherwise. |
| `USER_AGENT` | `bkg-endpoint/2.0 (…)` | Must carry a real contact address. |

## Deploying

The repository is just `worker.js` — no build step, no dependencies, no `package.json`. Paste it into a Worker in the Cloudflare dashboard, or deploy with [Wrangler](https://developers.cloudflare.com/workers/wrangler/) by adding a `wrangler.jsonc`:

```jsonc
{
  "name": "bkg-endpoint",
  "main": "worker.js",
  "compatibility_date": "2026-08-20"
}
```

```sh
npx wrangler dev     # local
npx wrangler deploy  # publish
```

**The Cache API is a no-op in the dashboard editor and the Playground**, so every request there reports `X-Cache: MISS` and hits Commons. Deploy the Worker (or run `npx wrangler dev --remote`) to see real cache behaviour.

## Attribution

Images come from Wikimedia Commons under [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/).

## License

MIT — see [LICENSE](LICENSE).
