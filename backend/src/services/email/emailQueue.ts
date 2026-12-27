import { Queue, Worker } from 'bullmq';
import logger from '../../utils/logger.js';
import { sendEmail } from '../emailService.js';
import { shutdownCoordinator } from '../../utils/shutdown.js';

const connection = { host: process.env.REDIS_HOST || 'localhost', port: parseInt(process.env.REDIS_PORT || '6379') };
const emailWorkers = new Set<Worker>();

export const emailQueue = new Queue('email-delivery', { connection });

shutdownCoordinator.registerWorker(async () => {
  await Promise.all([...emailWorkers].map((worker) => worker.close()));
  emailWorkers.clear();
});
shutdownCoordinator.registerQueue(() => emailQueue.close());

export interface EmailJobData {
  to: string;
  subject: string;
  html: string;
  attachments?: Array<{
    filename: string;
    content: string;
    contentType?: string;
  }>;
  metadata?: Record<string, unknown>;
}

export async function enqueueEmail(jobData: EmailJobData) {
  await emailQueue.add(
    'send-email',
    jobData,
    {
      attempts: 5,
      backoff: { type: 'exponential', delay: 1000 },
      removeOnComplete: true,
      removeOnFail: false,
    }
  );
}

export function processEmailQueue() {
  const worker = new Worker('email-delivery', async (job) => {
    const { to } = job.data as EmailJobData;
    logger.info(`Processing email job ${job.id} for ${to}`);
    await sendEmail(job.data as EmailJobData);
    logger.info(`Email sent to ${to}`);
    return { delivered: true };
  }, { connection });

  emailWorkers.add(worker);
  return worker;
}
