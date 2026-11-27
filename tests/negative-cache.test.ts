/**
 * Tests for the "recently 404" suppression and the parent-absent shortcut in
 * getRevision().
 *
 * Why: `ConfigRepo.processTombstones()` walks every tombstone on every sync
 * cycle and asks whether the target was recreated (`readdir` / `stat` /
 * `getRevision`). For tombstones whose path no longer exists, this used to cost
 * one 404 per path per cycle, forever — the exact pattern seen on the admin
 * dashboard (5 legacy descriptors × ~1 request/second).
 *
 * Two guards keep those cycles free of requests:
 *   1. getRevision() returns `undefined` as soon as the parent directory is
 *      known-absent, instead of falling back to a GET probe.
 *   2. A 404 recorded in the existence cache suppresses readFile/readdir/
 *      getRevision for the negative TTL, and a write immediately clears it.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { RemoteStorageFileSystem } from '../src/RemoteStorageFileSystem.js';
import { RemoteStorageConfig, FileNotFoundError } from '../src/types.js';

global.fetch = vi.fn();

const baseUrl = 'https://storage.5apps.com/weijia';
const root = `${baseUrl}/app_data/configs/`;

const config: RemoteStorageConfig = {
  href: baseUrl,
  token: 'test-token',
  basePath: '/app_data/configs/',
  preciseMtime: false,
  persistCache: false,
};

type Dir = { etag: string; items: { name: string; isDir: boolean; etag?: string }[] };

function jsonResponse(body: unknown, headers: Record<string, string>) {
  return {
    ok: true,
    status: 200,
    headers: new Map(Object.entries(headers)),
    json: () => Promise.resolve(body),
  } as any;
}

function mockTree(dirs: Record<string, Dir>, files: Record<string, string>) {
  return vi.fn((url: string, init?: RequestInit) => {
    const method = init?.method || 'GET';
    const inm = new Headers(init?.headers as any).get('If-None-Match');
    const dirPath = Object.keys(dirs).find((p) => `${root}${p}` === url);

    if (method === 'GET' && dirPath !== undefined) {
      const dir = dirs[dirPath];
      if (inm && inm === dir.etag) {
        return Promise.resolve({ ok: false, status: 304, headers: new Map([['ETag', dir.etag]]) } as any);
      }
      const graph = dir.items.map((i) => ({
        '@id': i.isDir ? `${i.name}/` : i.name,
        ETag: i.etag ?? `etag-${i.name}`,
      }));
      return Promise.resolve(
        jsonResponse({ '@graph': graph }, { 'content-type': 'application/ld+json', ETag: dir.etag }),
      );
    }

    const filePath = Object.keys(files).find((p) => `${root}${p}` === url);
    if (method === 'GET' && filePath !== undefined) {
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'text/plain']]),
        text: () => Promise.resolve(files[filePath]),
        arrayBuffer: () => Promise.resolve(new TextEncoder().encode(files[filePath]).buffer),
      } as any);
    }

    return Promise.resolve({ ok: false, status: 404, headers: new Map() } as any);
  });
}

function getsFor(mockFetch: any, relPath: string): number {
  const url = `${root}${relPath}`;
  return mockFetch.mock.calls.filter((c: any[]) => c[0] === url).length;
}

describe('repeated reads of a missing path cost one request at most', () => {
  const mockFetch = global.fetch as any;

  beforeEach(() => {
    mockFetch.mockReset();
    mockFetch.mockImplementation(
      mockTree(
        {
          '': {
            etag: 'root-1',
            items: [
              { name: '.meta', isDir: true, etag: 'dir-meta-1' },
              // Advertised by the listing, but already deleted on the server:
              // this is what forces the first readFile to actually go out.
              { name: 'gone.json', isDir: false, etag: 'etag-gone' },
            ],
          },
          '.meta/': {
            etag: 'dir-meta-1',
            items: [{ name: 'group.json', isDir: false, etag: 'grp-1' }],
          },
        },
        { '.meta/group.json': '{"id":"g"}' },
      ),
    );
  });

  it('serves the second readFile of a 404 path from the negative cache', async () => {
    const fs = new RemoteStorageFileSystem({ ...config });
    await fs.readdir('/');

    await expect(fs.readFile('/gone.json')).rejects.toBeInstanceOf(FileNotFoundError);
    const afterFirst = getsFor(mockFetch, 'gone.json');
    expect(afterFirst).toBe(1);

    await expect(fs.readFile('/gone.json')).rejects.toBeInstanceOf(FileNotFoundError);
    await expect(fs.readFile('/gone.json')).rejects.toBeInstanceOf(FileNotFoundError);
    expect(getsFor(mockFetch, 'gone.json')).toBe(afterFirst);
  });

  it('clears the negative entry on write, so the file is readable again', async () => {
    const fs = new RemoteStorageFileSystem({ ...config });
    await fs.readdir('/');
    await expect(fs.readFile('/gone.json')).rejects.toBeInstanceOf(FileNotFoundError);

    mockFetch.mockImplementation((url: string, init?: RequestInit) => {
      const method = init?.method || 'GET';
      if (url === `${root}gone.json`) {
        if (method === 'PUT') {
          return Promise.resolve({ ok: true, status: 201, headers: new Map([['ETag', 'etag2']]) } as any);
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Map([['content-type', 'text/plain']]),
          arrayBuffer: () => Promise.resolve(new TextEncoder().encode('back').buffer),
        } as any);
      }
      return Promise.resolve({ ok: false, status: 404, headers: new Map() } as any);
    });

    await fs.writeFile('/gone.json', 'back');
    const data = await fs.readFile('/gone.json');
    expect(new TextDecoder().decode(data)).toBe('back');
  });
});

describe('getRevision() does not probe when the parent directory is absent', () => {
  const mockFetch = global.fetch as any;

  beforeEach(() => {
    mockFetch.mockReset();
    mockFetch.mockImplementation(
      mockTree(
        {
          '': { etag: 'root-1', items: [{ name: '.meta', isDir: true, etag: 'dir-meta-1' }] },
          '.meta/': { etag: 'dir-meta-1', items: [{ name: 'group.json', isDir: false, etag: 'grp-1' }] },
        },
        { '.meta/group.json': '{"id":"g"}' },
      ),
    );
  });

  it('returns undefined with zero requests for a file under a known-absent parent', async () => {
    const fs = new RemoteStorageFileSystem({ ...config });
    await fs.readdir('/');
    await fs.readdir('/.meta/');

    // `.meta/app-data-groups/` is not in the `.meta` listing.
    const rev = await fs.getRevision('/.meta/app-data-groups/golf/default.json');
    expect(rev).toBeUndefined();
    expect(getsFor(mockFetch, '.meta/app-data-groups/golf/default.json')).toBe(0);
    expect(getsFor(mockFetch, '.meta/app-data-groups/golf/default.json/')).toBe(0);
  });

  it('keeps returning undefined on every later call (tombstone polling)', async () => {
    const fs = new RemoteStorageFileSystem({ ...config });
    await fs.readdir('/');
    await fs.readdir('/.meta/');

    const target = '/.meta/app-data-groups/golf/default.json';
    await fs.getRevision(target); // may revalidate an ancestor listing once
    const afterFirst = mockFetch.mock.calls.length;
    for (let i = 0; i < 5; i++) {
      expect(await fs.getRevision(target)).toBeUndefined();
    }
    // No request at all for the target itself, and the steady state adds none.
    expect(getsFor(mockFetch, '.meta/app-data-groups/golf/default.json')).toBe(0);
    expect(getsFor(mockFetch, '.meta/app-data-groups/golf/default.json/')).toBe(0);
    expect(mockFetch.mock.calls.length).toBe(afterFirst);
  });

  it('reports the revision of a file the listing knows (etag from listing, no GET)', async () => {
    const fs = new RemoteStorageFileSystem({ ...config });
    await fs.readdir('/');
    await fs.readdir('/.meta/');

    expect(await fs.getRevision('/.meta/group.json')).toBe('grp-1');
  });
});

describe('readdir() of a missing directory does not hit the network twice', () => {
  const mockFetch = global.fetch as any;

  beforeEach(() => {
    mockFetch.mockReset();
    mockFetch.mockImplementation(
      mockTree(
        {
          '': { etag: 'root-1', items: [{ name: '.meta', isDir: true, etag: 'dir-meta-1' }] },
          '.meta/': { etag: 'dir-meta-1', items: [] },
        },
        {},
      ),
    );
  });

  it('throws DirectoryNotFoundError from the cache on repeat calls', async () => {
    const fs = new RemoteStorageFileSystem({ ...config });
    await fs.readdir('/');
    await fs.readdir('/.meta/');
    mockFetch.mockClear();

    await expect(fs.readdir('/.meta/golf/')).rejects.toBeTruthy();
    await expect(fs.readdir('/.meta/golf/')).rejects.toBeTruthy();
    expect(mockFetch.mock.calls.length).toBe(0);
  });
});
