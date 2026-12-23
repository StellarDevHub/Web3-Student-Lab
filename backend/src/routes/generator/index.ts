import { Router } from 'express';
import explorerRouter from './explorer.routes.js';
import generatorRouter from './generator.routes.js';

const router: ReturnType<typeof Router> = Router();

router.use('/', generatorRouter);
router.use('/', explorerRouter);

export default router;
