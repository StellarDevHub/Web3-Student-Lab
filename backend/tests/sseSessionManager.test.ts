import { EventEmitter } from 'node:events';
import { Response } from 'express';
import { SseSessionManager } from '../src/sse/SseSessionManager.js';

const createMockResponse = (): Response => {
  const response = new EventEmitter() as EventEmitter & {
    destroyed: boolean;
    writableEnded: boolean;
    write: jest.Mock;
  };
  response.destroyed = false;
  response.writableEnded = false;
  response.write = jest.fn(() => true);
  return response as unknown as Response;
};

describe('SseSessionManager', () => {
  it('emits events to all clients in a user session', () => {
    const manager = new SseSessionManager(60000);
    const responseA = createMockResponse();
    const responseB = createMockResponse();

    const clientA = manager.addClient('user-1', responseA);
    const clientB = manager.addClient('user-1', responseB);

    manager.emitToUser('user-1', 'user_metrics_updated', {
      type: 'EXPORT_PROGRESS',
      progress: 40,
    });

    expect(responseA.write).toHaveBeenCalledWith(
      expect.stringContaining('event: user_metrics_updated')
    );
    expect(responseA.write).toHaveBeenCalledWith(expect.stringContaining('"progress":40'));
    expect(responseB.write).toHaveBeenCalledWith(
      expect.stringContaining('event: user_metrics_updated')
    );

    manager.removeClient('user-1', clientA);
    manager.removeClient('user-1', clientB);
  });

  it('stops emitting after a client disconnects', () => {
    const manager = new SseSessionManager(60000);
    const response = createMockResponse();

    const clientId = manager.addClient('user-2', response);
    manager.removeClient('user-2', clientId);
    manager.emitToUser('user-2', 'user_metrics_updated', {
      type: 'EXPORT_COMPLETED',
    });

    expect(response.write).not.toHaveBeenCalled();
  });

  it('removes clients and clears their heartbeat when the response closes', () => {
    const manager = new SseSessionManager(60000);
    const response = createMockResponse();

    manager.addClient('user-3', response);
    response.emit('close');
    manager.emitToUser('user-3', 'user_metrics_updated', { type: 'EXPORT_COMPLETED' });

    expect(response.write).not.toHaveBeenCalled();
  });
});
