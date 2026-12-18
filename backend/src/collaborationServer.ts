import './instrumentation.js';
import http from 'http';
import { WebSocketServer, WebSocket } from 'ws';

const port = process.env.WS_PORT || 1234;

interface RoomPresence {
  clients: Set<WebSocket>;
  roomName: string;
}

const roomPresenceMap = new Map<string, RoomPresence>();

const server = http.createServer((request, response) => {
  if (request.url === '/health') {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ status: 'ok', activeRooms: roomPresenceMap.size }));
    return;
  }
  response.writeHead(200, { 'Content-Type': 'text/plain' });
  response.end('Y-Websocket Collaboration Server is running');
});

const wss = new WebSocketServer({ server });

wss.on('connection', (conn: WebSocket, req) => {
  const url = new URL(req?.url || '/', `http://${req?.headers.host || 'localhost'}`);
  const roomName = url.pathname.replace(/^\//, '') || 'default';

  // Real-time room presence tracking
  if (!roomPresenceMap.has(roomName)) {
    roomPresenceMap.set(roomName, { clients: new Set(), roomName });
  }

  const room = roomPresenceMap.get(roomName)!;
  room.clients.add(conn);

  // Broadcast presence count update to connected room clients
  const broadcastPresence = () => {
    const presencePayload = JSON.stringify({
      type: 'presence_update',
      roomName,
      activeUsers: room.clients.size,
    });

    room.clients.forEach((client) => {
      if (client.readyState === WebSocket.OPEN) {
        client.send(presencePayload);
      }
    });
  };

  broadcastPresence();

  const onMessage = (message: Buffer | ArrayBuffer | Buffer[]) => {
    // Relay room synchronization messages to all room peers
    room.clients.forEach((client) => {
      if (client !== conn && client.readyState === WebSocket.OPEN) {
        client.send(message);
      }
    });
  };

  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    conn.off('message', onMessage);
    conn.off('close', cleanup);
    conn.off('error', onError);
    if (!room.clients.delete(conn)) return;
    if (room.clients.size === 0) {
      roomPresenceMap.delete(roomName);
    } else {
      broadcastPresence();
    }
  };

  const onError = (err: Error) => {
    console.error(`WebSocket error in room ${roomName}:`, err);
    cleanup();
    conn.close();
  };

  conn.on('message', onMessage);
  conn.on('close', cleanup);
  conn.on('error', onError);
});

server.listen(port, () => {
  console.log(`Collaboration server running on port ${port}`);
});
