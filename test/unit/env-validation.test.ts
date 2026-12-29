import { describe, expect, it } from 'vitest';
import { envValidationSchema, isHostedDeployment } from '../../src/config/env.js';

// Only the fields with no default/optional() need to be supplied for a
// base-valid object; every test below overrides just what it's testing.
const validBase = {
  DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
  JWT_ACCESS_SECRET: 'a'.repeat(40),
  JWT_REFRESH_SECRET: 'b'.repeat(40),
  AWS_REGION: 'ap-southeast-2',
  S3_BUCKET_NAME: 'wasl-test-bucket',
};

describe('env validation', () => {
  describe('in production', () => {
    const prod = { ...validBase, NODE_ENV: 'production', COOKIE_SECURE: 'true' };

    it('accepts a strong secret and secure cookie config', () => {
      const result = envValidationSchema.safeParse(prod);
      expect(result.success).toBe(true);
    });

    it('rejects the literal .env.example placeholder secrets', () => {
      const result = envValidationSchema.safeParse({
        ...prod,
        JWT_ACCESS_SECRET: 'change_me_access',
        JWT_REFRESH_SECRET: 'change_me_refresh',
      });
      expect(result.success).toBe(false);
      const paths = result.success ? [] : result.error.issues.map((i) => i.path.join('.'));
      expect(paths).toContain('JWT_ACCESS_SECRET');
      expect(paths).toContain('JWT_REFRESH_SECRET');
    });

    it('rejects a secret shorter than the minimum production length', () => {
      const result = envValidationSchema.safeParse({
        ...prod,
        JWT_ACCESS_SECRET: 'too-short',
      });
      expect(result.success).toBe(false);
      const paths = result.success ? [] : result.error.issues.map((i) => i.path.join('.'));
      expect(paths).toContain('JWT_ACCESS_SECRET');
    });

    it('rejects COOKIE_SECURE=false', () => {
      const result = envValidationSchema.safeParse({ ...prod, COOKIE_SECURE: 'false' });
      expect(result.success).toBe(false);
      const paths = result.success ? [] : result.error.issues.map((i) => i.path.join('.'));
      expect(paths).toContain('COOKIE_SECURE');
    });
  });

  describe('in development', () => {
    it('still accepts the .env.example placeholder secrets and insecure cookies, so local setup keeps working', () => {
      const result = envValidationSchema.safeParse({
        ...validBase,
        NODE_ENV: 'development',
        JWT_ACCESS_SECRET: 'change_me_access',
        JWT_REFRESH_SECRET: 'change_me_refresh',
        COOKIE_SECURE: 'false',
      });
      expect(result.success).toBe(true);
    });
  });

  describe('in test', () => {
    it("accepts short, fixed, non-placeholder test secrets (this is .env.test's actual shape)", () => {
      const result = envValidationSchema.safeParse({
        ...validBase,
        NODE_ENV: 'test',
        JWT_ACCESS_SECRET: 'test_access_secret',
        JWT_REFRESH_SECRET: 'test_refresh_secret',
        COOKIE_SECURE: 'false',
      });
      expect(result.success).toBe(true);
    });

    it('still rejects the literal placeholder values outside development', () => {
      const result = envValidationSchema.safeParse({
        ...validBase,
        NODE_ENV: 'test',
        JWT_ACCESS_SECRET: 'change_me_access',
      });
      expect(result.success).toBe(false);
    });
  });

  describe('cookie SameSite/Secure combination, independent of NODE_ENV', () => {
    it('rejects SameSite=none without Secure=true', () => {
      const result = envValidationSchema.safeParse({
        ...validBase,
        NODE_ENV: 'development',
        COOKIE_SAME_SITE: 'none',
        COOKIE_SECURE: 'false',
      });
      expect(result.success).toBe(false);
      const paths = result.success ? [] : result.error.issues.map((i) => i.path.join('.'));
      expect(paths).toContain('COOKIE_SAME_SITE');
    });

    it('allows the legitimate cross-origin staging/prod combination (SameSite=none + Secure=true)', () => {
      const result = envValidationSchema.safeParse({
        ...validBase,
        NODE_ENV: 'production',
        COOKIE_SAME_SITE: 'none',
        COOKIE_SECURE: 'true',
      });
      expect(result.success).toBe(true);
    });
  });

  // M7 (maintenance-m7-architecture-design.md §23.1) — fail-closed dev switches.
  describe('M7 development switches', () => {
    const flags = ['DEV_EXTERNAL_LINK_CAPTURE', 'DEV_FAULT_INJECTION'] as const;
    const loopbackDev = {
      ...validBase,
      NODE_ENV: 'development',
      FRONTEND_URL: 'http://localhost:5174,http://127.0.0.1:5173',
      BACKEND_PUBLIC_URL: 'http://localhost:4201',
    };
    const issuesFor = (input: Record<string, unknown>) => {
      const result = envValidationSchema.safeParse(input);
      return result.success ? [] : result.error.issues;
    };

    it('defaults every new flag off and the M7 numeric settings to the documented defaults', () => {
      const result = envValidationSchema.safeParse(loopbackDev);
      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.data.DEV_EXTERNAL_LINK_CAPTURE).toBe(false);
      expect(result.data.DEV_FAULT_INJECTION).toBe(false);
      expect(result.data.DEPLOYMENT_HOSTED).toBe(false);
      expect(result.data.WORK_ORDER_SUBMISSION_LINK_EXPIRY_DAYS).toBe(14);
      expect(result.data.INVOICE_EXTRACTION_MAX_AI_CALLS_PER_DOCUMENT).toBe(2);
      expect(result.data.INVOICE_EXTRACTION_MAX_AI_CALLS_PER_WORK_ORDER).toBe(10);
    });

    it('bounds WORK_ORDER_SUBMISSION_LINK_EXPIRY_DAYS to 1–30', () => {
      expect(issuesFor({ ...loopbackDev, WORK_ORDER_SUBMISSION_LINK_EXPIRY_DAYS: '0' }).length).toBeGreaterThan(0);
      expect(issuesFor({ ...loopbackDev, WORK_ORDER_SUBMISSION_LINK_EXPIRY_DAYS: '31' }).length).toBeGreaterThan(0);
      expect(issuesFor({ ...loopbackDev, WORK_ORDER_SUBMISSION_LINK_EXPIRY_DAYS: '30' })).toEqual([]);
    });

    for (const flag of flags) {
      describe(flag, () => {
        it('is accepted with loopback development', () => {
          const result = envValidationSchema.safeParse({ ...loopbackDev, [flag]: 'true' });
          expect(result.success).toBe(true);
          if (result.success) expect(result.data[flag]).toBe(true);
        });

        it('is refused with NODE_ENV=production', () => {
          const issues = issuesFor({ ...validBase, NODE_ENV: 'production', COOKIE_SECURE: 'true', [flag]: 'true' });
          const issue = issues.find((i) => i.path.join('.') === flag);
          expect(issue?.message).toBe(`${flag} may only be enabled with NODE_ENV=development`);
        });

        it('is refused with NODE_ENV=test', () => {
          const issues = issuesFor({ ...loopbackDev, NODE_ENV: 'test', [flag]: 'true' });
          expect(issues.map((i) => i.path.join('.'))).toContain(flag);
        });

        it('is refused with development + DEPLOYMENT_HOSTED=true', () => {
          const issues = issuesFor({ ...loopbackDev, DEPLOYMENT_HOSTED: 'true', [flag]: 'true' });
          const issue = issues.find((i) => i.path.join('.') === flag);
          expect(issue?.message).toBe(`${flag} must never be enabled in a hosted environment`);
        });

        it('is refused with development + COOKIE_SECURE=true', () => {
          const issues = issuesFor({ ...loopbackDev, COOKIE_SECURE: 'true', [flag]: 'true' });
          expect(issues.map((i) => i.path.join('.'))).toContain(flag);
        });

        it('is refused with development + a non-loopback FRONTEND_URL entry', () => {
          const issues = issuesFor({
            ...loopbackDev,
            FRONTEND_URL: 'http://localhost:5174,https://app.example.com',
            [flag]: 'true',
          });
          expect(issues.map((i) => i.path.join('.'))).toContain(flag);
        });

        it('is refused with development + a non-loopback BACKEND_PUBLIC_URL', () => {
          const issues = issuesFor({ ...loopbackDev, BACKEND_PUBLIC_URL: 'https://api.example.com', [flag]: 'true' });
          expect(issues.map((i) => i.path.join('.'))).toContain(flag);
        });
      });
    }

    it('isHostedDeployment treats *.localhost and ::1 as loopback and an unparseable URL as hosted', () => {
      const base = { DEPLOYMENT_HOSTED: false, COOKIE_SECURE: false, BACKEND_PUBLIC_URL: 'http://[::1]:4100' };
      expect(isHostedDeployment({ ...base, FRONTEND_URL: 'http://app.localhost:5174' })).toBe(false);
      expect(isHostedDeployment({ ...base, FRONTEND_URL: 'not a url' })).toBe(true);
    });
  });

  describe('DEMO_ENQUIRY_NOTIFY_TO (public website demo enquiry notification mailbox)', () => {
    const parse = (value?: string) =>
      envValidationSchema.safeParse({ ...validBase, NODE_ENV: 'test', DEMO_ENQUIRY_NOTIFY_TO: value });

    it('is optional — unset parses as undefined (enquiries record NOT_CONFIGURED)', () => {
      const result = parse(undefined);
      expect(result.success).toBe(true);
      expect(result.success && result.data.DEMO_ENQUIRY_NOTIFY_TO).toBeUndefined();
    });

    it('treats a blank value (as pinned in .env.test) as unset', () => {
      for (const blank of ['', '   ']) {
        const result = parse(blank);
        expect(result.success).toBe(true);
        expect(result.success && result.data.DEMO_ENQUIRY_NOTIFY_TO).toBeUndefined();
      }
    });

    it('accepts a single valid email address, trimmed', () => {
      const result = parse('  sales@example.test ');
      expect(result.success).toBe(true);
      expect(result.success && result.data.DEMO_ENQUIRY_NOTIFY_TO).toBe('sales@example.test');
    });

    it('rejects a value that is not a single valid email address', () => {
      for (const invalid of ['sales', 'sales@example.test,support@example.test', 'Sales <sales@example.test>']) {
        const result = parse(invalid);
        expect(result.success).toBe(false);
        const paths = result.success ? [] : result.error.issues.map((i) => i.path.join('.'));
        expect(paths).toContain('DEMO_ENQUIRY_NOTIFY_TO');
      }
    });
  });
});
