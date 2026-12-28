import { existsSync } from 'node:fs';
import path from 'node:path';
import { env } from '../config/env.js';
import { logger } from './logger.js';

/**
 * M6 final remediation (design doc §20.4) — a development-only switch for
 * simulating an infrastructure failure in the live dev server, so the
 * durable document-generation recovery path (retries → FAILED → staff
 * retry-generation) can be demonstrated without touching real storage.
 *
 * A fault is active only when BOTH hold:
 *  - NODE_ENV is exactly 'development' (never 'production', never 'test' —
 *    automated tests mock storage instead), and
 *  - a marker file `.dev-faults/<name>` exists in the backend's working
 *    directory (`.dev-faults/` is git-ignored).
 * Off by default (no file). Toggled at runtime without a server restart:
 *   mkdir -p .dev-faults && touch .dev-faults/work-order-document-storage   # on
 *   rm .dev-faults/work-order-document-storage                              # off
 */
export type DevFault = 'work-order-document-storage';

export function isDevFaultActive(fault: DevFault): boolean {
  if (env.NODE_ENV !== 'development') return false;
  const active = existsSync(path.join(process.cwd(), '.dev-faults', fault));
  if (active) logger.warn({ fault }, 'Dev fault injection active — simulating a failure');
  return active;
}
