const MAX_SUBSCRIBER_QUEUE_SIZE = 32;

type Subscriber = (payload: unknown) => void;

export class PubSub {
  private readonly events = new Map<string, Set<Subscriber>>();

  publish(topic: string, payload: unknown): void {
    const subscribers = this.events.get(topic);
    if (!subscribers) return;
    for (const subscriber of [...subscribers]) {
      subscriber(payload);
    }
  }

  subscribe(topic: string): AsyncIterableIterator<unknown> {
    const subscribers = this.events.get(topic) ?? new Set<Subscriber>();
    this.events.set(topic, subscribers);

    const queue: unknown[] = [];
    let closed = false;
    let resolveNext: ((result: IteratorResult<unknown>) => void) | null = null;
    let rejectNext: ((error: unknown) => void) | null = null;
    let pendingNext: Promise<IteratorResult<unknown>> | null = null;

    const cleanup = (pendingError?: unknown) => {
      if (closed) return;
      closed = true;
      subscribers.delete(push);
      if (subscribers.size === 0) {
        this.events.delete(topic);
      }
      queue.length = 0;
      if (pendingError === undefined) {
        resolveNext?.({ value: undefined, done: true });
      } else {
        rejectNext?.(pendingError);
      }
      resolveNext = null;
      rejectNext = null;
      pendingNext = null;
    };

    const push: Subscriber = (payload) => {
      if (closed) return;
      if (resolveNext) {
        const resolve = resolveNext;
        resolveNext = null;
        rejectNext = null;
        pendingNext = null;
        resolve({ value: payload, done: false });
        return;
      }
      if (queue.length === MAX_SUBSCRIBER_QUEUE_SIZE) {
        queue.shift();
      }
      queue.push(payload);
    };

    subscribers.add(push);

    const iterator: AsyncIterableIterator<unknown> = {
      next: () => {
        if (queue.length > 0) {
          return Promise.resolve({ value: queue.shift(), done: false });
        }
        if (closed) {
          return Promise.resolve({ value: undefined, done: true });
        }
        if (pendingNext) return pendingNext;
        pendingNext = new Promise((resolve, reject) => {
          resolveNext = resolve;
          rejectNext = reject;
        });
        return pendingNext;
      },
      return: async () => {
        cleanup();
        return { value: undefined, done: true };
      },
      throw: async (error?: unknown) => {
        cleanup(error);
        return Promise.reject(error);
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    };

    return iterator;
  }
}
