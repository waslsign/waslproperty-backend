import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * M7 B1 — design §23.1: dev link capture and fault injection need the
 * explicit flag AND NODE_ENV=development on a non-hosted deployment
 * (defence in depth behind env.ts's boot refusal).
 */

const { envMock, existsSyncMock } = vi.hoisted(() => ({
  envMock: {} as Record<string, unknown>,
  existsSyncMock: vi.fn(() => true),
}));

vi.mock('node:fs', async (importOriginal) => ({ ...(await importOriginal<typeof import('node:fs')>()), existsSync: existsSyncMock }));
vi.mock('../../src/config/env.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/config/env.js')>();
  return { ...actual, env: envMock };
});

vi.mock('../../src/lib/logger.js', () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { isDevFaultActive, isDevLinkCaptureEnabled } from '../../src/lib/devSafety.js';

const LOCAL_DEV = {
  NODE_ENV: 'development',
  DEPLOYMENT_HOSTED: false,
  COOKIE_SECURE: false,
  FRONTEND_URL: 'http://localhost:5174',
  BACKEND_PUBLIC_URL: 'http://localhost:4201',
  DEV_EXTERNAL_LINK_CAPTURE: false,
  DEV_FAULT_INJECTION: false,
};

describe('devSafety gates', () => {
  beforeEach(() => {
    for (const key of Object.keys(envMock)) delete envMock[key];
    Object.assign(envMock, LOCAL_DEV);
    existsSyncMock.mockReturnValue(true);
  });

  it('is off by default even in local development', () => {
    expect(isDevLinkCaptureEnabled()).toBe(false);
    expect(isDevFaultActive('work-order-document-storage')).toBe(false);
  });

  it('turns on only with the explicit flag in local development', () => {
    Object.assign(envMock, { DEV_EXTERNAL_LINK_CAPTURE: true, DEV_FAULT_INJECTION: true });
    expect(isDevLinkCaptureEnabled()).toBe(true);
    expect(isDevFaultActive('commitment-consumption')).toBe(true);
    existsSyncMock.mockReturnValue(false);
    expect(isDevFaultActive('commitment-consumption')).toBe(false);
  });

  it.each([
    ['test', { NODE_ENV: 'test' }],
    ['production', { NODE_ENV: 'production' }],
    ['hosted flag', { DEPLOYMENT_HOSTED: true }],
    ['secure cookies', { COOKIE_SECURE: true }],
    ['public frontend URL', { FRONTEND_URL: 'https://app.example.com' }],
    ['public backend URL', { BACKEND_PUBLIC_URL: 'https://api.example.com' }],
  ])('stays off with the flags set when %s', (_label, override) => {
    Object.assign(envMock, { DEV_EXTERNAL_LINK_CAPTURE: true, DEV_FAULT_INJECTION: true }, override);
    expect(isDevLinkCaptureEnabled()).toBe(false);
    expect(isDevFaultActive('supplier-invoice-posting')).toBe(false);
  });
});
