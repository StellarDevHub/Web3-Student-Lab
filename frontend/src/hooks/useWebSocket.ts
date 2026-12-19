import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ConnectionStatus,
  WebSocketMessage,
  getWebSocketClient,
  type ResilientWebSocketClient,
} from '@/lib/websocket';
import { getPublicEnv } from '@/lib/env';
import { useAuthStore } from '@/stores/authStore';

export interface UseWebSocketOptions {
  url?: string;
  token?: string | null;
  autoConnect?: boolean;
  channels?: string[];
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  maxReconnectAttempts?: number;
  baseReconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  maxBufferSize?: number;
}

export const useWebSocket = (urlOrOptions?: string | UseWebSocketOptions) => {
  const options = typeof urlOrOptions === 'string' ? { url: urlOrOptions } : (urlOrOptions ?? {});
  const authToken = useAuthStore((state) => state.token);
  const [status, setStatus] = useState<ConnectionStatus>('disconnected');
  const [isConnected, setIsConnected] = useState(false);
  const [lastMessage, setLastMessage] = useState<WebSocketMessage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [bufferedCount, setBufferedCount] = useState(0);
  const clientRef = useRef<ResilientWebSocketClient | null>(null);

  const sendMessage = useCallback((type: string, data: unknown) => {
    const client = clientRef.current;
    if (!client) return false;
    const sent = client.send(type, data);
    setBufferedCount(client.getBufferedCount());
    return sent;
  }, []);

  const subscribe = useCallback((channel: string, payload?: Record<string, unknown>) => {
    clientRef.current?.subscribe(channel, payload);
  }, []);

  const unsubscribe = useCallback((channel: string) => {
    clientRef.current?.unsubscribe(channel);
  }, []);

  const disconnect = useCallback(() => {
    clientRef.current?.disconnect();
  }, []);

  const reconnect = useCallback(() => {
    clientRef.current?.connect();
  }, []);

  useEffect(() => {
    const token =
      options.token !== undefined
        ? options.token
        : (authToken ?? localStorage.getItem('token') ?? localStorage.getItem('auth_token'));
    if (!token) {
      clientRef.current?.setToken(null);
      clientRef.current?.disconnect();
      clientRef.current = null;
      setStatus('disconnected');
      setIsConnected(false);
      return undefined;
    }

    const client = getWebSocketClient({
      url: options.url ?? getPublicEnv().wsUrl,
      token,
      maxReconnectAttempts: options.maxReconnectAttempts,
      baseReconnectDelayMs: options.baseReconnectDelayMs,
      maxReconnectDelayMs: options.maxReconnectDelayMs,
      maxBufferSize: options.maxBufferSize,
    });
    clientRef.current = client;

    const unsubscribeStatus = client.onStatusChange((nextStatus) => {
      setStatus(nextStatus);
      setIsConnected(nextStatus === 'connected');
    });
    const unsubscribeMessage = client.onMessage(setLastMessage);
    const unsubscribeError = client.onError((nextError) => setError(nextError.message));
    const unsubscribeQueue = client.onQueueChange(setBufferedCount);

    setStatus(client.getStatus());
    setIsConnected(client.getStatus() === 'connected');
    setBufferedCount(client.getBufferedCount());
    client.refreshQueueCount();

    const channels = options.channels ?? [];
    for (const channel of channels) client.retainSubscription(channel);
    if (options.autoConnect ?? true) client.connect();

    return () => {
      for (const channel of channels) client.releaseSubscription(channel);
      unsubscribeStatus();
      unsubscribeMessage();
      unsubscribeError();
      unsubscribeQueue();
    };
  }, [
    options.url,
    options.token,
    authToken,
    options.autoConnect,
    options.maxReconnectAttempts,
    options.baseReconnectDelayMs,
    options.maxReconnectDelayMs,
    options.maxBufferSize,
    options.channels?.join(','),
  ]);

  return {
    status,
    isConnected,
    lastMessage,
    error,
    bufferedCount,
    sendMessage,
    subscribe,
    unsubscribe,
    disconnect,
    reconnect,
  };
};
