import { Response } from 'express';
import { shutdownCoordinator } from '../utils/shutdown.js';

interface SseClient {
  id: string;
  res: Response;
  heartbeat: NodeJS.Timeout;
  onClose: () => void;
}

export class SseSessionManager {
  private sessions = new Map<string, Map<string, SseClient>>();
  private clientCounter = 0;

  constructor(private readonly heartbeatIntervalMs = 25000) {}

  addClient(sessionId: string, res: Response): string {
    const clientId = `${Date.now()}-${this.clientCounter++}`;
    const heartbeat = setInterval(() => {
      if (!this.writeRaw(res, ': keep-alive\n\n')) {
        this.removeClient(sessionId, clientId);
      }
    }, this.heartbeatIntervalMs);
    const onClose = () => this.removeClient(sessionId, clientId);
    const client: SseClient = { id: clientId, res, heartbeat, onClose };
    const existing = this.sessions.get(sessionId);

    if (existing) {
      existing.set(clientId, client);
    } else {
      this.sessions.set(sessionId, new Map([[clientId, client]]));
    }

    res.once('close', onClose);
    return clientId;
  }

  removeClient(sessionId: string, clientId: string): void {
    const clients = this.sessions.get(sessionId);
    if (!clients) {
      return;
    }

    const client = clients.get(clientId);
    if (!client) {
      return;
    }

    clearInterval(client.heartbeat);
    client.res.removeListener('close', client.onClose);
    clients.delete(clientId);

    if (clients.size === 0) {
      this.sessions.delete(sessionId);
    }
  }

  closeAll(): void {
    for (const [sessionId, clients] of this.sessions) {
      for (const [clientId, client] of clients) {
        clearInterval(client.heartbeat);
        client.res.end();
        clients.delete(clientId);
      }
      this.sessions.delete(sessionId);
    }
  }

  emitToUser(userId: string, event: string, payload: unknown, eventId?: string): void {
    const clients = this.sessions.get(userId);
    if (!clients || clients.size === 0) {
      return;
    }

    const message = this.formatEvent(event, payload, eventId);

    for (const [clientId, client] of clients.entries()) {
      const success = this.writeRaw(client.res, message);
      if (!success) {
        this.removeClient(userId, clientId);
      }
    }
  }

  /**
   * Broadcast an event to every connected client (all sessions).
   * Used for broadcast (non-targeted) notifications (#1122).
   */
  emitToAll(event: string, payload: unknown, eventId?: string): void {
    const message = this.formatEvent(event, payload, eventId);
    for (const [sessionId, clients] of this.sessions.entries()) {
      for (const [clientId, client] of clients.entries()) {
        const success = this.writeRaw(client.res, message);
        if (!success) {
          this.removeClient(sessionId, clientId);
        }
      }
    }
  }

  private formatEvent(event: string, payload: unknown, eventId?: string): string {
    // `id:` enables Last-Event-ID reconnection recovery (#1122).
    const idLine = eventId ? `id: ${eventId}\n` : '';
    return `${idLine}event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  }

  private writeRaw(res: Response, chunk: string): boolean {
    if (res.destroyed || res.writableEnded) {
      return false;
    }
    try {
      res.write(chunk);
      return true;
    } catch {
      return false;
    }
  }
}

export const sseSessionManager = new SseSessionManager();

shutdownCoordinator.registerDrainer(() => sseSessionManager.closeAll());
