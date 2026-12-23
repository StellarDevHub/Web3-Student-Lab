import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ResilientWebSocketClient, type SocketFactory } from '../client';

class MockSocket {
  connected = false;
  auth: Record<string, unknown> = {};
  connectCalls = 0;
  emitted: Array<[string, unknown]> = [];
  private handlers = new Map<string, Array<(...args: unknown[]) => void>>();
  private anyHandler: ((event: string, ...args: unknown[]) => void) | null = null;

  on(event: string, handler: (...args: unknown[]) => void) {
    const handlers = this.handlers.get(event) ?? [];
    handlers.push(handler);
    this.handlers.set(event, handlers);
    return this;
  }

  off(event: string) {
    this.handlers.delete(event);
    return this;
  }

  onAny(handler: (event: string, ...args: unknown[]) => void) {
    this.anyHandler = handler;
    return this;
  }

  offAny() {
    this.anyHandler = null;
    return this;
  }

  emit(event: string, ...args: unknown[]) {
    this.emitted.push([event, ...args]);
    return this;
  }

  connect() {
    this.connectCalls++;
    return this;
  }

  disconnect() {
    this.connected = false;
    return this;
  }

  trigger(event: string, ...args: unknown[]) {
    if (event === 'connect') this.connected = true;
    if (event === 'disconnect') this.connected = false;
    for (const handler of this.handlers.get(event) ?? []) handler(...args);
    if (event !== 'connect' && event !== 'disconnect' && event !== 'connect_error') {
      this.anyHandler?.(event, ...args);
    }
  }
}

function jwt(userId: string): string {
  const payload = btoa(JSON.stringify({ userId }));
  return `header.${payload}.signature`;
}

function makeClient(
  url: string,
  socket: MockSocket,
  options: { baseReconnectDelayMs?: number; maxReconnectDelayMs?: number } = {}
) {
  const factory: SocketFactory = () => socket as never;
  return new ResilientWebSocketClient(
    {
      url,
      token: jwt('student-1'),
      ...options,
    },
    factory
  );
}

async function waitForQueueCount(client: ResilientWebSocketClient, count: number) {
  await vi.waitFor(() => {
    const state = client.getState();
    if (state.lastError) throw new Error(`Queue operation failed: ${state.lastError}`);
    expect(state.bufferedCount).toBe(count);
  });
}

afterEach(() => {
  vi.useRealTimers();
});

beforeEach(() => {
  vi.useRealTimers();
});

describe('ResilientWebSocketClient', () => {
  it('uses capped exponential backoff with full jitter between failures', () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const socket = new MockSocket();
    const client = makeClient('https://ws.example.test', socket, {
      baseReconnectDelayMs: 1_000,
      maxReconnectDelayMs: 30_000,
    });

    client.connect();
    socket.trigger('connect_error', new Error('offline'));
    expect(client.getState().attempts).toBe(1);
    for (const [index, delay] of [500, 1_000, 2_000, 4_000, 8_000].entries()) {
      vi.advanceTimersByTime(delay - 1);
      expect(socket.connectCalls).toBe(index + 1);
      vi.advanceTimersByTime(1);
      expect(socket.connectCalls).toBe(index + 2);
      socket.trigger('connect_error', new Error('still offline'));
    }

    expect(client.getState().attempts).toBe(6);
    vi.advanceTimersByTime(14_999);
    expect(socket.connectCalls).toBe(6);
    vi.advanceTimersByTime(1);
    expect(socket.connectCalls).toBe(7);

    client.disconnect();
  });

  it('restores subscriptions once and flushes offline mutations in order after authentication', async () => {
    const socket = new MockSocket();
    const client = makeClient(`https://ws.example.test/${crypto.randomUUID()}`, socket);
    client.subscribe('room:students');
    client.connect();
    socket.trigger('connect');
    expect(socket.emitted.filter(([event]) => event === 'subscribe')).toHaveLength(1);

    socket.trigger('disconnect', 'transport close');
    expect(client.send('chat:message', { text: 'first' })).toBe(false);
    expect(client.send('review:comment', { text: 'second' })).toBe(false);

    await waitForQueueCount(client, 2);
    socket.trigger('connect');
    await waitForQueueCount(client, 0);

    const sentMutations = socket.emitted.filter(([event]) =>
      ['chat:message', 'review:comment'].includes(event)
    );
    expect(sentMutations).toEqual([
      ['chat:message', { text: 'first' }],
      ['review:comment', { text: 'second' }],
    ]);
    expect(socket.emitted.filter(([event]) => event === 'subscribe')).toHaveLength(2);

    client.disconnect();
  });

  it('keeps queued mutations in IndexedDB across client instances', async () => {
    const url = `https://ws.example.test/${crypto.randomUUID()}`;
    const disconnectedSocket = new MockSocket();
    const firstClient = makeClient(url, disconnectedSocket);
    firstClient.send('chat:message', { text: 'survives reload' });
    await waitForQueueCount(firstClient, 1);

    const connectedSocket = new MockSocket();
    const restoredClient = makeClient(url, connectedSocket);
    restoredClient.connect();
    connectedSocket.trigger('connect');
    await vi.waitFor(() =>
      expect(connectedSocket.emitted).toContainEqual(['chat:message', { text: 'survives reload' }])
    );
    await waitForQueueCount(restoredClient, 0);

    expect(connectedSocket.emitted).toContainEqual(['chat:message', { text: 'survives reload' }]);
    restoredClient.disconnect();
  });

  it('does not queue a disconnected mutation across a user identity change', async () => {
    const url = `https://ws.example.test/${crypto.randomUUID()}`;
    const socket = new MockSocket();
    const client = makeClient(url, socket);
    client.send('chat:message', { text: 'private' });
    await waitForQueueCount(client, 1);

    client.setToken(jwt('student-2'));
    await waitForQueueCount(client, 0);
    client.connect();
    socket.trigger('connect');
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(socket.emitted.some(([event]) => event === 'chat:message')).toBe(false);
    client.disconnect();
  });
});
