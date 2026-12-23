import { createServer, request as httpRequest, type AddressInfo } from 'http';
import { ShutdownCoordinator } from '../src/utils/shutdown.js';

describe('ShutdownCoordinator', () => {
  it('drains HTTP servers before closing workers and clients', async () => {
    const events: string[] = [];
    let markRequestStarted!: () => void;
    let finishResponse!: () => void;
    const requestStarted = new Promise<void>((resolve) => {
      markRequestStarted = resolve;
    });
    const responseGate = new Promise<void>((resolve) => {
      finishResponse = resolve;
    });
    const server = createServer((_request, response) => {
      markRequestStarted();
      void responseGate.then(() => response.end('finished'));
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    server.on('close', () => events.push('server'));

    const address = server.address() as AddressInfo;
    const requestFinished = new Promise<void>((resolve, reject) => {
      const request = httpRequest(
        { port: address.port, headers: { connection: 'close' } },
        (response) => {
          response.resume();
          response.on('end', resolve);
        }
      );
      request.on('error', reject);
      request.end();
    });
    await requestStarted;

    const coordinator = new ShutdownCoordinator({
      logger: { info: () => undefined, error: () => undefined },
    });
    coordinator.setServer(server);
    coordinator.registerDrainer(async () => {
      events.push('drainer');
    });
    coordinator.registerWorker(async () => {
      events.push('worker');
    });
    coordinator.registerQueue(async () => {
      events.push('queue');
    });
    coordinator.registerClient(async () => {
      events.push('client');
    });

    const closePromise = coordinator.closeAllConnections();
    let closeCompleted = false;
    void closePromise.then(() => {
      closeCompleted = true;
    });

    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(closeCompleted).toBe(false);
    finishResponse();
    await requestFinished;
    await closePromise;

    expect(events).toEqual(['drainer', 'server', 'worker', 'queue', 'client']);
    expect(server.listening).toBe(false);
  });

  it('continues closing resources and reports failures', async () => {
    const coordinator = new ShutdownCoordinator({
      logger: { info: () => undefined, error: () => undefined },
    });
    const closeClient = jest.fn();
    coordinator.registerWorker(async () => {
      throw new Error('worker close failed');
    });
    coordinator.registerClient(closeClient);

    await expect(coordinator.closeAllConnections()).rejects.toThrow(AggregateError);
    expect(closeClient).toHaveBeenCalledTimes(1);
  });

  it('runs cleanup only once when called repeatedly', async () => {
    const coordinator = new ShutdownCoordinator({
      logger: { info: () => undefined, error: () => undefined },
    });
    const stopWorker = jest.fn();
    coordinator.registerWorker(stopWorker);

    const firstClose = coordinator.closeAllConnections();
    const secondClose = coordinator.closeAllConnections();

    expect(secondClose).toBe(firstClose);
    await firstClose;
    expect(stopWorker).toHaveBeenCalledTimes(1);
  });
});
