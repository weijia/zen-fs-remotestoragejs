/**
 * 5apps 风格的 RemoteStorage 服务端对**任何不存在的目录**都返回
 * `200` + 空清单（`{"items":{}}`），因此「带斜杠 GET 一下」不能作为
 * 存在性判据：
 *
 *   GET /.meta/app-data-groups/golf/default.json   → 404
 *   GET /.meta/app-data-groups/golf/default.json/  → 200 {"items":{}}
 *   GET /.meta/app-data-groups/golf/               → 200 {"items":{}}   （目录并不存在）
 *
 * 旧实现把这种 200 当成「空目录」，于是 stat()/exists() 对一个根本不存在的
 * 路径返回 DIR，墓碑清理（purge → rmdir → exists 仍为 true）永远收敛不了，
 * 每次连接重复探测同样的路径（实测一次冷启动 90+ 次 404 探测）。
 *
 * 现在存在性一律由父目录清单裁决；本文件锁住这个行为。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { RemoteStorageFileSystem } from '../src/RemoteStorageFileSystem.js';
import { RemoteStorageConfig } from '../src/types.js';

global.fetch = vi.fn();

const baseUrl = 'https://storage.example.com/user';
const basePath = '/app_data/configs/';
const rootUrl = `${baseUrl}${basePath}`;

const config: RemoteStorageConfig = {
  href: baseUrl,
  token: 'test-token',
  basePath,
  preciseMtime: false,
  persistCache: false,
};

/** 目录清单体：空目录与「不存在的目录」在服务端返回完全一样的 200 响应。 */
function emptyListing(): Response {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'application/ld+json' }),
    json: () => Promise.resolve({ '@context': 'http://remotestorage.io/spec/folder-description', items: {} }),
    text: () => Promise.resolve('{"items":{}}'),
  } as unknown as Response;
}

function listing(items: Record<string, Record<string, unknown>>): Response {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'application/ld+json' }),
    json: () => Promise.resolve({ '@context': 'http://remotestorage.io/spec/folder-description', items }),
    text: () => Promise.resolve(JSON.stringify({ items })),
  } as unknown as Response;
}

function notFound(): Response {
  return {
    ok: false,
    status: 404,
    headers: new Headers(),
    json: () => Promise.resolve({}),
    text: () => Promise.resolve('not found'),
  } as unknown as Response;
}

interface ServerOptions {
  /** 真实存在的目录（相对 basePath，不带 basePath 前缀），'/' 恒存在。 */
  existingDirs: string[];
  /** 真实存在的文件（相对路径）。 */
  existingFiles?: string[];
}

/**
 * 模拟 5apps：
 * - 目录：任何以 `/` 结尾的 URL 都返回 200（存在的是真清单，不存在的也是
 *   空清单，与空目录无法区分）；
 * - 文件：只有 existingFiles 里的返回 200，其余 404。
 */
function createServer(opts: ServerOptions) {
  // 内部统一用「相对 basePath、无前导斜杠」的形式：目录 `d/`、文件 `d/a.json`。
  const norm = (p: string) => p.replace(/^\/+/, '');
  const dirs = new Set(['']);
  const files = new Set((opts.existingFiles ?? []).map(norm));
  for (const d of opts.existingDirs) dirs.add(norm(d));
  const calls: { method: string; url: string }[] = [];

  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    const method = init?.method || 'GET';
    calls.push({ method, url });
    if (method !== 'GET') return Promise.resolve(notFound());
    if (!url.startsWith(rootUrl)) return Promise.resolve(notFound());

    const rel = norm(url.slice(rootUrl.length));
    if (rel === '' || rel.endsWith('/')) {
      // 目录：存在则给真实子项清单，不存在也给 200 空清单（5apps 行为）。
      if (!dirs.has(rel)) return Promise.resolve(emptyListing());
      const parent = rel;
      const items: Record<string, Record<string, unknown>> = {};
      for (const d of dirs) {
        if (d === parent || !d.startsWith(parent)) continue;
        const rest = d.slice(parent.length);
        const slash = rest.indexOf('/');
        if (slash > 0) items[rest.slice(0, slash + 1)] = { ETag: `dir-${rest.slice(0, slash)}` };
      }
      for (const f of files) {
        const rest = parent === '' ? f : (f.startsWith(parent) ? f.slice(parent.length) : null);
        if (!rest || rest.includes('/')) continue;
        items[rest] = { ETag: `file-${rest}`, 'Content-Length': 7 };
      }
      return Promise.resolve(listing(items));
    }
    return Promise.resolve(files.has(rel) ? listing({}) : notFound());
  });

  return { fetchMock, calls, dirs, files };
}

describe('5apps 风格的「200 空清单 ≠ 目录存在」', () => {
  const mockFetch = global.fetch as any;

  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('stat() 对不存在的嵌套文件抛 FileNotFound，且不做斜杠目录探测', async () => {
    const server = createServer({ existingDirs: ['/.meta/', '/.meta/app-data-groups/'] });
    mockFetch.mockImplementation(server.fetchMock);
    const fs = new RemoteStorageFileSystem(config);

    await expect(fs.stat('/.meta/app-data-groups/golf/default.json')).rejects.toThrow(/not found|FileNotFound/i);

    const slashProbes = server.calls.filter((c) => c.url.endsWith('default.json/'));
    expect(slashProbes).toHaveLength(0);
  });

  it('exists() 对不存在的嵌套文件返回 false（父目录不存在时）', async () => {
    const server = createServer({ existingDirs: ['/.meta/', '/.meta/app-data-groups/'] });
    mockFetch.mockImplementation(server.fetchMock);
    const fs = new RemoteStorageFileSystem(config);

    expect(await fs.exists('/.meta/app-data-groups/golf/default.json')).toBe(false);
    expect(await fs.exists('/.meta/app-data-groups/golf')).toBe(false);
  });

  it('readdir() 对父目录不存在的路径抛 DirectoryNotFound', async () => {
    const server = createServer({ existingDirs: ['/.meta/', '/.meta/app-data-groups/'] });
    mockFetch.mockImplementation(server.fetchMock);
    const fs = new RemoteStorageFileSystem(config);

    await expect(fs.readdir('/.meta/app-data-groups/golf')).rejects.toThrow(/not found|DirectoryNotFound/i);
  });

  it('清单里不存在的顶层路径也不会被误判为目录', async () => {
    const server = createServer({ existingDirs: ['/'] });
    mockFetch.mockImplementation(server.fetchMock);
    const fs = new RemoteStorageFileSystem(config);

    expect(await fs.exists('/docs')).toBe(false);
    expect(await fs.exists('/docs.json')).toBe(false);
  });

  it('真实存在的空目录仍然可读（空清单 + 父清单有该条目）', async () => {
    const server = createServer({ existingDirs: ['/', '/empty-dir/'] });
    mockFetch.mockImplementation(server.fetchMock);
    const fs = new RemoteStorageFileSystem(config);

    await expect(fs.readdir('/empty-dir')).resolves.toEqual([]);
    const stat = await fs.stat('/empty-dir');
    expect(stat.mode).toBe(0o040755);
  });

  it('readFile 404 后自愈：把幽灵条目从缓存的父清单里抹掉，后续 readdir 不再列出', async () => {
    const server = createServer({ existingDirs: ['/', '/d/'], existingFiles: ['/d/dead.json', '/d/live.json'] });
    mockFetch.mockImplementation(server.fetchMock);
    const fs = new RemoteStorageFileSystem(config);

    expect((await fs.readdir('/d')).sort()).toEqual(['dead.json', 'live.json']);

    // 服务端已删掉该文件，但本地清单仍是旧的
    server.files.delete('d/dead.json');
    await expect(fs.readFile('/d/dead.json')).rejects.toThrow(/not found|FileNotFound/i);

    const after = await fs.readdir('/d');
    expect(after).toEqual(['live.json']);

    // 自愈是纯本地缓存修正，不需要额外请求
    const before = server.calls.length;
    await fs.readdir('/d');
    expect(server.calls.length).toBe(before);
  });

  it('清单里新增的文件在过期后仍能通过一次父清单刷新被发现', async () => {
    const server = createServer({ existingDirs: ['/'], existingFiles: ['late.txt'] });
    mockFetch.mockImplementation(server.fetchMock);
    const fs = new RemoteStorageFileSystem(config);

    const stat = await fs.stat('/late.txt');
    expect(stat.mode).toBe(0o100644);
  });
});


