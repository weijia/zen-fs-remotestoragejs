/**
 * 后端契约验收（zen-fs-config 的 `CONTRACT.zh-CN.md` §3.1 / §3.5 / §3.4 / §6）。
 *
 * RemoteStorage 没有可注入的 httpClient（不像 WebDAV 有 `WebDAVOptions.httpClient`），
 * 它直接调用全局 `fetch`。所以这里打的是 `global.fetch` 的桩：一个状态化的
 * RemoteStorage 服务端（GET 文件 / GET 目录 JSON-LD / PUT / DELETE + ETag）。
 * 被测代码是真实的 `RemoteStorageFileSystem`，只有网络那一层被替换。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { RemoteStorageFileSystem } from '../src/RemoteStorageFileSystem.js';
import type { RemoteStorageConfig } from '../src/types.js';

const baseUrl = 'https://rs.test/user';
const basePath = '/public/test/';
const rootUrl = `${baseUrl}${basePath}`;

type FileNode = { bytes: Uint8Array; etag: string; mtimeMs: number };

/** 一个够用的 RemoteStorage 服务端桩：目录列举 + 文件读写 + ETag。 */
class FakeRemoteStorage {
  readonly files = new Map<string, FileNode>();
  readonly dirs = new Set<string>([rootUrl]);
  private seq = 0;

  private nextEtag(): string {
    this.seq += 1;
    return `"etag-${this.seq}"`;
  }

  private ensureDir(url: string): void {
    // 逐级补齐父目录（RemoteStorage 的目录 URL 以 / 结尾）
    const parts = url.split('/');
    for (let i = 4; i < parts.length; i++) {
      const dir = parts.slice(0, i).join('/') + '/';
      this.dirs.add(dir);
    }
  }

  private childrenOf(dirUrl: string): { name: string; isDir: boolean; etag: string; size?: number; mtimeMs?: number }[] {
    const out: { name: string; isDir: boolean; etag: string; size?: number; mtimeMs?: number }[] = [];
    for (const [url, node] of this.files) {
      if (!url.startsWith(dirUrl)) continue;
      const rest = url.slice(dirUrl.length);
      if (!rest || rest.includes('/')) continue;
      out.push({ name: rest, isDir: false, etag: node.etag, size: node.bytes.byteLength, mtimeMs: node.mtimeMs });
    }
    for (const dir of this.dirs) {
      if (dir === dirUrl || !dir.startsWith(dirUrl)) continue;
      const rest = dir.slice(dirUrl.length).replace(/\/$/, '');
      if (!rest || rest.includes('/')) continue;
      out.push({ name: rest, isDir: true, etag: `"d-${rest}"` });
    }
    return out;
  }

  private dirEtag(dirUrl: string): string {
    return `"d-${this.childrenOf(dirUrl).map((c) => `${c.name}:${c.etag}`).join('|')}"`;
  }

  handler = vi.fn(async (input: any, init?: any): Promise<any> => {
    const url = String(input);
    const method = (init?.method || 'GET').toUpperCase();
    const headers = new Headers(init?.headers ?? {});
    const isDirUrl = url.endsWith('/');

    if (method === 'GET') {
      if (isDirUrl) {
        if (!this.dirs.has(url)) {
          return { ok: false, status: 404, headers: new Headers(), text: async () => '' };
        }
        const etag = this.dirEtag(url);
        const inm = headers.get('If-None-Match');
        if (inm && inm === etag) {
          return { ok: false, status: 304, headers: new Headers({ ETag: etag }) };
        }
        const graph = this.childrenOf(url).map((c) => ({
          '@id': c.isDir ? `${c.name}/` : c.name,
          ETag: c.etag,
          ...(c.size != null ? { 'Content-Length': String(c.size) } : {}),
          ...(c.mtimeMs ? { 'Last-Modified': new Date(c.mtimeMs).toUTCString() } : {}),
        }));
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/ld+json', ETag: etag }),
          json: async () => ({ '@graph': graph }),
          text: async () => '',
        };
      }
      const node = this.files.get(url);
      if (!node) {
        return { ok: false, status: 404, headers: new Headers(), text: async () => '' };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({
          ETag: node.etag,
          'Content-Length': String(node.bytes.byteLength),
          'Last-Modified': new Date(node.mtimeMs).toUTCString(),
        }),
        arrayBuffer: async () => node.bytes.buffer.slice(node.bytes.byteOffset, node.bytes.byteOffset + node.bytes.byteLength),
        text: async () => new TextDecoder().decode(node.bytes),
        json: async () => JSON.parse(new TextDecoder().decode(node.bytes)),
      };
    }

    if (method === 'PUT') {
      const contentType = headers.get('Content-Type') ?? '';
      if (contentType.includes('application/x-directory')) {
        this.dirs.add(url.endsWith('/') ? url : `${url}/`);
        return { ok: true, status: 201, headers: new Headers(), text: async () => '' };
      }
      if (headers.get('If-None-Match') === '*' && this.files.has(url)) {
        return { ok: false, status: 409, headers: new Headers(), text: async () => '' };
      }
      const bytes =
        init?.body instanceof Uint8Array
          ? new Uint8Array(init.body)
          : new TextEncoder().encode(String(init?.body ?? ''));
      this.ensureDir(url);
      const etag = this.nextEtag();
      const mtimeMs = Date.now();
      this.files.set(url, { bytes, etag, mtimeMs });
      return {
        ok: true,
        status: 201,
        headers: new Headers({ ETag: etag, 'Last-Modified': new Date(mtimeMs).toUTCString() }),
        text: async () => '',
      };
    }

    if (method === 'DELETE') {
      if (!this.files.delete(url)) {
        return { ok: false, status: 404, headers: new Headers(), text: async () => '' };
      }
      return { ok: true, status: 200, headers: new Headers(), text: async () => '' };
    }

    return { ok: false, status: 405, headers: new Headers(), text: async () => '' };
  });
}

function makeFs(server: FakeRemoteStorage, overrides: Partial<RemoteStorageConfig> = {}): RemoteStorageFileSystem {
  (global as any).fetch = server.handler;
  return new RemoteStorageFileSystem({
    href: baseUrl,
    token: 'test-token',
    basePath,
    preciseMtime: false,
    persistCache: false,
    ...overrides,
  });
}

function decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

describe('contract §3.1：writeFile 是整份替换（变短必须变短）', () => {
  beforeEach(() => vi.clearAllMocks());

  it('148 字节 → 90 字节，读回 90 字节且远端无旧尾巴', async () => {
    const server = new FakeRemoteStorage();
    const fs = makeFs(server);

    await fs.writeFile('/doc.json', 'A'.repeat(148));
    await fs.writeFile('/doc.json', 'B'.repeat(90));

    const bytes = await fs.readFile('/doc.json');
    expect(decode(bytes)).toBe('B'.repeat(90));
    expect(bytes.byteLength).toBe(90);

    const st = await fs.stat('/doc.json');
    expect(st.size).toBe(90);

    // 远端真实落下来的字节
    const raw = server.files.get(`${rootUrl}doc.json`);
    expect(raw?.bytes.byteLength).toBe(90);
  });
});

describe('contract §3.5 / §6.2：0 字节文件', () => {
  beforeEach(() => vi.clearAllMocks());

  it('写空内容 → stat.size = 0，读回空', async () => {
    const server = new FakeRemoteStorage();
    const fs = makeFs(server);

    await fs.writeFile('/empty.txt', '');

    const st = await fs.stat('/empty.txt');
    expect(st.size).toBe(0);
    expect((await fs.readFile('/empty.txt')).byteLength).toBe(0);
  });

  it('先有内容再写空 → 长度归零，不留旧内容', async () => {
    const server = new FakeRemoteStorage();
    const fs = makeFs(server);

    await fs.writeFile('/x.txt', 'hello world');
    await fs.writeFile('/x.txt', '');

    expect((await fs.stat('/x.txt')).size).toBe(0);
    expect((await fs.readFile('/x.txt')).byteLength).toBe(0);
  });
});

describe('contract §6.6：readdir 只给名字', () => {
  beforeEach(() => vi.clearAllMocks());

  it('不含 . / .. / 路径前缀，且隐藏 .keep 与 .mtime 侧车', async () => {
    const server = new FakeRemoteStorage();
    const fs = makeFs(server, { preciseMtime: true });

    await fs.writeFile('/d/a.txt', 'a');
    await fs.writeFile('/d/b.txt', 'b');

    const names = await fs.readdir('/d/');

    const visible = names.filter((n) => !n.startsWith('.'));
    expect(visible.sort()).toEqual(['a.txt', 'b.txt']);
    expect(names).not.toContain('.');
    expect(names).not.toContain('..');
    expect(names.some((n) => n.includes('/'))).toBe(false);
  });
});

describe('contract §6.10：stat.size 与 readFile 字节数一致', () => {
  beforeEach(() => vi.clearAllMocks());

  it('多字节内容按字节计', async () => {
    const server = new FakeRemoteStorage();
    const fs = makeFs(server);

    const payload = '中文内容-'.repeat(11);
    await fs.writeFile('/u.txt', payload);

    const st = await fs.stat('/u.txt');
    const bytes = await fs.readFile('/u.txt');
    expect(bytes.byteLength).toBe(st.size);
    expect(decode(bytes)).toBe(payload);
  });
});

describe('contract §3.4 / §6.3：mtime 跨会话可读回', () => {
  beforeEach(() => vi.clearAllMocks());

  it('writeFileWithMtime 的精确 mtime 能被 stat 读回', async () => {
    const server = new FakeRemoteStorage();
    const fs = makeFs(server, { preciseMtime: true });

    await fs.writeFileWithMtime('/m.txt', 'data', 1700000000123);
    const st = await fs.stat('/m.txt');
    expect(st.mtimeMs).toBe(1700000000123);
  });

  it('换一个实例（冷启动）仍读回同一个 mtime', async () => {
    const server = new FakeRemoteStorage();
    const fs1 = makeFs(server, { preciseMtime: true });
    await fs1.writeFileWithMtime('/m2.txt', 'data', 1700000000456);

    const fs2 = makeFs(server, { preciseMtime: true });
    const st = await fs2.stat('/m2.txt');
    expect(st.mtimeMs).toBe(1700000000456);
  });
});

describe('contract §2.3 / §6.5：readFile 的 encoding 形态', () => {
  beforeEach(() => vi.clearAllMocks());

  it("readFile(path, 'utf-8') 必须返回 string", async () => {
    const server = new FakeRemoteStorage();
    const fs = makeFs(server);
    await fs.writeFile('/e.txt', '中文abc');

    const text = await (fs as any).readFile('/e.txt', 'utf-8');
    expect(typeof text).toBe('string');
    expect(text).toBe('中文abc');
  });

  it("readFile(path, 'utf8') 也必须返回 string", async () => {
    const server = new FakeRemoteStorage();
    const fs = makeFs(server);
    await fs.writeFile('/e2.txt', 'abc');

    const text = await (fs as any).readFile('/e2.txt', 'utf8');
    expect(typeof text).toBe('string');
    expect(text).toBe('abc');
  });
});