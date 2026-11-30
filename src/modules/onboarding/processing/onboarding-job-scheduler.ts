import { getPrismaClient } from '../../../lib/prisma.js';
import { ProcessingJobRunner } from './job-runner.js';
import { createClassificationJobHandler } from '../onboarding-document.service.js';

let instance: ProcessingJobRunner | undefined;

/** Singleton accessor — same convention as getReminderDispatchScheduler/
 * getDeliveryScheduler: only the live server process (main.ts) calls
 * .start() on it; tests import createApp() directly and never touch this
 * file, so no test run ever has a background poller running against the
 * test database. */
export function getOnboardingJobRunner(): ProcessingJobRunner {
  if (!instance) {
    const prisma = getPrismaClient();
    instance = new ProcessingJobRunner(prisma, {
      ONBOARDING_DOCUMENT_CLASSIFICATION: createClassificationJobHandler(prisma),
    });
  }
  return instance;
}
