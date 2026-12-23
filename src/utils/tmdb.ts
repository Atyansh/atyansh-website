// TMDB integration (movies and TV)
// Reads the "TV Shows I've Watched" and "Movies I've Watched" lists and the
// ratings from the user's TMDB account. Uses a v4 user access token, which is
// long-lived — no refresh flow needed.

import { siteConfig } from '../site.config';
import { fetchWithRetry } from './retry';
import { FileCache } from './cache';
import { createLogger } from './logger';

const TMDB_ACCESS_TOKEN = import.meta.env.TMDB_ACCESS_TOKEN;
const TMDB_ACCOUNT_OBJECT_ID = import.meta.env.TMDB_ACCOUNT_OBJECT_ID;
const TMDB_TV_LIST_ID = import.meta.env.TMDB_TV_LIST_ID;
const TMDB_MOVIE_LIST_ID = import.meta.env.TMDB_MOVIE_LIST_ID;

const log = createLogger('TMDB');
const cache = new FileCache<TmdbTVData>('tmdb-tv-data', {
  ttl: 24 * 60 * 60 * 1000,
  deserialize: (data) => ({
    ...data,
    shows: data.shows.map(show => ({
      ...show,
      firstAiredAt: show.firstAiredAt ? new Date(show.firstAiredAt) : undefined,
    })),
  }),
});

const movieCache = new FileCache<TmdbMovieData>('tmdb-movie-data', {
  ttl: 24 * 60 * 60 * 1000,
  deserialize: (data) => ({
    ...data,
    movies: data.movies.map(movie => ({
      ...movie,
      releaseDate: movie.releaseDate ? new Date(movie.releaseDate) : undefined,
      watchedDate: movie.watchedDate ? new Date(movie.watchedDate) : undefined,
    })),
  }),
});

// Fields shared by movie and TV summaries in v4 list/rated results
interface TmdbResult {
  id: number;
  poster_path?: string;
  media_type?: string;
  account_rating?: {
    value: number;
    created_at?: string;
  };
}

interface TmdbTVResult extends TmdbResult {
  name: string;
  first_air_date?: string;
}

export interface TmdbMovieResult extends TmdbResult {
  title: string;
  release_date?: string;
}

export interface TVShow {
  title: string;
  year: number;
  tmdbId: number;
  posterImage: string;
  firstAiredAt?: Date;
  rating?: number;
  link: string;
}

export interface TmdbTVData {
  shows: TVShow[];
  stats: {
    totalShows: number;
    rated: number;
    averageRating: number;
  };
  timestamp: number;
}

export interface Movie {
  title: string;
  year?: number;
  tmdbId: number;
  posterImage: string;
  releaseDate?: Date;
  /** Stars, 0.5–5 (TMDB's 1–10, halved) */
  rating?: number;
  watchedDate?: Date;
  link: string;
}

export interface TmdbMovieData {
  movies: Movie[];
  timestamp: number;
}

/**
 * Fetch all pages of a v4 endpoint that returns { results, total_pages }
 * Includes retry logic for transient failures. `comments` are the notes on a
 * list's entries, keyed "movie:<id>" (lists only).
 */
async function fetchAllPages<T extends TmdbResult>(endpoint: string): Promise<{ results: T[]; comments: Record<string, string | null> }> {
  const results: T[] = [];
  const comments: Record<string, string | null> = {};
  let page = 1;
  let totalPages = 1;

  while (page <= totalPages) {
    const separator = endpoint.includes('?') ? '&' : '?';
    const response = await fetchWithRetry(
      `https://api.themoviedb.org/4${endpoint}${separator}page=${page}`,
      {
        headers: {
          'Authorization': `Bearer ${TMDB_ACCESS_TOKEN}`,
        },
      },
      {
        maxRetries: 2,
        initialDelayMs: 1000,
        onRetry: (error, attempt) => {
          log.info(`TMDB retry ${attempt} for ${endpoint} page ${page}: ${error.message}`);
        },
      }
    );

    if (!response.ok) {
      throw new Error(`TMDB API error: ${response.status} for ${endpoint} page ${page}`);
    }

    const data = await response.json();
    results.push(...(data.results || []));
    Object.assign(comments, data.comments);
    totalPages = data.total_pages || 1;
    page++;
  }

  return { results, comments };
}

/**
 * Get all TV data for display: the watched list joined with account ratings
 */
export async function getTmdbTVData(): Promise<TmdbTVData | null> {
  // Check cache first
  const cached = await cache.get();
  if (cached) {
    return cached;
  }

  if (!TMDB_ACCESS_TOKEN || !TMDB_ACCOUNT_OBJECT_ID || !TMDB_TV_LIST_ID) {
    log.info('TMDB credentials not configured, skipping...');
    return cache.fallback('TMDB', 'TMDB credentials are not set');
  }

  log.info('Fetching TV shows from TMDB...');

  try {
    // Fetch the watched list and the account's show ratings in parallel
    const [{ results: listItems }, { results: ratedShows }] = await Promise.all([
      fetchAllPages<TmdbTVResult>(`/list/${TMDB_TV_LIST_ID}`),
      fetchAllPages<TmdbTVResult>(`/account/${TMDB_ACCOUNT_OBJECT_ID}/tv/rated`),
    ]);

    if (!listItems.length) {
      log.error('No shows found in TMDB list');
      return cache.fallback('TMDB', 'No shows found in the TMDB list');
    }

    const ratingsMap = new Map<number, number>();
    for (const rated of ratedShows) {
      if (rated.account_rating?.value) {
        ratingsMap.set(rated.id, rated.account_rating.value);
      }
    }

    const shows: TVShow[] = listItems
      .filter(item => item.media_type !== 'movie')
      .map(item => ({
        title: item.name,
        year: item.first_air_date ? parseInt(item.first_air_date.slice(0, 4), 10) : 0,
        tmdbId: item.id,
        posterImage: item.poster_path
          ? `https://image.tmdb.org/t/p/w500${item.poster_path}`
          : '',
        firstAiredAt: item.first_air_date ? new Date(item.first_air_date) : undefined,
        rating: ratingsMap.get(item.id),
        link: `https://www.themoviedb.org/tv/${item.id}`,
      }));

    // Sort by first air date (newest first) — the site's default sort order
    shows.sort((a, b) => (b.firstAiredAt?.getTime() || 0) - (a.firstAiredAt?.getTime() || 0));

    // Calculate stats
    const ratedList = shows.filter(s => s.rating && s.rating > 0);
    const averageRating = ratedList.length > 0
      ? ratedList.reduce((sum, s) => sum + (s.rating || 0), 0) / ratedList.length
      : 0;

    const data: TmdbTVData = {
      shows,
      stats: {
        totalShows: shows.length,
        rated: ratedList.length,
        averageRating: Math.round(averageRating * 10) / 10,
      },
      timestamp: Date.now(),
    };

    log.info(`Fetched ${shows.length} shows from TMDB (${ratedList.length} rated)`);

    return cache.commit('TMDB', data, d => d.shows.length);
  } catch (error) {
    log.error('Error fetching TMDB TV data:', error);
    return cache.fallback('TMDB', (error as Error).message);
  }
}

/** The calendar date in a string ("2026-10-16", "Watched 2026-10-16") as UTC midnight, like TV air dates */
function calendarDate(value?: string | null): Date | undefined {
  const day = /\d{4}-\d{2}-\d{2}/.exec(value ?? '')?.[0];
  const date = day ? new Date(day) : undefined;
  return date && !isNaN(date.getTime()) ? date : undefined;
}

/** The day a moment fell on in the site's time zone (an evening rating isn't the next day's) */
const siteDay = (moment: string) => new Date(moment).toLocaleDateString('en-CA', { timeZone: siteConfig.timeZone });

/**
 * Join the watched list with the account's ratings. A rated movie counts as
 * watched even if it isn't on the list, so rating one is all it takes.
 *
 * TMDB has no watch dates. A list entry's note can hold one ("Watched
 * 2026-10-16"); without a note, the day it was rated is used. A note with no
 * date in it means the date isn't known (movies imported from Letterboxd,
 * whose rating date is the import's).
 */
export function toMovies(
  listItems: TmdbMovieResult[],
  rated: TmdbMovieResult[],
  comments: Record<string, string | null> = {}
): Movie[] {
  const ratings = new Map(rated.map(movie => [movie.id, movie.account_rating]));
  const watched = new Map<number, TmdbMovieResult>();
  for (const item of [...listItems, ...rated]) {
    if (item.media_type !== 'tv' && !watched.has(item.id)) watched.set(item.id, item);
  }

  return [...watched.values()].map((item) => {
    const rating = ratings.get(item.id);
    const note = comments[`movie:${item.id}`];
    const ratedOn = rating?.created_at ? siteDay(rating.created_at) : undefined;
    const releaseDate = calendarDate(item.release_date);
    return {
      title: item.title,
      year: releaseDate?.getUTCFullYear(),
      tmdbId: item.id,
      posterImage: item.poster_path ? `https://image.tmdb.org/t/p/w500${item.poster_path}` : '',
      releaseDate,
      rating: rating?.value ? rating.value / 2 : undefined,
      watchedDate: calendarDate(note || ratedOn),
      link: `https://www.themoviedb.org/movie/${item.id}`,
    };
  });
}

/**
 * Get all movies for display: the watched list plus rated movies
 */
export async function getTmdbMovieData(): Promise<TmdbMovieData | null> {
  // Check cache first
  const cached = await movieCache.get();
  if (cached) {
    return cached;
  }

  if (!TMDB_ACCESS_TOKEN || !TMDB_ACCOUNT_OBJECT_ID || !TMDB_MOVIE_LIST_ID) {
    log.info('TMDB movie credentials not configured, skipping...');
    return movieCache.fallback('TMDB movies', 'TMDB movie credentials are not set');
  }

  log.info('Fetching movies from TMDB...');

  try {
    const [list, rated] = await Promise.all([
      fetchAllPages<TmdbMovieResult>(`/list/${TMDB_MOVIE_LIST_ID}`),
      fetchAllPages<TmdbMovieResult>(`/account/${TMDB_ACCOUNT_OBJECT_ID}/movie/rated`),
    ]);
    const movies = toMovies(list.results, rated.results, list.comments);

    log.info(`Fetched ${movies.length} movies from TMDB (${movies.filter(m => m.rating).length} rated)`);

    return movieCache.commit('TMDB movies', { movies, timestamp: Date.now() }, d => d.movies.length);
  } catch (error) {
    log.error('Error fetching TMDB movie data:', error);
    return movieCache.fallback('TMDB movies', (error as Error).message);
  }
}
