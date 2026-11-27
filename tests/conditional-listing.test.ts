/**
 * Tests for the conditional directory-listing GET and the sync-root gate.
 *
 * Covers:
 *   1. A stale listing is revalidated with If-None-Match — a 304 keeps the
 *      cached entries and does not parse a body.
 *   2. An unchanged root (304) re-stamps the whole cached subtree, so reading
 *      sibling directories costs no extra requests ("connect = 1 request").
 *   3. A changed root (200) only invalidates the subtrees whose own ETag changed
 *      — unchanged siblings stay cached.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { RemoteStorageFileSystem } from '../src/RemoteStorageFileSystem.js';
import { RemoteStorageConfig } from '../src/types.js';

global.fetch = vi.fn();

const baseUrl = 'https://storage.5apps.com/weijia';

const config: RemoteStorageConfig = {
  href: baseUrl,
  token: 'test-token',
  basePath: '/app_data/configs/',
  preciseMtime: false,
  persistCache: false,
};

type Dir = { etag: string; items: { name: string; isDir: boolean; etag?: string }[] };

/**
 * Mock fetch that understands `If-None-Match`: when the request carries the
 * current ETag of the directory it answers 304 (empty body), otherwise 200
 * with a JSON-LD listing carrying that ETag.
 */
function mockTree(dirs: Record<string, Dir>) {
  return vi.fn((url: string, init?: RequestInit) => {
    const method = init?.method || 'GET';
    const inm = new Headers(init?.headers).get('If-None-Match');
    const dirPath = Object.keys(dirs).find((p) => `${baseUrl}/app_data/configs/${p}` === url);

    if (method === 'GET' && dirPath !== undefined) {
      const dir = dirs[dirPath];
      if (inm && inm === dir.etag) {
        return Promise.resolve({
          ok: false,
          status: 304,
          headers: new Map([['ETag', dir.etag]]),
        });
      }
      const graph = dir.items.map((item) => ({
        '@id': item.isDir ? `${item.name}/` : item.name,
        ETag: item.etag ?? `etag-${item.name}`,
      }));
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: new Map([
          ['content-type', 'application/ld+json'],
          ['ETag', dir.etag],
        ]),
        json: () => Promise.resolve({ '@graph': graph }),
      });
    }

    return Promise.resolve({ ok: false, status: 404, headers: new Map() });
  });
}

/** GET calls recorded for one directory URL. */
function getsFor(mockFetch: any, dirPath: string): number {
  return mockFetch.mock.calls.filter(
    (c: any[]) =>
      c[0] === `${baseUrl}/app_data/configs/${dirPath}` && (c[1]?.method || 'GET') === 'GET',
  ).length;
}

function lastGetHeaders(mockFetch: any): Headers {
  const calls = mockFetch.mock.calls.filter(
    (c: any[]) => (c[1]?.method || 'GET') === 'GET',
  );
  return new Headers(calls[calls.length - 1]?.[1]?.headers);
}

describe('conditional directory listing', () => {
  const mockFetch = global.fetch as any;

  beforeEach(() => {
    mockFetch.mockReset();
    mockFetch.mockImplementation(
      mockTree({
        '': {
          etag: 'root-1',
          items: [
            { name: 'a', isDir: true, etag: 'dir-a-1' },
            { name: 'b', isDir: true, etag: 'dir-b-1' },
            { name: 'file.txt', isDir: false, etag: 'file-1' },
          ],
        },
        'a/': { etag: 'dir-a-1', items: [{ name: 'inner.txt', isDir: false }] },
        'b/': { etag: 'dir-b-1', items: [{ name: 'inner.txt', isDir: false }] },
      }),
    );
  });

  it('revalidates a stale listing with If-None-Match and keeps it on 304', async () => {
    vi.useFakeTimers();
    try {
      const fs = new RemoteStorageFileSystem({ ...config });
      const first = await fs.readdir('/');
      expect(getsFor(mockFetch, '')).toBe(1);
      expect(lastGetHeaders(mockFetch).get('If-None-Match')).toBeNull();

      vi.advanceTimersByTime(5 * 60_000 + 1);
      const second = await fs.readdir('/');

      expect(second).toEqual(first);
      expect(getsFor(mockFetch, '')).toBe(2);
      expect(lastGetHeaders(mockFetch).get('If-None-Match')).toBe('root-1');
    } finally {
      vi.useRealTimers();
    }
  });

  it('an unchanged root (304) re-stamps the whole subtree — sibling reads cost 0 requests', async () => {
    vi.useFakeTimers();
    try {
      const fs = new RemoteStorageFileSystem({ ...config });
      await fs.readdir('/');
      await fs.readdir('/a/');
      await fs.readdir('/b/');
      expect(getsFor(mockFetch, 'a/')).toBe(1);
      expect(getsFor(mockFetch, 'b/')).toBe(1);

      vi.advanceTimersByTime(5 * 60_000 + 1);

      const a = await fs.readdir('/a/');
      expect(a).toEqual(['inner.txt']);
      // only the root gate ran; 'a/' itself was re-stamped from the 304
      expect(getsFor(mockFetch, '')).toBe(2);
      expect(getsFor(mockFetch, 'a/')).toBe(1);

      await fs.readdir('/b/');
      expect(getsFor(mockFetch, 'b/')).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a changed root (200) invalidates only the subtree whose ETag changed', async () => {
    vi.useFakeTimers();
    try {
      const fs = new RemoteStorageFileSystem({ ...config });
      await fs.readdir('/');
      await fs.readdir('/a/');
      await fs.readdir('/b/');

      // Root listing changed: 'b' has a new ETag, 'a' is untouched.
      mockFetch.mockImplementation(
        mockTree({
          '': {
            etag: 'root-2',
            items: [
              { name: 'a', isDir: true, etag: 'dir-a-1' },
              { name: 'b', isDir: true, etag: 'dir-b-2' },
              { name: 'file.txt', isDir: false, etag: 'file-1' },
            ],
          },
          'a/': { etag: 'dir-a-1', items: [{ name: 'inner.txt', isDir: false }] },
          'b/': { etag: 'dir-b-2', items: [{ name: 'fresh.txt', isDir: false }] },
        }),
      );

      vi.advanceTimersByTime(5 * 60_000 + 1);

      // Touching 'a' validates the root (200, new root ETag) but keeps 'a'
      // itself cache-valid because its own ETag did not change.
      const a = await fs.readdir('/a/');
      expect(a).toEqual(['inner.txt']);
      expect(getsFor(mockFetch, '')).toBe(2);
      expect(getsFor(mockFetch, 'a/')).toBe(1);

      // 'b' was invalidated → revalidated with a conditional GET (200 here).
      const b = await fs.readdir('/b/');
      expect(b).toEqual(['fresh.txt']);
      expect(getsFor(mockFetch, 'b/')).toBe(2);
      expect(lastGetHeaders(mockFetch).get('If-None-Match')).toBe('dir-b-1');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('getRevision on directory paths', () => {
  const mockFetch = global.fetch as any;

  beforeEach(() => {
    mockFetch.mockReset();
    mockFetch.mockImplementation(
      mockTree({
        '': {
          etag: 'root-1',
          items: [{ name: 'nodes', isDir: true, etag: 'dir-nodes-1' }],
        },
        'nodes/': { etag: 'dir-nodes-1', items: [{ name: 'x.json', isDir: false }] },
      }),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns the directory’s own ETag (validated), for both slash forms', async () => {
    const fs = new RemoteStorageFileSystem({ ...config });
    await fs.readdir('/');

    const withoutSlash = await (fs as any).getRevision('/nodes');
    expect(withoutSlash).toBe('dir-nodes-1');
    // it had to resolve the directory's own listing once
    expect(getsFor(mockFetch, 'nodes/')).toBe(1);

    const withSlash = await (fs as any).getRevision('/nodes/');
    expect(withSlash).toBe('dir-nodes-1');
    expect(getsFor(mockFetch, 'nodes/')).toBe(1); // served from cache
  });
});
