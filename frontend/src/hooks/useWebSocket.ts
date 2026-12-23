import { useCallback, useEffect, useRef, useState } from 'react';
import {
  getWebSocketClient,
  type ConnectionStatus,
  type ResilientWebSocketClient,
  type WebSocketMessage,
} from '@/lib/websocket';
import { getPublicEnv } from '@/lib/env';
import { useAuthStore } from '@/stores/authStore';
import { getSessionBroadcastManager } from '@/services/session/broadcastSync';
import { getStoredSessionToken } from '@/lib/credentialStorage';

export interface UseWebSocketOptions {
  url?: string;
  token?: string | null;
  autoConnect?: boolean;
  preventDuplicateTabs?: boolean;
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
    let active = true;
    let cleanup = () => {};

    const initialize = async () => {
      const token =
        options.token !== undefined ? options.token : (authToken ?? (await getStoredSessionToken()));
      if (!active) return;
      if (!token) {
        clientRef.current?.setToken(null);
        clientRef.current?.disconnect();
        clientRef.current = null;
        setStatus('disconnected');
        setIsConnected(false);
        return;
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
      const channels = options.channels ?? [];
      channels.forEach((channel) => client.retainSubscription(channel));

      setStatus(client.getStatus());
      setIsConnected(client.getStatus() === 'connected');
      setBufferedCount(client.getBufferedCount());
      client.refreshQueueCount();

      const shouldConnect = options.autoConnect ?? true;
      const broadcastManager = options.preventDuplicateTabs
        ? getSessionBroadcastManager()
        : null;
      if (shouldConnect && (!broadcastManager || broadcastManager.isLeader())) client.connect();

      const unsubscribeLeadership =
        broadcastManager && shouldConnect
          ? broadcastManager.onLeadershipChange((isLeader) => {
              if (isLeader) client.connect();
              else client.disconnect();
            })
          : undefined;

      cleanup = () => {
        channels.forEach((channel) => client.releaseSubscription(channel));
        unsubscribeStatus();
        unsubscribeMessage();
        unsubscribeError();
        unsubscribeQueue();
        unsubscribeLeadership?.();
        if (clientRef.current === client) clientRef.current = null;
      };
    };

    initialize().catch((storageError) => {
      if (active) {
        console.error('Failed to retrieve encrypted WebSocket session token:', storageError);
        setError('Failed to retrieve session credentials.');
      }
    });

    return () => {
      active = false;
      cleanup();
    };
  }, [
    options.token,
    options.url,
    authToken,
    options.autoConnect,
    options.preventDuplicateTabs,
    options.channels?.join(','),
    options.heartbeatIntervalMs,
    options.heartbeatTimeoutMs,
    options.maxReconnectAttempts,
    options.baseReconnectDelayMs,
    options.maxReconnectDelayMs,
    options.maxBufferSize,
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
