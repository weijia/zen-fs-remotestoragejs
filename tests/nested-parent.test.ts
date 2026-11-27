/**
 * 嵌套路径写入：RemoteStorage 不允许在缺失的父目录下直接 PUT 文件
 * （服务端返回 ENOENT / "no such file or directory"）。`writeFile()` 必须在
 * 写入前逐级创建父目录，否则 `.meta/backends/x.json`、`.meta/app-data-groups/...`
 * 这类路径在冷环境下必然失败。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { RemoteStorageFileSystem } from '../src/RemoteStorageFileSystem.js';
import { RemoteStorageConfig } from '../src/types.js';

global.fetch = vi.fn();

const baseUrl = 'https://storage.example.com/user';
const basePath = '/app_data/';

const config: RemoteStorageConfig = {
  href: baseUrl,
  token: 'test-token',
  basePath,
  preciseMtime: false,
  persistCache: false,
};

interface Call {
  method: string;
  url: string;
  contentType: string;
}

function okJson(body: unknown = {}, headers: Record<string, string> = {}): Response {
  return {
    ok: true,
    status: 200,
    headers: new Headers(headers),
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
    arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
  } as unknown as Response;
}

function notFound(): Response {
  return {
    ok: false,
    status: 404,
    headers: new Headers(),
    json: () => Promise.resolve({}),
    text: () => Promise.resolve('no such file or directory'),
    arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
  } as unknown as Response;
}

/**
 * 模拟一个 remoteStorage 服务端：
 * - 只有 `existingDirs` 中的目录（绝对 URL，带结尾 `/`）能被 GET 到；
 * - 文件 PUT 要求父目录已存在，否则返回 404（ENOENT 的等价物）；
 * - 目录 PUT（`application/x-directory`）只有在父目录存在时才成功。
 */
function createServer(
  existingDirs: string[],
  opts: { rejectDirectoryPut?: boolean; autoCreateFileParents?: boolean } = {},
) {
  const dirs = new Set([`${baseUrl}${basePath}`, ...existingDirs]);
  const calls: Call[] = [];

  const parentUrl = (url: string): string => {
    const trimmed = url.endsWith('/') ? url.slice(0, -1) : url;
    const slash = trimmed.lastIndexOf('/');
    return trimmed.slice(0, slash + 1);
  };

  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    const method = init?.method || 'GET';
    const headers = new Headers(init?.headers as HeadersInit | undefined);
    calls.push({ method, url, contentType: headers.get('content-type') ?? '' });

    if (method === 'PUT') {
      if (headers.get('content-type') === 'application/x-directory') {
        if (opts.rejectDirectoryPut) return Promise.resolve(notFound());
        if (!dirs.has(parentUrl(url))) return Promise.resolve(notFound());
        dirs.add(url);
        return Promise.resolve(okJson());
      }
      // 普通文件 PUT：父目录必须存在（autoCreateFileParents 模拟自动建目录的服务端）
      return Promise.resolve(
        opts.autoCreateFileParents || dirs.has(parentUrl(url)) ? okJson({}) : notFound(),
      );
    }

  // GET / HEAD：目录探测。已存在的目录返回真实清单（列出其子目录），
  // 这样 stat()/exists() 能从父清单里确认子目录存在。
  if (dirs.has(url)) {
    const items: Record<string, Record<string, string>> = {};
    const prefixLen = url.length;
    for (const d of dirs) {
      if (d === url) continue;
      if (d.startsWith(url)) {
        const rest = d.slice(prefixLen);
        const slash = rest.indexOf('/');
        if (slash > 0) items[rest.slice(0, slash + 1)] = { ETag: 'mock' };
      }
    }
    return Promise.resolve(
      okJson({ '@context': 'http://remotestorage.io/spec/folder-description', items }, { 'content-type': 'application/ld+json' }),
    );
  }
  return Promise.resolve(notFound());
  });

  return { fetchMock, calls, dirs };
}

describe('RemoteStorageFileSystem: 嵌套路径写入前逐级创建父目录', () => {
  const mockFetch = global.fetch as any;

  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('先逐级 PUT 缺失的父目录，再 PUT 文件（.meta/backends/x.json）', async () => {
    const server = createServer([]);
    mockFetch.mockImplementation(server.fetchMock);
    const fs = new RemoteStorageFileSystem(config);

    await fs.writeFile('/.meta/backends/x.json', '{}');

    const dirPuts = server.calls.filter(
      (c) => c.method === 'PUT' && c.contentType === 'application/x-directory',
    );
    expect(dirPuts.map((c) => c.url)).toEqual([
      `${baseUrl}/app_data/.meta/`,
      `${baseUrl}/app_data/.meta/backends/`,
    ]);

    // 目录必须在文件之前创建
    const lastDirPut = server.calls.lastIndexOf(dirPuts[dirPuts.length - 1]);
    const filePutIndex = server.calls.findIndex(
      (c) => c.method === 'PUT' && c.url === `${baseUrl}/app_data/.meta/backends/x.json`,
    );
    expect(filePutIndex).toBeGreaterThan(lastDirPut);
  });

  it('已存在的父目录不会重复创建，只补缺失的那一级', async () => {
    const server = createServer([`${baseUrl}/app_data/.meta/`]);
    mockFetch.mockImplementation(server.fetchMock);
    const fs = new RemoteStorageFileSystem(config);

    await fs.writeFile('/.meta/app-data-groups/dir-struct-gen/default.json', '{}');

    const dirPuts = server.calls.filter(
      (c) => c.method === 'PUT' && c.contentType === 'application/x-directory',
    );
    expect(dirPuts.map((c) => c.url)).toEqual([
      `${baseUrl}/app_data/.meta/app-data-groups/`,
      `${baseUrl}/app_data/.meta/app-data-groups/dir-struct-gen/`,
    ]);
  });

  it('服务端不支持 x-directory 时不阻断文件写入（交由文件 PUT 决定成败）', async () => {
    const server = createServer([], { rejectDirectoryPut: true, autoCreateFileParents: true });
    mockFetch.mockImplementation(server.fetchMock);
    const fs = new RemoteStorageFileSystem(config);

    await expect(fs.writeFile('/.meta/backends/x.json', '{}')).resolves.toBeUndefined();
  });
});
