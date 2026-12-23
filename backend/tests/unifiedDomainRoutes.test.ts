import express from 'express';
import request from 'supertest';

jest.mock('../src/db/index.js', () => ({ default: {} }));
jest.mock('../src/services/storage/index.js', () => ({
  storageService: { pinProjectIdea: jest.fn() },
}));

import generatorRouter from '../src/routes/generator/index.js';
import playgroundRouter from '../src/routes/playground/index.js';
import simulatorRouter from '../src/routes/simulator/index.js';

const app = express();
app.use(express.json());
app.use('/api/v1/generator', generatorRouter);
app.use('/api/v1/simulator', simulatorRouter);
app.use('/api/v1/playground', playgroundRouter);

describe('Unified domain routers', () => {
  it('serves generator and explorer endpoints through one router', async () => {
    await request(app).get('/api/v1/generator/mock-ideas').expect(200);
    await request(app).get('/api/v1/generator/explorer/link/abc123').expect(200);
  });

  it('serves simulator, ideas, and errors endpoints through one router', async () => {
    await request(app)
      .post('/api/v1/simulator/scan')
      .send({ sourceCode: 'pub fn hello() {}' })
      .expect(200);
    await request(app).post('/api/v1/simulator/ideas').send({}).expect(400);
    await request(app).get('/api/v1/simulator/errors/me').expect(401);
  });

  it('serves playground, validation, and privacy-policy endpoints through one router', async () => {
    await request(app).get('/api/v1/playground/triage/scenarios').expect(200);
    await request(app)
      .post('/api/v1/playground/validate')
      .send({ code: 'fn main() {}' })
      .expect(200);
    await request(app).get('/api/v1/playground/privacy-policy').expect(200);
  });
});
