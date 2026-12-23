import { describe, it, expect } from 'vitest';
import { toMovies } from '../tmdb';

const movie = (id: number, extra = {}) => ({ id, title: `Movie ${id}`, release_date: '2010-07-16', poster_path: '/p.jpg', ...extra });
const rated = (id: number, value: number) => movie(id, { account_rating: { value, created_at: '2026-12-23T03:00:00.000Z' } });

describe('toMovies', () => {
  it('maps a movie, with the rating in stars', () => {
    expect(toMovies([movie(1)], [rated(1, 9)], { 'movie:1': 'Watched 2010-07-18' })).toEqual([{
      title: 'Movie 1',
      year: 2010,
      tmdbId: 1,
      posterImage: 'https://image.tmdb.org/t/p/w500/p.jpg',
      releaseDate: new Date('2010-07-16'),
      rating: 4.5,
      watchedDate: new Date('2010-07-18'),
      link: 'https://www.themoviedb.org/movie/1',
    }]);
  });

  it('counts a rated movie as watched, on the day it was rated', () => {
    const [m] = toMovies([], [rated(2, 6)]);
    expect(m.rating).toBe(3);
    // 03:00 UTC on the 23rd is still the 22nd in California
    expect(m.watchedDate).toEqual(new Date('2026-12-22'));
  });

  it('shows no watch date when the note says it is unknown', () => {
    expect(toMovies([movie(1)], [rated(1, 8)], { 'movie:1': 'Watch date not recorded' })[0].watchedDate).toBeUndefined();
    expect(toMovies([movie(1)], [], {})[0].watchedDate).toBeUndefined();
  });

  it('leaves out TV shows and copes with missing details', () => {
    const [m, ...rest] = toMovies([movie(1, { release_date: '', poster_path: null }), movie(5, { media_type: 'tv' })], []);
    expect(rest).toEqual([]);
    expect(m).toMatchObject({ posterImage: '', year: undefined, releaseDate: undefined, rating: undefined });
  });
});
