import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const {
  readSecretsWithRetry,
} = require('../../../scripts/refresh-tokens.cjs');

describe('readSecretsWithRetry', () => {
  it('retries a transient failure before giving up', async () => {
    const read = vi.fn()
      .mockRejectedValueOnce(new Error('UNAVAILABLE'))
      .mockResolvedValueOnce({ version: 'v1', values: { A: '1' } });
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(readSecretsWithRetry({ read, delayMs: 1 })).resolves.toEqual({ version: 'v1', values: { A: '1' } });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('throws the last error after every attempt fails', async () => {
    const read = vi.fn().mockRejectedValue(new Error('PERMISSION_DENIED'));
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(readSecretsWithRetry({ read, attempts: 3, delayMs: 1 })).rejects.toThrow('PERMISSION_DENIED');
    expect(read).toHaveBeenCalledTimes(3);
  });
});
