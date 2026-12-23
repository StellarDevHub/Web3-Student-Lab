import { Router } from 'express';
import simulatorIdeasRouter from '../../simulator/simulator.routes.js';
import simulatorErrorsRouter from '../simulatorErrors.routes.js';
import simulatorRouter from './simulator.routes.js';

const router: ReturnType<typeof Router> = Router();

router.use('/', simulatorRouter);
router.use('/', simulatorIdeasRouter);
router.use('/errors', simulatorErrorsRouter);

export default router;
