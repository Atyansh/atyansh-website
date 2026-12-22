import { vi, describe, it, expect, beforeEach } from 'vitest';

const mockReadFile = vi.fn();
const mockWriteFile = vi.fn();
const mockAppendFile = vi.fn();

vi.mock('fs', () => ({
  promises: {
    readFile: (...args: any[]) => mockReadFile(...args),
    writeFile: (...args: any[]) => mockWriteFile(...args),
    mkdir: vi.fn(),
    appendFile: (...args: any[]) => mockAppendFile(...args),
  },
}));

vi.mock('../logger', () => ({
  createLogger: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn() }),
}));

// No retries/backoff: each shelf request resolves to whatever fetch returns
vi.mock('../retry', () => ({
  fetchWithRetry: (url: string, init?: RequestInit) => fetch(url, init),
}));

const lastGood = {
  timestamp: Date.now() - 4 * 86400000,
  books: [{ title: 'Dune', author: 'Frank Herbert', coverImage: '', status: 'finished', dateRead: '2026-01-02T00:00:00.000Z' }],
};

async function loadGoodreads() {
  vi.resetModules();
  vi.stubEnv('GOODREADS_USER_ID', '123');
  vi.stubEnv('GOODREADS_COOKIE', 'at-main=x; sess-at-main=y');
  return import('../goodreads');
}

describe('getGoodreadsData when Goodreads fails', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // No fresh .cache file; last build's copy restored into .cache-fallback
    mockReadFile.mockImplementation(async (path: string) => {
      if (path === '.cache-fallback/goodreads-data.json') return JSON.stringify(lastGood);
      throw new Error('ENOENT');
    });
  });

  it('serves the last good books and does not cache the failure', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('Page not found', { status: 404 })));
    const { getGoodreadsData } = await loadGoodreads();

    const data = await getGoodreadsData();

    expect(data!.books).toHaveLength(1);
    expect(data!.books[0].title).toBe('Dune');
    expect(data!.books[0].dateRead).toBeInstanceOf(Date);
    expect(mockWriteFile).not.toHaveBeenCalled();
  });

  it('serves the last good books when the cookie has expired', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      new Response(null, { status: 302, headers: { location: 'https://www.goodreads.com/user/sign_in' } })
    ));
    const { getGoodreadsData } = await loadGoodreads();

    const data = await getGoodreadsData();

    expect(data!.books[0].title).toBe('Dune');
    expect(mockWriteFile).not.toHaveBeenCalled();
  });

  it('serves the last good books when every shelf loads but has no book rows', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<title>Goodreads</title>', { status: 200 })));
    const { getGoodreadsData } = await loadGoodreads();

    const data = await getGoodreadsData();

    expect(data!.books[0].title).toBe('Dune');
    expect(mockWriteFile).not.toHaveBeenCalled();
    // The alert says what Goodreads sent
    const outcome = JSON.parse(mockAppendFile.mock.calls[0][1]);
    expect(outcome.served).toBe('last-good');
    expect(outcome.reason).toContain('HTTP 200');
    expect(outcome.reason).toContain('title "Goodreads"');
  });

  it('treats one failed shelf as a failure rather than caching a partial library', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) =>
      url.includes('shelf=read')
        ? new Response('Page not found', { status: 404 })
        : new Response('<table id="books"><tbody></tbody></table>', { status: 200 })
    ));
    const { getGoodreadsData } = await loadGoodreads();

    const data = await getGoodreadsData();

    expect(data!.books[0].title).toBe('Dune');
    expect(mockWriteFile).not.toHaveBeenCalled();
  });
});

describe('getGoodreadsData from the public widget', () => {
  // Trimmed from a real response, escaping included
  const book = (id: number, title: string, author: string, stars: number) => String.raw` <div class=\"gr_custom_each_container_\">\n <div class=\"gr_custom_book_container_\">\n <a title=\"${title}\" rel=\"nofollow\" href=\"https://www.goodreads.com/review/show/${id}?utm_medium=api&amp;utm_source=custom_widget\"><img alt=\"x\" border=\"0\" src=\"https://i.gr-assets.com/books/1l/2._SY75_.jpg\" /><\/a>\n <\/div>\n <span class=\" staticStars notranslate\">`
    + String.raw`<img alt=\"\" src=\"https://s.gr-assets.com/images/layout/gr_flat_red_star_active.png\" />`.repeat(stars)
    + String.raw`<img alt=\"\" src=\"https://s.gr-assets.com/images/layout/gr_flat_red_star_inactive.png\" />`.repeat(5 - stars)
    + String.raw`<\/span>\n <div class=\"gr_custom_author_\">\n by <a rel=\"nofollow\" href=\"https://www.goodreads.com/author/show/1\">${author}<\/a>\n <\/div>\n <\/div>`;
  const widget = (...books: string[]) => String.raw`var widget_code = ' <div class=\"gr_custom_container_\">\n <h2 class=\"gr_custom_header_\">\n <a rel=\"nofollow\" href=\"https://www.goodreads.com/review/list/123-x?shelf=read&amp;utm_medium=api\">Books<\/a>\n <\/h2>` + books.join('') + `'`;

  it('is used when the shelves are behind a bot check, keeping known dates', async () => {
    vi.clearAllMocks();
    mockReadFile.mockImplementation(async (path: string) => {
      if (path !== '.cache-fallback/goodreads-data.json') throw new Error('ENOENT');
      return JSON.stringify({ timestamp: 1, books: [{ title: 'Old title', author: 'A', coverImage: '', status: 'finished', link: 'https://www.goodreads.com/review/show/11', publishedDate: '2008-01-01T00:00:00.000Z' }] });
    });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (!url.includes('custom_widget')) return new Response('', { status: 202, headers: { 'x-amzn-waf-action': 'challenge' } });
      // The other two shelves are empty, so Goodreads returns this one for them too
      return new Response(widget(book(11, String.raw`Death\'s End (Remembrance, #3)`, 'Liu Cixin', 5), book(12, 'New Book', 'B &amp; C', 0)));
    }));
    const { getGoodreadsData } = await loadGoodreads();

    const { books } = (await getGoodreadsData())!;

    expect(books).toHaveLength(2);
    expect(books[0]).toMatchObject({ title: "Death's End (Remembrance, #3)", author: 'Liu Cixin', rating: 5, status: 'finished', coverImage: 'https://i.gr-assets.com/books/1l/2.jpg' });
    expect(books[0].publishedDate).toEqual(new Date('2008-01-01T00:00:00.000Z'));
    expect(books[1]).toMatchObject({ title: 'New Book', author: 'B & C' });
    expect(books[1].rating).toBeUndefined();
    expect(mockWriteFile).toHaveBeenCalledTimes(1);
  });
});

describe('getGoodreadsData when Goodreads works', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockReadFile.mockRejectedValue(new Error('ENOENT'));
  });

  it('sends the cookie, pages through a full shelf, and caches the result', async () => {
    const shelfRow = (i: number) =>
      `<tr id="review_${i}" class="bookalike review"><td class="field title"><label>title</label><div class="value"><a title="Book ${i}" href="/book/show/${i}">Book ${i}</a></div></td></tr>`;
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (!url.includes('shelf=read')) return new Response('', { status: 200 });
      const page = Number(new URL(url).searchParams.get('page'));
      // 100 rows on page 1 means there may be more; 3 on page 2 means done
      const count = page === 1 ? 100 : 3;
      return new Response(Array.from({ length: count }, (_, i) => shelfRow(page * 1000 + i)).join(''), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const { getGoodreadsData } = await loadGoodreads();

    const data = await getGoodreadsData();

    expect(data!.books).toHaveLength(103);
    const readCalls = fetchMock.mock.calls.filter(([url]) => (url as string).includes('shelf=read'));
    expect(readCalls).toHaveLength(2);
    expect((readCalls[0][1] as RequestInit).headers).toMatchObject({ Cookie: 'at-main=x; sess-at-main=y' });
    expect(mockWriteFile).toHaveBeenCalledTimes(1);
  });
});
