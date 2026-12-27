import { describe, expect, it } from 'vitest';
import app from '../src/worker/index';
import { isAllowedHost, isAllowedOrigin, resolveOrigin, resolveRpID } from '../src/worker/auth';
import type { Env } from '../src/worker/types';

describe('Domains & Environment Configuration (De-personalization)', () => {
  const staging = 'staging-money-flow.workers.dev';
  const branch = 'feature-837-money-flow.workers.dev';
  const dummyEnv: Env = {
    KV: {} as any,
    OAUTH_KV: {} as any,
    DB: {} as any,
    ASSETS: {} as any,
    SESSION_SECRET: 'test-session-secret-for-testing-only-min-32-chars',
    SETUP_TOKEN: 'test-setup-token',
    APP_DOMAIN: 'app.example.com',
  };

  describe('isAllowedHost & Host Security (Anti-Spoofing)', () => {
    it('allows the canonical production domain and the edge host', () => {
      expect(isAllowedHost('app.example.com', 'app.example.com', 'app.example.com')).toBe(true);
      expect(isAllowedHost('app.example.com', 'any-edge.com', 'app.example.com')).toBe(true);
    });

    it('only adds exact hostnames configured on the current worker', () => {
      expect(isAllowedHost(staging, branch)).toBe(false);
      expect(isAllowedHost(staging, branch, undefined, [staging])).toBe(true);
      expect(isAllowedHost(`other-${staging}`, branch, undefined, [staging])).toBe(false);
      expect(isAllowedHost(branch, branch)).toBe(true);
    });

    it('allows localhost and 127.0.0.1 for local development', () => {
      expect(isAllowedHost('localhost', 'localhost', 'app.example.com')).toBe(true);
      expect(isAllowedHost('127.0.0.1', '127.0.0.1', 'app.example.com')).toBe(true);
    });

    it('BLOCKS host-spoofing attempts (evil.com, attacker.com)', () => {
      expect(isAllowedHost('evil.com', 'app.example.com', 'app.example.com')).toBe(false);
      expect(isAllowedHost('attacker.com', 'localhost', 'app.example.com')).toBe(false);
      expect(isAllowedHost('not-real-subdomain.com', 'staging-money-flow.workers.dev')).toBe(
        false,
      );
    });

    it.each(['evil.workers.dev', branch, staging])('excludes %s from production', (host) => {
      expect(isAllowedHost(host, dummyEnv.APP_DOMAIN!, dummyEnv.APP_DOMAIN)).toBe(false);
    });
  });

  describe('resolveRpID & resolveOrigin', () => {
    it('1. Production: correctly determines the production domain', () => {
      const c = {
        req: {
          url: 'https://app.example.com/api/auth/login/options',
          header: (name: string) => (name === 'host' ? 'app.example.com' : undefined),
        },
        env: dummyEnv,
      };
      expect(resolveRpID(c)).toBe('app.example.com');
      expect(resolveOrigin(c)).toBe('https://app.example.com');
    });

    it('2. Staging: correctly determines the staging preview origin and RP ID', () => {
      const c = {
        req: {
          url: 'https://staging-money-flow.workers.dev/api/auth/login/options',
          header: (name: string) =>
            name === 'origin'
              ? 'https://staging-money-flow.workers.dev'
              : name === 'host'
                ? 'staging-money-flow.workers.dev'
                : undefined,
        },
        env: {
          ...dummyEnv,
          APP_DOMAIN: 'staging-money-flow.workers.dev',
        },
      };
      expect(resolveRpID(c)).toBe('staging-money-flow.workers.dev');
      expect(resolveOrigin(c)).toBe('https://staging-money-flow.workers.dev');
    });

    it.each([dummyEnv, { ...dummyEnv, APP_DOMAIN: 'demo.money-flow.arsols.com', DEMO_MODE: '1' }])(
      'ignores preview Origin and forwarded host on $APP_DOMAIN',
      async (env) => {
        const url = `https://${env.APP_DOMAIN}/api/auth/me`;
        const headers = new Headers({ Origin: `https://${staging}`, 'X-Forwarded-Host': branch });
        const c = { req: { url, headers }, env };
        expect(isAllowedOrigin(headers.get('Origin')!, c)).toBe(false);
        expect(resolveOrigin(c)).toBe(`https://${env.APP_DOMAIN}`);
        expect(resolveRpID(c)).toBe(env.APP_DOMAIN);
        const res = await app.request(url, { method: 'OPTIONS', headers }, env);
        expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
      },
    );

    it('allows staging on a branch preview while preserving the branch origin by default', () => {
      const env = { ...dummyEnv, APP_DOMAIN: undefined, DEMO_MODE: '1', EXTRA_ALLOWED_HOSTS: [staging] };
      const headers = new Headers();
      const c = { req: { url: `https://${branch}/api/auth/me`, headers }, env };
      expect(resolveOrigin(c)).toBe(`https://${branch}`);
      expect(resolveRpID(c)).toBe(branch);
      expect(isAllowedOrigin(`https://${staging}`, c)).toBe(true);
      headers.set('Origin', `https://${staging}`);
      expect(resolveOrigin(c)).toBe(`https://${staging}`);
      expect(resolveRpID(c)).toBe(staging);
    });

    it('4. Localhost: allows a port and extracts a clean RP ID without the port', () => {
      const c = {
        req: {
          url: 'http://localhost:8787/api/auth/login/options',
          header: (name: string) =>
            name === 'origin'
              ? 'http://localhost:8787'
              : name === 'host'
                ? 'localhost:8787'
                : undefined,
        },
        env: {
          ...dummyEnv,
          APP_DOMAIN: 'localhost:8787',
        },
      };
      expect(resolveRpID(c)).toBe('localhost');
      expect(resolveOrigin(c)).toBe('http://localhost:8787');
    });

    it('spoofing protection: when Origin: https://evil.com is passed, drops it and uses the edge host', () => {
      const c = {
        req: {
          url: 'https://app.example.com/api/auth/login/options',
          header: (name: string) => (name === 'origin' ? 'https://evil.com' : undefined),
        },
        env: dummyEnv,
      };
      expect(resolveRpID(c)).toBe('app.example.com');
      expect(resolveOrigin(c)).toBe('https://app.example.com');
    });
  });

  describe('CORS Whitelist & Preflight', () => {
    it('allows trusted domains and returns Access-Control-Allow-Origin', async () => {
      const res = await app.request(
        'http://localhost:8787/api/auth/me',
        {
          method: 'OPTIONS',
          headers: {
            Origin: 'http://localhost:8787',
            'Access-Control-Request-Method': 'GET',
          },
        },
        dummyEnv,
      );
      expect(res.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:8787');
      expect(res.headers.get('Access-Control-Allow-Credentials')).toBe('true');
    });

    it('BLOCKS an untrusted origin (Access-Control-Allow-Origin is not set)', async () => {
      const res = await app.request(
        'https://app.example.com/api/auth/me',
        {
          method: 'OPTIONS',
          headers: {
            Origin: 'https://evil-attacker.com',
            'Access-Control-Request-Method': 'GET',
          },
        },
        dummyEnv,
      );
      expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
    });
  });
});
