import request from 'supertest';
import { app } from '../src/index.js';

describe('Certificate route validation', () => {
  it('rejects mint requests missing required fields', async () => {
    const response = await request(app)
      .post('/api/v1/certificates')
      .set('x-workspace-id', 'test-workspace')
      .send({ courseId: 'course-101' });

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('VALIDATION_FAILED');
    expect(response.body.error.version).toBe('1');
    expect(response.body.error.requestId).toBeTruthy();
    expect(response.body.error.fieldErrors).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: 'studentId' })])
    );
  });

  it('rejects mint requests with invalid tokenId and DID formats', async () => {
    const response = await request(app)
      .post('/api/v1/certificates')
      .set('x-workspace-id', 'test-workspace')
      .send({
        studentId: 'student-101',
        courseId: 'course-101',
        tokenId: 'bad token!',
        did: 'invalid-did',
      });

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('VALIDATION_FAILED');
    expect(response.body.error.fieldErrors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field: 'tokenId' }),
        expect.objectContaining({ field: 'did' }),
      ])
    );
    // Validation failures must not leak internals.
    expect(JSON.stringify(response.body)).not.toContain('at ');
    expect(response.headers['x-correlation-id']).toBeTruthy();
  });
});
