'use client';

/**
 * SyncManager — FE-070 / FE-122: Offline-first storage engine with vector-clock
 * conflict tracking, automated two-way sync, and debounced Y.Doc persistence.
 *
 * Design decisions:
 * - Vector clocks (one entry per device/tab) give us a partial ordering of
 *   mutations richer than a single Lamport counter. The Lamport tick is
 *   also maintained so callers that only need total-order comparison can use
 *   it without understanding the full vector.
 * - Every code-editor mutation is stored in the `code_mutations` IDB object
 *   store (inside the `web3-student-lab-sync` database) with its vector clock
 *   snapshot. On reconnect, `twoWaySync` fetches the server's view, compares
 *   clocks, and surfaces genuine conflicts rather than silently overwriting
 *   either side.
 * - Y.Doc snapshots are persisted as raw binary `Uint8Array` updates in the
 *   `ydoc_snapshots` store of `web3-student-lab-sync` (with legacy CSV
 *   metadata fallback on read), debounced by 300ms and flushed on `pagehide`
 *   / `visibilitychange` so typing never stalls on serialization.
 * - Conflict resolution is intentionally left to the caller (via the
 *   `onConflict` callback) so the UI can show an interactive diff modal.
 */

import * as Y from 'yjs';
import { DatabaseManager } from '@/lib/storage/DatabaseManager';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Lamport clock value: an integer >= 0, monotonically increasing. */
export type LamportTimestamp = number;

/**
 * Vector clock: maps each device/tab identifier to its last known Lamport
 * tick. A missing entry is equivalent to 0.
 */
export type VectorClock = Record<string, LamportTimestamp>;

export type SyncState = 'idle' | 'syncing' | 'offline' | 'conflict' | 'error';

/** A single code-editor mutation persisted offline. */
export interface CodeMutation {
  /** Stable ID for this mutation. */
  id: string;
  /** File / exercise path this mutation belongs to. */
  path: string;
  /** Full content after the mutation (last-write wins within one device). */
  content: string;
  /** Lamport timestamp at the time of the mutation. */
  lamport: LamportTimestamp;
  /** Full vector clock snapshot at the time of the mutation. */
  vectorClock: VectorClock;
  /** Wall-clock creation time (ms since epoch). */
  createdAt: number;
  /** True while not yet acknowledged by the server. */
  pending: boolean;
}

/** A conflict surfaced during two-way sync. */
export interface SyncConflict {
  /** The path that has diverged. */
  path: string;
  /** The local (pending) version. */
  local: CodeMutation;
  /** The remote (server) version. */
  remote: RemoteSnapshot;
}

/** Snapshot returned by the backend for a single path. */
export interface RemoteSnapshot {
  path: string;
  content: string;
  lamport: LamportTimestamp;
  vectorClock: VectorClock;
  updatedAt: number;
}

/** Minimal adapter the SyncManager uses to talk to the backend. */
export interface SyncBackendAdapter {
  /**
   * Fetch the server's current snapshot for each path in `paths`.
   * Returns one entry per path that exists server-side.
   */
  fetchSnapshots(paths: string[]): Promise<RemoteSnapshot[]>;
  /**
   * Push a resolved mutation to the server.
   * The server should echo back its updated snapshot (or throw on conflict).
   */
  pushMutation(mutation: CodeMutation): Promise<RemoteSnapshot>;
}

export interface YDocPersistenceOptions {
  debounceMs?: number;
}

export interface YDocPersistenceController {
  flush: () => Promise<void>;
  dispose: () => void;
}

interface YDocSnapshotRecord {
  id: string;
  snapshot: Uint8Array;
  updatedAt: number;
}

// ---------------------------------------------------------------------------
// IndexedDB store & metadata constants
// ---------------------------------------------------------------------------

const MUTATIONS_STORE = 'code_mutations';
const YDOC_SNAPSHOTS_STORE = 'ydoc_snapshots';
const SYNC_DB_VERSION = 2;
const DEFAULT_YDOC_DEBOUNCE_MS = 300;

const VECTOR_CLOCK_META_KEY = 'sync:vector-clock';
const LAMPORT_META_KEY = 'sync:lamport';
const DEVICE_ID_META_KEY = 'sync:device-id';

// ---------------------------------------------------------------------------
// SyncManager
// ---------------------------------------------------------------------------

export class SyncManager {
  private dbManager: DatabaseManager;
  private adapter: SyncBackendAdapter | null = null;
  private state: SyncState = 'idle';
  private listeners = new Set<(state: SyncState) => void>();
  private conflictListeners = new Set<(conflicts: SyncConflict[]) => void>();

  /** Cached device ID (stable per browser profile). */
  private _deviceId: string | null = null;

  /**
   * Unique suffix for the mutations IDB instance. Allows tests to create
   * isolated managers without shared IDB state.
   */
  private readonly _dbSuffix: string;

  constructor(dbManager: DatabaseManager, dbSuffix?: string) {
    this.dbManager = dbManager;
    this._dbSuffix = dbSuffix ?? '';
  }

  // -------------------------------------------------------------------------
  // Adapter registration
  // -------------------------------------------------------------------------

  /** Attach a backend adapter; required before twoWaySync is called. */
  setAdapter(adapter: SyncBackendAdapter): void {
    this.adapter = adapter;
  }

  // -------------------------------------------------------------------------
  // State management
  // -------------------------------------------------------------------------

  subscribe(listener: (state: SyncState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => this.listeners.delete(listener);
  }

  onConflict(listener: (conflicts: SyncConflict[]) => void): () => void {
    this.conflictListeners.add(listener);
    return () => this.conflictListeners.delete(listener);
  }

  getState(): SyncState {
    return this.state;
  }

  private setState(next: SyncState): void {
    if (this.state === next) return;
    this.state = next;
    this.listeners.forEach((l) => l(next));
  }

  // -------------------------------------------------------------------------
  // Device / clock identity
  // -------------------------------------------------------------------------

  async getDeviceId(): Promise<string> {
    if (this._deviceId) return this._deviceId;
    const stored = await this.dbManager.getMetadata(DEVICE_ID_META_KEY);
    if (stored?.value) {
      this._deviceId = stored.value;
      return this._deviceId;
    }
    const id = generateId();
    await this.dbManager.setMetadata(DEVICE_ID_META_KEY, id);
    this._deviceId = id;
    return id;
  }

  async getLamport(): Promise<LamportTimestamp> {
    const stored = await this.dbManager.getMetadata(LAMPORT_META_KEY);
    return stored ? parseInt(stored.value, 10) : 0;
  }

  private async setLamport(tick: LamportTimestamp): Promise<void> {
    await this.dbManager.setMetadata(LAMPORT_META_KEY, String(tick));
  }

  async getVectorClock(): Promise<VectorClock> {
    const stored = await this.dbManager.getMetadata(VECTOR_CLOCK_META_KEY);
    if (!stored?.value) return {};
    try {
      return JSON.parse(stored.value) as VectorClock;
    } catch {
      return {};
    }
  }

  private async setVectorClock(vc: VectorClock): Promise<void> {
    await this.dbManager.setMetadata(VECTOR_CLOCK_META_KEY, JSON.stringify(vc));
  }

  /**
   * Advance local Lamport counter and vector clock entry for this device,
   * returning the updated values.
   */
  async tickClock(): Promise<{ lamport: LamportTimestamp; vectorClock: VectorClock }> {
    const deviceId = await this.getDeviceId();
    const lamport = (await this.getLamport()) + 1;
    const vc = await this.getVectorClock();
    vc[deviceId] = lamport;
    await Promise.all([this.setLamport(lamport), this.setVectorClock(vc)]);
    return { lamport, vectorClock: { ...vc } };
  }

  /**
   * Merge a remote vector clock into the local one (take component-wise max),
   * then advance the local entry. Used when receiving remote updates.
   */
  async mergeClock(remote: VectorClock): Promise<VectorClock> {
    const deviceId = await this.getDeviceId();
    const local = await this.getVectorClock();
    const merged: VectorClock = { ...local };
    for (const [id, tick] of Object.entries(remote)) {
      merged[id] = Math.max(merged[id] ?? 0, tick);
    }
    merged[deviceId] = (merged[deviceId] ?? 0) + 1;
    await this.setVectorClock(merged);

    const maxRemote = Math.max(0, ...Object.values(remote));
    const localLamport = await this.getLamport();
    const newLamport = Math.max(localLamport, maxRemote) + 1;
    await this.setLamport(newLamport);
    return { ...merged };
  }

  // -------------------------------------------------------------------------
  // Mutation persistence (IndexedDB via web3-student-lab-sync)
  // -------------------------------------------------------------------------

  /**
   * Persist a code-editor mutation. Automatically ticks the vector clock.
   * Returns the stored mutation record.
   */
  async recordMutation(path: string, content: string): Promise<CodeMutation> {
    const { lamport, vectorClock } = await this.tickClock();
    const mutation: CodeMutation = {
      id: generateId(),
      path,
      content,
      lamport,
      vectorClock,
      createdAt: Date.now(),
      pending: true,
    };
    await this.writeMutation(mutation);
    return mutation;
  }

  async getPendingMutations(): Promise<CodeMutation[]> {
    const all = await this.readAllMutations();
    return all.filter((m) => m.pending);
  }

  async getAllMutations(): Promise<CodeMutation[]> {
    return this.readAllMutations();
  }

  async markMutationSynced(id: string): Promise<void> {
    const all = await this.readAllMutations();
    const mutation = all.find((m) => m.id === id);
    if (!mutation) return;
    await this.writeMutation({ ...mutation, pending: false });
  }

  async deleteMutation(id: string): Promise<void> {
    const db = await this.openMutationDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(MUTATIONS_STORE, 'readwrite');
      const req = tx.objectStore(MUTATIONS_STORE).delete(id);
      req.onerror = () => reject(req.error ?? new Error(`Failed to delete mutation ${id}`));
      tx.onabort = () => reject(tx.error ?? new Error(`Transaction aborted deleting ${id}`));
      tx.oncomplete = () => resolve();
    });
  }

  // -------------------------------------------------------------------------
  // Two-way sync
  // -------------------------------------------------------------------------

  /**
   * Pull remote snapshots for every pending path, compare vector clocks,
   * push non-conflicting mutations, and surface conflicts to listeners.
   *
   * Returns `true` when sync completed without unresolved conflicts.
   */
  async twoWaySync(): Promise<boolean> {
    if (typeof window !== 'undefined' && !navigator.onLine) {
      this.setState('offline');
      return false;
    }
    if (!this.adapter) {
      return false;
    }

    this.setState('syncing');

    try {
      const pending = await this.getPendingMutations();
      if (pending.length === 0) {
        this.setState('idle');
        return true;
      }

      const latestByPath = new Map<string, CodeMutation>();
      for (const m of pending) {
        const existing = latestByPath.get(m.path);
        if (!existing || m.lamport > existing.lamport) {
          latestByPath.set(m.path, m);
        }
      }

      const paths = Array.from(latestByPath.keys());
      const remoteSnapshots = await this.adapter.fetchSnapshots(paths);
      const remoteByPath = new Map(remoteSnapshots.map((s) => [s.path, s]));

      const conflicts: SyncConflict[] = [];

      for (const [path, local] of Array.from(latestByPath.entries())) {
        const remote = remoteByPath.get(path);

        if (!remote) {
          const pushed = await this.adapter.pushMutation(local);
          await this.mergeClock(pushed.vectorClock);
          await this.markMutationSynced(local.id);
          continue;
        }

        const relation = compareVectorClocks(local.vectorClock, remote.vectorClock);

        if (relation === 'after' || relation === 'equal') {
          const pushed = await this.adapter.pushMutation(local);
          await this.mergeClock(pushed.vectorClock);
          await this.markMutationSynced(local.id);
        } else if (relation === 'before') {
          await this.mergeClock(remote.vectorClock);
          await this.markMutationSynced(local.id);
        } else {
          conflicts.push({ path, local, remote });
        }
      }

      if (conflicts.length > 0) {
        this.setState('conflict');
        this.conflictListeners.forEach((l) => l(conflicts));
        return false;
      }

      this.setState('idle');
      return true;
    } catch (err) {
      console.error('[SyncManager] twoWaySync error:', err);
      this.setState('error');
      return false;
    }
  }

  /**
   * Resolve a conflict by picking a side or providing merged content.
   * Pushes the resolution to the server.
   */
  async resolveConflict(
    conflict: SyncConflict,
    resolution: 'mine' | 'theirs' | 'merged',
    mergedContent?: string,
  ): Promise<void> {
    if (!this.adapter) return;

    const content =
      resolution === 'mine'
        ? conflict.local.content
        : resolution === 'theirs'
          ? conflict.remote.content
          : (mergedContent ?? conflict.local.content);

    const { lamport, vectorClock } = await this.tickClock();
    const resolved: CodeMutation = {
      ...conflict.local,
      id: generateId(),
      content,
      lamport,
      vectorClock,
      createdAt: Date.now(),
      pending: true,
    };

    await this.writeMutation(resolved);
    try {
      const pushed = await this.adapter.pushMutation(resolved);
      await this.mergeClock(pushed.vectorClock);
      await this.markMutationSynced(resolved.id);
      await this.markMutationSynced(conflict.local.id);
    } catch (err) {
      console.error('[SyncManager] resolveConflict push error:', err);
      this.setState('error');
    }

    const remaining = await this.getPendingMutations();
    if (remaining.length === 0) {
      this.setState('idle');
    }
  }

  // -------------------------------------------------------------------------
  // Legacy pending-change tracking (kept for backward compat with old API)
  // -------------------------------------------------------------------------

  private readonly PENDING_KEY = 'storage:pending-changes';

  trackPendingChange(changeId: string): void {
    const pending = this.getPendingChangeIds();
    if (!pending.includes(changeId)) {
      this.setPendingChangeIds([...pending, changeId]);
    }
  }

  resolvePendingChange(changeId: string): void {
    this.setPendingChangeIds(this.getPendingChangeIds().filter((id) => id !== changeId));
  }

  getPendingChangeIds(): string[] {
    if (typeof window === 'undefined') return [];
    try {
      const raw = window.localStorage.getItem(this.PENDING_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw) as string[];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  private setPendingChangeIds(ids: string[]): void {
    if (typeof window === 'undefined') return;
    window.localStorage.setItem(this.PENDING_KEY, JSON.stringify(ids));
  }

  getPendingChanges(): string[] {
    return this.getPendingChangeIds();
  }

  // -------------------------------------------------------------------------
  // Yjs binary persistence (debounced Uint8Array + pagehide flush)
  // -------------------------------------------------------------------------

  attachYDocPersistence(
    doc: Y.Doc,
    storageKey: string,
    options: YDocPersistenceOptions = {},
  ): YDocPersistenceController {
    const debounceMs = options.debounceMs ?? DEFAULT_YDOC_DEBOUNCE_MS;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;
    let queue: Promise<void> = Promise.resolve();

    const clearPendingTimer = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const persistSnapshot = async (): Promise<void> => {
      const snapshot = Y.encodeStateAsUpdate(doc);
      try {
        await this.writeYDocSnapshot(storageKey, snapshot);
      } catch {
        this.setState('error');
      }
    };

    const flush = async (): Promise<void> => {
      clearPendingTimer();
      if (disposed) return;
      queue = queue.catch(() => undefined).then(persistSnapshot);
      await queue;
    };

    const schedulePersist = () => {
      if (disposed) return;
      clearPendingTimer();
      timer = setTimeout(() => {
        timer = null;
        void flush();
      }, debounceMs);
    };

    const onPageHide = () => {
      void flush();
    };

    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        void flush();
      }
    };

    doc.on('update', schedulePersist);

    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', onPageHide);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    const dispose = () => {
      if (disposed) return;
      disposed = true;
      clearPendingTimer();
      doc.off('update', schedulePersist);
      if (typeof window !== 'undefined') {
        window.removeEventListener('pagehide', onPageHide);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };

    return { flush, dispose };
  }

  async restoreYDoc(doc: Y.Doc, storageKey: string): Promise<void> {
    const record = await this.readYDocSnapshot(storageKey);
    if (record?.snapshot && record.snapshot.byteLength > 0) {
      Y.applyUpdate(doc, record.snapshot);
      return;
    }

    // Backward-compatible read path for legacy comma-separated metadata snapshots.
    const legacy = await this.dbManager.getMetadata(`ydoc:${storageKey}`);
    if (!legacy?.value) return;
    const bytes = new Uint8Array(
      legacy.value
        .split(',')
        .map((part) => Number(part.trim()))
        .filter((n) => Number.isFinite(n)),
    );
    if (bytes.length > 0) {
      Y.applyUpdate(doc, bytes);
    }
  }

  async syncPendingUploads(runUpload: (changeId: string) => Promise<void>): Promise<void> {
    if (typeof window !== 'undefined' && !navigator.onLine) {
      this.setState('offline');
      return;
    }
    this.setState('syncing');
    try {
      const pending = this.getPendingChangeIds();
      for (const changeId of pending) {
        await runUpload(changeId);
        this.resolvePendingChange(changeId);
      }
      this.setState('idle');
    } catch {
      this.setState('error');
    }
  }

  // -------------------------------------------------------------------------
  // Private IDB helpers for the sync database
  // -------------------------------------------------------------------------

  private mutationDbPromise: Promise<IDBDatabase> | null = null;

  private openMutationDb(): Promise<IDBDatabase> {
    if (this.mutationDbPromise) return this.mutationDbPromise;
    this.mutationDbPromise = new Promise((resolve, reject) => {
      const dbName = this._dbSuffix
        ? `web3-student-lab-sync-${this._dbSuffix}`
        : 'web3-student-lab-sync';
      const req = indexedDB.open(dbName, SYNC_DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(MUTATIONS_STORE)) {
          const store = db.createObjectStore(MUTATIONS_STORE, { keyPath: 'id' });
          store.createIndex('path', 'path', { unique: false });
          store.createIndex('pending', 'pending', { unique: false });
          store.createIndex('lamport', 'lamport', { unique: false });
        }
        if (!db.objectStoreNames.contains(YDOC_SNAPSHOTS_STORE)) {
          db.createObjectStore(YDOC_SNAPSHOTS_STORE, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error('Failed to open sync IDB'));
    });
    return this.mutationDbPromise;
  }

  private async writeMutation(mutation: CodeMutation): Promise<void> {
    const db = await this.openMutationDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(MUTATIONS_STORE, 'readwrite');
      const req = tx.objectStore(MUTATIONS_STORE).put(mutation);
      req.onerror = () => reject(req.error ?? new Error('Failed to write mutation'));
      tx.onabort = () => reject(tx.error ?? new Error('Mutation transaction aborted'));
      tx.oncomplete = () => resolve();
    });
  }

  private async readAllMutations(): Promise<CodeMutation[]> {
    const db = await this.openMutationDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(MUTATIONS_STORE, 'readonly');
      const req = tx.objectStore(MUTATIONS_STORE).getAll();
      req.onsuccess = () => resolve((req.result as CodeMutation[]) ?? []);
      req.onerror = () => reject(req.error ?? new Error('Failed to read mutations'));
    });
  }

  private async writeYDocSnapshot(id: string, snapshot: Uint8Array): Promise<void> {
    const db = await this.openMutationDb();
    const record: YDocSnapshotRecord = {
      id,
      snapshot,
      updatedAt: Date.now(),
    };
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(YDOC_SNAPSHOTS_STORE, 'readwrite');
      const req = tx.objectStore(YDOC_SNAPSHOTS_STORE).put(record);
      req.onerror = () => reject(req.error ?? new Error(`Failed to persist Y.Doc ${id}`));
      tx.onabort = () => reject(tx.error ?? new Error(`Y.Doc transaction aborted for ${id}`));
      tx.oncomplete = () => resolve();
    });
  }

  private async readYDocSnapshot(id: string): Promise<YDocSnapshotRecord | undefined> {
    const db = await this.openMutationDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(YDOC_SNAPSHOTS_STORE, 'readonly');
      const req = tx.objectStore(YDOC_SNAPSHOTS_STORE).get(id);
      req.onsuccess = () => resolve(req.result as YDocSnapshotRecord | undefined);
      req.onerror = () => reject(req.error ?? new Error(`Failed to read Y.Doc ${id}`));
    });
  }
}

// ---------------------------------------------------------------------------
// Utility: vector clock comparison
// ---------------------------------------------------------------------------

type ClockRelation = 'before' | 'after' | 'equal' | 'concurrent';

/**
 * Compare two vector clocks.
 *
 * Returns:
 *   'before'     - a happened-before b: every component of a <= b, at least one strictly less
 *   'after'      - a happened-after  b: every component of a >= b, at least one strictly greater
 *   'equal'      - all components identical
 *   'concurrent' - neither dominates (genuine conflict)
 */
export function compareVectorClocks(a: VectorClock, b: VectorClock): ClockRelation {
  const keys = Array.from(new Set([...Object.keys(a), ...Object.keys(b)]));
  let aGe = true;
  let bGe = true;

  for (const key of keys) {
    const av = a[key] ?? 0;
    const bv = b[key] ?? 0;
    if (av < bv) aGe = false;
    if (bv < av) bGe = false;
  }

  if (aGe && bGe) return 'equal';
  if (aGe) return 'after';
  if (bGe) return 'before';
  return 'concurrent';
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function generateId(): string {
  return crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

// ---------------------------------------------------------------------------
// Singleton
// ---------------------------------------------------------------------------

let _singleton: SyncManager | null = null;

export function getSyncManager(): SyncManager {
  if (!_singleton) {
    _singleton = new SyncManager(new DatabaseManager());
  }
  return _singleton;
}
