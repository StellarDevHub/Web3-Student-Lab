import { Server } from 'http';

type ShutdownTask = () => Promise<void> | void;

interface RedisCloseable {
  status?: string;
  quit: () => Promise<unknown>;
  disconnect?: () => void;
}

interface ShutdownOptions {
  timeout?: number;
  logger?: {
    info: (message: string) => void;
    error: (message: string, error?: unknown) => void;
  };
}

export class ShutdownCoordinator {
  private readonly servers = new Set<Server>();
  private readonly drainers = new Set<ShutdownTask>();
  private readonly workers = new Set<ShutdownTask>();
  private readonly queues = new Set<ShutdownTask>();
  private readonly clients = new Set<ShutdownTask>();
  private readonly timeout: number;
  private readonly logger: NonNullable<ShutdownOptions['logger']>;
  private closePromise?: Promise<void>;
  private signalShutdownPromise?: Promise<void>;
  private shuttingDown = false;

  constructor(options: ShutdownOptions = {}) {
    this.timeout = options.timeout ?? 10_000;
    this.logger = options.logger ?? console;
  }

  get isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  setServer(server: Server): void {
    this.servers.add(server);
  }

  registerWorker(stopWorker: ShutdownTask): () => void {
    this.workers.add(stopWorker);
    return () => this.workers.delete(stopWorker);
  }

  registerQueue(closeQueue: ShutdownTask): () => void {
    this.queues.add(closeQueue);
    return () => this.queues.delete(closeQueue);
  }

  registerDrainer(drain: ShutdownTask): () => void {
    this.drainers.add(drain);
    return () => this.drainers.delete(drain);
  }

  registerClient(closeClient: ShutdownTask): () => void {
    this.clients.add(closeClient);
    return () => this.clients.delete(closeClient);
  }

  listen(signals: string[] = ['SIGTERM', 'SIGINT']): void {
    for (const signal of signals) {
      process.once(signal, () => {
        void this.shutdown(signal);
      });
    }
  }

  closeAllConnections(): Promise<void> {
    if (!this.closePromise) {
      this.shuttingDown = true;
      this.closePromise = this.closeResources();
    }

    return this.closePromise;
  }

  shutdown(signal: string): Promise<void> {
    if (this.signalShutdownPromise) {
      return this.signalShutdownPromise;
    }

    this.logger.info(`Received ${signal}. Starting graceful shutdown...`);

    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`Shutdown exceeded ${this.timeout}ms`)), this.timeout);
      timer.unref?.();
    });

    this.signalShutdownPromise = Promise.race([this.closeAllConnections(), deadline])
      .then(() => {
        this.logger.info('Graceful shutdown completed successfully.');
      })
      .catch((error: unknown) => {
        this.logger.error('Graceful shutdown failed; forcing process exit.', error);
        this.closeOpenServerConnections();
        process.exit(1);
      })
      .finally(() => clearTimeout(timer));

    return this.signalShutdownPromise;
  }

  private async closeResources(): Promise<void> {
    const failures: unknown[] = [];
    const serverClosures = [...this.servers].map((server) => this.closeServer(server));

    await this.runTasks([...this.drainers], failures);
    await this.runPromises(serverClosures, failures);
    await this.runTasks([...this.workers], failures);
    await this.runTasks([...this.queues], failures);
    await this.runTasks([...this.clients], failures);

    if (failures.length > 0) {
      throw new AggregateError(failures, 'One or more resources failed to close');
    }
  }

  private async runTasks(tasks: ShutdownTask[], failures: unknown[]): Promise<void> {
    await this.runPromises(tasks.map((task) => Promise.resolve().then(task)), failures);
  }

  private async runPromises(tasks: Promise<void>[], failures: unknown[]): Promise<void> {
    const results = await Promise.allSettled(tasks);
    for (const result of results) {
      if (result.status === 'rejected') {
        failures.push(result.reason);
      }
    }
  }

  private closeServer(server: Server): Promise<void> {
    if (!server.listening) {
      return Promise.resolve();
    }

    return new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeIdleConnections?.();
    });
  }

  private closeOpenServerConnections(): void {
    for (const server of this.servers) {
      server.closeAllConnections?.();
    }
  }
}

export const shutdownCoordinator = new ShutdownCoordinator();

export function closeAllConnections(): Promise<void> {
  return shutdownCoordinator.closeAllConnections();
}

export async function closeRedisClient(client: RedisCloseable): Promise<void> {
  if (client.status === 'end') {
    return;
  }

  if (client.status && client.status !== 'ready') {
    client.disconnect?.();
    return;
  }

  await client.quit();
}
