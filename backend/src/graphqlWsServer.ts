import './instrumentation.js';
import express from 'express';
import { buildSchema, execute, subscribe, validate, type ExecutionArgs } from 'graphql';
import { useServer } from 'graphql-ws/use/ws';
import http from 'http';
import jwt from 'jsonwebtoken';
import { WebSocketServer } from 'ws';
import { typeDefs } from './graphql/schema.js';
import { graphQLMiddleware } from './graphql/server.js';
import { depthLimitRule } from './graphql/validationRules.js';
import { PubSub } from './graphql/pubSub.js';
import config from './config/env.config.js';

const PORT = Number(process.env.PORT || process.env.WS_PORT || 4001);
const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret';
const MAX_DEPTH = config.graphql?.maxDepth ?? 6;

const pubsub = new PubSub();

const schema = buildSchema(typeDefs);

const rootValue: Record<string, any> = {
  courseUpdated: ({ courseId }: { courseId: string }) => pubsub.subscribe(`course:${courseId}`),
};

/**
 * graphql-ws calls `execute`/`subscribe` directly, bypassing Apollo's
 * validation rules. Validate the document first so the WS path enforces the
 * same query-depth cap as the HTTP path (#1424 / BE-HARD-33).
 */
const withDepthLimit = <T extends ExecutionArgs>(runner: (args: T) => any) => {
  return (args: T) => {
    const errors = validate(args.schema, args.document, [depthLimitRule(() => MAX_DEPTH)]);
    if (errors.length > 0) {
      return { errors };
    }
    return runner(args);
  };
};

const executeWithDepthLimit = withDepthLimit(execute);
const subscribeWithDepthLimit = withDepthLimit(subscribe);

const app = express();

app.get('/health', (_req, res) => res.status(200).send('ok'));

(async () => {
  const graphqlHandlers = await graphQLMiddleware();
  // mount middleware array returned by graphQLMiddleware at /graphql
  app.use('/graphql', ...graphqlHandlers);

  const server = http.createServer(app);

  const wsServer = new WebSocketServer({ server, path: '/graphql' });

  // per-client backpressure queue limit
  const QUEUE_LIMIT = 32;

  useServer(
    {
      schema,
      execute: executeWithDepthLimit,
      subscribe: subscribeWithDepthLimit,
      roots: { subscription: rootValue, query: rootValue, mutation: rootValue } as any,
      onConnect: async (ctx: any) => {
        const connectionParams = (ctx.connectionParams || {}) as Record<string, any>;
        const token = (connectionParams.authorization || connectionParams.token || '').replace(/^Bearer\s+/i, '');
        if (!token) throw new Error('Missing auth token');
        try {
          const user = jwt.verify(token, JWT_SECRET);
          return { user };
        } catch (err) {
          throw new Error('Unauthorized');
        }
      },
      onSubscribe: async (ctx: any, msg: any) => {
        // multiplexing: allow clients to subscribe to different rooms via variables
        return msg.payload;
      },
      onNext: (ctx: any, msg: any, args: any) => {
        // no-op: handled by graphql execution
      },
      onError: (_ctx: any, _id: any, _payload: any, err: any) => {
        console.error('WS error', err);
      },
      onClose: (ctx: any, code: any, reason: any) => {
        // cleanup handled by graphql-ws
      },
      // customize sending to add backpressure dropping stale frames
      sendMessage: (socket: any, message: any) => {
        // attach a small queue on the socket
        const qSymbol = Symbol.for('gqlws_queue');
        // @ts-ignore
        if (!socket[qSymbol]) socket[qSymbol] = [];
        // @ts-ignore
        const q = socket[qSymbol] as any[];
        q.push(message);
        if (q.length > QUEUE_LIMIT) {
          // drop oldest
          q.shift();
        }
        // if socket is ready, flush
        // @ts-ignore
        if (socket.readyState === socket.OPEN) {
          // flush all
          // @ts-ignore
          while (q.length) socket.send(JSON.stringify(q.shift()));
        }
        return Promise.resolve();
      },
    } as any,
    wsServer
  );

  server.listen(PORT, () => console.log(`GraphQL WS server listening on ${PORT}`));

  // expose a tiny API to publish to rooms (used by other parts of the app)
  app.post('/publish/:room', express.json(), (req, res) => {
    const room = req.params.room;
    pubsub.publish(room, req.body.payload ?? req.body);
    res.status(204).end();
  });
})();

export { };
