import { existsSync } from 'node:fs';
import path from 'node:path';
import { env, isHostedDeployment } from '../config/env.js';
import { logger } from './logger.js';

/**
 * M7 (maintenance-m7-architecture-design.md §23.1) — the single runtime
 * gate for every development-only switch. Each switch needs BOTH an
 * explicit opt-in env flag AND NODE_ENV=development on a non-hosted
 * deployment. env.ts already refuses to boot when a flag is set anywhere
 * else; the hosted re-check here is defence in depth.
 */
function devSwitchesPermitted(): boolean {
  return env.NODE_ENV === 'development' && !isHostedDeployment(env);
}

/**
 * True when raw external links / OTP codes may be captured into dev logs or
 * dev-only response fields (M6 document access link, M7 submission links
 * and OTPs). Requires DEV_EXTERNAL_LINK_CAPTURE=true.
 */
export function isDevLinkCaptureEnabled(): boolean {
  return devSwitchesPermitted() && env.DEV_EXTERNAL_LINK_CAPTURE === true;
}

/**
 * Named dev faults. 'work-order-document-storage' is the M6 one;
 * 'supplier-invoice-posting' and 'commitment-consumption' are the M7
 * approval-transaction faults (design §23.1, §25.3), wired by phase B3.
 */
export type DevFault =
  | 'work-order-document-storage'
  | 'supplier-invoice-posting'
  | 'commitment-consumption';

/**
 * A fault is active only when DEV_FAULT_INJECTION=true, NODE_ENV is
 * 'development' on a non-hosted deployment, AND a marker file
 * `.dev-faults/<name>` exists in the backend's working directory
 * (`.dev-faults/` is git-ignored). Toggled at runtime without a restart:
 *   mkdir -p .dev-faults && touch .dev-faults/<name>   # on
 *   rm .dev-faults/<name>                              # off
 */
export function isDevFaultActive(fault: DevFault): boolean {
  if (!devSwitchesPermitted() || env.DEV_FAULT_INJECTION !== true) return false;
  const active = existsSync(path.join(process.cwd(), '.dev-faults', fault));
  if (active) logger.warn({ fault }, 'Dev fault injection active — simulating a failure');
  return active;
}
