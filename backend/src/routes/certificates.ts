import { randomUUID } from 'node:crypto';
import { Request, Response, Router } from 'express';
import { normalizeSorobanDid } from '../auth/auth.service.js';
import { auditAction } from '../middleware/audit.js';
import { idempotency } from '../middleware/idempotency.js';
import { authenticateToken } from '../middleware/auth.js';
import { requireAdmin } from '../middleware/admin.js';
import prisma from '../db/index.js';

const router: ReturnType<typeof Router> = Router();

// Robust Mock Database for 100% Demo Uptime
interface MockCertificate {
  id: string;
  studentId: string;
  courseId: string;
  issuedAt: Date;
  certificateHash: string | null;
  status: string;
  did: string | null;
}

let certificates: MockCertificate[] = [];

export const linkDidToCertificates = (studentId: string, did: string | null): void => {
  certificates = certificates.map((certificate) =>
    certificate.studentId === studentId ? { ...certificate, did } : certificate
  );
};

import { buildLinkHeader, paginateKeyset } from '../search/PaginationHelper.js';

// GET /api/certificates — public read (or scope to authenticated user)
router.get('/', async (req: Request, res: Response) => {
  try {
    const cursorParam = req.query.cursor as string | undefined;
    const takeParam = parseInt((req.query.take || req.query.limit) as string, 10) || 20;

    // Prefer Prisma-persisted data; fall back to mock array for demos.
    let persisted: any[] = [];
    try {
      persisted = await prisma.certificate.findMany({
        orderBy: { issuedAt: 'desc' },
        take: takeParam,
      });
    } catch {
      // Prisma unavailable — use mock data
    }

    if (persisted.length > 0) {
      return res.json({ data: persisted });
    }

    if (cursorParam || req.query.take) {
      const result = await paginateKeyset(
        async (args) => {
          let filtered = [...certificates];
          if (args.cursor?.id) {
            const index = filtered.findIndex((c) => c.id === args.cursor?.id);
            if (index !== -1) {
              filtered = filtered.slice(index + (args.skip || 0));
            }
          }
          return filtered.slice(0, args.take);
        },
        { take: takeParam, cursor: cursorParam }
      );

      const linkHeader = buildLinkHeader('/api/certificates', {}, result.nextCursor, result.prevCursor);
      if (linkHeader) {
        res.setHeader('Link', linkHeader);
      }

      return res.json({
        data: result.items,
        pagination: {
          nextCursor: result.nextCursor,
          prevCursor: result.prevCursor,
          hasMore: result.hasMore,
        },
      });
    }

    return res.json(certificates);
  } catch (error) {
    return res.status(500).json({ error: 'Failed to fetch certificates' });
  }
});

// All mutating routes require authentication.
router.use(authenticateToken as any);

// POST /api/certificates — admin only
router.post(
  '/',
  requireAdmin as any,
  idempotency(),
  auditAction('certificate.create'),
  async (req: Request, res: Response) => {
    try {
      const { studentId, courseId, certificateHash, did } = req.body;

      if (!studentId || !courseId) {
        return res.status(400).json({ error: 'studentId and courseId are required' });
      }

      let record: any;
      try {
        record = await prisma.certificate.create({
          data: {
            tokenId: randomUUID(),
            studentId,
            courseId,
            certificateHash: certificateHash || null,
            status: 'pending',
            did: did ? normalizeSorobanDid(did) ?? null : null,
          },
        });
      } catch {
        // Prisma unavailable — use mock
        record = {
          id: randomUUID(),
          studentId,
          courseId,
          issuedAt: new Date(),
          certificateHash: certificateHash || null,
          status: 'pending',
          did: did ? normalizeSorobanDid(did) ?? null : null,
        };
        certificates.push(record);
      }

      return res.status(201).json(record);
    } catch (error) {
      return res.status(500).json({ error: 'Failed to create certificate' });
    }
  }
);

// GET /api/certificates/:id
router.get('/:id', async (req: Request, res: Response) => {
  try {
    const routeId = req.params.id;
    const id = typeof routeId === 'string' ? routeId : undefined;
    if (!id) return res.status(400).json({ error: 'Certificate id is required' });

    let record: any = null;
    try {
      record = await prisma.certificate.findUnique({ where: { id } });
    } catch {
      // fall through to mock
    }

    if (!record) {
      record = certificates.find((c) => c.id === id);
    }

    if (!record) {
      return res.status(404).json({ error: 'Certificate not found' });
    }

    return res.json(record);
  } catch (error) {
    return res.status(500).json({ error: 'Failed to fetch certificate' });
  }
});

// PUT /api/certificates/:id — admin only
router.put(
  '/:id',
  requireAdmin as any,
  auditAction('certificate.update'),
  async (req: Request, res: Response) => {
    try {
      const routeId = req.params.id;
    const id = typeof routeId === 'string' ? routeId : undefined;
    if (!id) return res.status(400).json({ error: 'Certificate id is required' });
      const { status, certificateHash, did } = req.body;

      let record: any = null;
      try {
        record = await prisma.certificate.update({
          where: { id },
          data: {
            ...(status !== undefined ? { status } : {}),
            ...(certificateHash !== undefined ? { certificateHash } : {}),
            ...(did !== undefined ? { did: did ? normalizeSorobanDid(did) : null } : {}),
          },
        });
      } catch {
        const idx = certificates.findIndex((c) => c.id === id);
        if (idx === -1) return res.status(404).json({ error: 'Certificate not found' });
        const existing = certificates[idx];
        if (!existing) return res.status(404).json({ error: 'Certificate not found' });
        certificates[idx] = {
          ...existing,
          ...(status !== undefined ? { status } : {}),
          ...(certificateHash !== undefined ? { certificateHash } : {}),
          ...(did !== undefined ? { did: did ? normalizeSorobanDid(did) ?? null : null } : {}),
        };
        record = certificates[idx];
      }

      return res.json(record);
    } catch (error) {
      return res.status(500).json({ error: 'Failed to update certificate' });
    }
  }
);

// DELETE /api/certificates/:id — admin only
router.delete(
  '/:id',
  requireAdmin as any,
  auditAction('certificate.delete'),
  async (req: Request, res: Response) => {
    try {
      const routeId = req.params.id;
    const id = typeof routeId === 'string' ? routeId : undefined;
    if (!id) return res.status(400).json({ error: 'Certificate id is required' });

      try {
        await prisma.certificate.delete({ where: { id } });
      } catch {
        const idx = certificates.findIndex((c) => c.id === id);
        if (idx === -1) return res.status(404).json({ error: 'Certificate not found' });
        certificates.splice(idx, 1);
      }

      return res.status(204).send();
    } catch (error) {
      return res.status(500).json({ error: 'Failed to delete certificate' });
    }
  }
);

export default router;
