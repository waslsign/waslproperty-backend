/**
 * M6 final remediation (design doc §20.4) — development-only fault
 * injection for the live dev server. M7 (design §23.1) moved the
 * implementation to `devSafety.ts`, which additionally requires the
 * explicit DEV_FAULT_INJECTION=true opt-in (fail-closed); this module
 * re-exports it so existing imports keep working.
 */
export { isDevFaultActive, type DevFault } from './devSafety.js';
