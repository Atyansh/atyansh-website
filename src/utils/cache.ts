// Generic file cache utility to eliminate caching boilerplate across data files

import { createLogger } from './logger';

const log = createLogger('Cache');

export interface Timestamped {
  timestamp: number;
}

export interface FileCacheOptions<T> {
  ttl: number; // milliseconds
  deserialize?: (data: T) => T; // e.g., reconstruct Date objects from JSON
}

/**
 * Whether a freshly fetched list-shaped result is safe to cache over the
 * previous copy. An empty result, or one that shrank below `minRatio` of the
 * previous copy, is far more likely a partial fetch (a failed page, an API
 * hiccup returning []) than real data loss, and caching it would overwrite
 * the last good copy in the build-cache bucket. Pure.
 */
export function shouldPersist<T>(
  fresh: T,
  previous: T | null,
  count: (data: T) => number,
  minRatio = 0.5
): { persist: boolean; reason?: string } {
  const freshCount = count(fresh);
  if (freshCount === 0) {
    return { persist: false, reason: 'fresh result is empty' };
  }
  let previousCount = 0;
  try {
    previousCount = previous ? count(previous) : 0;
  } catch {
    // Previous copy from an older schema — nothing to compare against
  }
  if (previousCount > 0 && freshCount < previousCount * minRatio) {
    return { persist: false, reason: `fresh result shrank to ${freshCount} from ${previousCount}` };
  }
  return { persist: true };
}

const CACHE_DIR = '.cache';
// Cloud builds restore the previous build's cache here (see cloudbuild.yaml).
// It is only read by getStale() — never treated as fresh.
const FALLBACK_CACHE_DIR = '.cache-fallback';
// What each source ended up serving, one JSON line per decision. Written here,
// where the decision is made, and read by scripts/check-api-health.cjs, so the
// alert reports what the page shows instead of inferring it from cache files.
// Outside .cache so it's never uploaded to the build-cache bucket.
const OUTCOMES_FILE = '.fetch-outcomes.jsonl';
// Tells this build's outcomes from an earlier local build's
const RUN_ID = `${Date.now()}-${Math.random().toString(36).slice(2)}`;

/**
 * fresh: new data, cached. last-good: an earlier copy. partial: new but
 * incomplete data with no earlier copy to prefer. nothing: no data at all.
 */
export type Served = 'fresh' | 'last-good' | 'partial' | 'nothing';

export class FileCache<T extends Timestamped> {
  private memoryCache: T | null = null;
  private readonly isNode: boolean;

  constructor(
    private readonly cacheFile: string,
    private readonly options: FileCacheOptions<T>
  ) {
    this.isNode =
      typeof process !== 'undefined' &&
      process.versions != null &&
      process.versions.node != null;
  }

  async get(): Promise<T | null> {
    if (this.memoryCache) {
      return this.memoryCache;
    }

    if (!this.isNode) {
      return null;
    }

    try {
      const { promises: fs } = await import('fs');
      const cacheData = await fs.readFile(
        `${CACHE_DIR}/${this.cacheFile}.json`,
        'utf-8'
      );
      let cached: T = JSON.parse(cacheData);

      if (this.options.deserialize) {
        cached = this.options.deserialize(cached);
      }

      const age = Date.now() - cached.timestamp;
      if (age < this.options.ttl) {
        this.memoryCache = cached;
        log.info(`Using cached ${this.cacheFile} data`);
        return cached;
      }

      log.info(`${this.cacheFile} cache expired, fetching fresh data...`);
      return null;
    } catch {
      // Cache doesn't exist or is invalid
      return null;
    }
  }

  /**
   * Read cached data ignoring TTL: the live cache first, then the fallback
   * directory restored from the previous cloud build. Lets callers serve
   * last-known-good data. Reads only: use fallback() or commit() to serve it.
   */
  async getStale(): Promise<T | null> {
    if (!this.isNode) {
      return null;
    }

    const { promises: fs } = await import('fs');
    for (const dir of [CACHE_DIR, FALLBACK_CACHE_DIR]) {
      try {
        const cacheData = await fs.readFile(`${dir}/${this.cacheFile}.json`, 'utf-8');
        let cached: T = JSON.parse(cacheData);

        if (this.options.deserialize) {
          cached = this.options.deserialize(cached);
        }

        return cached;
      } catch {
        // Not in this location — try the next one
      }
    }
    return null;
  }

  /**
   * The fetch failed outright: serve the last good copy, or null without one.
   * `reason` is what the health check reports.
   */
  async fallback(source: string, reason: string): Promise<T | null> {
    return this.serveInstead(source, reason, await this.getStale(), null);
  }

  /**
   * The fetch returned something: decide once whether to trust it, and return
   * what the page must show. A plausible result is cached and returned. An
   * empty or sharply shrunken one (see shouldPersist), or one the caller marks
   * `incomplete`, is not cached, and the last good copy is returned instead.
   * Always use the return value, not `data`.
   */
  async commit(
    source: string,
    data: T,
    count: (data: T) => number,
    options: { incomplete?: string } = {}
  ): Promise<T | null> {
    const previous = await this.getStale();
    const { persist, reason } = shouldPersist(data, previous, count);
    if (persist && !options.incomplete) {
      await this.set(data);
      await this.record(source, 'fresh');
      return data;
    }
    return this.serveInstead(
      source,
      options.incomplete ?? reason ?? 'fresh result was rejected',
      previous,
      count(data) > 0 ? data : null
    );
  }

  private async serveInstead(source: string, reason: string, previous: T | null, partial: T | null): Promise<T | null> {
    const data = previous ?? partial;
    const served: Served = previous ? 'last-good' : partial ? 'partial' : 'nothing';
    const what = previous
      ? `serving the last good data, from ${new Date(previous.timestamp).toISOString()}`
      : partial ? 'no earlier data, serving the incomplete result' : 'no earlier data to serve';
    log.error(`${source}: ${reason} (${what})`);
    // Every page in this build shows the same data
    this.memoryCache = data;
    await this.record(source, served, reason, previous?.timestamp);
    return data;
  }

  private async record(source: string, served: Served, reason?: string, dataFrom?: number): Promise<void> {
    if (!this.isNode) return;
    try {
      const { promises: fs } = await import('fs');
      const outcome = {
        run: RUN_ID, at: Date.now(), cacheFile: `${this.cacheFile}.json`, source, served,
        reason: reason?.slice(0, 300), dataFrom,
      };
      await fs.appendFile(OUTCOMES_FILE, JSON.stringify(outcome) + '\n');
    } catch (error) {
      log.error(`Could not record the ${source} outcome:`, error);
    }
  }

  async set(data: T): Promise<void> {
    if (!this.isNode) {
      return;
    }

    try {
      const { promises: fs } = await import('fs');
      await fs.mkdir(CACHE_DIR, { recursive: true });
      await fs.writeFile(
        `${CACHE_DIR}/${this.cacheFile}.json`,
        JSON.stringify(data, null, 2)
      );
      this.memoryCache = data;
      log.info(`Saved ${this.cacheFile} data to cache`);
    } catch (error) {
      log.error(`Failed to save ${this.cacheFile} cache:`, error);
    }
  }
}
