/**
 * Tests for the zero-request rejection in readFile().
 *
 * RemoteStorage answers `200 + empty listing` for any nonexistent folder path,
 * and a GET for a missing file costs one 404 round-trip. Callers that poll for a
 * removed file (legacy `.meta/app-data-groups/*.json` descriptors, tombstone
 * cleanup) therefore used to generate one request per attempt, forever.
 *
 * readFile() now consults the *cached* parent listing first: if the name is
 * provably absent (or the parent itself is provably absent), it throws
 * FileNotFoundError without touching the network.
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

describe('readFile consults the cached parent listing first', () => {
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
              { name: 'config.json', isDir: false, etag: 'cfg-1' },
            ],
          },
          '.meta/': {
            etag: 'dir-meta-1',
            items: [{ name: 'group.json', isDir: false, etag: 'grp-1' }],
          },
        },
        { 'config.json': '{"a":1}', '.meta/group.json': '{"id":"g"}' },
      ),
    );
  });

  it('throw FileNotFoundError with zero requests when the name is absent from a fresh listing', async () => {
    const fs = new RemoteStorageFileSystem({ ...config });
    await fs.readdir('/'); // warm the root listing

    await expect(fs.readFile('/missing.json')).rejects.toBeInstanceOf(FileNotFoundError);
    expect(getsFor(mockFetch, 'missing.json')).toBe(0);
  });

  it('walks up: a missing parent directory also proves the child is absent', async () => {
    const fs = new RemoteStorageFileSystem({ ...config });
    await fs.readdir('/');
    await fs.readdir('/.meta/');

    // `.meta/legacy/` is not in the `.meta` listing → `/legacy/a/b.json` cannot exist.
    await expect(fs.readFile('/.meta/legacy/a/b.json')).rejects.toBeInstanceOf(FileNotFoundError);
    expect(getsFor(mockFetch, '.meta/legacy/a/b.json')).toBe(0);
    // and no directory probe for the phantom folder either
    expect(getsFor(mockFetch, '.meta/legacy/a/b.json/')).toBe(0);
  });

  it('still performs the GET (and returns content) for a file the listing knows', async () => {
    const fs = new RemoteStorageFileSystem({ ...config });
    await fs.readdir('/');

    const data = await fs.readFile('/config.json');
    expect(new TextDecoder().decode(data)).toBe('{"a":1}');
    expect(getsFor(mockFetch, 'config.json')).toBe(1);
  });

  it('sees a file written through the FS without any extra request', async () => {
    const fs = new RemoteStorageFileSystem({ ...config });
    await fs.readdir('/');

    mockFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (url === `${root}fresh.json` && (init?.method || 'GET') === 'PUT') {
        return Promise.resolve({ ok: true, status: 201, headers: new Map([['ETag', 'fresh-1']]) } as any);
      }
      if (url === `${root}fresh.json`) {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Map([['content-type', 'text/plain']]),
          arrayBuffer: () => Promise.resolve(new TextEncoder().encode('hi').buffer),
        } as any);
      }
      return Promise.resolve({ ok: false, status: 404, headers: new Map() } as any);
    });

    await fs.writeFile('/fresh.json', 'hi');
    const data = await fs.readFile('/fresh.json');
    expect(new TextDecoder().decode(data)).toBe('hi');
  });
});
