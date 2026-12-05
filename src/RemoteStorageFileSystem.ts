import { FileSystem, Stats, InodeLike } from '@zenfs/core';
import { CreationOptions } from '@zenfs/core/internal/filesystem.js';
import {
  RemoteStorageConfig,
  RemoteStorageStat,
  RemoteStorageEntry,
  RemoteStorageError,
  FileNotFoundError,
  DirectoryNotFoundError,
  FileExistsError,
  AuthenticationError,
  PermissionDeniedError,
} from './types.js';
import {
  normalizePath,
  getParentPath,
  getBasename,
  isDirectoryPath,
  ensureDirectoryPath,
  toUint8Array,
  uint8ArrayToString,
  isBinaryContentType,
  getCurrentTimestamp,
  isValidPath,
  joinPath,
  mtimePathFor,
  isMtimeSidecar,
  sidecarToDataPath,
  isMetadataSidecarToDelete,
} from './utils.js';
import { createLogger, loggers } from './debug.js';
import { createCacheStorage, CacheStorage } from './persistence.js';
import { IdbKVStore } from 'zen-fs-cache';

/**
 * A single cached child entry within a directory listing.
 */
interface DirEntry {
  name: string;
  isDir: boolean;
  etag?: string | null;
  size?: number;
  lastModified?: string;
  /**
   * Precise mtime (ms) resolved from the `.mtime` sidecar, cached on the
   * entry itself. While the directory listing is valid this is the authoritative
   * value, so an unchanged directory needs no per-file sidecar GET at all.
   */
  mtime?: number;
}

/**
 * RemoteStorage filesystem implementation for zen-fs using direct HTTP requests
 */
export class RemoteStorageFileSystem extends FileSystem {
  /**
   * 校验并标准化路径，抛出异常或返回标准化后的路径
   */
  private validateAndNormalizePath(path: string, ensureDir: boolean = false): string {
    if (!isValidPath(path)) {
      throw new RemoteStorageError('Invalid path format');
    }
    let p = normalizePath(path);
    if (ensureDir) {
      p = ensureDirectoryPath(p);
    }
    return p;
  }

  /**
   * 获取目录下的所有条目，返回标准化后的绝对路径数组
   */
  private async getDirectoryEntries(path: string): Promise<string[]> {
    const entries = await this.readdir(path);
    return entries.map(entry => joinPath(path, entry));
  }
  private baseUrl: string;
  private headers: Headers;
  private timeout: number;
  readonly backendName: string;
  /**
   * Mount-point prefix of this connection (`basePath`, or `/` when empty).
   * Printed in every log line as `scope=` because {@link buildUrl} prepends it
   * to the Fs-relative `normalized` path: the same `normalized` path maps to
   * different remote objects under different basePaths.
   */
  readonly backendScope: string;
  private readonly logger: ReturnType<typeof createLogger>;

  /**
   * Existence cache to avoid repeated GET requests for the same path.
   * - `true`  = confirmed to exist (valid until invalidated by mutations)
   * - `false` = confirmed missing (with TTL to allow re-checking after writes)
   * - `undefined` = unknown, needs network check
   */
  private existenceCache = new Map<string, { exists: boolean; ts: number }>();
  private static readonly NEGATIVE_CACHE_TTL = 60_000; // 1 min for negative results
  private static readonly POSITIVE_CACHE_TTL = 300_000; // 5 min — aligned with DIR_LISTING_TTL

  /**
   * Directory listing cache — caches readdir() results (with per-entry
   * metadata: isDir, etag, size, lastModified) so that stat() can return
   * without a network request, and multiple stat() calls in a directory share
   * one network request.
   *
   * Invalidation is ETag-based (precise): a directory entry is refreshed only
   * when its ETag changes. A long TTL acts as a fallback for servers that do
   * not return directory ETags.
   */
  private dirListingCache = new Map<
    string,
    { etag: string | null; ts: number; entries: Map<string, DirEntry> }
  >();
  private static readonly DIR_LISTING_TTL = 300_000; // 5 minutes (fallback)

  /**
   * Timestamp of the last successful validation of `syncRootPath`. It works as
   * the "generation" of the whole cached subtree: when a listing expires we ask
   * the root once (conditional GET); a 304 re-stamps every cached listing below
   * it, a 200 re-stamps only those subtrees whose own ETag is unchanged.
   */
  private rootValidatedAt = 0;
  /** Coalesces concurrent root validations into a single request. */
  private rootGatePromise: Promise<void> | null = null;

  /** One cached directory entry (a child of some directory). */
  private static readonly EMPTY_DIR: DirEntry = {
    name: '',
    isDir: true,
    etag: null,
    size: 0,
    lastModified: undefined,
  };

  // --- Precise mtime ---
  /** Whether to use .mtime sidecar files for precise mtime. Default: true */
  private readonly usePreciseMtime: boolean;
  /** In-memory cache of sidecar mtime values to avoid repeated GETs */
  private mtimeCache = new Map<string, number>();

  // --- Snapshot (ETag baseline for shouldSync) ---
  /** In-memory map of path → ETag, used by shouldSync() to detect remote changes */
  private snapshot: Map<string, string> | null = null;
  /** Root folder's ETag, used as a quick "anything changed?" check */
  private rootEtag: string | null = null;
  /** Path probed for the sync baseline (must sit inside the token's module scope) */
  private readonly syncRootPath: string;
  /** Whether we've already attempted to restore snapshot from IndexedDB */
  private snapshotLoaded: boolean = false;

  // --- IndexedDB persistence for snapshot and mtimeCache ---
  /** Persists the ETag snapshot and rootEtag across page reloads. */
  private readonly snapshotStore: IdbKVStore;
  /** Persists mtimeCache (path → mtime ms) across page reloads. */
  private readonly mtimeStore: IdbKVStore;

  // --- Persistent directory cache ---
  /** Whether the directory-listing cache is persisted to local storage. */
  private readonly persistCache: boolean;
  /** Storage backend (localStorage / file / memory). */
  private storage: CacheStorage | null = null;
  /** Namespace key for this connection (baseUrl + basePath). */
  private readonly cacheNamespace: string;
  /** Memoized promise resolving once the cache has been loaded from storage. */
  private loadPromise: Promise<void> | null = null;
  /** Debounced save handle. */
  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private config: RemoteStorageConfig) {
    super(0 as any, 0 as any); // FileSystem constructor - using type assertion for now
    
    // Set backend name for zen-fs-sync logging
    this.backendName = `RemoteStorage@${config.href.replace(/^https?:\/\//, '')}`;
    // Normalize base URL
    this.baseUrl = config.href.endsWith('/') ? config.href.slice(0, -1) : config.href;
    
    // Normalize basePath: ensure leading '/' and trailing '/'
    // RemoteStorage spec requires directory URLs to end with '/'
    let bp = config.basePath || '';
    if (bp && !bp.startsWith('/')) bp = '/' + bp;
    if (bp && !bp.endsWith('/')) bp = bp + '/';
    this.config = { ...config, basePath: bp };
    // The mount-point prefix shown in logs; '/' means "no basePath configured".
    this.backendScope = bp || '/';
    this.logger = createLogger(this.backendName, this.backendScope);

    // Sync baseline path (syncRootPath): the root probed by shouldSync() /
    // buildSnapshot() to detect remote changes. It is now derived internally
    // and is no longer a public config option:
    //   - basePath set   → '/'        (buildUrl('/') already maps to the basePath dir)
    //   - basePath empty → 'app_data/' (the account root is NOT covered by the
    //     scoped Bearer token and returns 401; 'app_data/' stays in scope)
    const srp = bp ? '/' : 'app_data/';
    this.syncRootPath = srp.endsWith('/') ? srp : srp + '/';
    
    // Set up headers
    this.headers = new Headers({
      'Authorization': `Bearer ${config.token}`,
      'Content-Type': 'application/json',
      ...config.headers,
    });
    
    this.timeout = config.timeout || 30000;

    // Precise mtime is enabled by default
    this.usePreciseMtime = config.preciseMtime !== false;

    // Persistent directory cache setup
    this.persistCache = config.persistCache !== false;
    this.cacheNamespace = `${this.baseUrl}${this.config.basePath}`;
    if (this.persistCache) {
      this.storage = createCacheStorage(
        'zen-fs-remotestorage-cache',
        config.cacheFile,
      );
      // Kick off cache loading immediately so it's ready by the time
      // any method (exists, stat, etc.) needs it. ensureCacheLoaded()
      // is memoized, so subsequent calls just await the same promise.
      this.loadPromise = this.ensureCacheLoaded();
    }

    // IndexedDB persistence for snapshot and mtimeCache
    const idbDbBase = `zen-fs-remotestorage:${this.cacheNamespace}`;
    this.snapshotStore = new IdbKVStore(`${idbDbBase}:snapshot`, 'cache');
    this.mtimeStore = new IdbKVStore(`${idbDbBase}:mtime`, 'cache');
  }

  /**
   * Resolve the remote URL for a path without logging (used by log lines that
   * need to show the real object address alongside the Fs-relative path).
   */
  private urlFor(path: string): string {
    const basePath = this.config.basePath || '';
    const normalizedPath = normalizePath(path);
    const isDir = path === '/' || path.endsWith('/');
    const suffix = normalizedPath
      ? '/' + normalizedPath + (isDir ? '/' : '')
      : (isDir ? '/' : '');
    const fullPath = basePath.endsWith('/') && suffix.startsWith('/')
      ? basePath + suffix.slice(1)
      : basePath + suffix;
    return this.baseUrl + fullPath;
  }

  /**
   * Build full URL for a path
   */
  private buildUrl(path: string): string {
    const url = this.urlFor(path);
    const isDir = path === '/' || path.endsWith('/');
    this.logger.log('buildUrl', path, { isDir, url });
    return url;
  }

  /**
   * Make HTTP request with timeout
   */
  private async makeRequest(url: string, options: RequestInit = {}): Promise<Response> {
    const method = options.method || 'GET';
    this.logger.log('makeRequest', url, { method, attempt: 'start' });
    const maxRetries = 3;
    let lastError: any = null;
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), this.timeout);
      try {
        // 用 Headers 逐项合并：`{ ...headersObject }` 展开 Headers 实例不会
        // 复制任何条目，调用方设置的 Content-Type（如 application/x-directory）
        // 会被静默丢弃。这里显式复制，保证 PUT 携带正确的类型。
        const mergedHeaders = new Headers({
          'Authorization': `Bearer ${this.config.token}`,
          'Content-Type': 'application/json',
          ...this.config.headers,
        });
        new Headers(options.headers).forEach((value, key) => mergedHeaders.set(key, value));
        const response = await fetch(url, {
          ...options,
          credentials: 'omit',
          headers: mergedHeaders,
          signal: controller.signal,
        });
        clearTimeout(timeoutId);
        this.logger.logResult('makeRequest', url, `${method} status=${response.status}`);
        return response;
      } catch (error) {
        clearTimeout(timeoutId);
        lastError = error;
        this.logger.logResult('makeRequest', url, `${method} attempt=${attempt + 1} error=${error instanceof Error ? error.message : String(error)}`, false);
        if (error instanceof Error && (error.name === 'AbortError' || error.name === 'FetchError' || error.message?.includes('network'))) {
          if (attempt < maxRetries - 1) {
            await new Promise(res => setTimeout(res, 200 * (attempt + 1)));
            continue;
          }
        }
        if (error instanceof Error && error.name === 'AbortError') {
          throw new RemoteStorageError('Request timeout');
        }
        throw error;
      }
    }
    throw lastError || new RemoteStorageError('Unknown HTTP request error');
  }

  /**
   * Handle HTTP response errors
   */
  private handleHttpError(response: Response, path: string, operation: string): void {
    if (response.status === 404) {
      throw new FileNotFoundError(path);
    } else if (response.status === 401) {
      throw new AuthenticationError('Invalid or expired token');
    } else if (response.status === 403) {
      throw new PermissionDeniedError(path);
    } else if (response.status === 409) {
      throw new FileExistsError(path);
    } else if (!response.ok) {
      throw new RemoteStorageError(
        `${operation} failed for ${path}: ${response.status} ${response.statusText}`
      );
    }
  }

  /**
   * Check if path is a directory by trying to list it
   */
  private async isDirectory(path: string): Promise<boolean> {
    try {
      // Ensure trailing slash so buildUrl generates a directory URL
      const dirPath = path.endsWith('/') ? path : path + '/';
      const dirUrl = this.buildUrl(dirPath);
      const response = await this.makeRequest(dirUrl, { method: 'GET' });

      if (response.ok) {
        const contentType = response.headers.get('content-type') || '';
        return contentType.includes('application/ld+json') || contentType.includes('text/html');
      }
      return false;
    } catch {
      return false;
    }
  }

  /**
   * Check if file/directory exists
   */
  async exists(path: string): Promise<boolean> {
    this.logger.log('exists', path);
    const normalized = normalizePath(path);

    // Ensure persistent cache has been restored before checking/dumping state
    await this.ensureCacheLoaded();

    // Full cache state dump for debugging
    loggers.exists.log(`exists(${path}) backend=${this.backendName} scope=${this.backendScope}`);
    loggers.exists.log(`exists(${path}) cacheState=${this.dumpCacheState(path)}`);

    // Check existenceCache first
    const cached = this.existenceCache.get(normalized);
    if (cached) {
      if (cached.exists) {
        // Positive result: respect TTL
        if (Date.now() - cached.ts < RemoteStorageFileSystem.POSITIVE_CACHE_TTL) {
          loggers.exists.log(`exists(${path}) result=true source=existenceCache-positive ageMs=${Date.now() - cached.ts} ttlMs=${RemoteStorageFileSystem.POSITIVE_CACHE_TTL}`);
          this.logger.logResult('exists', path, true, true);
          return true;
        }
        loggers.exists.log(`exists(${path}) cache=positive-expired ageMs=${Date.now() - cached.ts} next=stat`);
        // Positive cache expired — fall through to fresh stat() check
      } else {
        // Negative result: respect TTL
        if (Date.now() - cached.ts < RemoteStorageFileSystem.NEGATIVE_CACHE_TTL) {
          loggers.exists.log(`exists(${path}) result=false source=existenceCache-negative ageMs=${Date.now() - cached.ts} ttlMs=${RemoteStorageFileSystem.NEGATIVE_CACHE_TTL}`);
          this.logger.logResult('exists', path, false, true);
          return false;
        }
        loggers.exists.log(`exists(${path}) cache=negative-expired ageMs=${Date.now() - cached.ts} next=stat`);
      }
    } else {
      loggers.exists.log(`exists(${path}) cache=miss normalized=${normalized} next=stat`);
    }

    try {
      loggers.exists.log(`exists(${path}) next=stat`);
      await this.stat(path);
      this.existenceCache.set(normalized, { exists: true, ts: Date.now() });
      loggers.exists.log(`exists(${path}) result=true source=stat cache=updated-positive`);
      this.logger.logResult('exists', path, true);
      return true;
    } catch (error) {
      if (error instanceof FileNotFoundError) {
        this.existenceCache.set(normalized, { exists: false, ts: Date.now() });
        loggers.exists.log(`exists(${path}) result=false source=stat error=FileNotFoundError cache=updated-negative`);
        this.logger.logResult('exists', path, false);
        return false;
      }
      loggers.exists.log(`exists(${path}) result=error message=${error instanceof Error ? error.message : String(error)}`);
      this.logger.logResult('exists', path, error, false);
      throw error;
    }
  }

  /**
   * Read file contents
   *
   * `encoding` 来自 `SyncableFS` 契约（zen-fs-config `CONTRACT.zh-CN.md` §2.3 / §6.5）：
   * 传了就返回 string，不传才返回 Uint8Array。忽略这个参数会让上层拿到
   * `Uint8Array` 却按 string 用（`JSON.parse` 直接抛错），所以两种调用形态都必须支持。
   */
  readFile(path: string): Promise<Uint8Array>;
  readFile(path: string, encoding: string): Promise<string>;
  async readFile(path: string, encodingOrOptions?: any): Promise<Uint8Array | string> {
    const data = await this.readFileBytes(path);
    const enc =
      typeof encodingOrOptions === 'string'
        ? encodingOrOptions
        : encodingOrOptions && typeof encodingOrOptions === 'object'
          ? encodingOrOptions.encoding
          : undefined;
    if (enc) {
      return new TextDecoder(enc).decode(data);
    }
    return data;
  }

  private async readFileBytes(path: string): Promise<Uint8Array> {
    this.logger.log('readFile', path);
    path = this.validateAndNormalizePath(path);

    // Zero-request rejection: when the cached directory listings prove that the
    // path cannot exist (its parent listing is fresh and lacks the name, or the
    // parent itself is provably absent), a GET would only buy a 404. This is
    // what keeps callers that poll for a legacy/removed file (e.g. the old
    // `.meta/app-data-groups/*.json` descriptors) from generating one network
    // request per attempt. Only *cached/fresh* listings are consulted here,
    // never a refresh, so an externally created file still surfaces once the
    // listing expires.
    // A previous request already proved this path is gone. Until the negative
    // entry expires, answer from it: callers that poll a deleted path on every
    // sync cycle (tombstone tidy-up, legacy descriptor lookups) would otherwise
    // pay one 404 per cycle forever.
    if (this.isRecentlyNotFound(path)) {
      this.logger.logResult('readFile', path, 'FileNotFoundError (recent 404)', false);
      throw new FileNotFoundError(path);
    }
    if (await this.isProvablyAbsentFromListing(path)) {
      this.logger.logResult('readFile', path, 'FileNotFoundError (absent from fresh parent listing)', false);
      throw new FileNotFoundError(path);
    }

    const url = this.buildUrl(path);
    try {
      const response = await this.makeRequest(url, { method: 'GET' });
      if (!response.ok) {
        this.handleHttpError(response, path, 'readFile');
      }
      const arrayBuffer = await response.arrayBuffer();
      const data = new Uint8Array(arrayBuffer);
      this.logger.logResult('readFile', path, `size=${data.byteLength}`);
      return data;
    } catch (error) {
      this.logger.logResult('readFile', path, error, false);
      if (error instanceof FileNotFoundError) {
        // Self-healing: a 404 for a path the cached listing still advertises
        // means the file was deleted elsewhere. Drop it from the cached listing
        // (and persist that), otherwise every later readdir() keeps advertising
        // the dead entry and every caller keeps re-reading it — this is what
        // made legacy/descriptor cleanup re-hit the same 404 on every connect.
        this.existenceCache.set(normalizePath(path), { exists: false, ts: Date.now() });
        await this.forgetListingEntry(path);
        throw error;
      }
      if (error instanceof RemoteStorageError) {
        throw error;
      }
      throw new RemoteStorageError(
        `Failed to read file ${path}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  /**
   * True when a *recent* request already established that `path` does not exist.
   *
   * The negative entry is written whenever a GET/listing proves absence, and is
   * dropped as soon as the path is written (or the TTL elapses), so a freshly
   * created file is never hidden behind it.
   */
  private isRecentlyNotFound(path: string): boolean {
    const cached = this.existenceCache.get(normalizePath(path));
    if (!cached || cached.exists) return false;
    return Date.now() - cached.ts < RemoteStorageFileSystem.NEGATIVE_CACHE_TTL;
  }

  /**
   * True when the *cached* directory listings prove that `path` does not exist.
   *
   * Walks up the tree: the first ancestor whose listing is cached decides the
   * answer. A listing that lacks the child name means "not there"; if the parent
   * listing itself is not cached, the parent path is checked against its own
   * parent in the next iteration (`a/b/c` where `a/b` is provably absent ⇒ `c`
   * is absent too). If nothing is known within a few levels, returns `false`
   * and the caller simply performs the request.
   */
  private async isProvablyAbsentFromListing(path: string): Promise<boolean> {
    await this.ensureCacheLoaded();
    let target = normalizePath(path);
    for (let depth = 0; depth < 8; depth++) {
      if (!target) return false;
      const parentPath = getParentPath(target);
      // Top level: the parent is the sync root itself, whose listing is cached
      // under '/' — it is just as authoritative as any other listing.
      const parentDir = parentPath ? `/${parentPath}/` : '/';
      const listing = this.getCachedDirListing(parentDir);
      if (listing) {
        return !listing.has(getBasename(target));
      }
      if (!parentPath) return false; // root listing not cached — nothing known
      // Parent listing unknown — walk one level up and re-decide.
      target = parentDir;
    }
    return false;
  }

  /**
   * Drop one name from its parent's cached listing after the server said the
   * path is gone. No network request: this is a local cache correction.
   */
  private async forgetListingEntry(path: string): Promise<void> {
    try {
      const parentPath = getParentPath(path);
      const parentDir = parentPath ? `/${parentPath}/` : '/';
      await this.patchDirListingEntry(parentDir, getBasename(path), null);
    } catch {
      // Cache bookkeeping must never mask the caller's error.
    }
  }

  /**
   * Write file contents
   */
  async writeFile(path: string, data: string | Uint8Array | ArrayBuffer, options?: { flag?: string; mtime?: number }): Promise<void> {
    const size = typeof data === 'string' ? data.length : (data as Uint8Array).byteLength;
    this.logger.log('writeFile', path, { flag: options?.flag, size });
    path = this.validateAndNormalizePath(path);
    const flag = options?.flag;
    // Check if file exists for exclusive flags
    if (flag === 'x' || flag === 'wx') {
      const exists = await this.exists(path);
      if (exists) {
        this.logger.logResult('writeFile', path, 'FileExistsError', false);
        throw new FileExistsError(path);
      }
    }
    const url = this.buildUrl(path);
    try {
      // 写入前逐级确保父目录存在：RemoteStorage 不允许在缺失的父目录下直接
      // PUT 文件（服务端会返回 ENOENT / "no such file or directory"）。像
      // `.meta/backends/x.json`、`.meta/app-data-groups/...` 这类嵌套路径在
      // 冷环境（新建仓库、新设备、刚清过缓存）下必然遇到，所以先补齐父目录。
      await this.ensureParentDirectories(path);
      let body: BodyInit;
      let contentType: string;
      if (typeof data === 'string') {
        body = data;
        contentType = 'text/plain; charset=utf-8';
      } else if (data instanceof Uint8Array) {
        body = data as unknown as BodyInit;
        contentType = 'application/octet-stream';
      } else if (data instanceof ArrayBuffer) {
        body = data;
        contentType = 'application/octet-stream';
      } else {
        throw new RemoteStorageError('Unsupported data type for writing');
      }
      const headers = new Headers(this.headers);
      headers.set('Content-Type', contentType);
      const response = await this.makeRequest(url, {
        method: 'PUT',
        body,
        headers,
      });
      if (!response.ok) {
        this.handleHttpError(response, path, 'writeFile');
      }
      this.logger.logResult('writeFile', path, `status=${response.status}`);
      this.invalidateExistenceCache(path);

      // Write .mtime sidecar if precise mtime is enabled
      if (this.usePreciseMtime) {
        const mtime = options?.mtime ?? Date.now();
        await this.writeMtimeSidecar(path, mtime);
      }

      // Precisely patch this file's entry in the parent directory's cached
      // listing (ETag-based fine-grained invalidation — siblings stay valid).
      const newEtag = response.headers.get('ETag') ?? undefined;
      const parentPath = getParentPath(path);
      const parentDir = parentPath ? `/${parentPath}/` : '/';
      await this.patchDirListingEntry(parentDir, getBasename(path), {
        name: getBasename(path),
        isDir: false,
        etag: newEtag,
        size,
        lastModified: response.headers.get('Last-Modified') ?? undefined,
      });

      // Update snapshot with new ETag from PUT response
      this.updateSnapshotForPath(path, newEtag ?? null);
    } catch (error) {
      this.logger.logResult('writeFile', path, error, false);
      if (error instanceof FileExistsError || error instanceof RemoteStorageError) {
        throw error;
      }
      throw new RemoteStorageError(
        `Failed to write file ${path}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  /**
   * 写入前逐级确保父目录存在。
   *
   * RemoteStorage 要求父目录先存在，直接 PUT 一个深层文件（例如
   * `.meta/backends/x.json`）会被服务端拒绝并返回 “no such file or
   * directory”。这里从最外层开始逐级探测，缺失的目录用
   * `Content-Type: application/x-directory` 的 PUT 创建，已存在的目录直接跳过。
   */
  private async ensureParentDirectories(path: string): Promise<void> {
    const parent = getParentPath(path);
    if (!parent) return;
    let current = '';
    for (const segment of parent.split('/')) {
      current = current ? `${current}/${segment}` : segment;
      const dirPath = `/${current}/`;
      if (await this.exists(dirPath)) continue;
      try {
        await this.createRemoteDirectory(dirPath);
      } catch (error) {
        // 有些实现不支持 x-directory 的 PUT，而是在写入文件时自动创建父目录。
        // 建目录失败不应直接中断写入：让后续的文件 PUT 决定成败，保持原有的
        // 错误语义（真正的失败仍会从文件写入处抛出）。鉴权/权限错误除外。
        if (error instanceof AuthenticationError || error instanceof PermissionDeniedError) {
          throw error;
        }
      }
    }
  }

  /**
   * 用 remoteStorage 的目录 PUT（`application/x-directory`）创建一个目录。
   * 409 表示并发创建，目标状态已达成，视为成功。
   */
  private async createRemoteDirectory(dirPath: string): Promise<void> {
    const url = this.buildUrl(ensureDirectoryPath(dirPath));
    const headers = new Headers(this.headers);
    headers.set('Content-Type', 'application/x-directory');
    const response = await this.makeRequest(url, { method: 'PUT', body: '', headers });
    if (!response.ok && response.status !== 409) {
      this.handleHttpError(response, dirPath, 'mkdir');
    }
    this.existenceCache.set(normalizePath(dirPath), { exists: true, ts: Date.now() });
    this.logger.logResult('mkdir', dirPath, 'auto-created for nested write');
  }

  /**
   * Write file with precise mtime — implements SyncableFS.writeFileWithMtime.
   *
   * Delegates to writeFile() with { mtime } option. When preciseMtime is
   * enabled, a .mtime sidecar is written preserving the exact mtime.
   */
  async writeFileWithMtime(path: string, data: string | Uint8Array | ArrayBuffer, mtime: number): Promise<void> {
    this.logger.log('writeFileWithMtime', path, { mtime });
    await this.writeFile(path, data, { mtime });
  }

  /**
   * Delete file.
   *
   * Pre-DELETE existence check:
   * 1. Check existence cache and cached directory listing (zero network cost).
   *    If either definitively says the file doesn't exist, skip the DELETE
   *    entirely — avoids 404 errors on remote backends.
   * 2. If cache is inconclusive, send the DELETE. A 404 response is treated
   *    as success (DELETE is idempotent in REST semantics — the resource is
   *    already gone, which is the desired end state).
   */
  async unlink(path: string): Promise<void> {
    this.logger.log('unlink', path);
    path = this.validateAndNormalizePath(path);
    const normalized = normalizePath(path);

    // --- Pre-DELETE cache check (zero network cost) ---
    // Only skip DELETE when we have DEFINITIVE proof the file doesn't exist:
    // existenceCache says not-found AND is within TTL.
    // Never skip based on dir listing alone — it may be stale.
    // If unsure, just send DELETE — 404 is handled as success (idempotent).
    const existCached = this.existenceCache.get(normalized);
    const targetUrl = this.urlFor(path);
    const cacheDesc = existCached
      ? `hit exists=${existCached.exists} ageMs=${Date.now() - existCached.ts}`
      : 'miss';
    loggers.delete.log(
      `unlink path=${path} normalized=${normalized} backend=${this.backendName} scope=${this.backendScope} ` +
      `url=${targetUrl} cache=${cacheDesc} state=${this.dumpCacheState(path)}`,
    );
    if (existCached && !existCached.exists) {
      if (Date.now() - existCached.ts < RemoteStorageFileSystem.NEGATIVE_CACHE_TTL) {
        loggers.delete.log(`unlink path=${path} result=skipped reason=negative-cache ttlMs=${RemoteStorageFileSystem.NEGATIVE_CACHE_TTL}`);
        this.logger.logResult('unlink', path, 'skipped (existence cache: not found)');
        return;
      }
      loggers.delete.log(`unlink path=${path} phase=delete reason=negative-cache-expired`);
    }

    try {
      const url = this.buildUrl(path);
      const response = await this.makeRequest(url, { method: 'DELETE' });
      loggers.delete.log(`unlink path=${path} phase=delete status=${response.status}`);

      // 404 on DELETE = file already gone = success (idempotent)
      if (response.status === 404) {
        loggers.delete.log(`unlink path=${path} phase=delete status=404 result=already-deleted`);
        this.logger.logResult('unlink', path, '404 — already deleted, treating as success');
        this.removeFromExistenceCache(path);
        const parentPath = getParentPath(path);
        const parentDir = parentPath ? `/${parentPath}/` : '/';
        await this.patchDirListingEntry(parentDir, getBasename(path), null);
        await this.flushSaveNow();
        // When `unlink()` is called on a `.mtime` sidecar itself (e.g. while
        // pruning orphaned sidecars from readdir/pruneOrphanedMtimeSidecars),
        // there is no "sidecar of a sidecar" to remove — skip it to avoid the
        // nested-sidecar guard warning and a redundant DELETE.
        if (this.usePreciseMtime && !isMtimeSidecar(path)) {
          await this.deleteMtimeSidecar(path);
        }
        this.updateSnapshotForPath(path, null);
        return;
      }

      if (!response.ok) {
        this.handleHttpError(response, path, 'unlink');
      }
      this.logger.logResult('unlink', path, `status=${response.status}`);
      this.removeFromExistenceCache(path);

      // Precisely remove this file's entry from the parent directory's cached
      // listing (siblings stay valid).
      const parentPath = getParentPath(path);
      const parentDir = parentPath ? `/${parentPath}/` : '/';
      await this.patchDirListingEntry(parentDir, getBasename(path), null);
      await this.flushSaveNow();

      // Delete .mtime sidecar if precise mtime is enabled.
      // Skip when `path` is itself a `.mtime` sidecar (orphan pruning) — there
      // is no sidecar-of-sidecar to remove.
      if (this.usePreciseMtime && !isMtimeSidecar(path)) {
        await this.deleteMtimeSidecar(path);
      }

      // Update snapshot — remove the deleted path
      this.updateSnapshotForPath(path, null);
    } catch (error) {
      this.logger.logResult('unlink', path, error, false);
      if (error instanceof FileNotFoundError || error instanceof RemoteStorageError) {
        throw error;
      }
      throw new RemoteStorageError(
        `Failed to unlink ${path}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  /**
   * Read directory contents
   */
  async readdir(path: string): Promise<string[]> {
    this.logger.log('readdir', path);
    path = this.validateAndNormalizePath(path, true);
    if (this.isRecentlyNotFound(path)) {
      this.logger.logResult('readdir', path, 'DirectoryNotFoundError (recent 404)', false);
      throw new DirectoryNotFoundError(path);
    }
    try {
      const entries = await this.ensureDirListing(path);
      if (!entries) {
        this.logger.logResult('readdir', path, 'DirectoryNotFoundError', false);
        throw new DirectoryNotFoundError(path);
      }

      // Filter out .mtime sidecar files from the returned names — they are
      // internal to RemoteStorageFileSystem and invisible to upper layers.
      // While scanning, dynamically delete orphaned sidecars: a `.mtime` file
      // whose data file is no longer present in the same directory. This keeps
      // remote storage from accumulating stale sidecars. The deletion is
      // fire-and-forget so readdir never blocks or fails on cleanup errors.
      const entryNames = new Set(entries.keys());
      const names: string[] = [];
      for (const [name] of entries) {
        // `.keep` 是为了让"空目录"在 RemoteStorage 中存活而创建的内部占位文件
        // （RemoteStorage 与 Git 一样无法存储空目录）。它不是用户文件，必须按
        // 后端契约（zen-fs-sync/docs/SyncableFS.md §1/§2）对调用者隐藏。
        if (name === '.keep') continue;
        if (isMtimeSidecar(name)) {
          const dataName = sidecarToDataPath(name);
          const orphaned =
            name.endsWith('.mtime.mtime') || // pathological nested sidecar
            !dataName ||
            !entryNames.has(dataName);
          if (orphaned) {
            const full = `${path}${name}`;
            loggers.dir.log(`pruning orphaned mtime sidecar: ${full}`);
            void this.unlink(full).catch(() => {});
          }
          continue;
        }
        names.push(name);
      }

      loggers.dir.log(`readdir(${path}) backend=${this.backendName} scope=${this.backendScope}: ${entries.size} entries, returning ${names.length} visible names`);
      this.logger.logResult('readdir', path, `count=${names.length} [${names.join(', ')}]`);
      this.existenceCache.set(normalizePath(path), { exists: true, ts: Date.now() });
      return names;
    } catch (error) {
      this.logger.logResult('readdir', path, error, false);
      if (error instanceof DirectoryNotFoundError || error instanceof RemoteStorageError) {
        throw error;
      }
      throw new RemoteStorageError(
        `Failed to read directory ${path}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  /**
   * Recursively delete `.mtime` sidecar files whose data file no longer
   * exists in remote storage (orphaned sidecars). Returns the number of
   * sidecars removed. Safe to call at any time; each deletion is best-effort.
   *
   * NOTE: `readdir()` and the snapshot builder already prune orphans on the
   * fly during normal operation; this method forces a full walk for an
   * explicit, on-demand cleanup (e.g. from a maintenance task).
   */
  async pruneOrphanedMtimeSidecars(root: string = '/'): Promise<number> {
    let removed = 0;
    const stack: string[] = [root];
    while (stack.length) {
      const dir = stack.pop()!;
      let entries: Map<string, DirEntry> | null;
      try {
        entries = await this.ensureDirListing(dir);
      } catch {
        continue;
      }
      if (!entries) continue;
      const entryNames = new Set(entries.keys());
      for (const [name, entry] of entries) {
        if (entry.isDir) {
          stack.push(joinPath(dir, name));
          continue;
        }
        // Stale hidden metadata files to delete (OR, never AND):
        //   - single-dot `.name.mtime` / `.name.version` sidecars, AND
        //   - any `..`-prefixed file (`..name`, `..name.mtime`, ...)
        // Handle these BEFORE the `.mtime` sidecar check below, since a dot-meta
        // `.name.mtime` is also matched by isMtimeSidecar() but needs the
        // different mapping.
        // Per request: delete ALL of them unconditionally (not only orphans).
        if (isMetadataSidecarToDelete(name)) {
          const full = joinPath(dir, name);
          try {
            await this.unlink(full);
            removed++;
          } catch {
            // best-effort
          }
          continue;
        }
        if (!isMtimeSidecar(name)) continue;
        const dataName = sidecarToDataPath(name);
        const orphaned = name.endsWith('.mtime.mtime') || !dataName || !entryNames.has(dataName);
        if (orphaned) {
          const full = joinPath(dir, name);
          try {
            await this.unlink(full);
            removed++;
          } catch {
            // best-effort
          }
        }
      }
    }
    return removed;
  }

  /**
   * Parse HTML directory listing (fallback)
   */
  private parseHtmlDirectoryListing(html: string): string[] {
    const items: string[] = [];
    const linkRegex = /<a[^>]+href="([^"]+)"[^>]*>([^<]+)<\/a>/gi;
    let match;
    
    while ((match = linkRegex.exec(html)) !== null) {
      const href = match[1];
      const name = match[2];
      
      // Skip parent directory and current directory links
      if (href !== '../' && href !== './' && name !== '..' && name !== '.') {
        const cleanName = href.endsWith('/') ? href.slice(0, -1) : href;
        if (cleanName) {
          items.push(cleanName);
        }
      }
    }
    
    return items;
  }

  /**
   * Create directory
   */
  async mkdir(path: string, options?: CreationOptions): Promise<InodeLike> {
    this.logger.log('mkdir', path);
    path = this.validateAndNormalizePath(path, true);
    try {
      // 创建占位文件，确保目录可见
      try {
        const keepFilePath = joinPath(path, '.keep');
        await this.writeFile(keepFilePath, '');
      } catch (e) {
        // 占位文件写入失败不影响主流程
      }
      const result = {
        ino: 0,
        mode: options?.mode || 0o040755,
        uid: options?.uid || 0,
        gid: options?.gid || 0,
        size: 0,
        mtimeMs: Date.now(),
        ctimeMs: Date.now(),
        atimeMs: Date.now(),
        birthtimeMs: Date.now(),
        nlink: 1,
      };
      this.logger.logResult('mkdir', path, `mode=${result.mode.toString(8)}`);
      this.invalidateExistenceCache(path);
      // Precisely add this directory's entry to the parent's cached listing.
      const parentPath = getParentPath(path);
      const parentDir = parentPath ? `/${parentPath}/` : '/';
      await this.patchDirListingEntry(parentDir, getBasename(path), {
        name: getBasename(path),
        isDir: true,
        etag: undefined,
      });
      return result;
    } catch (error) {
      this.logger.logResult('mkdir', path, error, false);
      if (error instanceof FileExistsError || error instanceof RemoteStorageError) {
        throw error;
      }
      throw new RemoteStorageError(
        `Failed to create directory ${path}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  /**
   * Remove directory
   */
  async rmdir(path: string): Promise<void> {
    this.logger.log('rmdir', path);
    path = this.validateAndNormalizePath(path, true);
    try {
      // Check if directory exists
      const stats = await this.stat(path);
      if (!this.isDirectoryMode(stats.mode)) {
        this.logger.logResult('rmdir', path, 'Not a directory', false);
        throw new RemoteStorageError(`Not a directory: ${path}`);
      }
      // Check directory entries — readdir() 现已隐藏内部的 `.keep` 占位文件，
      // 因此这里返回的任一名称都是真实文件 / 子目录。
      const entries = await this.readdir(path);
      if (entries.length > 0) {
        this.logger.logResult('rmdir', path, `Directory not empty: [${entries.join(', ')}]`, false);
        throw new RemoteStorageError(`Directory not empty: ${path}`);
      }
      // 删除 .keep 占位文件（readdir 已对其隐藏，不会出现在 entries 中）
      try {
        await this.unlink(joinPath(path, '.keep'));
      } catch {
        // 无 .keep 或已删除，忽略
      }
      this.logger.logResult('rmdir', path, 'OK');
      this.removeFromExistenceCache(path);
      // Precisely remove this directory's entry from the parent's cached listing.
      const parentPath = getParentPath(path);
      const parentDir = parentPath ? `/${parentPath}/` : '/';
      await this.patchDirListingEntry(parentDir, getBasename(path), null);
      // Also drop the directory's own cached listing.
      this.dirListingCache.delete(normalizePath(path));
      await this.flushSaveNow();
    } catch (error) {
      this.logger.logResult('rmdir', path, error, false);
      if (error instanceof FileNotFoundError || error instanceof DirectoryNotFoundError || error instanceof RemoteStorageError) {
        throw error;
      }
      throw new RemoteStorageError(
        `Failed to remove directory ${path}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  /**
   * Remove directory recursively (helper method)
   */
  private async rmdirRecursive(path: string): Promise<void> {
    const entries = await this.readdir(path);
    
    for (const entry of entries) {
      const entryPath = joinPath(path, entry);
      const stats = await this.stat(entryPath);
      
      if (this.isDirectoryMode(stats.mode)) {
        await this.rmdirRecursive(entryPath);
        await this.rmdir(entryPath);
      } else {
        await this.unlink(entryPath);
      }
    }
    
    await this.rmdir(path);
  }

  /**
   * Rename/move file or directory
   */
  async rename(oldPath: string, newPath: string): Promise<void> {
    this.logger.log('rename', oldPath, { to: newPath });
    if (!isValidPath(oldPath) || !isValidPath(newPath)) {
      this.logger.logResult('rename', oldPath, 'Invalid path format', false);
      throw new RemoteStorageError('Invalid path format');
    }

    try {
      // 检查源文件/目录是否存在
      const stats = await this.stat(oldPath);
      // 检查目标是否已存在
      const destExists = await this.exists(newPath);
      if (destExists) {
        this.logger.logResult('rename', oldPath, `FileExistsError: ${newPath}`, false);
        throw new FileExistsError(newPath);
      }

      if (this.isFileMode(stats.mode)) {
        // 文件重命名：读内容，写新路径，删旧路径
        const content = await this.readFile(oldPath);
        await this.writeFile(newPath, content);
        await this.unlink(oldPath);
      } else {
        // 目录重命名：递归复制后删除原目录
        await this.copyDirectoryRecursive(oldPath, newPath);
        await this.rmdirRecursive(oldPath);
      }
      this.logger.logResult('rename', oldPath, `→ ${newPath}`);
    } catch (error) {
      this.logger.logResult('rename', oldPath, error, false);
      if (error instanceof FileNotFoundError || error instanceof FileExistsError || error instanceof RemoteStorageError) {
        throw error;
      }
      throw new RemoteStorageError(
        `Failed to rename ${oldPath} to ${newPath}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  /**
   * Helper method to ensure directory exists
   */
  private async ensureDirectoryExists(path: string): Promise<void> {
    const exists = await this.exists(path);
    if (!exists) {
      await this.mkdir(path, { 
        recursive: true,
        uid: 0, 
        gid: 0, 
        mode: 0o040755 
      } as any);
    }
  }

  /**
   * Helper method to copy directory recursively
   */
  private async copyDirectoryRecursive(srcPath: string, destPath: string): Promise<void> {
    await this.mkdir(destPath, { 
      recursive: true,
      uid: 0, 
      gid: 0, 
      mode: 0o040755 
    } as any);
    
    const entries = await this.readdir(srcPath);
    
    for (const entry of entries) {
      const srcEntryPath = joinPath(srcPath, entry);
      const destEntryPath = joinPath(destPath, entry);
      const stats = await this.stat(srcEntryPath);
      
      if (this.isDirectoryMode(stats.mode)) {
        await this.copyDirectoryRecursive(srcEntryPath, destEntryPath);
      } else {
        const content = await this.readFile(srcEntryPath);
        await this.writeFile(destEntryPath, content);
      }
    }
  }

  /**
   * Get filesystem metadata
   */
  metadata() {
    return {
      name: 'RemoteStorageFileSystem',
      readonly: false,
      totalSpace: 0,
      freeSpace: 0,
    };
  }

  /**
   * Sync filesystem (no-op for RemoteStorage as it's always synced)
   */
  async sync(): Promise<void> {
    this.logger.log('sync', '(root)');
    // RemoteStorage is always synced via HTTP
  }

  /**
   * Disconnect and cleanup
   */
  async disconnect(): Promise<void> {
    this.logger.log('disconnect', '(root)');
    // Nothing to disconnect for HTTP-based implementation
  }

  // zen-fs required sync methods (throwing not implemented errors)
  statSync(): never {
    throw new Error('Synchronous operations not supported by RemoteStorage');
  }

  readdirSync(): never {
    throw new Error('Synchronous operations not supported by RemoteStorage');
  }

  readFileSync(): never {
    throw new Error('Synchronous operations not supported by RemoteStorage');
  }

  writeFileSync(): never {
    throw new Error('Synchronous operations not supported by RemoteStorage');
  }

  unlinkSync(): never {
    throw new Error('Synchronous operations not supported by RemoteStorage');
  }

  rmdirSync(): never {
    throw new Error('Synchronous operations not supported by RemoteStorage');
  }

  mkdirSync(): never {
    throw new Error('Synchronous operations not supported by RemoteStorage');
  }

  renameSync(): never {
    throw new Error('Synchronous operations not supported by RemoteStorage');
  }

  createFileSync(): never {
    throw new Error('createFileSync operation not supported by RemoteStorage');
  }

  linkSync(): never {
    throw new Error('linkSync operation not supported by RemoteStorage');
  }

  symlink(): Promise<never> {
    return Promise.reject(new Error('symlink operation not supported by RemoteStorage'));
  }

  symlinkSync(): never {
    throw new Error('symlinkSync operation not supported by RemoteStorage');
  }

  readlink(): Promise<never> {
    return Promise.reject(new Error('readlink operation not supported by RemoteStorage'));
  }

  readlinkSync(): never {
    throw new Error('readlinkSync operation not supported by RemoteStorage');
  }

  lstat(): Promise<never> {
    return Promise.reject(new Error('lstat operation not supported by RemoteStorage'));
  }

  lstatSync(): never {
    throw new Error('lstatSync operation not supported by RemoteStorage');
  }

  /**
   * Modify metadata (touch).
   *
   * With precise mtime enabled, writing `mtimeMs` via the `.mtime` sidecar
   * is supported. Other metadata fields are ignored (RemoteStorage protocol
   * does not support them). If precise mtime is disabled, this is a no-op.
   */
  async touch(path: string, metadata: Partial<InodeLike>): Promise<void> {
    this.logger.log('touch', path, metadata);

    if (this.usePreciseMtime && metadata.mtimeMs !== undefined) {
      path = this.validateAndNormalizePath(path);
      await this.writeMtimeSidecar(path, metadata.mtimeMs);
      this.logger.logResult('touch', path, `mtimeMs=${metadata.mtimeMs}`);
      return;
    }

    // Without precise mtime, touch is a no-op (RS doesn't support it)
    this.logger.logResult('touch', path, 'no-op (preciseMtime disabled or no mtimeMs)');
  }

  /**
   * Create the file at path with the given options
   */
  async createFile(path: string, options: CreationOptions): Promise<InodeLike> {
    this.logger.log('createFile', path);
    await this.writeFile(path, new Uint8Array(0));
    const result = {
      ino: 0,
      mode: options.mode || 0o100644,
      uid: options.uid || 0,
      gid: options.gid || 0,
      size: 0,
      mtimeMs: Date.now(),
      ctimeMs: Date.now(),
      atimeMs: Date.now(),
      birthtimeMs: Date.now(),
      nlink: 1,
    };
    this.logger.logResult('createFile', path, `mode=${result.mode.toString(8)}`);
    this.invalidateExistenceCache(path);
    return result;
  }

  /**
   * Get file/directory stat information
   */
  async stat(path: string): Promise<InodeLike> {
    this.logger.log('stat', path);
    // NOTE: main stat ENTER log is after isValidPath check below
    if (!isValidPath(path)) {
      this.logger.logResult('stat', path, 'Invalid path format', false);
      throw new RemoteStorageError('Invalid path format');
    }

    // Ensure persistent cache has been restored before checking/dumping state
    await this.ensureCacheLoaded();

    const callerSaysDir = path.endsWith('/');
    const baseName = getBasename(path);
    loggers.stat.log(`stat ENTER(${path}) backend=${this.backendName} scope=${this.backendScope} baseName=${baseName} callerSaysDir=${callerSaysDir}`);
    loggers.stat.log(`stat(${path}) cacheState=${this.dumpCacheState(path)}`);

    // ---- Existence is resolved EXCLUSIVELY from the parent listing ----
    //
    // A trailing-slash GET is not a valid existence probe: RemoteStorage
    // servers (5apps included) answer `200` with an empty JSON-LD listing for
    // *any* nonexistent directory path. Accepting that as "empty directory"
    // makes stat()/exists() report a directory for paths that never existed,
    // which makes tombstone purging retry forever (purge → rmdir → exists()
    // still true → tombstone kept → same probes on every connect).
    //
    // The parent listing is the only trustworthy source:
    //   - entry present  → file or directory, with size/Last-Modified metadata
    //   - resolved, entry absent, listing fresh → genuinely not found
    //   - resolved, entry absent, listing stale → refresh the parent listing
    //     once (conditional GET, 304 when unchanged) and decide. One request
    //     revalidates every sibling, which is both cheaper and more reliable
    //     than probing this single path.
    //   - parent directory missing → this path cannot exist
    let existsViaDir = false;
    let isDirViaDir = false;
    let cachedEntry: DirEntry | undefined;
    if (baseName) {
      const parentPath = getParentPath(path);
      const parentDir = parentPath ? `/${parentPath}/` : '/';
      let entries: Map<string, DirEntry> | null = null;
      try {
        entries = await this.ensureDirListing(parentDir);
        const listingAge = this.getDirListingAge(parentDir);
        loggers.stat.log(`stat(${path}): ensureDirListing(${parentDir}) → ${entries ? `${entries.size} entries, age=${listingAge}ms` : 'null (parent dir not found)'}`);
      } catch (err) {
        // Cannot decide from the listing — surface the real failure instead of
        // pretending the path is missing.
        loggers.stat.log(`stat(${path}): ensureDirListing(${parentDir}) FAILED: ${err}`);
        if (err instanceof AuthenticationError || err instanceof PermissionDeniedError || err instanceof RemoteStorageError) {
          throw err;
        }
        throw new RemoteStorageError(
          `Failed to stat ${path}: could not read parent directory ${parentDir}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      if (entries === null) {
        loggers.stat.log(`stat(${path}): parent directory "${parentDir}" does not exist → FileNotFoundError`);
        this.existenceCache.set(normalizePath(path), { exists: false, ts: Date.now() });
        this.logger.logResult('stat', path, 'FileNotFoundError (parent dir missing)', false);
        throw new FileNotFoundError(path);
      }

      cachedEntry = entries.get(baseName);

      if (!cachedEntry) {
        const listingAge = this.getDirListingAge(parentDir);
        if (listingAge === null || listingAge >= RemoteStorageFileSystem.DIR_LISTING_TTL) {
          // Stale listing — the entry may have been created externally since.
          loggers.stat.log(`stat(${path}): not in stale listing (age=${listingAge}ms), refreshing ${parentDir} once`);
          const refreshed = await this.fetchDirListing(parentDir, { quiet: true });
          cachedEntry = refreshed?.entries.get(baseName);
          if (!refreshed) {
            loggers.stat.log(`stat(${path}): parent directory vanished during refresh → FileNotFoundError`);
            this.existenceCache.set(normalizePath(path), { exists: false, ts: Date.now() });
            this.logger.logResult('stat', path, 'FileNotFoundError (parent dir missing)', false);
            throw new FileNotFoundError(path);
          }
          if (!cachedEntry) {
            loggers.stat.log(`stat(${path}): still absent after refreshing ${parentDir} → FileNotFoundError`);
            this.existenceCache.set(normalizePath(path), { exists: false, ts: Date.now() });
            this.logger.logResult('stat', path, 'FileNotFoundError (not in dir listing)', false);
            throw new FileNotFoundError(path);
          }
          loggers.stat.log(`stat(${path}): found after refreshing ${parentDir}`);
        } else {
          loggers.stat.log(`stat(${path}): → FileNotFoundError (not in dir listing, age=${listingAge}ms < ${RemoteStorageFileSystem.DIR_LISTING_TTL}ms)`);
          this.existenceCache.set(normalizePath(path), { exists: false, ts: Date.now() });
          this.logger.logResult('stat', path, 'FileNotFoundError (not in dir listing)', false);
          throw new FileNotFoundError(path);
        }
      }

      existsViaDir = true;
      isDirViaDir = cachedEntry.isDir;
      loggers.stat.log(`stat(${path}): FOUND in dir listing (isDir=${isDirViaDir}, size=${cachedEntry.size ?? 'undefined'})`);

      if (callerSaysDir && !isDirViaDir) {
        loggers.stat.log(`stat(${path}): trailing slash but listing says file → FileNotFoundError`);
        this.logger.logResult('stat', path, 'FileNotFoundError (trailing slash on a file)', false);
        throw new FileNotFoundError(path);
      }
    }

    // ---- Resolve the stat from the listing entry (no per-path network probe) ----
    //
    // We never use HEAD (RemoteStorage servers are not required to support it),
    // and we no longer probe the path with a trailing slash either: see the
    // note at the top of this method.


    // File confirmed as directory via listing
    if (existsViaDir && isDirViaDir) {
      this.logger.logResult('stat', path, `DIR mode=40755 (via dir listing)`);
      loggers.stat.log(`stat(${path}): returning via dir listing (isDir), setting existenceCache=true`);
      this.existenceCache.set(normalizePath(path), { exists: true, ts: Date.now() });
      return { ino: 0, mode: 0o040755, uid: 0, gid: 0, size: 0,
        mtimeMs: Date.now(), ctimeMs: Date.now(), atimeMs: Date.now(), birthtimeMs: Date.now(), nlink: 1 };
    }

    // File confirmed as regular file via listing. Prefer metadata from the
    // cached directory entry (size / Last-Modified) so we can return without a
    // network request. The file GET in Stage 2 covers missing-metadata cases.
    if (existsViaDir && !isDirViaDir) {
      const size = cachedEntry?.size ?? 0;
      let mtime = cachedEntry?.lastModified
        ? new Date(cachedEntry.lastModified).getTime()
        : Date.now();

      // Precise mtime sidecar (if enabled) overrides server Last-Modified.
      if (this.usePreciseMtime) {
        const preciseMtime = await this.readMtimeSidecar(path);
        if (preciseMtime !== undefined) {
          mtime = preciseMtime;
        }
      }

      this.logger.logResult('stat', path, `FILE mode=100644 (via dir listing, size=${size})`);
      loggers.stat.log(`stat(${path}): returning via dir listing (file, size=${size}), setting existenceCache=true`);
      this.existenceCache.set(normalizePath(path), { exists: true, ts: Date.now() });
      return { ino: 0, mode: 0o100644, uid: 0, gid: 0, size,
        mtimeMs: mtime, ctimeMs: mtime, atimeMs: mtime, birthtimeMs: mtime, nlink: 1 };
    }

    // Root / slash-only path: the directory itself is the only thing to check.
    // No trailing-slash probe is needed either — a `200` + empty listing is
    // indistinguishable from a nonexistent directory on 5apps.
    if (!baseName) {
      const rootListing = await this.ensureDirListing(path);
      if (rootListing === null) {
        loggers.stat.log(`stat(${path}): root directory not found → FileNotFoundError`);
        this.logger.logResult('stat', path, 'FileNotFoundError', false);
        throw new FileNotFoundError(path);
      }
      this.logger.logResult('stat', path, 'DIR mode=40755 (root)');
      this.existenceCache.set(normalizePath(path), { exists: true, ts: Date.now() });
      return { ino: 0, mode: 0o040755, uid: 0, gid: 0, size: 0,
        mtimeMs: Date.now(), ctimeMs: Date.now(), atimeMs: Date.now(), birthtimeMs: Date.now(), nlink: 1 };
    }

    this.logger.logResult('stat', path, 'FileNotFoundError', false);
    loggers.stat.log(`stat(${path}): → FileNotFoundError (not resolved from parent listing)`);
    throw new FileNotFoundError(path);
  }

  /**
   * Freshness-aware file read used by `zen-fs-cache`.
   *
   * Performs a conditional `GET` when validators are supplied, returning
   * `304` (no body) when the content is unchanged so the cache can serve the
   * previously stored bytes. The response's `ETag` / `Last-Modified` are
   * surfaced so the cache can re-validate on the next read.
   */
  async readFileMeta(
    path: string,
    opts?: { ifNoneMatch?: string; ifModifiedSince?: string },
  ): Promise<{ status: number; data?: Uint8Array; etag?: string; lastModified?: string; preciseMtime?: number; contentType?: string }> {
    this.logger.log('readFileMeta', path, opts);
    path = this.validateAndNormalizePath(path);
    const url = this.buildUrl(path);
    const headers: Record<string, string> = {};
    if (opts?.ifNoneMatch) headers['If-None-Match'] = opts.ifNoneMatch;
    else if (opts?.ifModifiedSince) headers['If-Modified-Since'] = opts.ifModifiedSince;

    try {
      const response = await this.makeRequest(url, { method: 'GET', headers });
      if (response.status === 304) {
        this.logger.logResult('readFileMeta', path, '304 Not Modified');
        return {
          status: 304,
          etag: response.headers.get('ETag') ?? opts?.ifNoneMatch,
          lastModified: response.headers.get('Last-Modified') ?? opts?.ifModifiedSince,
        };
      }
      if (!response.ok) {
        this.handleHttpError(response, path, 'readFileMeta');
      }
      const data = new Uint8Array(await response.arrayBuffer());
      this.logger.logResult('readFileMeta', path, `200 size=${data.byteLength}`);

      // Read precise mtime from sidecar if enabled
      let preciseMtime: number | undefined;
      if (this.usePreciseMtime) {
        preciseMtime = await this.readMtimeSidecar(path);
      }

      return {
        status: 200,
        data,
        etag: response.headers.get('ETag') ?? undefined,
        lastModified: response.headers.get('Last-Modified') ?? undefined,
        preciseMtime,
        contentType: response.headers.get('Content-Type') ?? undefined,
      };
    } catch (error) {
      this.logger.logResult('readFileMeta', path, error, false);
      if (error instanceof FileNotFoundError || error instanceof RemoteStorageError) {
        throw error;
      }
      throw new RemoteStorageError(
        `Failed to read file meta ${path}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  /**
   * Return a revision token for any path (file or directory). Used by
   * `zen-fs-cache` for cheap revalidation of `readdir` / `stat` and as a
   * fallback for `readFile`. Prefers the `ETag`, falling back to
   * `Last-Modified` (HTTP-date string).
   *
   * RemoteStorage servers require a trailing '/' for directory URLs; a GET
   * on a directory path without the slash returns 404.  To avoid this we:
   *   1. Check the cached parent-dir listing — if it says the path is a
   *      directory, append '/' before building the URL.
   *   2. If no listing is cached, try the URL as-is first; on 404 retry
   *      with a trailing '/' (covers the case where the caller passes a
   *      directory path without a slash).
   */
  /**
   * Get the cached ETag of a directory itself (distinct from the ETags of its
   * children). Returns `null` if the directory isn't cached or has no ETag.
   */
  private getCachedDirEtag(dirPath: string): string | null {
    const key = normalizePath(dirPath);
    const cached = this.dirListingCache.get(key);
    return cached ? cached.etag ?? null : null;
  }

  async getRevision(path: string): Promise<string | number | undefined> {
    this.logger.log('getRevision', path);
    path = this.validateAndNormalizePath(path);

    // A recent 404 for this path is authoritative for the negative TTL: skip the
    // parent-listing walk *and* the fallback GET probe. Polling callers otherwise
    // repeat the probe on every cycle (one wasted request per path per cycle).
    if (this.isRecentlyNotFound(path)) {
      this.logger.logResult('getRevision', path, 'recent 404 → undefined');
      return undefined;
    }

    // Prefer deriving the revision from a directory listing (GET + cache),
    // exactly like readdir()/stat() do — never send a bare HEAD probe, since
    // many RemoteStorage servers (e.g. 5apps) respond 404 to HEAD on missing
    // paths, which only produces console noise.
    let isDir = path === '/' || path.endsWith('/');

    // 1. If this is (or might be) a directory, ensure its own listing.
    //    A non-null result means the directory exists; use its own ETag.
    if (isDir) {
      const selfDir = path.endsWith('/') ? path : `${path}/`;
      try {
        const entries = await this.ensureDirListing(selfDir);
        if (entries === null) {
          this.logger.logResult('getRevision', path, 'directory not found (null listing)');
          return undefined;
        }
        const rev = this.getCachedDirEtag(selfDir) ?? undefined;
        this.logger.logResult('getRevision', path, rev ?? 'no-dir-etag', rev !== undefined);
        return rev;
      } catch (err) {
        this.logger.logResult('getRevision', path, err, false);
        return undefined;
      }
    }

    // 2. For a file, look it up in its parent listing first — no network if
    //    the listing (and the entry's ETag) is already cached.
    const baseName = getBasename(path);
    const parentPath = getParentPath(path);
    const parentDir = parentPath ? `/${parentPath}/` : '/';
    try {
      const entries = await this.ensureDirListing(parentDir);
      this.logger.log('getRevision', path, {
        dirCheck: 'ensureDirListing',
        parentDir,
        hasCache: entries !== null,
        cacheKeys: entries ? [...entries.keys()] : null,
      });
      if (entries) {
        const entry = entries.get(baseName);
        this.logger.log('getRevision', path, {
          dirCheck: 'parent-listing-hit',
          baseName,
          found: !!entry,
          isDir: entry?.isDir,
          etag: entry?.etag,
        });
        if (!entry) {
          // Parent listing exists but doesn't contain this entry — file is gone.
          this.logger.logResult('getRevision', path, 'not in parent listing');
          return undefined;
        }
        if (entry.isDir) {
          // It's actually a directory. Resolve its own ETag through the normal
          // listing path (root gate → conditional GET), so the returned value is
          // a *validated* revision rather than whatever stale entry happened to
          // be in the cache map.
          isDir = true;
          const dirPath = `${parentDir}${baseName}/`;
          const entries = await this.ensureDirListing(dirPath);
          if (entries === null) {
            this.logger.logResult('getRevision', path, 'directory not found (null listing)');
            return undefined;
          }
          const rev = this.getCachedDirEtag(dirPath) ?? undefined;
          this.logger.logResult('getRevision', path, rev ?? 'no-dir-etag', rev !== undefined);
          return rev;
        }
        if (entry.etag) {
          this.logger.logResult('getRevision', path, `etag=${entry.etag} (from dir listing)`);
          return entry.etag;
        }
        // Entry present but without an ETag — fall through to the GET probe below.
      } else {
        // Parent directory is known to be absent (ensureDirListing resolves
        // absence from cached listings without any request). The file cannot
        // exist either — a GET probe here would only buy a 404, once per
        // caller poll.
        this.logger.log('getRevision', path, { dirCheck: 'parent-dir-not-found' });
        this.logger.logResult('getRevision', path, 'parent directory absent → undefined');
        return undefined;
      }
    } catch (err) {
      this.logger.log('getRevision', path, { dirCheck: 'ensureDirListing-error', error: String(err) });
    }

    // 3. Last resort: GET the file to fetch its ETag when the directory
    //    listing didn't carry one. We use GET (not HEAD — RemoteStorage
    //    servers aren't required to support HEAD) and read only the response
    //    headers; the body is discarded. A 404 means the file is gone.
    const url = this.buildUrl(path);
    this.logger.log('getRevision', path, { fallback: 'GET', url });
    try {
      const response = await this.makeRequest(url, { method: 'GET' });
      this.logger.log('getRevision', path, { getStatus: response.status });
      if (!response.ok) {
        this.logger.logResult('getRevision', path, `status=${response.status}`);
        return undefined;
      }
      const rev = response.headers.get('ETag') ?? response.headers.get('Last-Modified') ?? undefined;
      this.logger.logResult('getRevision', path, rev);
      return rev;
    } catch (err) {
      this.logger.logResult('getRevision', path, err, false);
      return undefined;
    }
  }

  /**
   * Hard link operation (not supported)
   */
  async link(target: string, link: string): Promise<void> {
    this.logger.log('link', target, { link });
    throw new Error('Link operation not supported by RemoteStorage');
  }

  /**
   * Read into a buffer
   */
  async read(path: string, buffer: Uint8Array, start: number, end: number): Promise<void> {
    this.logger.log('read', path, { start, end, bufLen: buffer.length });
    const data = await this.readFile(path);
    const slice = data.slice(start, end);
    buffer.set(slice, 0);
    this.logger.logResult('read', path, `copied=${slice.length}`);
  }

  /**
   * Write a buffer to a file
   */
  async write(path: string, buffer: Uint8Array, offset: number): Promise<void> {
    this.logger.log('write', path, { offset, len: buffer.length });
    // For simplicity, we'll read the entire file, modify it, and write it back
    let existingData: Uint8Array;

    try {
      existingData = await this.readFile(path);
    } catch (error) {
      if (error instanceof FileNotFoundError) {
        existingData = new Uint8Array(0);
      } else {
        throw error;
      }
    }

    // Extend the file if necessary
    const newSize = Math.max(existingData.length, offset + buffer.length);
    const newData = new Uint8Array(newSize);

    // Copy existing data
    newData.set(existingData);

    // Write new data at offset
    newData.set(buffer, offset);

    await this.writeFile(path, newData);
    this.logger.logResult('write', path, `newSize=${newSize}`);
  }

  /**
   * Check if mode indicates a directory
   */
  private isDirectoryMode(mode: number): boolean {
    return (mode & 0o040000) === 0o040000;
  }

  /**
   * Check if mode indicates a regular file
   */
  private isFileMode(mode: number): boolean {
    return (mode & 0o100000) === 0o100000;
  }

  // Additional required sync methods
  touchSync(): never {
    throw new Error('Synchronous operations not supported by RemoteStorage');
  }

  syncSync(): never {
    throw new Error('Synchronous operations not supported by RemoteStorage');
  }

  readSync(): never {
    throw new Error('Synchronous operations not supported by RemoteStorage');
  }

  writeSync(): never {
    throw new Error('Synchronous operations not supported by RemoteStorage');
  }

  /**
   * Invalidate existence cache for a path and all its ancestors.
   * Called after writes, creates, and deletes.
   */
  private invalidateExistenceCache(path: string): void {
    const normalized = normalizePath(path);
    this.existenceCache.delete(normalized);
    // Also invalidate the parent directory's existence entry (readdir may change)
    this.existenceCache.delete(ensureDirectoryPath(getParentPath(normalized)));
    // NOTE: directory-listing cache is NOT dropped here. Writes/deletes patch
    // the affected entry precisely via patchDirListingEntry() so siblings stay
    // valid (ETag-based fine-grained invalidation).
    // Mark the path itself as existing (it was just written/created)
    this.existenceCache.set(normalized, { exists: true, ts: Date.now() });
  }

  /**
   * Remove a path from the existence cache (after deletion).
   */
  private removeFromExistenceCache(path: string): void {
    const normalized = normalizePath(path);
    this.existenceCache.delete(normalized);
    // Also invalidate parent's existence entry
    this.existenceCache.delete(ensureDirectoryPath(getParentPath(normalized)));
    // Directory-listing cache entry is removed precisely by callers (unlink/rmdir).
  }

  // -------------------------------------------------------------------------
  // Directory listing cache management
  // -------------------------------------------------------------------------

  /**
   * Debug helper: dump all cache state relevant to a given path.
   * Returns a compact string for logging.
   */
  private dumpCacheState(path: string): string {
    const normalized = normalizePath(path);
    const parentPath = getParentPath(path);
    const parentDir = parentPath ? `/${parentPath}/` : '/';
    const parentKey = normalizePath(parentDir);

    // existenceCache
    const exEntry = this.existenceCache.get(normalized);
    const exStr = exEntry
      ? `{exists=${exEntry.exists}, age=${Date.now() - exEntry.ts}ms}`
      : 'MISS';

    // dirListingCache for parent
    const dirEntry = this.dirListingCache.get(parentKey);
    let dirStr: string;
    if (dirEntry) {
      const entryNames = [...dirEntry.entries.keys()];
      const baseName = getBasename(path);
      const hasFile = dirEntry.entries.has(baseName);
      dirStr = `{age=${Date.now() - dirEntry.ts}ms, ${entryNames.length} entries=[${entryNames.join(',')}], hasFile=${hasFile}}`;
    } else {
      dirStr = 'MISS';
    }

    // existenceCache for parent dir
    const exParent = this.existenceCache.get(parentKey);
    const exParentStr = exParent
      ? `{exists=${exParent.exists}, age=${Date.now() - exParent.ts}ms}`
      : 'MISS';

    return `existenceCache[${normalized}]=${exStr} | dirListingCache[${parentKey}]=${dirStr} | existenceCache[${parentKey}]=${exParentStr}`;
  }

  /**
   * Get the cached directory listing for a directory path, or null if
   * not cached / expired. Does NOT make any network requests.
   *
   * ETag-based invalidation: a cached entry is considered stale only when its
   * directory ETag differs from `currentDirEtag` (when provided) — not on every
   * write. A long TTL acts as a fallback for servers that don't return ETags.
   */
  private getCachedDirListing(dirPath: string): Map<string, DirEntry> | null {
    const key = normalizePath(dirPath);
    const cached = this.dirListingCache.get(key);
    if (!cached) {
      loggers.dir.log(`getCachedDirListing(${dirPath}) key=${key}: CACHE MISS (no entry)`);
      return null;
    }
    const age = Date.now() - cached.ts;
    const ttl = RemoteStorageFileSystem.DIR_LISTING_TTL;
    if (age >= ttl) {
      // Keep the entry: its ETag is still a valid conditional-request validator,
      // and the root gate needs the old child ETags to decide which subtrees
      // survived a change. Expiry only means "not usable as a read answer".
      loggers.dir.log(`getCachedDirListing(${dirPath}) key=${key}: EXPIRED (age=${age}ms >= TTL=${ttl}ms, ts=${cached.ts}, now=${Date.now()}) → treated as stale, entry kept for If-None-Match`);
      return null;
    }
    loggers.dir.log(`getCachedDirListing(${dirPath}) key=${key}: FRESH (age=${age}ms < TTL=${ttl}ms, ts=${cached.ts}, now=${Date.now()}) → returning ${cached.entries.size} entries`);
    return cached.entries;
  }

  /**
   * Get the age (in ms) of a cached directory listing, or `null` if the
   * directory is not cached / expired. Used by `stat()` to decide whether
   * a "file not in listing" result is trustworthy or needs a file GET probe.
   */
  private getDirListingAge(dirPath: string): number | null {
    const key = normalizePath(dirPath);
    const cached = this.dirListingCache.get(key);
    if (!cached) return null;
    if (Date.now() - cached.ts >= RemoteStorageFileSystem.DIR_LISTING_TTL) {
      return null;
    }
    return Date.now() - cached.ts;
  }

  /**
   * Cache a directory listing result (with per-entry metadata) and the
   * directory's own ETag. Replaces any previous listing for this directory.
   */
  private cacheDirListing(
    dirPath: string,
    entries: DirEntry[],
    dirEtag: string | null,
  ): void {
    const key = normalizePath(dirPath);
    const map = new Map<string, DirEntry>();
    for (const e of entries) {
      map.set(e.name, e);
    }
    this.dirListingCache.set(key, { etag: dirEtag, ts: Date.now(), entries: map });
    this.scheduleSave();
  }

  /**
   * Cached ETag of a directory regardless of whether the entry has expired.
   * Used as the `If-None-Match` validator: an expired listing's ETag is still
   * perfectly good for asking the server "did this change?".
   */
  private getAnyDirEtag(dirPath: string): string | null {
    return this.dirListingCache.get(normalizePath(dirPath))?.etag ?? null;
  }

  /** True when cache key `key` is `prefix` itself or lives under it. */
  private listingKeyMatches(key: string, prefix: string): boolean {
    if (!prefix) return true;
    return key === prefix || key.startsWith(`${prefix}/`);
  }

  /**
   * Re-stamp `prefix` and every cached listing under it as validated `now`.
   * This is the "trust propagation": an unchanged directory's ETag proves that
   * its whole subtree is unchanged, so no descendant needs a network round-trip.
   */
  private stampListingSubtree(prefix: string, ts: number): number {
    let stamped = 0;
    for (const [key, value] of this.dirListingCache) {
      if (!this.listingKeyMatches(key, prefix)) continue;
      value.ts = ts;
      stamped++;
    }
    if (stamped > 0) this.scheduleSave();
    return stamped;
  }

  /**
   * Mark `prefix` and its subtree stale while keeping the entries and ETags, so
   * the next access revalidates with a conditional GET instead of re-downloading.
   */
  private invalidateListingSubtree(prefix: string): number {
    let dropped = 0;
    for (const [key, value] of this.dirListingCache) {
      if (!this.listingKeyMatches(key, prefix)) continue;
      value.ts = 0;
      dropped++;
    }
    if (dropped > 0) this.scheduleSave();
    return dropped;
  }

  /** Parse a directory listing response body (JSON-LD primary, HTML fallback). */
  private async parseDirListingBody(response: Response): Promise<DirEntry[]> {
    const contentType = response.headers.get('content-type') || '';
    const entries: DirEntry[] = [];
    if (contentType.includes('application/ld+json')) {
      const listing = await response.json();
      if (listing['@graph']) {
        for (const item of listing['@graph']) {
          if (item['@id'] && item['@id'] !== './') {
            const rawName = item['@id'];
            const isDir = rawName.endsWith('/');
            const name = rawName.replace(/\/$/, '');
            if (name) {
              entries.push({
                name,
                isDir,
                etag: item['ETag'] ?? item['etag'],
                size: item['Content-Length'] != null
                  ? Number(item['Content-Length'])
                  : undefined,
                lastModified: item['Last-Modified'] ?? item['last-modified'],
              });
            }
          }
        }
      } else if (listing['items'] && typeof listing['items'] === 'object') {
        for (const entryKey of Object.keys(listing['items'])) {
          if (entryKey && entryKey !== './') {
            const isDir = entryKey.endsWith('/');
            const name = entryKey.replace(/\/$/, '');
            const item = listing['items'][entryKey];
            entries.push({
              name,
              isDir,
              etag: item?.ETag ?? item?.etag,
              size: item?.['Content-Length'] != null
                ? Number(item['Content-Length'])
                : undefined,
              lastModified: item?.['Last-Modified'] ?? item?.['last-modified'],
            });
          }
        }
      }
    } else {
      const html = await response.text();
      const names = this.parseHtmlDirectoryListing(html);
      for (const name of names) {
        entries.push({ name, isDir: name.endsWith('/'), etag: undefined });
      }
    }
    return entries;
  }

  /**
   * Conditional GET for one directory listing.
   *
   * Sends `If-None-Match` whenever an ETag for this directory is known (even if
   * the cached entry has expired), so an unchanged directory costs a 304 with
   * an empty body instead of the full JSON-LD payload.
   *
   * @returns `null` when the directory does not exist (404).
   */
  private async fetchDirListing(
    dirPath: string,
    opts: { quiet?: boolean; force?: boolean } = {},
  ): Promise<{ entries: Map<string, DirEntry>; etag: string | null; notModified: boolean } | null> {
    const normalized = normalizePath(dirPath);
    const dirUrl = this.buildUrl(ensureDirectoryPath(normalized));
    const previousEtag = opts.force ? null : this.getAnyDirEtag(normalized);
    if (!opts.quiet) {
      loggers.dir.log(`fetchDirListing(${dirPath}) backend=${this.backendName} scope=${this.backendScope}: GET ${dirUrl} — If-None-Match=${previousEtag ?? 'none'}`);
      loggers.sync.log(`fetchDirListing NETWORK REQUEST: ${dirUrl} (dirPath=${dirPath}, ifNoneMatch=${previousEtag ?? 'none'})`);
    }

    const headers: Record<string, string> = { 'Accept': 'application/ld+json' };
    if (previousEtag) headers['If-None-Match'] = previousEtag;

    const response = await this.makeRequest(dirUrl, { method: 'GET', headers });

    if (response.status === 304) {
      const existing = this.dirListingCache.get(normalized);
      if (existing) {
        existing.ts = Date.now();
        this.scheduleSave();
        loggers.dir.log(`fetchDirListing(${dirPath}) backend=${this.backendName} scope=${this.backendScope}: 304 Not Modified — reusing ${existing.entries.size} cached entries`);
        return { entries: existing.entries, etag: previousEtag, notModified: true };
      }
      // No local copy to reuse (shouldn't happen) — retry without the validator.
      loggers.dir.log(`fetchDirListing(${dirPath}) backend=${this.backendName} scope=${this.backendScope}: 304 but nothing cached, retrying unconditionally`);
      return this.fetchDirListing(dirPath, { quiet: opts.quiet, force: true });
    }

    if (response.status === 404) {
      loggers.dir.log(`fetchDirListing(${dirPath}) backend=${this.backendName} scope=${this.backendScope}: 404 — directory not found`);
      return null;
    }
    if (!response.ok) {
      this.handleHttpError(response, normalized, 'ensureDirListing');
    }

    const entries = await this.parseDirListingBody(response);
    const etag = response.headers.get('ETag');
    this.cacheDirListing(normalized, entries, etag ?? null);
    const cached = this.dirListingCache.get(normalized)!;
    loggers.dir.log(`fetchDirListing(${dirPath}) backend=${this.backendName} scope=${this.backendScope}: 200 — cached ${entries.length} entries (etag=${etag ?? 'null'})`);
    return { entries: cached.entries, etag: etag ?? null, notModified: false };
  }

  /**
   * Root gate: one conditional GET on `syncRootPath` decides the validity of the
   * whole cached subtree.
   *
   * - 304 → every cached listing is still valid; re-stamp them all (no other
   *   request), which is what makes "connect = 1 request" possible.
   * - 200 → compare each child directory's ETag (carried by the fresh root
   *   listing) against the cached one; unchanged subtrees are re-stamped,
   *   changed ones are marked stale so they revalidate with their own 304.
   */
  private async ensureListingFreshnessViaRoot(): Promise<void> {
    await this.ensureCacheLoaded();
    if (this.rootValidatedAt !== 0 && Date.now() - this.rootValidatedAt < RemoteStorageFileSystem.DIR_LISTING_TTL) {
      return;
    }
    if (this.rootGatePromise) {
      await this.rootGatePromise;
      return;
    }
    this.rootGatePromise = (async () => {
      const rootKey = normalizePath(this.syncRootPath);
      // Snapshot the known children *before* the root listing is replaced.
      const prevRoot = this.dirListingCache.get(rootKey);
      const prevChildren = new Map<string, string | null>();
      if (prevRoot) {
        for (const [name, entry] of prevRoot.entries) {
          if (entry.isDir) prevChildren.set(name, entry.etag ?? null);
        }
      }
      try {
        const fetched = await this.fetchDirListing(this.syncRootPath, { quiet: true });
        const now = Date.now();
        if (!fetched) {
          // Root is gone — trust nothing below it.
          this.invalidateListingSubtree('');
          this.rootValidatedAt = now;
          return;
        }
        if (fetched.notModified) {
          const stamped = this.stampListingSubtree('', now);
          this.rootValidatedAt = now;
          loggers.dir.log(`root gate(${this.syncRootPath}): 304 → ${stamped} cached listing(s) re-stamped, zero subtree requests`);
          return;
        }
        let kept = 0;
        let dropped = 0;
        for (const [name, prevEtag] of prevChildren) {
          const fresh = fetched.entries.get(name);
          const prefix = rootKey ? `${rootKey}/${name}` : name;
          if (fresh && fresh.isDir && prevEtag && fresh.etag && prevEtag === fresh.etag) {
            this.stampListingSubtree(prefix, now);
            kept++;
          } else {
            this.invalidateListingSubtree(prefix);
            dropped++;
          }
        }
        this.rootValidatedAt = now;
        loggers.dir.log(`root gate(${this.syncRootPath}): 200 → kept ${kept} unchanged subtree(s), invalidated ${dropped}`);
      } catch (err) {
        // Network failure: keep the cached data as-is (offline-ish behaviour),
        // but avoid retrying the gate on every subsequent access.
        this.rootValidatedAt = Date.now();
        loggers.dir.log(`root gate(${this.syncRootPath}) failed: ${err}`);
      } finally {
        this.rootGatePromise = null;
      }
    })();
    await this.rootGatePromise;
  }

  /**
   * Ensure a directory listing is in the cache, fetching from the network if
   * necessary. This is the single shared entry point used by readdir(),
   * stat(), and getRevision() to obtain directory entries.
   *
   * @param dirPath Directory path (with or without trailing slash)
   * @returns The cached entries map, or `null` if the directory doesn't exist (404)
   */
  private async ensureDirListing(dirPath: string): Promise<Map<string, DirEntry> | null> {
    await this.ensureCacheLoaded();

    // 0. If root '/' is requested but basePath is empty, redirect to
    //    syncRootPath (e.g. 'app_data/') to avoid 401 on the account root.
    //    When basePath is set, '/' already maps to basePath via buildUrl().
    const normalized = normalizePath(dirPath);
    if (!normalized && !this.config.basePath && this.syncRootPath !== '/') {
      loggers.dir.log(`ensureDirListing('${dirPath}') → redirect to syncRootPath '${this.syncRootPath}'`);
      return this.ensureDirListing(this.syncRootPath);
    }

    // 1. Check cache first
    const cached = this.getCachedDirListing(dirPath);
    if (cached) {
      loggers.dir.log(`ensureDirListing(${dirPath}) backend=${this.backendName} scope=${this.backendScope}: cache HIT (${cached.size} entries)`);
      return cached;
    }

    // 1b. Stale cached entry — validate the sync root once before spending a
    //     request on this directory. A 304 there proves the whole subtree is
    //     unchanged and re-stamps every cached listing, so this returns from
    //     cache. Only worth doing when we actually hold both this directory's
    //     stale listing and the root's ETag; with nothing cached there is
    //     nothing to protect and a direct GET is cheaper.
    const staleEntry = this.dirListingCache.get(normalizePath(dirPath));
    if (staleEntry && this.dirListingCache.has(normalizePath(this.syncRootPath))) {
      await this.ensureListingFreshnessViaRoot();
      const revalidated = this.getCachedDirListing(dirPath);
      if (revalidated) {
        loggers.dir.log(`ensureDirListing(${dirPath}) backend=${this.backendName} scope=${this.backendScope}: cache HIT after root gate (${revalidated.size} entries)`);
        return revalidated;
      }
    }

    // 2. Verify via parent directory listing that dirPath is actually a directory.
    //    This avoids sending a pointless GET to a path that the parent listing
    //    already knows is a file (isDir=false) or doesn't exist at all.
    //    Top-level dirs (parentPath='') skip — their parent is the account
    //    root '/', which is NOT accessible with a scoped Bearer token and would
    //    return 401. Instead, we fetch the top-level dir directly; if it doesn't
    //    exist, the server returns 404.
    const parentPath = getParentPath(normalized);
    if (parentPath) {
      // Only verify parent for nested dirs (parentPath is non-empty).
      const parentDir = `/${parentPath}/`;
      // Recursively ensure the parent directory listing is available.
      // This will fetch it from the network if it's not cached yet.
      const parentListing = await this.ensureDirListing(parentDir);
      if (parentListing) {
        const baseName = getBasename(normalized);
        const entry = parentListing.get(baseName);
        if (entry && !entry.isDir) {
          // Parent listing says this path is a file, not a directory.
          loggers.dir.log(`ensureDirListing(${dirPath}) backend=${this.backendName} scope=${this.backendScope}: parent listing says "${baseName}" is a file (isDir=false), skipping fetch`);
          return null;
        }
        if (!entry) {
          // Parent listing exists but doesn't contain this entry — directory doesn't exist.
          loggers.dir.log(`ensureDirListing(${dirPath}) backend=${this.backendName} scope=${this.backendScope}: "${baseName}" not in parent listing, skipping fetch`);
          return null;
        }
        // entry exists and isDir=true — proceed to fetch the directory listing
        loggers.dir.log(`ensureDirListing(${dirPath}) backend=${this.backendName} scope=${this.backendScope}: parent listing confirms "${baseName}" is a directory, proceeding to fetch`);
      }
      // If parentListing is null (parent doesn't exist), this directory can't exist either.
      if (parentListing === null) {
        loggers.dir.log(`ensureDirListing(${dirPath}) backend=${this.backendName} scope=${this.backendScope}: parent directory "${parentDir}" does not exist, skipping fetch`);
        return null;
      }
    }

    // 3. Stale/missing — conditional GET (If-None-Match when we know the ETag).
    //    A 304 keeps the cached entries and only refreshes their timestamp.
    const fetched = await this.fetchDirListing(normalized, { quiet: true });
    if (!fetched) {
      loggers.dir.log(`ensureDirListing(${dirPath}) backend=${this.backendName} scope=${this.backendScope}: directory not found`);
      return null;
    }
    return fetched.entries;
  }

  /**
   * Precisely patch a single child entry inside a parent directory's cached
   * listing — used after a local write/delete so siblings stay valid. This is
   * the ETag-based fine-grained invalidation (no whole-directory drop).
   */
  private async patchDirListingEntry(
    parentDir: string,
    name: string,
    entry: DirEntry | null,
  ): Promise<void> {
    // Ensure any persisted cache has been restored before patching, so we
    // don't accidentally drop entries that were loaded from storage.
    await this.ensureCacheLoaded();
    const key = normalizePath(parentDir);
    const cached = this.dirListingCache.get(key);
    if (!cached) {
      loggers.dir.log(`patchDirListingEntry(${parentDir}, ${name}, ${entry ? 'add' : 'delete'}) backend=${this.backendName} scope=${this.backendScope}: dir NOT in cache, nothing to patch`);
      return; // nothing cached for this dir; will be fetched on demand
    }
    if (entry === null) {
      const had = cached.entries.has(name);
      cached.entries.delete(name);
      loggers.dir.log(`patchDirListingEntry(${parentDir}, ${name}, DELETE) backend=${this.backendName} scope=${this.backendScope}: hadEntry=${had}, remaining entries=[${[...cached.entries.keys()].join(',')}], scheduling save`);
    } else {
      cached.entries.set(name, entry);
      loggers.dir.log(`patchDirListingEntry(${parentDir}, ${name}, ADD) backend=${this.backendName} scope=${this.backendScope}: entries now=[${[...cached.entries.keys()].join(',')}], scheduling save`);
    }
    cached.ts = Date.now();
    this.scheduleSave();
  }

  /**
   * Ensure the persisted cache has been loaded from storage at least once.
   * Memoized — the actual load runs a single time per instance.
   */
  private ensureCacheLoaded(): Promise<void> {
    if (!this.persistCache || !this.storage) return Promise.resolve();
    if (!this.loadPromise) {
      this.loadPromise = (async () => {
        try {
          const blob = await this.storage!.load();
          const data = blob[this.cacheNamespace];
          if (data && typeof data === 'object') {
            const parsed = data as Record<string, { etag: string | null; ts: number; entries: Record<string, DirEntry> }>;
            loggers.cache.log(`backend=${this.backendName} scope=${this.backendScope} loading persisted dirListingCache from storage...`);
            const now = Date.now();
            for (const [k, v] of Object.entries(parsed)) {
              const m = new Map<string, DirEntry>();
              for (const [name, e] of Object.entries(v.entries)) {
                m.set(name, e);
              }
              // Preserve original ts so expired cache entries are naturally
              // re-fetched on next access. If the original ts is older than
              // DIR_LISTING_TTL, getCachedDirListing will return null and
              // ensureDirListing will issue a conditional request (with ETag)
              // to check for updates.
              this.dirListingCache.set(k, { etag: v.etag, ts: v.ts, entries: m });
              const age = now - v.ts;
              loggers.cache.log(`restored dir=${k} entries=${m.size} names=[${[...m.keys()].join(',')}] originalAgeMs=${age} etag=${v.etag ?? 'null'}`);
            }
            this.logger.logResult('cache', 'load', `restored ${this.dirListingCache.size} dirs`);
            loggers.cache.log(`backend=${this.backendName} scope=${this.backendScope} total ${this.dirListingCache.size} dirs restored`);
          } else {
            loggers.cache.log(`backend=${this.backendName} scope=${this.backendScope} no persisted cache data found`);
          }
        } catch (err) {
          this.logger.logResult('cache', 'load', err, false);
          loggers.cache.log(`backend=${this.backendName} scope=${this.backendScope} FAILED to load: ${err}`);
        }
      })();
    }
    return this.loadPromise;
  }

  /**
   * Debounced persistence of the whole directory cache blob.
   */
  private scheduleSave(): void {
    if (!this.persistCache || !this.storage) return;
    if (this.saveTimer) {
      loggers.cache.log(`scheduleSave backend=${this.backendName} scope=${this.backendScope}: timer already pending (debounce), skipping`);
      return; // already scheduled
    }
    loggers.cache.log(`scheduleSave backend=${this.backendName} scope=${this.backendScope}: scheduling flushSave in 500ms`);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.flushSave();
    }, 500);
  }

  /**
   * Immediately persist the directory cache, bypassing the debounce timer.
   * Used after deletions so that a page refresh cannot lose the cache update.
   */
  private async flushSaveNow(): Promise<void> {
    if (!this.persistCache || !this.storage) return;
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
      loggers.cache.log(`flushSaveNow backend=${this.backendName} scope=${this.backendScope}: cancelled pending debounce timer`);
    }
    await this.flushSave();
  }

  private async flushSave(): Promise<void> {
    try {
      const blob = await this.storage!.load();
      const out: Record<string, { etag: string | null; ts: number; entries: Record<string, DirEntry> }> = {};
      for (const [k, v] of this.dirListingCache.entries()) {
        const entries: Record<string, DirEntry> = {};
        for (const [name, e] of v.entries.entries()) {
          entries[name] = e;
        }
        out[k] = { etag: v.etag, ts: v.ts, entries };
      }
      blob[this.cacheNamespace] = out;
      await this.storage!.save(blob);
      const dirSummary = Object.entries(out).map(([k, v]) => `${k}:[${Object.keys(v.entries).join(',')}]`).join(' ');
      loggers.cache.log(`flushSave backend=${this.backendName} scope=${this.backendScope}: persisted ${this.dirListingCache.size} dirs — ${dirSummary}`);
      this.logger.logResult('cache', 'save', `persisted ${this.dirListingCache.size} dirs`);
    } catch (err) {
      loggers.cache.log(`flushSave backend=${this.backendName} scope=${this.backendScope}: FAILED: ${err}`);
      this.logger.logResult('cache', 'save', err, false);
    }
  }

  /**
   * Clear the entire existence cache.
   */
  clearExistenceCache(): void {
    this.existenceCache.clear();
    this.dirListingCache.clear();
    this.rootValidatedAt = 0;
    this.scheduleSave();
  }

  // ===========================================================================
  // Precise mtime — .mtime sidecar file management
  // ===========================================================================

  /**
   * Write (or overwrite) the `.mtime` sidecar file for `filePath`.
   *
   * The sidecar stores `{ "mtime": <ms> }` and is invisible to upper layers
   * (filtered from readdir, excluded from sync).
   */
  private async writeMtimeSidecar(filePath: string, mtime: number): Promise<void> {
  	// Never nest sidecars: if `filePath` is itself a .mtime sidecar, do nothing
  	// (otherwise we'd create `.file.mtime.mtime`). This happens when a sidecar
  	// file is legitimately synced as a regular file to another backend.
  	if (isMtimeSidecar(getBasename(filePath))) return;
  	const sidecarPath = mtimePathFor(filePath);
    const sidecarUrl = this.buildUrl(sidecarPath);
    const body = JSON.stringify({ mtime });
    try {
      const headers = new Headers(this.headers);
      headers.set('Content-Type', 'application/json');
      const response = await this.makeRequest(sidecarUrl, {
        method: 'PUT',
        body,
        headers,
      });
      if (!response.ok) {
        this.logger.logResult('writeMtimeSidecar', filePath, `status=${response.status}`, false);
      } else {
        // Update in-memory cache
        const normalized = normalizePath(filePath);
        this.mtimeCache.set(normalized, mtime);
        // Persist to IndexedDB
        this.mtimeStore.set(normalized, mtime).catch(() => {});
        // Keep the directory listing entry in sync, so stat() of a sibling
        // directory scan can answer from the listing without a sidecar GET.
        const slash = sidecarPath.lastIndexOf('/');
        const sidecarDir = slash >= 0 ? sidecarPath.slice(0, slash) : '';
        const sidecarName = slash >= 0 ? sidecarPath.slice(slash + 1) : sidecarPath;
        this.patchListingMtime(sidecarDir, sidecarName, mtime);
        this.logger.logResult('writeMtimeSidecar', filePath, `mtime=${mtime}`);
      }
    } catch (error) {
      // Sidecar write failure is non-fatal — log and continue
      this.logger.logResult('writeMtimeSidecar', filePath, error, false);
    }
  }

  /**
   * Record a resolved sidecar mtime on its already-cached directory listing
   * entry. No-op when the directory listing isn't cached — the next full listing
   * will simply resolve the sidecar again.
   */
  private patchListingMtime(dirPath: string, sidecarName: string, mtime: number): void {
    const key = normalizePath(dirPath);
    const entry = this.dirListingCache.get(key)?.entries.get(sidecarName);
    if (!entry) return;
    entry.mtime = mtime;
    this.scheduleSave();
  }

  /**
   * Read the `.mtime` sidecar for `filePath` and return the precise mtime
   * in milliseconds, or `undefined` if the sidecar does not exist / cannot
   * be parsed.
   *
   * Checks in-memory cache first, then IndexedDB (for cross-session
   * persistence), then falls back to a network GET.
   */
  private async readMtimeSidecar(filePath: string): Promise<number | undefined> {
    const normalized = normalizePath(filePath);

    // 1. Check in-memory cache first
    const cached = this.mtimeCache.get(normalized);
    if (cached !== undefined) {
      return cached;
    }

    // 2. Check IndexedDB (may have been persisted in a previous session)
    const idbCached = await this.mtimeStore.get<number>(normalized);
    if (idbCached !== undefined) {
      this.mtimeCache.set(normalized, idbCached);
      return idbCached;
    }

    // 3. Check dirListingCache — the listing is only used when it is *fresh*
    //    (validated in the current root-gate generation). While it is valid,
    //    an entry's `mtime` (filled in after the first sidecar read) is
    //    authoritative, and a missing sidecar entry means "no sidecar at all".
    //    Both cases need no per-file GET.
    const sidecarPath = mtimePathFor(filePath);
    const lastSlash = sidecarPath.lastIndexOf('/');
    const sidecarDir = lastSlash >= 0 ? sidecarPath.slice(0, lastSlash) : '';
    const sidecarName = lastSlash >= 0 ? sidecarPath.slice(lastSlash + 1) : sidecarPath;
    if (sidecarDir) {
      const dirEntries = this.getCachedDirListing(sidecarDir);
      if (dirEntries !== null) {
        const entry = dirEntries.get(sidecarName);
        if (!entry) {
          // Sidecar is definitely not in the validated listing — skip the GET.
          return undefined;
        }
        if (typeof entry.mtime === 'number') {
          this.mtimeCache.set(normalized, entry.mtime);
          this.mtimeStore.set(normalized, entry.mtime).catch(() => {});
          return entry.mtime;
        }
      }
    }

    // 4. Fetch from remote (sidecar may exist but wasn't in the cached listing)
    const sidecarUrl = this.buildUrl(sidecarPath);
    try {
      const response = await this.makeRequest(sidecarUrl, { method: 'GET' });
      if (!response.ok) {
        return undefined;
      }
      const text = await response.text();
      const parsed = JSON.parse(text);
      if (typeof parsed.mtime === 'number') {
        this.mtimeCache.set(normalized, parsed.mtime);
        // Persist to IndexedDB
        this.mtimeStore.set(normalized, parsed.mtime).catch(() => {});
        // Also record it on the listing entry (persisted with the listing), so
        // a later session reusing this listing needs no sidecar GET.
        this.patchListingMtime(sidecarDir, sidecarName, parsed.mtime);
        return parsed.mtime;
      }
      return undefined;
    } catch {
      // Sidecar missing or unreadable — fall back to server Last-Modified
      return undefined;
    }
  }

  /**
   * Delete the `.mtime` sidecar for `filePath`. Called from `unlink()`.
   * Failure is non-fatal — a stale sidecar just means stat() will return
   * the server's Last-Modified instead.
   */
  private async deleteMtimeSidecar(filePath: string): Promise<void> {
    const sidecarPath = mtimePathFor(filePath);
    const normalized = normalizePath(filePath);

    // Check if the sidecar file exists before sending a DELETE request.
    // Uses the same cache-checking logic as readMtimeSidecar() to avoid
    // spurious 404 errors in the browser console.
    const lastSlash = sidecarPath.lastIndexOf('/');
    const sidecarDir = lastSlash >= 0 ? sidecarPath.slice(0, lastSlash) : '';
    const sidecarName = lastSlash >= 0 ? sidecarPath.slice(lastSlash + 1) : sidecarPath;

    // 1. If we have a cached dir listing and the sidecar isn't in it, skip.
    if (sidecarDir) {
      const dirEntries = this.getCachedDirListing(sidecarDir);
      if (dirEntries !== null && !dirEntries.has(sidecarName)) {
        this.mtimeCache.delete(normalized);
        this.mtimeStore.delete(normalized).catch(() => {});
        this.logger.logResult('deleteMtimeSidecar', filePath, 'skipped (not in dir listing)');
        return;
      }
    }

    // 2. If in-memory or IndexedDB cache has no entry, the sidecar was
    //    likely never written — skip the network DELETE.
    const memCached = this.mtimeCache.get(normalized);
    const idbCached = await this.mtimeStore.get<number>(normalized);
    if (memCached === undefined && idbCached === undefined) {
      // Still try the DELETE if the dir listing wasn't available —
      // the sidecar might exist on the server from a previous session.
      if (sidecarDir) {
        this.mtimeCache.delete(normalized);
        this.mtimeStore.delete(normalized).catch(() => {});
        this.logger.logResult('deleteMtimeSidecar', filePath, 'skipped (no cache, dir listing unavailable)');
        return;
      }
    }

    const sidecarUrl = this.buildUrl(sidecarPath);
    try {
      const response = await this.makeRequest(sidecarUrl, { method: 'DELETE' });
      if (response.ok || response.status === 404) {
        this.mtimeCache.delete(normalized);
        this.mtimeStore.delete(normalized).catch(() => {});
        this.logger.logResult('deleteMtimeSidecar', filePath, 'OK');
      }
    } catch {
      // Non-fatal
    }
  }

  // ===========================================================================
  // Snapshot — ETag baseline for shouldSync()
  // ===========================================================================

  /**
   * Implement `zen-fs-sync`'s `SyncableFS.shouldSync()` interface.
   *
   * Compares the in-memory ETag baseline (snapshot) with the actual remote
   * state. Returns `true` when remote changes are detected (or on first call
   * when no baseline exists). The snapshot is rebuilt as a side effect.
   *
   * On first call, attempts to restore the snapshot from IndexedDB. If the
   * persisted rootEtag still matches the remote root, returns `false` —
   * skipping the expensive full tree walk.
   */
  async shouldSync(): Promise<boolean> {
    loggers.sync.log(`shouldSync() called (snapshot=${this.snapshot === null ? 'null' : `${this.snapshot.size} entries`}, rootEtag=${this.rootEtag ?? 'null'})`);
    this.logger.log('shouldSync', '(snapshot check)');

    // First call — try restoring from IndexedDB before building from scratch
    if (this.snapshot === null) {
      // Attempt to restore snapshot from IndexedDB
      await this.loadSnapshotFromIDB();
      const snap = this.snapshot as Map<string, string> | null;
      loggers.sync.log(`shouldSync: after IDB restore → snapshot=${snap === null ? 'null' : `${snap.size} entries`}, rootEtag=${this.rootEtag ?? 'null'}`);

      if (this.snapshot !== null && this.rootEtag !== null) {
        // Snapshot restored — check if root ETag is still the same
        loggers.sync.log(`shouldSync: snapshot restored, fetching current root ETag to compare with stored rootEtag='${this.rootEtag}'`);
        const currentRootEtag = await this.fetchRootEtag();
        loggers.sync.log(`shouldSync: currentRootEtag='${currentRootEtag ?? 'null'}' vs stored rootEtag='${this.rootEtag}' → ${currentRootEtag === this.rootEtag ? 'SAME (no sync)' : 'DIFFERENT (will sync)'}`);
        if (currentRootEtag !== null && currentRootEtag === this.rootEtag) {
          this.logger.logResult('shouldSync', '', 'false (snapshot restored from IDB, root ETag unchanged)');
          return false;
        }
        // Root ETag changed (or unavailable) — rebuild snapshot with pruning
        await this.buildSnapshot();
        this.logger.logResult('shouldSync', '', 'true (snapshot restored but root ETag changed)');
        return true;
      }

      // No persisted snapshot — build one from scratch and signal full sync
      loggers.sync.log(`shouldSync: no persisted snapshot, building from scratch`);
      await this.buildSnapshot();
      this.logger.logResult('shouldSync', '', 'true (first call, baseline built)');
      return true;
    }

    // Quick check: GET root folder listing and compare ETag
    loggers.sync.log(`shouldSync: existing snapshot (${this.snapshot.size} entries), fetching current root ETag...`);
    const currentRootEtag = await this.fetchRootEtag();
    if (currentRootEtag === null) {
      // Couldn't fetch root ETag — err on the side of syncing
      loggers.sync.log(`shouldSync: currentRootEtag=null (unavailable) → returning true (sync)`);
      this.logger.logResult('shouldSync', '', 'true (root ETag unavailable)');
      return true;
    }

    loggers.sync.log(`shouldSync: currentRootEtag='${currentRootEtag}' vs stored rootEtag='${this.rootEtag}' → ${currentRootEtag === this.rootEtag ? 'SAME (no sync)' : 'DIFFERENT (will sync)'}`);
    if (currentRootEtag === this.rootEtag) {
      this.logger.logResult('shouldSync', '', 'false (root ETag unchanged)');
      return false;
    }

    // Root ETag changed — rebuild snapshot (with subtree pruning) and sync
    loggers.sync.log(`shouldSync: root ETag changed, rebuilding snapshot...`);
    await this.buildSnapshot();
    this.logger.logResult('shouldSync', '', 'true (root ETag changed)');
    return true;
  }

  /**
   * Fetch the sync-baseline folder's ETag via a GET request.
   * Returns `null` if the request fails or no ETag is present.
   *
   * We probe `syncRootPath` (default 'app_data/') instead of the account root,
   * because a RemoteStorage Bearer token is scoped to the modules declared via
   * claimAccess(); the account root (e.g. `/username/`) is NOT in any scope and
   * returns 401. Probing an authorized module root keeps the request inside the
   * token's scope while still serving as a reliable "did anything change?" check.
   */
  private async fetchRootEtag(): Promise<string | null> {
    // Reuse ensureDirListing so we only ever issue a GET (not HEAD, which is
    // not reliably supported by RemoteStorage servers). ensureDirListing
    // caches the directory list and its own ETag, which we return here.
    loggers.sync.log(`fetchRootEtag() called for syncRootPath='${this.syncRootPath}'`);
    // Check cache state BEFORE calling ensureDirListing, so we can see whether
    // the ETag will come from cache or from a fresh network request.
    const cacheKey = normalizePath(this.syncRootPath);
    const preCached = this.dirListingCache.get(cacheKey);
    if (preCached) {
      const age = Date.now() - preCached.ts;
      const expired = age >= RemoteStorageFileSystem.DIR_LISTING_TTL;
      loggers.sync.log(`fetchRootEtag: cache BEFORE ensureDirListing → key=${cacheKey} age=${age}ms TTL=${RemoteStorageFileSystem.DIR_LISTING_TTL}ms expired=${expired} etag=${preCached.etag ?? 'null'}`);
    } else {
      loggers.sync.log(`fetchRootEtag: cache BEFORE ensureDirListing → key=${cacheKey} NOT IN CACHE (will trigger network fetch)`);
    }
    try {
      await this.ensureDirListing(this.syncRootPath);
      const etag = this.getCachedDirEtag(this.syncRootPath);
      // Check if the cache was refreshed (new ts) to determine if a network request was made
      const postCached = this.dirListingCache.get(cacheKey);
      if (postCached && preCached) {
        const wasRefreshed = postCached.ts !== preCached.ts;
        loggers.sync.log(`fetchRootEtag: cache AFTER ensureDirListing → ts_changed=${wasRefreshed} (pre=${preCached.ts} post=${postCached.ts}) → ${wasRefreshed ? 'NETWORK FETCH occurred' : 'CACHE HIT (no network request)'}`);
      }
      loggers.sync.log(`fetchRootEtag: returning etag=${etag ?? 'null'}`);
      return etag;
    } catch (e) {
      loggers.sync.log(`fetchRootEtag: FAILED: ${e}`);
      this.logger.log('fetchRootEtag', this.syncRootPath, { error: String(e) });
      return null;
    }
  }

  /**
   * Build (or rebuild) the in-memory snapshot by walking the remote folder
   * tree and recording ETags for every document and folder.
   *
   * Uses subtree pruning: if a subfolder's ETag hasn't changed since the
   * previous snapshot, its subtree is skipped entirely.
   *
   * After building, persists the snapshot and rootEtag to IndexedDB so that
   * the next session can skip the full tree walk if the root ETag is unchanged.
   */
  private async buildSnapshot(): Promise<void> {
    this.logger.log('buildSnapshot', '(building ETag baseline)');

    const previousSnapshot = this.snapshot;
    const previousRootEtag = this.rootEtag;

    this.snapshot = new Map<string, string>();

    // Fetch root folder listing
    const rootEtag = await this.fetchRootEtag();
    this.rootEtag = rootEtag;

    await this.buildSnapshotRecursive(this.syncRootPath, previousSnapshot);

    this.logger.logResult('buildSnapshot', '', `entries=${this.snapshot.size}`);

    // Persist snapshot and rootEtag to IndexedDB (fire-and-forget)
    this.persistSnapshotToIDB();
  }

  /**
   * Load the ETag snapshot and rootEtag from IndexedDB into memory.
   * Called once on the first shouldSync() call to enable a warm start.
   * Sets `snapshotLoaded` to true regardless of whether data was found.
   */
  private async loadSnapshotFromIDB(): Promise<void> {
    if (this.snapshotLoaded) return;
    this.snapshotLoaded = true;

    try {
      const [entries, rootEtag] = await Promise.all([
        this.snapshotStore.entries<string>(),
        this.snapshotStore.get<string>('__rootEtag__'),
      ]);

      if (entries.length > 0) {
        this.snapshot = new Map<string, string>();
        for (const [path, etag] of entries) {
          if (path !== '__rootEtag__') {
            this.snapshot.set(path, etag);
          }
        }
        this.rootEtag = rootEtag ?? null;
        this.logger.logResult('shouldSync', '', `restored snapshot from IDB: ${this.snapshot.size} entries, rootEtag=${this.rootEtag}`);
      }
    } catch {
      // IndexedDB unavailable — fall through to building from scratch
    }
  }

  /**
   * Persist the current snapshot and rootEtag to IndexedDB (fire-and-forget).
   * Called after buildSnapshot() and updateSnapshotForPath().
   */
  private persistSnapshotToIDB(): void {
    if (this.snapshot === null) return;
    // Store rootEtag under a reserved key
    const entries: [string, string][] = [['__rootEtag__', this.rootEtag ?? '']];
    for (const [path, etag] of this.snapshot) {
      entries.push([path, etag]);
    }
    this.snapshotStore.setMany(entries).catch(() => {});
  }

  /**
   * Recursive helper for `buildSnapshot()`. Walks a folder, stores ETags for
   * all items, and prunes subtrees whose ETag is unchanged from the previous
   * snapshot.
   */
  private async buildSnapshotRecursive(
    dirPath: string,
    previousSnapshot: Map<string, string> | null,
  ): Promise<void> {
    const dirUrl = this.buildUrl(ensureDirectoryPath(dirPath));
    try {
      const response = await this.makeRequest(dirUrl, {
        method: 'GET',
        headers: { Accept: 'application/ld+json' },
      });
      if (!response.ok) {
        return;
      }

      const contentType = response.headers.get('content-type') || '';
      if (!contentType.includes('application/ld+json')) {
        return;
      }

      const listing = await response.json();
      const items: { name: string; etag?: string; isDir: boolean }[] = [];

      if (listing['@graph']) {
        for (const item of listing['@graph']) {
          if (item['@id'] && item['@id'] !== './') {
            const rawName = item['@id'];
            const isDir = rawName.endsWith('/');
            const name = isDir ? rawName.slice(0, -1) : rawName;
            if (name) {
              items.push({ name, etag: item['ETag'] ?? item['etag'], isDir });
            }
          }
        }
      } else if (listing['items'] && typeof listing['items'] === 'object') {
        for (const entryKey of Object.keys(listing['items'])) {
          if (entryKey && entryKey !== './') {
            const isDir = entryKey.endsWith('/');
            const name = isDir ? entryKey.slice(0, -1) : entryKey;
            const item = listing['items'][entryKey];
            if (name) {
              items.push({ name, etag: item?.ETag ?? item?.etag, isDir });
            }
          }
        }
      }

      // Dynamic cleanup: while building the snapshot, delete orphaned `.mtime`
      // sidecars (a sidecar whose data file isn't in this directory) so remote
      // storage doesn't accumulate stale sidecars.
      const itemNames = new Set(items.map(i => i.name));

      for (const item of items) {
        const itemPath = dirPath === '/' ? item.name : `${dirPath}/${item.name}`;

        // Skip stale hidden metadata files (internal) and delete them:
        //   - single-dot `.name.mtime` / `.name.version` sidecars, AND
        //   - any `..`-prefixed file (`..name`, `..name.mtime`, ...)
        // Detection is OR, never AND (isMetadataSidecarToDelete). This branch
        // must run BEFORE the `.mtime` sidecar check below: a dot-meta
        // `.name.mtime` is also matched by isMtimeSidecar(), but its data file is
        // the name with the leading dot AND the meta suffix removed
        // (`.note.json.mtime` → `note.json`), a different mapping than
        // sidecarToDataPath()'s `.note.json`.
        if (isMetadataSidecarToDelete(item.name)) {
          // Per request: delete ALL of them unconditionally (not only orphans).
          loggers.dir.log(`deleting stale dotfile: ${itemPath}`);
          void this.unlink(itemPath).catch(() => {});
          continue;
        }

        // Skip .mtime sidecar files — they are internal. But first prune
        // orphaned ones (data file missing in this directory).
        if (isMtimeSidecar(item.name)) {
          const dataName = sidecarToDataPath(item.name);
          const orphaned =
            item.name.endsWith('.mtime.mtime') ||
            !dataName ||
            !itemNames.has(dataName);
          if (orphaned) {
            loggers.dir.log(`pruning orphaned mtime sidecar: ${itemPath}`);
            void this.unlink(itemPath).catch(() => {});
          }
          continue;
        }

        // Store ETag in snapshot
        if (item.etag) {
          this.snapshot!.set(itemPath, item.etag);
        }

        if (item.isDir) {
          // Subtree pruning: if this folder's ETag is unchanged from the
          // previous snapshot, skip recursing into it
          const prevEtag = previousSnapshot?.get(itemPath);
          if (prevEtag && item.etag && prevEtag === item.etag) {
            // Copy all previous entries under this subtree
            const prefix = itemPath + '/';
            for (const [prevPath, prevVal] of previousSnapshot!) {
              if (prevPath.startsWith(prefix) || prevPath === itemPath) {
                this.snapshot!.set(prevPath, prevVal);
              }
            }
            continue;
          }
          // ETag changed (or no previous data) — recurse
          await this.buildSnapshotRecursive(itemPath, previousSnapshot);
        }
      }
    } catch {
      // Network errors on a subfolder are non-fatal for snapshot building
    }
  }

  /**
   * Update the in-memory snapshot after a local write or delete.
   * Called internally by `writeFile()` and `unlink()`.
   *
   * Persists the change to IndexedDB so the snapshot stays consistent across
   * page reloads.
   */
  private updateSnapshotForPath(path: string, etag: string | null): void {
    if (this.snapshot === null) {
      // Snapshot not yet built — nothing to update
      return;
    }

    const normalized = normalizePath(path);
    if (etag === null) {
      this.snapshot.delete(normalized);
      this.snapshotStore.delete(normalized).catch(() => {});
    } else {
      this.snapshot.set(normalized, etag);
      this.snapshotStore.set(normalized, etag).catch(() => {});
    }
    // Mark rootEtag as stale — we just modified a file on the remote
    this.rootEtag = null;
    this.snapshotStore.set('__rootEtag__', '').catch(() => {});
  }
}
