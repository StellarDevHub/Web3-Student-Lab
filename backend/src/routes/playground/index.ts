import { Router } from 'express';
import privacyPolicyRouter from '../privacyPolicy.routes.js';
import playgroundValidateRouter from '../playground.routes.js';
import playgroundRouter from './playground.routes.js';

const router: ReturnType<typeof Router> = Router();

router.use('/', playgroundRouter);
router.use('/', playgroundValidateRouter);
router.use('/privacy-policy', privacyPolicyRouter);

export default router;
