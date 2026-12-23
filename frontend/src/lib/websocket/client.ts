import { io, type Socket } from 'socket.io-client';

import {
  authenticatedUserId,
  enqueueMutation,
  listQueuedMutations,
  removeQueuedMutation,
} from './offlineMutationQueue';
import type {
  ConnectionStatus,
  ErrorHandler,
  MessageHandler,
  QueueHandler,
  StatusHandler,
  Subscription,
  WebSocketClientOptions,
  WebSocketClientState,
  WebSocketMessage,
} from './types';

export type SocketFactory = (
  url: string,
  options: { autoConnect: false; reconnection: false; auth: { token: string } }
) => Socket;

const DEFAULT_RECONNECT_BASE_DELAY = 1_000;
const DEFAULT_RECONNECT_MAX_DELAY = 30_000;
const DEFAULT_MAX_RECONNECT_ATTEMPTS = Number.POSITIVE_INFINITY;
const DEFAULT_MAX_BUFFER_SIZE = 1_000;

export class ResilientWebSocketClient {
  private readonly statusHandlers = new Set<StatusHandler>();
  private readonly messageHandlers = new Set<MessageHandler>();
  private readonly errorHandlers = new Set<ErrorHandler>();
  private readonly queueHandlers = new Set<QueueHandler>();
  private readonly subscriptions = new Map<string, Subscription>();
  private readonly subscriptionReferences = new Map<string, number>();
  private readonly options: Required<
    Pick<
      WebSocketClientOptions,
      'maxReconnectAttempts' | 'baseReconnectDelayMs' | 'maxReconnectDelayMs' | 'maxBufferSize'
    >
  > &
    WebSocketClientOptions;
  private socket: Socket | null = null;
  private status: ConnectionStatus = 'disconnected';
  private attempts = 0;
  private lastError: string | null = null;
  private bufferedCount = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private manualDisconnect = false;
  private flushPromise: Promise<void> | null = null;
  private persistTail: Promise<void> = Promise.resolve();
  private userId: string | null = null;
  private onlineListener: (() => void) | null = null;
  private offlineListener: (() => void) | null = null;

  constructor(
    options: WebSocketClientOptions = {},
    private readonly socketFactory: SocketFactory = (url, socketOptions) => io(url, socketOptions)
  ) {
    this.options = {
      maxReconnectAttempts: DEFAULT_MAX_RECONNECT_ATTEMPTS,
      baseReconnectDelayMs: DEFAULT_RECONNECT_BASE_DELAY,
      maxReconnectDelayMs: DEFAULT_RECONNECT_MAX_DELAY,
      maxBufferSize: DEFAULT_MAX_BUFFER_SIZE,
      ...options,
    };
    if (options.token) this.userId = authenticatedUserId(options.token);
  }

  getStatus(): ConnectionStatus {
    return this.status;
  }

  getBufferedCount(): number {
    return this.bufferedCount;
  }

  getState(): WebSocketClientState {
    return {
      status: this.status,
      attempts: this.attempts,
      bufferedCount: this.bufferedCount,
      lastError: this.lastError,
    };
  }

  refreshQueueCount(): void {
    void this.refreshBufferedCount();
  }

  onStatusChange(handler: StatusHandler): () => void {
    this.statusHandlers.add(handler);
    return () => this.statusHandlers.delete(handler);
  }

  onMessage(handler: MessageHandler): () => void {
    this.messageHandlers.add(handler);
    return () => this.messageHandlers.delete(handler);
  }

  onError(handler: ErrorHandler): () => void {
    this.errorHandlers.add(handler);
    return () => this.errorHandlers.delete(handler);
  }

  onQueueChange(handler: QueueHandler): () => void {
    this.queueHandlers.add(handler);
    return () => this.queueHandlers.delete(handler);
  }

  setToken(token: string | null): void {
    const nextUserId = token ? authenticatedUserId(token) : null;
    if (this.userId === nextUserId) {
      this.options.token = token;
      if (this.socket && token) this.socket.auth = { token };
      return;
    }

    const wasActive = !this.manualDisconnect && Boolean(this.socket);
    this.options.token = token;
    this.userId = nextUserId;
    void this.refreshBufferedCount();
    if (!this.socket) return;

    this.socket.disconnect();
    this.socket = null;
    this.clearReconnectTimer();
    this.attempts = 0;
    if (token && wasActive) this.connect();
    else this.setStatus('disconnected');
  }

  connect(): void {
    if (this.manualDisconnect) this.manualDisconnect = false;
    if (this.socket?.connected || this.status === 'connecting') {
      return;
    }
    if (!this.options.url || !this.options.token) {
      this.setStatus('disconnected');
      return;
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this.setStatus('disconnected');
      return;
    }

    this.clearReconnectTimer();
    this.installNetworkListeners();
    this.setStatus(this.attempts > 0 ? 'reconnecting' : 'connecting');

    const socket =
      this.socket ??
      this.socketFactory(this.options.url, {
        autoConnect: false,
        reconnection: false,
        auth: { token: this.options.token },
      });
    this.socket = socket;

    socket.off('connect');
    socket.off('disconnect');
    socket.off('connect_error');
    socket.offAny();
    socket.on('connect', () => {
      this.clearReconnectTimer();
      this.attempts = 0;
      this.setStatus('connected');
      this.lastError = null;
      this.restoreSubscriptions();
      void this.flushQueue();
    });
    socket.on('disconnect', (reason: string) => {
      if (this.manualDisconnect) return;
      this.setStatus('disconnected');
      if (reason !== 'io client disconnect') this.scheduleReconnect();
    });
    socket.on('connect_error', (error: Error) => {
      this.lastError = error.message;
      this.emitError(error);
      this.scheduleReconnect();
    });
    socket.onAny((type: string, ...args: unknown[]) => {
      const data = args[0];
      const payload =
        typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : undefined;
      const message: WebSocketMessage = {
        type,
        data,
        timestamp:
          typeof payload?.timestamp === 'string' ? payload.timestamp : new Date().toISOString(),
      };
      this.messageHandlers.forEach((handler) => handler(message));
    });

    socket.connect();
  }

  disconnect(): void {
    this.manualDisconnect = true;
    this.clearReconnectTimer();
    this.removeNetworkListeners();
    this.socket?.disconnect();
    this.socket = null;
    this.setStatus('disconnected');
  }

  send(type: string, data: unknown): boolean {
    if (!type.trim()) {
      this.emitError(new Error('WebSocket event type cannot be empty.'));
      return false;
    }
    if (this.socket?.connected && !this.flushPromise) {
      this.socket.emit(type, data);
      return true;
    }
    this.persistTail = this.persistTail.then(() => this.persistMutation(type, data));
    return false;
  }

  subscribe(channel: string, payload?: Record<string, unknown>): void {
    if (!channel || this.subscriptions.has(channel)) return;
    this.subscriptions.set(channel, { channel, payload });
    if (this.socket?.connected) this.socket.emit('subscribe', channel);
  }

  retainSubscription(channel: string, payload?: Record<string, unknown>): void {
    if (!channel) return;
    this.subscriptionReferences.set(channel, (this.subscriptionReferences.get(channel) ?? 0) + 1);
    this.subscribe(channel, payload);
  }

  releaseSubscription(channel: string): void {
    const references = this.subscriptionReferences.get(channel) ?? 0;
    if (references > 1) {
      this.subscriptionReferences.set(channel, references - 1);
      return;
    }
    this.subscriptionReferences.delete(channel);
    this.unsubscribe(channel);
  }

  unsubscribe(channel: string): void {
    this.subscriptionReferences.delete(channel);
    if (!this.subscriptions.delete(channel)) return;
    if (this.socket?.connected) this.socket.emit('unsubscribe', channel);
  }

  private async persistMutation(type: string, data: unknown): Promise<void> {
    if (!this.options.url || !this.userId || !this.options.token) {
      this.emitError(new Error('Sign in before queuing WebSocket messages for delivery.'));
      return;
    }

    try {
      const pending = await listQueuedMutations(this.options.url, this.userId);
      if (pending.length >= this.options.maxBufferSize) {
        throw new Error(
          `Offline message queue is full (${this.options.maxBufferSize}); reconnect before sending more.`
        );
      }
      const payload = JSON.stringify(data);
      if (payload === undefined)
        throw new Error('Offline messages must contain JSON-serializable data.');
      await enqueueMutation({
        url: this.options.url,
        userId: this.userId,
        type,
        payload,
      });
      this.bufferedCount = pending.length + 1;
      this.emitQueueChanged();
      if (this.socket?.connected) void this.flushQueue();
    } catch (error) {
      this.emitError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private scheduleReconnect(): void {
    if (this.manualDisconnect || this.reconnectTimer !== null) {
      return;
    }
    if (this.attempts >= this.options.maxReconnectAttempts) {
      this.setStatus('disconnected');
      return;
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this.setStatus('disconnected');
      return;
    }

    const attempt = this.attempts + 1;
    const ceiling = Math.min(
      this.options.baseReconnectDelayMs * 2 ** (attempt - 1),
      this.options.maxReconnectDelayMs
    );
    const delay = Math.floor(Math.random() * (ceiling + 1));
    this.attempts = attempt;
    this.setStatus('reconnecting');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private restoreSubscriptions(): void {
    for (const { channel } of this.subscriptions.values()) {
      this.socket?.emit('subscribe', channel);
    }
  }

  private flushQueue(): Promise<void> {
    if (this.flushPromise) return this.flushPromise;
    this.flushPromise = this.flushQueuedMutations().finally(() => {
      this.flushPromise = null;
      void this.refreshBufferedCount();
    });
    return this.flushPromise;
  }

  private async flushQueuedMutations(): Promise<void> {
    if (!this.options.url || !this.userId || !this.socket?.connected) return;
    try {
      while (this.socket?.connected) {
        const queued = await listQueuedMutations(this.options.url, this.userId);
        this.bufferedCount = queued.length;
        this.emitQueueChanged();
        if (queued.length === 0) return;
        for (const mutation of queued) {
          if (!this.socket?.connected || this.userId !== mutation.userId) return;
          this.socket.emit(mutation.type, JSON.parse(mutation.payload) as unknown);
          await removeQueuedMutation(mutation.id);
          this.bufferedCount = Math.max(0, this.bufferedCount - 1);
          this.emitQueueChanged();
        }
      }
    } catch (error) {
      this.emitError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private async refreshBufferedCount(): Promise<void> {
    if (!this.options.url || !this.userId) {
      this.bufferedCount = 0;
      this.emitQueueChanged();
      return;
    }
    try {
      this.bufferedCount = (await listQueuedMutations(this.options.url, this.userId)).length;
      this.emitQueueChanged();
    } catch (error) {
      this.emitError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private installNetworkListeners(): void {
    if (typeof window === 'undefined' || this.onlineListener) return;
    this.onlineListener = () => {
      if (!this.manualDisconnect) this.connect();
    };
    this.offlineListener = () => {
      this.clearReconnectTimer();
      if (this.socket?.connected) this.socket.disconnect();
      this.setStatus('disconnected');
    };
    window.addEventListener('online', this.onlineListener);
    window.addEventListener('offline', this.offlineListener);
  }

  private removeNetworkListeners(): void {
    if (typeof window !== 'undefined') {
      if (this.onlineListener) window.removeEventListener('online', this.onlineListener);
      if (this.offlineListener) window.removeEventListener('offline', this.offlineListener);
    }
    this.onlineListener = null;
    this.offlineListener = null;
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private setStatus(status: ConnectionStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.statusHandlers.forEach((handler) => handler(status));
  }

  private emitError(error: Error): void {
    this.lastError = error.message;
    this.errorHandlers.forEach((handler) => handler(error));
  }

  private emitQueueChanged(): void {
    this.queueHandlers.forEach((handler) => handler(this.bufferedCount));
  }
}

const instances = new Map<string, ResilientWebSocketClient>();

export function getWebSocketClient(options: WebSocketClientOptions = {}): ResilientWebSocketClient {
  const key = options.url ?? '';
  let instance = instances.get(key);
  if (!instance) {
    instance = new ResilientWebSocketClient(options);
    instances.set(key, instance);
  } else if (options.token !== undefined) {
    instance.setToken(options.token);
  }
  return instance;
}

export function resetWebSocketClient(url?: string): void {
  if (url !== undefined) {
    instances.get(url)?.disconnect();
    instances.delete(url);
    return;
  }
  for (const instance of instances.values()) instance.disconnect();
  instances.clear();
}
