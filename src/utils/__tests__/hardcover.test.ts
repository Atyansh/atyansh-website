import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { toBooks, type UserBook } from '../hardcover';

const mockReadFile = vi.fn();
const mockWriteFile = vi.fn();
const mockAppendFile = vi.fn();

vi.mock('fs', () => ({
  promises: {
    mkdir: vi.fn(),
    appendFile: (...args: any[]) => mockAppendFile(...args),
    readFile: (...args: any[]) => mockReadFile(...args),
    writeFile: (...args: any[]) => mockWriteFile(...args),
    rename: vi.fn(),
  },
}));

const row = (overrides: Partial<UserBook> = {}, book: Partial<NonNullable<UserBook['book']>> = {}): UserBook => ({
  status_id: 3,
  rating: 4.5,
  last_read_date: '2026-11-09',
  privacy_setting_id: 1,
  edition: { image: { url: 'https://assets.hardcover.app/edition.jpg' } },
  ...overrides,
  book: {
    title: 'Dune',
    slug: 'dune',
    release_date: '1965-08-01',
    release_year: 1965,
    image: { url: 'https://assets.hardcover.app/book.jpg' },
    contributions: [{ contribution: null, author: { name: 'Frank Herbert' } }],
    ...book,
  },
});

describe('toBooks', () => {
  it('maps a finished book', () => {
    expect(toBooks([row()])).toEqual([{
      title: 'Dune',
      author: 'Frank Herbert',
      coverImage: 'https://assets.hardcover.app/edition.jpg',
      rating: 4.5,
      status: 'finished',
      dateRead: new Date('2026-11-09T12:00:00Z'),
      publishedDate: new Date('1965-08-01T12:00:00Z'),
      link: 'https://hardcover.app/books/dune',
    }]);
  });

  it('keeps January 1 dates in their year in California', () => {
    const [book] = toBooks([row({}, { release_date: null, release_year: 2008 })]);
    expect(book.publishedDate!.toLocaleDateString('en-US', { year: 'numeric', timeZone: 'America/Los_Angeles' })).toBe('2008');
  });

  it('lists authors, not translators or narrators', () => {
    const [book] = toBooks([row({}, { contributions: [
      { contribution: 'Translator', author: { name: 'Ken Liu' } },
      { contribution: 'Author', author: { name: 'Cixin Liu' } },
    ] })]);
    expect(book.author).toBe('Cixin Liu');
    // Comics credit the author as "Writer"
    const [comic] = toBooks([row({}, { contributions: [
      { contribution: 'Artist', author: { name: 'Fiona Staples' } },
      { contribution: 'Writer', author: { name: 'Brian K. Vaughan' } },
    ] })]);
    expect(comic.author).toBe('Brian K. Vaughan');
  });

  it('leaves out private books and statuses the site does not show', () => {
    expect(toBooks([row({ privacy_setting_id: 3 }), row({ status_id: 5 })])).toEqual([]);
    expect(toBooks([row({ status_id: 2 }), row({ status_id: 1 })]).map(b => b.status)).toEqual(['reading', 'want-to-read']);
  });

  it('copes with missing details', () => {
    const [book] = toBooks([row({ rating: null, last_read_date: null, edition: null }, { release_date: null, release_year: null, image: null, contributions: [], slug: null })]);
    expect(book).toMatchObject({ author: 'Unknown Author', coverImage: '' });
    expect([book.rating, book.dateRead, book.publishedDate, book.link]).toEqual([undefined, undefined, undefined, undefined]);
  });
});

describe('getHardcoverData', () => {
  const load = async () => {
    vi.resetModules();
    vi.stubEnv('HARDCOVER_API_TOKEN', 'Bearer abc');
    vi.stubEnv('HARDCOVER_TOKEN_EXPIRES_AT', '2027-12-22');
    return import('../hardcover');
  };
  const library = (rows: UserBook[]) => new Response(JSON.stringify({ data: { me: [{ user_books: rows }] } }));

  beforeEach(() => {
    vi.clearAllMocks();
    mockReadFile.mockImplementation(async (path: string) => {
      if (path !== '.cache-fallback/hardcover-data.json') throw new Error('ENOENT');
      return JSON.stringify({ timestamp: 1, books: [{ title: 'Kept', author: 'A', coverImage: '', status: 'finished', dateRead: '2025-01-01T12:00:00.000Z' }] });
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('pages through the library and sends the token once-prefixed', async () => {
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) =>
      library(JSON.parse(init.body as string).variables.offset === 0 ? Array.from({ length: 100 }, () => row()) : [row()]));
    vi.stubGlobal('fetch', fetchMock);

    const data = await (await load()).getHardcoverData();

    expect(data!.books).toHaveLength(101);
    expect(data!.tokenExpiresAt).toBe('2027-12-22');
    expect((fetchMock.mock.calls[0][1].headers as Record<string, string>).Authorization).toBe('Bearer abc');
    expect(mockWriteFile).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['an expired token', () => new Response('{"error":"invalid_token"}', { status: 401 }), 'expired or was revoked'],
    ['a GraphQL error', () => new Response(JSON.stringify({ errors: [{ message: 'field not found' }] })), 'field not found'],
    ['an empty library', () => library([]), 'empty'],
  ])('serves and reports the last good books on %s', async (_, respond, reason) => {
    vi.stubGlobal('fetch', vi.fn(async () => respond()));

    const data = await (await load()).getHardcoverData();

    expect(data!.books[0].title).toBe('Kept');
    expect(data!.books[0].dateRead).toEqual(new Date('2025-01-01T12:00:00.000Z'));
    expect(mockWriteFile).not.toHaveBeenCalled();
    const outcome = JSON.parse(mockAppendFile.mock.calls[0][1]);
    expect(outcome).toMatchObject({ cacheFile: 'hardcover-data.json', served: 'last-good' });
    expect(outcome.reason).toContain(reason);
  });
});
