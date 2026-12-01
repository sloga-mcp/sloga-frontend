/**
 * Downloads, stores and hands out the language packs the on-device
 * translator runs on.
 *
 * The pack files are not part of the signed app. They are fetched at runtime
 * and then fed to an engine that reads decrypted message text, so the byte
 * length and SHA-256 pinned in the committed manifest are the only thing that
 * ties those bytes to the app. Three rules follow, and everything below
 * exists to keep them:
 *
 *   1. Nothing reaches the cache before its length and hash matched the
 *      manifest. The network `Response` itself is never stored; what goes in
 *      is a new response built from the bytes that were hashed. A cache that
 *      stores "whatever came back with a 200" turns one bad deploy into a
 *      permanent per-browser failure: the app's HTML fallback page was once
 *      cached as a speech model that way (see
 *      `components/rtc/transcription/modelCache.ts`).
 *   2. Nothing leaves the cache for the engine without being hashed again.
 *      Cache Storage is writable by any script on the origin and survives
 *      app updates, so "we verified it when we stored it" is not enough.
 *   3. A pack is all of its files or none of them, yet only one file is ever
 *      held in memory: each is verified and written before the next one is
 *      fetched. Holding a whole pack (about 74 MB) until the end is more
 *      than a phone tab can be asked for; the largest single file is about
 *      32 MB. The files are written under their final keys, and what makes
 *      a pack usable is never one key but all of them: a pack counts as
 *      installed only while every one of its files is listed, a download
 *      that fails or is aborted deletes what it wrote before it reports
 *      back, and `refresh()` deletes what a tab killed half way left
 *      behind. Staging the files under temporary keys and promoting them at
 *      the end would add nothing to that. Cache Storage has no rename, so
 *      promoting means reading every file back and writing it again, that
 *      copy can be interrupted just like the download, and the all-files
 *      rule would still be the thing that decides.
 *
 * No message text ever passes through this module, and it logs nothing.
 */
import {
  type LanguagePack,
  type ModelBuffers,
  type PackDirection,
  type PackFile,
  type PackFileKind,
  type PackManifest,
  type PackSource,
  PIVOT_LANGUAGE,
} from "./protocol.ts";

/**
 *   "absent"            not stored
 *   "downloading"       a download is running
 *   "installed"         every file of the pack is stored
 *   "needs-redownload"  it was installed, but a stored file was missing or
 *                       did not match the manifest, so the pack was deleted
 */
export type PackState =
  | "absent"
  | "downloading"
  | "installed"
  | "needs-redownload";

/**
 * `bytes` is the decoded size of the whole pack. `progress` runs from 0 to 1
 * and counts bytes that were verified and stored, so it moves once per
 * finished file.
 */
export interface PackStatus {
  lang: string;
  state: PackState;
  bytes: number;
  progress: number;
}

export interface PackStoreDeps {
  manifest: PackManifest;
  fetchFn: typeof fetch;
  /** `caches.open(PACK_CACHE_NAME)` in the app. */
  openCache: () => Promise<Cache>;
  /** SHA-256 of `bytes` as lowercase hex. */
  sha256: (bytes: ArrayBuffer) => Promise<string>;
  /** Called after every change to what `statuses()` returns. */
  onChange?: () => void;
}

export interface PackStore extends PackSource {
  /**
   * Re-reads which packs are stored. Does not hash anything. Entries that
   * can never be used are deleted on the way: files of an older manifest,
   * and the files of a pack that is not complete. A pack this store is
   * downloading is left alone.
   */
  refresh(): Promise<void>;
  /**
   * Every language the manifest has a pack for, installed or not, without
   * the pivot language, in manifest order.
   */
  offeredLanguages(): readonly string[];
  /** One entry per manifest pack, as a synchronous snapshot. */
  statuses(): readonly PackStatus[];
  /**
   * Downloads one pack. Calls for a pack that is already downloading join
   * that download, and aborting any caller's `signal` aborts it for all of
   * them.
   */
  download(
    lang: string,
    signal?: AbortSignal,
  ): Promise<"installed" | "failed" | "aborted">;
  /** Deletes a pack, aborting its download if one is running. */
  remove(lang: string): Promise<void>;
}

type DownloadResult = "installed" | "failed" | "aborted";

/** One file of a pack, with the URL it is fetched from and stored under. */
interface StoredFile {
  url: string;
  file: PackFile;
}

interface Download {
  controller: AbortController;
  promise: Promise<DownloadResult>;
  /** The state the pack returns to if the download does not finish. */
  fallback: PackState;
  /** Detaches the abort listeners put on callers' signals. */
  unlink: (() => void)[];
}

interface Entry {
  pack: LanguagePack;
  files: StoredFile[];
  totalBytes: number;
  state: PackState;
  progress: number;
  /**
   * Bumped on every change made by a download, a removal or a failed load.
   * Anything that read the cache across an `await` compares it before
   * acting, so a stale read never overwrites newer state.
   */
  epoch: number;
  download: Download | undefined;
  /** The deletion in progress, if any. A new download waits for it. */
  purge: Promise<void> | undefined;
}

/** The form a URL takes as a cache key, so the two can be compared. */
function cacheKey(url: string): string {
  try {
    return new URL(url).href;
  } catch {
    return url;
  }
}

/**
 * Reads a body of exactly `expected` bytes.
 *
 * Resolves to null for any other length. It gives up the moment the body
 * runs past `expected` instead of buffering the rest, so a wrong or hostile
 * response cannot make the page hold an unbounded amount of data.
 */
async function readExactly(
  response: Response,
  expected: number,
  signal: AbortSignal,
): Promise<ArrayBuffer | null> {
  // The stream is used whenever there is one, because only a stream can be
  // stopped part way.
  const body = response.body;
  if (!body) {
    // Without a stream the body arrives in one piece, so the only bound to
    // be had before it is buffered is the length the response declares.
    // That is the size of the transfer, which is the decoded size only when
    // nothing is encoded.
    const declared = response.headers.get("content-length");
    const encoding = response.headers.get("content-encoding");
    if (
      declared !== null &&
      (!encoding || /^\s*identity\s*$/i.test(encoding)) &&
      Number(declared) > expected
    ) {
      return null;
    }
    const all = await response.arrayBuffer();
    // Too long is refused on its own line so the bound does not depend on
    // how the exact-length rule below is written.
    if (all.byteLength > expected) return null;
    return all.byteLength === expected ? all : null;
  }

  const buffer = new ArrayBuffer(expected);
  const view = new Uint8Array(buffer);
  const reader = body.getReader();
  let filled = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (signal.aborted || filled + value.byteLength > expected) {
        return null;
      }
      view.set(value, filled);
      filled += value.byteLength;
    }
  } finally {
    // A no-op once the stream has ended; otherwise it stops the transfer.
    reader.cancel().catch(() => {});
  }
  return filled === expected ? buffer : null;
}

export function createPackStore(deps: PackStoreDeps): PackStore {
  const { manifest, openCache, sha256, onChange } = deps;
  // Taken off `deps` so it is called without a receiver: the browser's
  // `fetch` throws "Illegal invocation" when called as a method of anything
  // but the global object.
  const fetchFn = deps.fetchFn;

  const entries: Entry[] = [];
  const byLang = new Map<string, Entry>();
  const byDirection = new Map<
    string,
    { entry: Entry; direction: PackDirection }
  >();

  for (const pack of manifest.packs) {
    if (byLang.has(pack.lang)) continue;
    const files: StoredFile[] = [];
    const seen = new Set<string>();
    let totalBytes = 0;
    for (const direction of pack.directions) {
      for (const file of direction.files) {
        const url = `${manifest.baseUrl}${manifest.version}/${file.name}`;
        if (seen.has(url)) continue;
        seen.add(url);
        files.push({ url, file });
        totalBytes += file.bytes;
      }
    }
    const entry: Entry = {
      pack,
      files,
      totalBytes,
      state: "absent",
      progress: 0,
      epoch: 0,
      download: undefined,
      purge: undefined,
    };
    entries.push(entry);
    byLang.set(pack.lang, entry);
    for (const direction of pack.directions) {
      const key = `${direction.from}>${direction.to}`;
      if (!byDirection.has(key)) byDirection.set(key, { entry, direction });
    }
  }

  function urlOf(file: PackFile): string {
    return `${manifest.baseUrl}${manifest.version}/${file.name}`;
  }

  /** The cache key of every file the manifest names. */
  const known = new Set<string>();
  for (const entry of entries) {
    for (const { url } of entry.files) known.add(cacheKey(url));
  }

  const offered: readonly string[] = Object.freeze(
    entries
      .map((entry) => entry.pack.lang)
      .filter((lang) => lang !== PIVOT_LANGUAGE),
  );

  /** Whether every file of a pack is among the listed cache keys. */
  function isComplete(entry: Entry, stored: ReadonlySet<string>): boolean {
    return (
      entry.files.length > 0 &&
      entry.files.every(({ url }) => stored.has(cacheKey(url)))
    );
  }

  async function listStored(cache: Cache): Promise<Set<string>> {
    const stored = new Set<string>();
    for (const request of await cache.keys()) {
      stored.add(cacheKey(request.url));
    }
    return stored;
  }

  function emit(): void {
    if (!onChange) return;
    try {
      onChange();
    } catch {
      // A listener that throws must not leave a download half finished.
    }
  }

  /** Sets a pack's status, reporting it only if it actually changed. */
  function setStatus(entry: Entry, state: PackState, progress: number): void {
    if (entry.state === state && entry.progress === progress) return;
    entry.state = state;
    entry.progress = progress;
    emit();
  }

  /**
   * Deletes every stored file of a pack. Never rejects: a cache that cannot
   * be written to has nothing in it to protect. Deletions for one pack run
   * one after another, and a download waits for them, so a deletion can
   * never remove what a newer download just wrote.
   */
  function purge(entry: Entry, after?: Promise<unknown>): Promise<void> {
    const previous = entry.purge;
    const deletion = async (): Promise<void> => {
      try {
        await previous;
        await after;
      } catch {
        // Neither can reject; this only keeps the deletion unconditional.
      }
      try {
        const cache = await openCache();
        for (const { url } of entry.files) {
          try {
            await cache.delete(url);
          } catch {
            // Keep going: the remaining files should still be removed.
          }
        }
      } catch {
        // See the doc comment.
      }
    };
    const task: Promise<void> = deletion().then(() => {
      if (entry.purge === task) entry.purge = undefined;
    });
    entry.purge = task;
    return task;
  }

  /**
   * Fetches one file and checks it against the manifest. Resolves to the
   * verified bytes, or null for anything else. Nothing is stored here.
   */
  async function fetchVerified(
    target: StoredFile,
    signal: AbortSignal,
  ): Promise<ArrayBuffer | null> {
    let response: Response;
    try {
      response = await fetchFn(target.url, {
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        signal,
      });
    } catch {
      return null;
    }

    const type = response.headers.get("content-type") ?? "";
    // Exactly 200: a 206 is a fragment and a 304 has no body. A redirected
    // response came from somewhere other than the pinned URL. An HTML body
    // is the host's fallback page, not a model, whatever its status says.
    // The Content-Length header is not checked because the transfer may be
    // compressed; the manifest pins the decoded size, which is what is read.
    if (
      response.status !== 200 ||
      response.redirected ||
      /^\s*text\/html\b/i.test(type)
    ) {
      response.body?.cancel().catch(() => {});
      return null;
    }

    let bytes: ArrayBuffer | null;
    try {
      bytes = await readExactly(response, target.file.bytes, signal);
    } catch {
      return null;
    }
    if (!bytes || signal.aborted) return null;

    try {
      if ((await sha256(bytes)) !== target.file.sha256) return null;
    } catch {
      return null;
    }
    return bytes;
  }

  async function runDownload(
    entry: Entry,
    signal: AbortSignal,
  ): Promise<DownloadResult> {
    let cache: Cache | undefined;
    let wrote = false;
    let result: DownloadResult = "failed";

    try {
      // Let a deletion that is still running finish first. Not once aborted:
      // a removal waits for this download to end before it deletes, so
      // waiting for that removal here would be the two waiting on each other.
      while (entry.purge && !signal.aborted) await entry.purge;

      // Opened before the first request: with nowhere to store a pack there
      // is no reason to transfer one.
      if (!signal.aborted) cache = await openCache();

      let stored = 0;
      let storedBytes = 0;
      if (cache) {
        for (const target of entry.files) {
          if (signal.aborted) break;
          // The only copy of the file in memory. It is handed to the cache
          // and dropped before the next file is requested.
          const bytes = await fetchVerified(target, signal);
          if (!bytes || signal.aborted) break;
          wrote = true;
          await cache.put(
            target.url,
            new Response(bytes, {
              status: 200,
              headers: {
                "content-type": "application/octet-stream",
                "content-length": String(target.file.bytes),
              },
            }),
          );
          if (signal.aborted) break;
          stored += 1;
          storedBytes += target.file.bytes;
          setStatus(
            entry,
            "downloading",
            entry.totalBytes > 0 ? storedBytes / entry.totalBytes : 1,
          );
        }

        // The writes were spread over the whole download, so the cache is
        // asked once more whether all of them are still there: another tab
        // clearing leftovers may have taken the early ones. An abort that
        // lands during the last write still counts: the caller asked for
        // the pack not to be there.
        if (stored === entry.files.length && !signal.aborted) {
          const complete = isComplete(entry, await listStored(cache));
          if (complete && !signal.aborted) result = "installed";
        }
      }
    } catch {
      result = "failed";
    }

    if (result !== "installed") {
      if (signal.aborted) result = "aborted";
      // Take back every file written so far, before anyone is told the
      // download ended. Done here directly and not through `purge`, which
      // may already be queued behind this very download.
      if (wrote && cache) {
        for (const { url } of entry.files) {
          try {
            await cache.delete(url);
          } catch {
            // Keep going: the remaining files should still be removed.
          }
        }
      }
    }
    return result;
  }

  /** Makes a caller's signal abort a download. */
  function link(running: Download, signal: AbortSignal | undefined): void {
    if (!signal) return;
    const controller = running.controller;
    if (signal.aborted) {
      controller.abort();
      return;
    }
    const onAbort = () => controller.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    running.unlink.push(() => signal.removeEventListener("abort", onAbort));
  }

  function startDownload(entry: Entry, signal?: AbortSignal): Download {
    const controller = new AbortController();
    const download: Download = {
      controller,
      fallback: entry.state === "needs-redownload" ? entry.state : "absent",
      unlink: [],
      promise: Promise.resolve("failed"),
    };
    entry.download = download;
    entry.epoch += 1;
    // Before the first request goes out, which happens within this call.
    link(download, signal);
    setStatus(entry, "downloading", 0);

    download.promise = runDownload(entry, controller.signal).then((result) => {
      for (const unlink of download.unlink) unlink();
      download.unlink = [];
      // Stops any transfer still open after a failure.
      controller.abort();
      if (entry.download === download) {
        entry.download = undefined;
        entry.epoch += 1;
        if (result === "installed") setStatus(entry, "installed", 1);
        else setStatus(entry, download.fallback, 0);
      }
      return result;
    });
    return download;
  }

  function download(
    lang: string,
    signal?: AbortSignal,
  ): Promise<DownloadResult> {
    const entry = byLang.get(lang);
    if (!entry) return Promise.resolve("failed");

    const running = entry.download;
    if (running) {
      link(running, signal);
      return running.promise;
    }
    if (signal?.aborted) return Promise.resolve("aborted");
    if (entry.state === "installed") return Promise.resolve("installed");
    return startDownload(entry, signal).promise;
  }

  async function remove(lang: string): Promise<void> {
    const entry = byLang.get(lang);
    if (!entry) return;

    const running = entry.download;
    if (running) {
      // Whatever the download was going to fall back to, it is gone now.
      running.fallback = "absent";
      running.controller.abort();
    }
    entry.epoch += 1;
    // The download is waited for inside the deletion, so anything its last
    // write put in is deleted too. A download started after this point
    // waits for the deletion instead, and keeps its own state.
    const purged = purge(entry, running?.promise);
    if (!running) setStatus(entry, "absent", 0);
    await purged;
    if (!entry.download) setStatus(entry, "absent", 0);
  }

  async function refresh(): Promise<void> {
    const epochs = entries.map((entry) => entry.epoch);
    let cache: Cache | undefined;
    let requests: readonly Request[] = [];
    try {
      cache = await openCache();
      requests = await cache.keys();
    } catch {
      // A cache that cannot be read holds no packs.
      cache = undefined;
      requests = [];
    }
    const stored = new Set<string>();
    for (const request of requests) stored.add(cacheKey(request.url));

    const sweeps: Promise<void>[] = [];
    for (const [index, entry] of entries.entries()) {
      // A download, removal or failed load that ran meanwhile knows better
      // than a listing taken before it. This is also what keeps the files
      // of a running download from being taken for leftovers.
      if (entry.download || entry.purge || entry.epoch !== epochs[index]) {
        continue;
      }
      const complete = isComplete(entry, stored);
      if (
        !complete &&
        entry.files.some(({ url }) => stored.has(cacheKey(url)))
      ) {
        // Part of a pack: what a tab closed in the middle of a download
        // left behind, or what is left after something else deleted a
        // file. Nothing will ever read these. The deletion is queued here,
        // in the same step that found no download, so a download started
        // from now on waits for it instead of losing its files to it.
        entry.epoch += 1;
        sweeps.push(purge(entry));
      }
      setStatus(entry, complete ? "installed" : "absent", complete ? 1 : 0);
    }

    // Entries no file of this manifest is stored under, such as the files
    // of an earlier pack version. No download writes to these keys, so
    // there is nothing to wait for.
    if (cache) {
      for (const request of requests) {
        if (known.has(cacheKey(request.url))) continue;
        try {
          await cache.delete(request);
        } catch {
          // Keep going: it is tried again on the next refresh.
        }
      }
    }
    await Promise.all(sweeps);
  }

  function statuses(): readonly PackStatus[] {
    return entries.map((entry) => ({
      lang: entry.pack.lang,
      state: entry.state,
      bytes: entry.totalBytes,
      progress: entry.progress,
    }));
  }

  function installedLanguages(): readonly string[] {
    return entries
      .filter(
        (entry) =>
          entry.state === "installed" && entry.pack.lang !== PIVOT_LANGUAGE,
      )
      .map((entry) => entry.pack.lang);
  }

  async function loadDirection(
    from: string,
    to: string,
  ): Promise<ModelBuffers | null> {
    const found = byDirection.get(`${from}>${to}`);
    if (!found) return null;
    const { entry, direction } = found;
    if (entry.state !== "installed") return null;

    const epoch = entry.epoch;
    const loaded: Partial<Record<PackFileKind, ArrayBuffer>> = {};
    let intact = true;
    try {
      const cache = await openCache();
      for (const file of direction.files) {
        const hit = await cache.match(urlOf(file));
        if (!hit) {
          intact = false;
          break;
        }
        const bytes = await hit.arrayBuffer();
        if (
          bytes.byteLength !== file.bytes ||
          (await sha256(bytes)) !== file.sha256
        ) {
          intact = false;
          break;
        }
        loaded[file.kind] = bytes;
      }
    } catch {
      // Storage that could not be read, or a hash that could not be
      // computed, says nothing about the bytes. Only an entry that is
      // missing or does not match is evidence against the pack, so nothing
      // is handed out and the pack is kept: deleting 74 MB over a passing
      // storage error would make the user download it again for nothing.
      return null;
    }

    // Removed or replaced while this was reading: what was read says
    // nothing about the pack as it is now, so hand out nothing and leave
    // the newer state alone.
    if (entry.epoch !== epoch) return null;

    const { model, lex, vocab } = loaded;
    if (intact && model && lex && vocab) return { model, lex, vocab };

    // One bad file condemns the whole pack: the two directions are only
    // offered together, and a pack that failed once is not trusted in part.
    entry.epoch += 1;
    const purged = purge(entry);
    setStatus(entry, "needs-redownload", 0);
    await purged;
    return null;
  }

  return {
    refresh,
    statuses,
    installedLanguages,
    offeredLanguages: () => offered,
    loadDirection,
    download,
    remove,
  };
}
