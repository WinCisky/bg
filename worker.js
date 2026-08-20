/**
 * Welcome to Cloudflare Workers! This is your first worker.
 *
 * - Run "npm run dev" in your terminal to start a development server
 * - Open a browser tab at http://localhost:8787/ to see your worker in action
 * - Run "npm run deploy" to publish your worker
 *
 * Learn more at https://developers.cloudflare.com/workers/
 *
 * Serves a CC0 (public-domain-dedicated) landscape image, searched from the
 * Wikimedia Commons API. One upstream call caches a batch of image URLs; the
 * served image then cycles through that batch, so a busy endpoint still makes
 * roughly one API call per hour per datacenter.
 *
 * Note: the Cache API is a no-op in the dashboard editor and the Playground;
 * deploy the Worker to see real cache hits.
 */

const COMMONS_API = 'https://commons.wikimedia.org/w/api.php';

// CC-Zero intersected with the two curated quality categories: ~11,950 files.
// The unquoted pipe is deliberate — incategory:"A"|"B" silently matches nothing.
const SEARCH_CATEGORIES =
  'incategory:"CC-Zero" incategory:Quality_images|Featured_pictures_on_Wikimedia_Commons';

// Files tagged {{Personality rights}} land here. Excluded at the search level so
// the batch is not spent on results normalize() would throw away anyway; the
// authoritative check is the Restrictions guard in normalize().
const EXCLUDE_CATEGORIES = '-incategory:"Personality rights warning"';

// Rotated per upstream fetch. Search relevance is per-term, so rotating widens
// the pool well past what any single term reaches.
const QUERY_TERMS = [
  'landscape',
  'forest',
  'coast',
  'mountain',
  'river',
  'valley',
  'desert',
  'sunset',
  'lake',
  'national park'
];

const BATCH_SIZE = 20;

const FRESH_TTL = 3600; // 1h: batch is served as a HIT
const CACHE_TTL = 604800; // 7d: batch survives this long as a stale fallback

// Advance to the next cached image every 3 min, so one batch cycles through all
// of its images exactly once over FRESH_TTL.
const ROTATE_TTL = FRESH_TTL / BATCH_SIZE;

// Fixed path so every request maps to the same cache entry, whatever
// path/query it came in on. Bump the suffix whenever the cached shape changes:
// entries live for CACHE_TTL, so a stale batch outlives a deploy otherwise.
const CACHE_KEY_PATH = '/cc0-batch-3';

// TODO: replace with a real contact URL or email before deploying. The Wikimedia
// User-Agent policy requires a way to reach the operator, and generic agents get
// blocked: https://foundation.wikimedia.org/wiki/Policy:User-Agent_policy
const USER_AGENT = 'bkg-endpoint/2.0 (xsimone97@hotmail.it)';

// Wikimedia only renders an allowed list of thumbnail widths — 20, 40, 60, 120,
// 250, 330, 500, 960, 1280, 1920, 3840 — and 400s anything else. 3840 is the
// step above QHD, and costs less than it sounds: a 6720px original comes back as
// 3840x2560 in ~1.4MB.
const THUMB_WIDTH = 3840;

// Below QHD width there is nothing worth serving: Wikimedia happily *upscales*
// rather than refusing, so a 1901px original would come back as 3840px of
// interpolated mush. The floor has to be enforced here.
const MIN_WIDTH = 2560;

// Applies only to originals served untouched, between MIN_WIDTH and THUMB_WIDTH.
const MAX_ORIGINAL_BYTES = 8 * 1024 * 1024;

// Reject panorama strips (Wikivoyage banners are 7:1) and anything portrait.
const MIN_ASPECT = 1.2;
const MAX_ASPECT = 2.4;

// Commons category names that indicate the file depicts people. Matched against
// extmetadata.Categories, which arrives pipe-joined in the imageinfo response.
// 'faces' is deliberately absent: it adds nothing measurable and would collide
// with mountain categories ('North Face').
const PEOPLE_CATEGORY =
  /\b(?:\d+\s+(?:person|people)|people|persons?|portraits?|children|boys?|girls?|men|women|humans?|selfies?|nudes?)\b/i;

// Paintings, statues and the like are categorised as portraits too, but depict
// no living subject and carry no personality rights.
const ARTWORK_CATEGORY =
  /\b(?:paintings?|statues?|sculptures?|drawings?|engravings?|etchings?|frescoe?s?|mosaics?|reliefs?|busts?|coats? of arms|in art|artworks?|manuscripts?|monuments?|memorials?|murals?)\b/i;

const COMMONS_PREFIX = 'https://upload.wikimedia.org/wikipedia/commons/';

// Last line of defence: used only when the cache is empty *and* Commons is
// unreachable. Every URL here was verified to return 200 image/jpeg at 3840px
// under a plain, non-browser User-Agent.
const FALLBACK_IMAGES = [
  {
    url: `${COMMONS_PREFIX}thumb/e/ef/Landscape_of_Tabriz_03.jpg/3840px-Landscape_of_Tabriz_03.jpg`,
    title: 'Landscape of Tabriz 03',
    creator: 'Mostafameraji',
    license: 'cc0',
    licenseUrl: 'https://creativecommons.org/publicdomain/zero/1.0/deed.en/',
    source: 'wikimedia',
    sourceUrl: 'https://commons.wikimedia.org/w/index.php?curid=93447633'
  },
  {
    url: `${COMMONS_PREFIX}thumb/6/6c/Landscape_of_Tabriz_02.jpg/3840px-Landscape_of_Tabriz_02.jpg`,
    title: 'Landscape of Tabriz 02',
    creator: 'Mostafameraji',
    license: 'cc0',
    licenseUrl: 'https://creativecommons.org/publicdomain/zero/1.0/deed.en/',
    source: 'wikimedia',
    sourceUrl: 'https://commons.wikimedia.org/w/index.php?curid=93447630'
  },
  {
    url: `${COMMONS_PREFIX}thumb/2/23/Landscape_of_Tabriz_06.jpg/3840px-Landscape_of_Tabriz_06.jpg`,
    title: 'Landscape of Tabriz 06',
    creator: 'Mostafameraji',
    license: 'cc0',
    licenseUrl: 'https://creativecommons.org/publicdomain/zero/1.0/deed.en/',
    source: 'wikimedia',
    sourceUrl: 'https://commons.wikimedia.org/w/index.php?curid=93447637'
  },
  {
    url: `${COMMONS_PREFIX}thumb/7/72/Metropolitian_Istanbul_-_Landscapes_of_Turkey_12.jpg/3840px-Metropolitian_Istanbul_-_Landscapes_of_Turkey_12.jpg`,
    title: 'Metropolitian Istanbul - Landscapes of Turkey 12',
    creator: 'Mostafameraji',
    license: 'cc0',
    licenseUrl: 'https://creativecommons.org/publicdomain/zero/1.0/deed.en/',
    source: 'wikimedia',
    sourceUrl: 'https://commons.wikimedia.org/w/index.php?curid=93316876'
  },
  {
    url: `${COMMONS_PREFIX}thumb/a/a3/Landscape_of_Khachik_village_-_%D4%BD%D5%A1%D5%B9%D5%AB%D5%AF_%D5%A3%D5%B5%D5%B8%D6%82%D5%B2%D5%AB_%D5%B0%D5%A1%D5%B4%D5%A1%D5%B5%D5%B6%D5%A1%D5%BA%D5%A1%D5%BF%D5%AF%D5%A5%D6%80_%282012%29.jpg/3840px-Landscape_of_Khachik_village_-_%D4%BD%D5%A1%D5%B9%D5%AB%D5%AF_%D5%A3%D5%B5%D5%B8%D6%82%D5%B2%D5%AB_%D5%B0%D5%A1%D5%B4%D5%A1%D5%B5%D5%B6%D5%A1%D5%BA%D5%A1%D5%BF%D5%AF%D5%A5%D6%80_%282012%29.jpg`,
    title: 'Landscape of Khachik village',
    creator: 'Камалян001',
    license: 'cc0',
    licenseUrl: 'https://creativecommons.org/publicdomain/zero/1.0/deed.en/',
    source: 'wikimedia',
    sourceUrl: 'https://commons.wikimedia.org/w/index.php?curid=21067787'
  }
];

function buildApiUrl(term) {
  const url = new URL(COMMONS_API);
  url.searchParams.set('action', 'query');
  url.searchParams.set('format', 'json');
  url.searchParams.set('formatversion', '2');

  // Search the File namespace, and let the API sort randomly: with ~12k files in
  // the pool there is no need to page through offsets to get variety.
  url.searchParams.set('generator', 'search');
  url.searchParams.set('gsrnamespace', '6');
  url.searchParams.set('gsrlimit', String(BATCH_SIZE));
  url.searchParams.set('gsrsort', 'random');
  url.searchParams.set(
    'gsrsearch',
    `filetype:bitmap ${SEARCH_CATEGORIES} ${EXCLUDE_CATEGORIES} ${term}`
  );

  // iiurlwidth makes MediaWiki hand back a rendered thumbnail URL, so the Worker
  // never has to construct one itself.
  url.searchParams.set('prop', 'imageinfo');
  url.searchParams.set('iiprop', 'url|size|extmetadata');
  url.searchParams.set('iiurlwidth', String(THUMB_WIDTH));
  url.searchParams.set(
    'iiextmetadatafilter',
    'LicenseShortName|LicenseUrl|Artist|Restrictions|Categories'
  );

  return url;
}

// The API appends utm_* parameters to the URLs it returns.
function stripTrackingParams(rawUrl) {
  if (typeof rawUrl !== 'string') return null;

  const cut = rawUrl.indexOf('?');
  return cut === -1 ? rawUrl : rawUrl.slice(0, cut);
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntity(match, code) {
  if (code[0] !== '#') return ENTITIES[code.toLowerCase()] ?? match;

  const hex = code[1] === 'x' || code[1] === 'X';
  const point = parseInt(hex ? code.slice(2) : code.slice(1), hex ? 16 : 10);
  return Number.isNaN(point) ? match : String.fromCodePoint(point);
}

// Commons metadata is HTML, not plain text — the Artist field is a full anchor
// tag. Flatten it: these values go out as JSON that a consumer may well drop
// straight into a page.
function cleanText(value) {
  if (typeof value !== 'string') return null;

  const text = value
    // Hidden blocks hold Wikidata qualifiers ("label QS:Len,'River Landscape'").
    // They have to go before the tags do, or their text is left behind.
    .replace(/<(div|span)[^>]*display:\s*none[^>]*>.*?<\/\1>/gis, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, decodeEntity)
    // Belt and braces, for qualifiers that were not inside a hidden block.
    .replace(/\b(?:label|title)\s+QS:\S*/gi, ' ')
    .replace(/^File:/, '')
    .replace(/\.(jpe?g|png)$/i, '')
    .replace(/\s+/g, ' ')
    .trim();

  return text ? text.slice(0, 120) : null;
}

function depictsPeople(categories) {
  if (typeof categories !== 'string') return false;

  return categories
    .split('|')
    .some((name) => PEOPLE_CATEGORY.test(name) && !ARTWORK_CATEGORY.test(name));
}

// Picks the best URL for a file, or null when it cannot fill a QHD screen.
//
// Note this keys off the *original* width, never thumbwidth: MediaWiki reports
// thumbwidth as THUMB_WIDTH whatever it was given, because it upscales on demand
// instead of refusing. Asking a 2017px file for 3840px yields a real 3840px
// response that just happens to be interpolated.
function pickUrl(info) {
  if (info.width >= THUMB_WIDTH) return stripTrackingParams(info.thumburl);

  // Between QHD and 4K there is no allowed thumbnail step to ask for — the next
  // one down is 1920, which is what made this endpoint look soft in the first
  // place. The original is already wider than the screen, so serve it untouched.
  if (info.width >= MIN_WIDTH && info.size <= MAX_ORIGINAL_BYTES) {
    return stripTrackingParams(info.url);
  }

  return null;
}

function normalize(page) {
  const info = page.imageinfo?.[0];
  if (!info || !info.width || !info.height) return null;

  const meta = info.extmetadata ?? {};

  // Authoritative check, straight off the license template. The category search
  // already filters, but this is what actually guarantees CC0.
  if (meta.LicenseShortName?.value !== 'CC0') return null;

  // Personality rights, trademark, insignia — CC0 or not, a restricted file is not
  // something this endpoint should hand out as a background. The search excludes
  // the personality-rights category, but the index lags and covers only that one
  // restriction, so this is the check that actually holds.
  if (meta.Restrictions?.value) return null;

  // Personality rights are opt-in, so plenty of untagged photographs of people get
  // through the check above. Their categories give them away.
  if (depictsPeople(meta.Categories?.value)) return null;

  const aspect = info.width / info.height;
  if (aspect < MIN_ASPECT || aspect > MAX_ASPECT) return null;

  const url = pickUrl(info);
  if (!url) return null;

  return {
    url,
    title: cleanText(page.title),
    creator: cleanText(meta.Artist?.value),
    license: 'cc0',
    licenseUrl: meta.LicenseUrl?.value ?? 'https://creativecommons.org/publicdomain/zero/1.0/',
    source: 'wikimedia',
    sourceUrl: info.descriptionurl ?? null
  };
}

async function fetchTerm(term) {
  const response = await fetch(buildApiUrl(term), {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' }
  });

  // 429 is the one to expect. Commons throttles search on a short window
  // (Retry-After has been observed at 16s), so rather than retrying inline this
  // throws and lets the caller fall back to the stale batch or FALLBACK_IMAGES.
  if (!response.ok) throw new Error(`Commons responded ${response.status}`);

  const data = await response.json();

  // The API reports its own errors in a 200 body, so response.ok is not enough.
  if (data.error) throw new Error(`Commons error: ${data.error.code ?? 'unknown'}`);

  return (data.query?.pages ?? []).map(normalize).filter(Boolean);
}

async function fetchBatch() {
  const term = QUERY_TERMS[Math.floor(Math.random() * QUERY_TERMS.length)];
  let images = await fetchTerm(term);

  // A narrow term plus the resolution floor can empty out a whole batch.
  // 'landscape' has the largest pool, so retry there once.
  if (images.length === 0 && term !== 'landscape') {
    images = await fetchTerm('landscape');
  }

  if (images.length === 0) throw new Error('Commons returned no usable images');
  return images;
}

// Picks by wall clock rather than at random, so the batch is walked in a stable
// order: every request inside the same slot gets the same image, and the next
// slot advances one entry. Taking it modulo the actual length keeps this
// correct for short batches and for the fallback list.
function pickImage(images, nowSeconds) {
  const slot = Math.floor(nowSeconds / ROTATE_TTL);
  return images[slot % images.length];
}

function serve(images, nowSeconds, cacheState) {
  // Expire exactly when the image rotates, so no downstream cache pins one
  // image for longer than a slot.
  const maxAge = ROTATE_TTL - (nowSeconds % ROTATE_TTL);

  const response = Response.json(pickImage(images, nowSeconds), {
    headers: { 'Cache-Control': `public, max-age=${maxAge}` }
  });
  response.headers.set('X-Cache', cacheState);
  return response;
}

async function refreshBatch(cache, cacheKey) {
  const images = await fetchBatch();

  const entry = Response.json(
    { fetchedAt: Math.floor(Date.now() / 1000), images },
    { headers: { 'Cache-Control': `public, max-age=${CACHE_TTL}` } }
  );

  await cache.put(cacheKey, entry);
  return images;
}

export default {
  async fetch(request, env, ctx) {
    const cache = caches.default;
    const cacheKey = new Request(new URL(CACHE_KEY_PATH, request.url), { method: 'GET' });
    const nowSeconds = Math.floor(Date.now() / 1000);

    try {
      // 1. Try to fetch the stored batch from the cache
      const cached = await cache.match(cacheKey);

      if (cached) {
        const { fetchedAt, images } = await cached.json();

        if (Array.isArray(images) && images.length > 0) {
          // Freshness is tracked in the body, not by the cache TTL: the entry
          // deliberately outlives FRESH_TTL so it is still there to serve when
          // Commons is down.
          if (nowSeconds - fetchedAt < FRESH_TTL) {
            console.info({ message: 'Cache hit!' });
            return serve(images, nowSeconds, 'HIT');
          }

          // 2. Stale: serve immediately, refresh in the background. A failed
          //    refresh just leaves the current batch in place.
          console.info({ message: 'Cache stale, revalidating' });
          ctx.waitUntil(
            refreshBatch(cache, cacheKey).catch((err) =>
              console.error({ message: 'Background refresh failed', error: err.message })
            )
          );
          return serve(images, nowSeconds, 'STALE');
        }
      }

      // 3. Nothing cached: fetch a fresh batch from Commons
      try {
        const images = await refreshBatch(cache, cacheKey);
        return serve(images, nowSeconds, 'MISS');
      } catch (err) {
        // 4. Upstream unreachable with an empty cache: serve the built-in list
        //    rather than failing the request.
        console.error({ message: 'Commons fetch failed', error: err.message });
        return serve(FALLBACK_IMAGES, nowSeconds, 'FALLBACK');
      }
    } catch (err) {
      return new Response(`Error: ${err.message}`, { status: 500 });
    }
  }
};
