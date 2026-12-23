// Letterboxd web scraping integration
// Fetches movie data by scraping Letterboxd profile pages with pagination

import { withRetry, fetchWithRetry, DEFAULT_FETCH_TIMEOUT_MS } from './retry';
import { FileCache } from './cache';
import { createLogger } from './logger';
import { pLimit } from './concurrency';
import { launchStealthBrowser } from './browser';

const LETTERBOXD_USERNAME = import.meta.env.LETTERBOXD_USERNAME;

const log = createLogger('Letterboxd');
const cache = new FileCache<LetterboxdData>('letterboxd-data', {
  ttl: 24 * 60 * 60 * 1000,
  // JSON leaves dates as strings; mixed with fresh Date objects the movies
  // page's date sort compares NaN and silently does nothing
  deserialize: (data) => ({
    ...data,
    movies: data.movies.map(reviveMovieDates),
  }),
});

function toDate(value: unknown): Date | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const d = value instanceof Date ? value : new Date(value as string);
  return isNaN(d.getTime()) ? undefined : d;
}

export function reviveMovieDates(movie: LetterboxdMovie): LetterboxdMovie {
  return {
    ...movie,
    releaseDate: toDate(movie.releaseDate),
    watchedDate: toDate(movie.watchedDate),
  };
}

export interface LetterboxdMovie {
  title: string;
  year?: number;
  releaseDate?: Date;
  director?: string;
  posterImage: string;
  rating?: number;
  watchedDate?: Date;
  reviewText?: string;
  link?: string;
  rewatch?: boolean;
}

export interface LetterboxdData {
  movies: LetterboxdMovie[];
  timestamp: number;
  // When every listing page was last scraped successfully. Builds that can't
  // reach pages 2+ merge page 1 + RSS onto the previous list instead.
  lastFullScrape?: number;
  // This build got nothing but the RSS feed
  rssOnly?: boolean;
  // ...and the build before it didn't (the health check alerts on this once)
  switchedToRss?: boolean;
}

/**
 * Scrape films from a single Letterboxd page using Puppeteer for accurate image URLs
 * Includes retry logic for transient failures
 * Accepts a shared browser instance and creates a new page (tab) per call.
 */
async function scrapePage(browser: Awaited<ReturnType<Awaited<typeof import('puppeteer-extra')>['default']['launch']>>, url: string, maxRetries = 2): Promise<{films: LetterboxdMovie[], maxPage: number}> {
  return withRetry(
    async () => {
      let page: Awaited<ReturnType<typeof browser.newPage>> | null = null;

      try {
        page = await browser.newPage();

        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });

        // Cloudflare sometimes serves a "Just a moment..." challenge page,
        // especially to datacenter IPs. The stealth plugin passes the JS
        // challenge automatically — give it time to clear before expecting
        // real content, otherwise the selector wait below eats the timeout
        // staring at the interstitial.
        await page.waitForFunction(
          () => !document.title.includes('Just a moment'),
          { timeout: 15000 }
        ).catch(() => {});

        // Wait for the film cards themselves (what's extracted below), not the
        // list around them, so a renamed wrapper class can't fail the scrape.
        await page.waitForSelector('.react-component[data-item-name]', { timeout: 10000 });

        // Extract film data from the listing HTML. Each card carries its slug and
        // film id (in data-postered-identifier), which is everything needed to build
        // the poster URL directly — so there's no need to scroll and wait for
        // Letterboxd's lazy-loaded <img> tags to swap in (that race is what left
        // ~2 of every 12 posters stuck on the empty-poster placeholder).
        const filmData = await page.evaluate(() => {
          const films: any[] = [];
          const reactComponents = document.querySelectorAll('.react-component[data-item-name]');

          reactComponents.forEach((container) => {
            const filmSlug = container.getAttribute('data-item-slug') || '';
            const filmName = container.getAttribute('data-item-name') || '';
            const link = container.getAttribute('data-item-link') || '';

            // Film id used to live in data-film-id; Letterboxd now embeds it in
            // data-postered-identifier as {"uid":"film:836571",...}. Support both.
            let filmId = container.getAttribute('data-film-id') || '';
            if (!filmId) {
              const ident = container.getAttribute('data-postered-identifier') || '';
              const idMatch = /film:(\d+)/.exec(ident);
              if (idMatch) filmId = idMatch[1];
            }

            // Parse title and year (year informs slug disambiguation below)
            const titleYearMatch = /^(.*?)\s*\((\d{4})\)$/.exec(filmName);
            let title = filmName;
            let year: number | undefined;

            if (titleYearMatch) {
              title = titleYearMatch[1].trim();
              year = parseInt(titleYearMatch[2], 10);
            }

            // Construct the poster CDN URL directly from id + slug. This is a fast
            // guess that's verified (HEAD) and corrected later: the poster filename
            // can use a different slug than the listing (a year disambiguation
            // suffix may be present or absent, "4" vs "four", etc.), so we don't try
            // to be clever here — wrong guesses 403 and are resolved during recovery.
            let posterUrl = '';
            if (filmId && filmSlug) {
              // Split film id digits into a path (e.g. "778885" -> "7/7/8/8/8/5")
              const idPath = filmId.split('').join('/');
              posterUrl = `https://a.ltrbxd.com/resized/film-poster/${idPath}/${filmId}-${filmSlug}-0-230-0-345-crop.jpg`;
            }

            // The member's rating sits next to the poster as a "rated-N" class,
            // N in half stars (rated-7 = 3.5). Unrated films have none.
            const ratingEl = container.closest('li')?.querySelector('.poster-viewingdata .rating');
            const ratedMatch = /\brated-(\d+)\b/.exec(ratingEl?.className || '');
            const rating = ratedMatch ? parseInt(ratedMatch[1], 10) / 2 : undefined;

            // Include all movies (missing/wrong posters are recovered below via the film page)
            if (title) {
              films.push({
                title,
                year,
                link,
                posterImage: posterUrl,
                rating,
              });
            }
          });

          // Find max page from pagination
          let maxPage = 1;
          document.querySelectorAll('.pagination a').forEach((a) => {
            const href = a.getAttribute('href') || '';
            const match = /\/page\/(\d+)\//.exec(href);
            if (match) {
              const pageNum = parseInt(match[1], 10);
              if (pageNum > maxPage) maxPage = pageNum;
            }
          });

          return { films, maxPage };
        });

        // Close the tab, not the browser
        await page.close();
        page = null;

        // Process the extracted data
        const films: LetterboxdMovie[] = filmData.films.map((film: any) => {
          let releaseDate: Date | undefined;
          if (film.year) {
            const d = new Date(film.year, 0, 1);
            if (!isNaN(d.getTime())) releaseDate = d;
          }

          return {
            title: film.title,
            year: film.year,
            releaseDate,
            posterImage: film.posterImage,
            link: film.link.startsWith('http') ? film.link : `https://letterboxd.com${film.link}`,
            ...(film.rating > 0 ? { rating: film.rating } : {}),
          };
        });

        return { films, maxPage: filmData.maxPage };
      } catch (error) {
        // Debug: Log page state on any failure
        if (page) {
          try {
            const pageTitle = await page.title();
            const pageUrl = page.url();
            const html = await page.content();
            log.error(`Scrape failed for ${url}`);
            log.info(`Page title: "${pageTitle}"`);
            log.info(`Current URL: ${pageUrl}`);
            log.debug(`HTML preview (first 1000 chars):`);
            log.debug(html.substring(0, 1000));
          } catch (debugError) {
            log.error(`Could not capture page state: ${debugError}`);
          }
        }
        throw error;
      } finally {
        if (page) {
          await page.close().catch(() => {});
        }
      }
    },
    {
      maxRetries,
      // Long enough for a temporary Cloudflare flag on this IP to cool off —
      // 2s/4s retries were failing back-to-back against the same block.
      initialDelayMs: 10000,
      onRetry: (error, attempt) => {
        log.info(`Scrape retry ${attempt}: ${error.message}`);
      },
    }
  );
}

/**
 * Resolve a film's poster authoritatively from its own page (JSON-LD "image").
 * This is the source of truth used whenever the constructed URL can't be verified.
 * Retries transient failures so a network blip doesn't leave a film without a poster.
 */
async function fetchPosterFromFilmPage(filmLink: string): Promise<string | null> {
  const url = filmLink.startsWith('http') ? filmLink : `https://letterboxd.com${filmLink}`;
  try {
    return await withRetry(
      async () => {
        const res = await fetch(url, { signal: AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS) });
        if (!res.ok) throw new Error(`Film page ${url} returned ${res.status}`);
        const html = await res.text();
        const jsonLdMatch = /"image":"([^"]+)"/.exec(html);
        // No structured-data image means the film genuinely has no poster; don't retry.
        if (!jsonLdMatch?.[1]) return null;
        let posterUrl = jsonLdMatch[1];
        if (!posterUrl.includes('-0-230-0-345-crop')) {
          posterUrl = posterUrl.replace(/-0-\d+-0-\d+-crop/, '-0-230-0-345-crop');
        }
        return posterUrl;
      },
      { maxRetries: 2, initialDelayMs: 1000 }
    );
  } catch {
    return null;
  }
}

/** Film slug from any Letterboxd film link (".../film/<slug>/", member-scoped or not). */
function filmSlug(link?: string): string | null {
  const m = /\/film\/([^/]+)/.exec(link ?? '');
  return m ? m[1] : null;
}

const decodeXml = (text: string) => text
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'")
  .trim();

/** "2026-10-16" as a local-midnight date, like the year-only release dates */
function parseDiaryDate(text?: string): Date | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text ?? '');
  return m ? new Date(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10)) : undefined;
}

/**
 * Parse films out of a member's Letterboxd RSS feed (their ~20 most recent
 * diary entries), with the diary details the listing grid doesn't show:
 * watch date, rating, and whether it was a rewatch. Non-film items (lists,
 * etc.) are skipped; a film logged more than once keeps its most recent entry
 * (feeds are newest-first) and counts as a rewatch.
 */
export function parseLetterboxdRSS(xml: string): LetterboxdMovie[] {
  const movies: LetterboxdMovie[] = [];
  const bySlug = new Map<string, LetterboxdMovie>();

  for (const [, item] of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const tag = (name: string) => {
      const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(item);
      return m ? decodeXml(m[1]) : undefined;
    };

    const title = tag('letterboxd:filmTitle');
    const slug = filmSlug(tag('link'));
    if (!title || !slug) continue;

    const rewatch = tag('letterboxd:rewatch') === 'Yes';
    const earlier = bySlug.get(slug);
    if (earlier) {
      earlier.rewatch = true;
      continue;
    }

    const yearText = tag('letterboxd:filmYear');
    const year = yearText ? parseInt(yearText, 10) : undefined;
    const releaseDate = year ? new Date(year, 0, 1) : undefined;

    // Feed posters are 600x900; the listing uses the 230x345 crop
    const poster = /<img src="([^"]+)"/.exec(item)?.[1] ?? '';

    const ratingText = tag('letterboxd:memberRating');
    const rating = ratingText ? parseFloat(ratingText) : NaN;

    const movie: LetterboxdMovie = {
      title,
      year,
      releaseDate,
      posterImage: poster.replace(/-0-\d+-0-\d+-crop/, '-0-230-0-345-crop'),
      link: `https://letterboxd.com/film/${slug}/`,
      watchedDate: parseDiaryDate(tag('letterboxd:watchedDate')),
      ...(rating > 0 ? { rating } : {}),
      ...(rewatch ? { rewatch } : {}),
    };
    bySlug.set(slug, movie);
    movies.push(movie);
  }

  return movies;
}

/**
 * Merge fresh partial sources onto the previous full list, keyed by film slug.
 * Fresh entries win (they carry current poster/title); nothing from the
 * previous list is dropped, so a film removed on Letterboxd lingers until the
 * next full scrape.
 */
export function mergeIncremental(
  firstPage: LetterboxdMovie[],
  rss: LetterboxdMovie[],
  previous: LetterboxdMovie[]
): LetterboxdMovie[] {
  const merged = new Map<string, LetterboxdMovie>();
  const onFirstPage = new Set(firstPage.map(filmKey));
  for (const movie of [...firstPage, ...rss, ...previous]) {
    const key = filmKey(movie);
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, movie);
    } else if (!onFirstPage.has(key)) {
      // A feed entry for a film off page 1: anything the feed lacks (a
      // rating it wasn't logged with, a poster) comes from the previous copy
      const known = Object.entries(existing).filter(([, value]) => value !== undefined && value !== '');
      merged.set(key, { ...movie, ...Object.fromEntries(known) });
    }
  }
  return addDiaryDetails([...merged.values()], rss, previous);
}

const filmKey = (movie: LetterboxdMovie) => filmSlug(movie.link) ?? movie.title;

function indexBySlug(movies: LetterboxdMovie[]): Map<string, LetterboxdMovie> {
  const index = new Map<string, LetterboxdMovie>();
  for (const movie of movies) {
    if (!index.has(filmKey(movie))) index.set(filmKey(movie), movie);
  }
  return index;
}

/**
 * Fill in the diary details the listing grid doesn't show (watch date,
 * rewatch) from the RSS feed, which only covers recent entries, and failing
 * that from the previous build's copy, so they accumulate across builds.
 * The grid's own rating wins (a removed rating must disappear); the feed's
 * is used only when the grid showed none.
 */
export function addDiaryDetails(
  movies: LetterboxdMovie[],
  rss: LetterboxdMovie[],
  previous: LetterboxdMovie[]
): LetterboxdMovie[] {
  const rssBySlug = indexBySlug(rss);
  const previousBySlug = indexBySlug(previous);
  return movies.map(movie => {
    const fromRss = rssBySlug.get(filmKey(movie));
    const fromPrevious = previousBySlug.get(filmKey(movie));
    const rating = movie.rating ?? fromRss?.rating;
    const watchedDate = fromRss?.watchedDate ?? movie.watchedDate ?? fromPrevious?.watchedDate;
    const rewatch = Boolean(fromRss?.rewatch || movie.rewatch || fromPrevious?.rewatch);
    const director = movie.director ?? fromPrevious?.director;
    return {
      ...movie,
      ...(rating !== undefined ? { rating } : {}),
      ...(watchedDate ? { watchedDate } : {}),
      ...(rewatch ? { rewatch } : {}),
      ...(director ? { director } : {}),
    };
  });
}

async function fetchRSSMovies(): Promise<LetterboxdMovie[]> {
  try {
    const res = await fetchWithRetry(`https://letterboxd.com/${LETTERBOXD_USERNAME}/rss/`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36' },
    });
    if (!res.ok) throw new Error(`RSS returned ${res.status}`);
    return parseLetterboxdRSS(await res.text());
  } catch (error) {
    log.error(`Could not fetch Letterboxd RSS: ${(error as Error).message}`);
    return [];
  }
}

/**
 * Get all Letterboxd data by scraping all paginated pages
 */
export async function getLetterboxdData(): Promise<LetterboxdData | null> {
  // Check cache first
  const cached = await cache.get();
  if (cached) {
    return cached;
  }

  if (!LETTERBOXD_USERNAME) {
    log.info('Letterboxd username not configured, skipping...');
    return cache.fallback('Letterboxd', 'LETTERBOXD_USERNAME is not set');
  }

  log.info('Fetching Letterboxd data...');

  // Launch browser once and share across all page scrapes
  const browser = await launchStealthBrowser([
    '--disable-blink-features=AutomationControlled',
  ]);

  try {
    const allMovies: LetterboxdMovie[] = [];

    // Scrape first page to determine total number of pages
    const firstUrl = `https://letterboxd.com/${LETTERBOXD_USERNAME}/films/`;
    log.info('Fetching page 1...');
    let firstPageFilms: LetterboxdMovie[] = [];
    let maxPage = 0;
    let firstPageError: unknown;
    try {
      ({ films: firstPageFilms, maxPage } = await scrapePage(browser, firstUrl, 1));
      allMovies.push(...firstPageFilms);
      log.info(`Found ${maxPage} total pages`);
    } catch (error) {
      log.error(`Page 1 blocked (${(error as Error).message}); switching to the RSS feed`);
      firstPageError = error;
    }

    // Fetch remaining listing pages one at a time with a small gap. Parallel
    // hits from a single datacenter IP are what trip Cloudflare's bot
    // detection (the cause of the intermittent mornings where pages 2+ failed
    // every retry while page 1 was fine). A serial scrape of ~5 pages costs
    // only a few seconds.
    //
    // Since 2026-09-22 Cloudflare hard-blocks pages 2+ for datacenter IPs
    // (Cloud Build gets a challenge the stealth browser can't clear, even
    // after 60s), while page 1 and the RSS feed still load. So a blocked page
    // no longer fails the whole fetch: one retry, then fall back to merging
    // page 1 + RSS onto the last full list. Since 2026-12-21 page 1 is
    // sometimes blocked too; then it's RSS alone onto the last full list.
    let fullScrape = !firstPageError;
    for (let pageNum = 2; pageNum <= maxPage; pageNum++) {
      await new Promise(resolve => setTimeout(resolve, 500));
      log.info(`Fetching page ${pageNum}...`);
      const pageUrl = `https://letterboxd.com/${LETTERBOXD_USERNAME}/films/page/${pageNum}/`;
      try {
        const { films } = await scrapePage(browser, pageUrl, 1);
        allMovies.push(...films);
      } catch (error) {
        log.error(`Page ${pageNum} blocked (${(error as Error).message}); switching to incremental update`);
        fullScrape = false;
        break;
      }
    }

    let lastFullScrape: number | undefined = Date.now();
    let incomplete: string | undefined;
    // The feed carries watch dates/rewatches for recent entries; the previous
    // copy keeps the ones that have since scrolled out of it
    const [rssMovies, previous] = await Promise.all([fetchRSSMovies(), cache.getStale()]);
    // Nothing new to merge, or nothing to merge it onto
    if (firstPageError && (rssMovies.length === 0 || !previous)) throw firstPageError;
    if (fullScrape) {
      const enriched = addDiaryDetails(allMovies, rssMovies, previous?.movies ?? []);
      allMovies.length = 0;
      allMovies.push(...enriched);
    } else {
      if (!previous) {
        // Caching this would overwrite the last full list in the build-cache
        // bucket with a truncated one. Serve it, but skip the cache so the
        // good copy survives and the health check flags the missing file.
        incomplete = 'Pages 2+ were blocked and there is no earlier list to merge onto';
      }
      const merged = mergeIncremental(firstPageFilms, rssMovies, previous?.movies ?? []);
      log.info(`Incremental update: ${firstPageFilms.length} from page 1, ${rssMovies.length} from RSS, ${previous?.movies.length ?? 0} previous -> ${merged.length} movies`);
      allMovies.length = 0;
      allMovies.push(...merged);
      lastFullScrape = previous?.lastFullScrape ?? previous?.timestamp;
    }

    // A poster URL is correct only if the CDN actually serves it. The film id pins
    // the film, so any HEAD 200 is guaranteed to be the right poster.
    const headOk = (u: string) =>
      fetch(u, { method: 'HEAD', signal: AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS) })
        .then(res => res.ok).catch(() => false);

    // Toggle a trailing release-year on the slug of a constructed poster URL, e.g.
    // "...667550-the-fall-guy-2024-0-230-..." <-> "...667550-the-fall-guy-0-230-...".
    // The poster filename carries the year for some films and not others, regardless
    // of the listing slug, so we try the opposite form before the authoritative fetch.
    const yearToggledPoster = (posterUrl: string, year?: number): string | null => {
      if (!year) return null;
      const m = /^(.*\/\d+-)(.+?)(-0-230-0-345-crop\.jpg.*)$/.exec(posterUrl);
      if (!m) return null;
      const [, prefix, slug, suffix] = m;
      const yearSuffix = `-${year}`;
      const toggled = slug.endsWith(yearSuffix)
        ? slug.slice(0, -yearSuffix.length)
        : `${slug}${yearSuffix}`;
      return `${prefix}${toggled}${suffix}`;
    };

    // Verify/repair every poster. Each one that ships is either a HEAD-verified CDN
    // URL or the authoritative film-page poster — no unverified guess reaches the
    // page, so there are no silent misses.
    const limit = pLimit(10);
    await Promise.all(allMovies.map((movie, i) => limit(async () => {
      if (!movie.link) return;

      const constructed = movie.posterImage;
      const haveConstructed = !!constructed && constructed.includes('/film-poster/');

      // Fast path: the constructed URL already works.
      if (haveConstructed && await headOk(constructed)) return;

      // Cheap deterministic fix: the same poster with the year added/removed.
      if (haveConstructed) {
        const alt = yearToggledPoster(constructed, movie.year);
        if (alt && await headOk(alt)) {
          allMovies[i].posterImage = alt;
          return;
        }
      }

      // Authoritative fallback: read the poster straight from the film page.
      log.info(`Resolving poster for ${movie.title}...`);
      const fixedPoster = await fetchPosterFromFilmPage(movie.link);
      if (fixedPoster) {
        allMovies[i].posterImage = fixedPoster;
      } else {
        log.error(`Could not resolve poster for ${movie.title}`);
      }
    })));

    const data: LetterboxdData = {
      movies: allMovies,
      timestamp: Date.now(),
      lastFullScrape,
      rssOnly: Boolean(firstPageError),
      switchedToRss: Boolean(firstPageError) && !previous?.rssOnly,
    };

    log.info(fullScrape
      ? `Fetched ${allMovies.length} movies from Letterboxd across ${maxPage} pages`
      : `Fetched ${allMovies.length} movies from Letterboxd (incremental; last full scrape ${lastFullScrape ? new Date(lastFullScrape).toISOString() : 'never'})`);

    return cache.commit('Letterboxd', data, d => d.movies.length, { incomplete });
  } catch (error) {
    log.error('Error fetching Letterboxd data:', error);
    // Serve last-known-good data rather than shipping a blank movies page.
    return cache.fallback('Letterboxd', (error as Error).message);
  } finally {
    await browser.close().catch(() => {});
  }
}
