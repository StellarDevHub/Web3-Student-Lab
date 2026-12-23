const DB_NAME = 'web3-student-lab-websocket';
const DB_VERSION = 1;
const STORE_NAME = 'mutations';

export interface QueuedWebSocketMutation {
  id: string;
  url: string;
  userId: string;
  type: string;
  payload: string;
  createdAt: number;
}

let database: Promise<IDBDatabase> | null = null;

function openDatabase(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('IndexedDB is unavailable; offline messages cannot be saved.'));
  }

  if (!database) {
    database = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
          store.createIndex('createdAt', 'createdAt');
        }
      };
      request.onsuccess = () => {
        request.result.onversionchange = () => {
          request.result.close();
          database = null;
        };
        resolve(request.result);
      };
      request.onerror = () => {
        database = null;
        reject(request.error ?? new Error('Failed to open the offline message queue.'));
      };
    });
  }

  return database;
}

export function authenticatedUserId(token: string): string {
  try {
    const encodedPayload = token.split('.')[1];
    if (!encodedPayload) throw new Error('missing JWT payload');
    const base64 = encodedPayload.replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '='))) as {
      userId?: unknown;
      sub?: unknown;
    };
    const userId =
      typeof payload.userId === 'string'
        ? payload.userId
        : typeof payload.sub === 'string'
          ? payload.sub
          : null;
    if (!userId) throw new Error('missing user identity');
    return userId;
  } catch {
    throw new Error('Cannot safely queue a message without an authenticated user identity.');
  }
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error('Offline message queue request failed.'));
  });
}

export async function listQueuedMutations(
  url: string,
  userId: string
): Promise<QueuedWebSocketMutation[]> {
  const db = await openDatabase();
  const tx = db.transaction(STORE_NAME, 'readonly');
  const items = await requestResult(
    tx.objectStore(STORE_NAME).getAll() as IDBRequest<QueuedWebSocketMutation[]>
  );
  return items
    .filter((item) => item.url === url && item.userId === userId)
    .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
}

export async function enqueueMutation(
  mutation: Omit<QueuedWebSocketMutation, 'id' | 'createdAt'>
): Promise<void> {
  const db = await openDatabase();
  const item: QueuedWebSocketMutation = {
    ...mutation,
    id: globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    createdAt: Date.now(),
  };
  const tx = db.transaction(STORE_NAME, 'readwrite');
  tx.objectStore(STORE_NAME).add(item);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('Failed to persist an offline message.'));
    tx.onabort = () => reject(tx.error ?? new Error('Offline message persistence was aborted.'));
  });
}

export async function removeQueuedMutation(id: string): Promise<void> {
  const db = await openDatabase();
  const tx = db.transaction(STORE_NAME, 'readwrite');
  tx.objectStore(STORE_NAME).delete(id);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () =>
      reject(tx.error ?? new Error('Failed to remove a delivered offline message.'));
    tx.onabort = () => reject(tx.error ?? new Error('Removing an offline message was aborted.'));
  });
}
