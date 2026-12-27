import { describe, expect, it } from '@jest/globals';
import { PubSub } from '../src/graphql/pubsubBus.js';

describe('GraphQL PubSub', () => {
  it('removes completed subscribers and releases pending reads', async () => {
    const pubsub = new PubSub();
    const subscriber = pubsub.subscribe('course:1');
    const pending = subscriber.next();

    await subscriber.return?.();

    expect(await pending).toEqual({ value: undefined, done: true });
    pubsub.publish('course:1', { update: true });
    expect(await subscriber.next()).toEqual({ value: undefined, done: true });
  });

  it('bounds queued messages for a slow subscriber', async () => {
    const pubsub = new PubSub();
    const subscriber = pubsub.subscribe('course:2');

    for (let update = 0; update < 40; update += 1) {
      pubsub.publish('course:2', update);
    }

    const queued: number[] = [];
    for (let i = 0; i < 32; i += 1) {
      const result = await subscriber.next();
      if (!result.done) queued.push(result.value as number);
    }

    expect(queued).toEqual(Array.from({ length: 32 }, (_, index) => index + 8));
    await subscriber.return?.();
  });
});
