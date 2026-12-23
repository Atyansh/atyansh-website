// Hardcover library integration (https://hardcover.app)
// Reads the token owner's library from Hardcover's GraphQL API. Books moved
// here from Goodreads in December 2026, after Goodreads put its shelves
// behind a bot check that Cloud Build can't pass.
// Docs: https://docs.hardcover.app/api/getting-started/

import { FileCache } from './cache';
import type { BookStatus } from '../content.config';
import { createLogger } from './logger';
import { fetchWithRetry } from './retry';

const log = createLogger('Hardcover');

const HARDCOVER_API_TOKEN = import.meta.env.HARDCOVER_API_TOKEN;
// Optional: when the token expires (YYYY-MM-DD), so the health check can warn ahead of it
const HARDCOVER_TOKEN_EXPIRES_AT = import.meta.env.HARDCOVER_TOKEN_EXPIRES_AT;

const API_URL = 'https://api.hardcover.app/v1/graphql';
const PER_PAGE = 100;
const MAX_PAGES = 50;

// Hardcover's status ids. Paused (4), did not finish (5) and ignored (6)
// aren't shown on the site.
const STATUSES: Record<number, BookStatus> = {
  1: 'want-to-read',
  2: 'reading',
  3: 'finished',
};
const PRIVATE = 3; // privacy_setting_id

export interface HardcoverBook {
  title: string;
  author: string;
  coverImage: string;
  rating?: number;
  status: BookStatus;
  dateRead?: Date;
  publishedDate?: Date;
  link?: string;
}

export interface HardcoverData {
  books: HardcoverBook[];
  timestamp: number;
  tokenExpiresAt?: string;
}

/** One row of the query below */
export interface UserBook {
  status_id: number;
  rating: number | string | null;
  last_read_date: string | null;
  privacy_setting_id: number | null;
  book: {
    title: string | null;
    slug: string | null;
    release_date: string | null;
    release_year: number | null;
    image: { url: string | null } | null;
    contributions: { contribution: string | null; author: { name: string | null } | null }[] | null;
  } | null;
  edition: { image: { url: string | null } | null } | null;
}

// `me` limits this to the token's owner: a top-level user_books query would
// return everyone's public books
const LIBRARY_QUERY = `query Library($limit: Int!, $offset: Int!) {
  me {
    user_books(where: {status_id: {_in: [1, 2, 3]}}, order_by: {id: desc}, limit: $limit, offset: $offset) {
      status_id
      rating
      last_read_date
      privacy_setting_id
      book {
        title
        slug
        release_date
        release_year
        image { url }
        contributions { contribution author { name } }
      }
      edition { image { url } }
    }
  }
}`;

const cache = new FileCache<HardcoverData>('hardcover-data', {
  ttl: 24 * 60 * 60 * 1000,
  deserialize: (data) => ({
    ...data,
    books: data.books.map(book => ({
      ...book,
      dateRead: book.dateRead ? new Date(book.dateRead) : undefined,
      publishedDate: book.publishedDate ? new Date(book.publishedDate) : undefined,
    })),
  }),
});

/**
 * A date-only value as noon UTC, so it's the same calendar day in the site's
 * time zone (midnight UTC would show as the day before in California).
 */
function calendarDate(value: string | null): Date | undefined {
  if (!value) return undefined;
  const date = new Date(`${value.slice(0, 10)}T12:00:00Z`);
  return isNaN(date.getTime()) ? undefined : date;
}

/** Library rows as site books. Private entries are left out. */
export function toBooks(rows: UserBook[]): HardcoverBook[] {
  return rows.flatMap((row) => {
    const status = STATUSES[row.status_id];
    if (!status || !row.book?.title || row.privacy_setting_id === PRIVATE) return [];
    const { book } = row;
    // Illustrators, translators, narrators etc. are listed too, by role
    const people = book.contributions ?? [];
    const writers = people.filter(p => !p.contribution || /^(co-?)?(author|writer)$/i.test(p.contribution));
    const authors = (writers.length > 0 ? writers : people).flatMap(p => p.author?.name ?? []);
    const rating = Number(row.rating);
    return [{
      title: book.title!,
      author: [...new Set(authors)].join(', ') || 'Unknown Author',
      coverImage: row.edition?.image?.url || book.image?.url || '',
      rating: rating > 0 ? rating : undefined,
      status,
      dateRead: calendarDate(row.last_read_date),
      publishedDate: calendarDate(book.release_date ?? (book.release_year ? `${book.release_year}-01-01` : null)),
      link: book.slug ? `https://hardcover.app/books/${book.slug}` : undefined,
    }];
  });
}

async function query(variables: Record<string, number>): Promise<UserBook[]> {
  const response = await fetchWithRetry(API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      // The account page may show the token with its "Bearer " prefix
      'Authorization': `Bearer ${HARDCOVER_API_TOKEN.replace(/^bearer\s+/i, '')}`,
      'User-Agent': 'atyansh-website (https://github.com/Atyansh/atyansh-website)',
    },
    body: JSON.stringify({ query: LIBRARY_QUERY, variables }),
  }, { maxRetries: 2, initialDelayMs: 2000 });

  if (response.status === 401) {
    throw new Error('Hardcover rejected HARDCOVER_API_TOKEN (HTTP 401): it has expired or was revoked');
  }
  const body = await response.json().catch(() => null);
  const problem = body?.errors?.[0]?.message ?? body?.error_description ?? body?.error;
  if (!response.ok || problem) {
    throw new Error(`Hardcover API error (HTTP ${response.status})${problem ? `: ${problem}` : ''}`);
  }
  const rows = body?.data?.me?.[0]?.user_books;
  if (!Array.isArray(rows)) throw new Error('Hardcover returned no library');
  return rows;
}

/**
 * Get the Hardcover library
 */
export async function getHardcoverData(): Promise<HardcoverData | null> {
  // Check cache first
  const cached = await cache.get();
  if (cached) {
    return cached;
  }

  if (!HARDCOVER_API_TOKEN) {
    log.info('HARDCOVER_API_TOKEN not configured, skipping...');
    return cache.fallback('Hardcover', 'HARDCOVER_API_TOKEN is not set');
  }

  log.info('Fetching Hardcover library...');

  try {
    const rows: UserBook[] = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const pageRows = await query({ limit: PER_PAGE, offset: page * PER_PAGE });
      rows.push(...pageRows);
      if (pageRows.length < PER_PAGE) break;
    }

    const books = toBooks(rows);
    log.info(`Fetched ${books.length} books from Hardcover`);

    return cache.commit(
      'Hardcover',
      { books, timestamp: Date.now(), tokenExpiresAt: HARDCOVER_TOKEN_EXPIRES_AT || undefined },
      d => d.books.length,
    );
  } catch (error) {
    // Don't cache anything: an empty result here would overwrite the last
    // good copy in the build-cache bucket.
    log.error('Error fetching Hardcover data:', error);
    return cache.fallback('Hardcover', (error as Error).message);
  }
}
