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

import { FileCache, shouldPersist } from '../cache';

interface ListData {
  timestamp: number;
  items: string[];
}

const list = (n: number): ListData => ({ timestamp: Date.now(), items: Array.from({ length: n }, (_, i) => `item-${i}`) });
const count = (d: ListData) => d.items.length;

describe('shouldPersist', () => {
  it('refuses an empty result even with nothing to compare against', () => {
    expect(shouldPersist(list(0), null, count)).toEqual({ persist: false, reason: 'fresh result is empty' });
  });

  it('accepts a first-ever non-empty result', () => {
    expect(shouldPersist(list(3), null, count).persist).toBe(true);
  });

  it('refuses a result that shrank below half of the previous copy', () => {
    const verdict = shouldPersist(list(40), list(100), count);
    expect(verdict.persist).toBe(false);
    expect(verdict.reason).toBe('fresh result shrank to 40 from 100');
  });

  it('accepts normal growth and modest shrinkage', () => {
    expect(shouldPersist(list(120), list(100), count).persist).toBe(true);
    expect(shouldPersist(list(50), list(100), count).persist).toBe(true);
  });

  it('ignores a previous copy whose shape it cannot count', () => {
    const malformed = { timestamp: 0 } as unknown as ListData;
    expect(shouldPersist(list(1), malformed, count).persist).toBe(true);
  });
});

describe('FileCache.commit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const outcomes = () => mockAppendFile.mock.calls.map(([, line]) => JSON.parse(line));
  const previousBuild = (n: number) => mockReadFile.mockImplementation(async (path: string) => {
    if (path === '.cache-fallback/things.json') return JSON.stringify(list(n));
    throw new Error('ENOENT');
  });

  it.each([['collapsed', 10], ['is empty', 0]])('serves, and reports, the last good copy when the list %s', async (_, n) => {
    previousBuild(100);
    const cache = new FileCache<ListData>('things', { ttl: 1000 });

    expect((await cache.commit('Things', list(n), count))!.items).toHaveLength(100);
    // Other pages in the build get the same data
    expect((await cache.get())!.items).toHaveLength(100);
    expect(mockWriteFile).not.toHaveBeenCalled();
    expect(outcomes()).toMatchObject([{ cacheFile: 'things.json', served: 'last-good' }]);
  });

  it('serves an incomplete result only when there is nothing better', async () => {
    mockReadFile.mockRejectedValue(new Error('ENOENT'));
    const cache = new FileCache<ListData>('things', { ttl: 1000 });

    expect((await cache.commit('Things', list(3), count, { incomplete: 'page 2 blocked' }))!.items).toHaveLength(3);
    expect(mockWriteFile).not.toHaveBeenCalled();
    expect(outcomes()).toMatchObject([{ served: 'partial', reason: 'page 2 blocked' }]);
  });

  it('reports an empty result with no earlier copy as nothing', async () => {
    mockReadFile.mockRejectedValue(new Error('ENOENT'));
    const cache = new FileCache<ListData>('things', { ttl: 1000 });

    expect(await cache.commit('Things', list(0), count)).toBeNull();
    expect(outcomes()).toMatchObject([{ served: 'nothing' }]);
  });

  it('writes a plausible result', async () => {
    mockReadFile.mockRejectedValue(new Error('ENOENT'));
    const cache = new FileCache<ListData>('things', { ttl: 1000 });

    expect((await cache.commit('Things', list(10), count))!.items).toHaveLength(10);
    expect(mockWriteFile).toHaveBeenCalledTimes(1);
    expect(outcomes()).toMatchObject([{ served: 'fresh' }]);
  });
});
