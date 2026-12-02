import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGameHallServer, type RunningGameHallServer } from '../../src/server';

const running: RunningGameHallServer[] = [];
afterEach(async () => {
  for (const server of running.splice(0)) await server.close();
  vi.unstubAllEnvs();
});

async function start() {
  const server = await createGameHallServer({
    databasePath: ':memory:', host: '127.0.0.1', port: 0, isProduction: true, isTest: true,
    publicOrigin: 'https://gamehall.example', allowedOrigins: new Set(['https://gamehall.example']),
    webDistPath: path.resolve('test', 'missing-web-dist'),
  }).start();
  running.push(server);
  return server;
}

describe('course release acceptance endpoints', () => {
  it('reports a healthy immutable release and retains secure session cookies', async () => {
    vi.stubEnv('GAMEHALL_LAB_REVISION', 'ecs-v2');
    vi.stubEnv('GAMEHALL_LAB_COMMIT', 'a'.repeat(40));
    const server = await start();
    const health = await fetch(`${server.url}/health`);
    expect(health.status).toBe(200);
    expect(await health.text()).toBe('ok');
    expect(health.headers.get('cache-control')).toBe('no-store');
    const hello = await (await fetch(`${server.url}/api/hello`)).json();
    expect(hello).toMatchObject({ revision: 'ecs-v2', commit: 'a'.repeat(40) });
    const version = await (await fetch(`${server.url}/api/version`)).json();
    expect(version).toMatchObject({ revision: 'ecs-v2', commit: 'a'.repeat(40) });
    const session = await fetch(`${server.url}/api/session`, { method: 'POST' });
    expect(session.headers.get('set-cookie')).toContain('Secure');
  });

  it('makes the release gate fail while preserving the ordinary liveness endpoint', async () => {
    vi.stubEnv('GAMEHALL_LAB_HEALTH_FAILURE', '1');
    const server = await start();
    expect((await fetch(`${server.url}/health`)).status).toBe(503);
    expect((await fetch(`${server.url}/healthz`)).status).toBe(200);
  });
});
