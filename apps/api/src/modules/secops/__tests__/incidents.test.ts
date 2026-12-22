import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';
import { secOpsIncidentsRoutes } from '../incidents.routes';
import { AppError } from '../../../lib/errors';

const mocks = vi.hoisted(() => {
  const incidents: any[] = [];
  const auditLogs: any[] = [];
  const timelineEntries: any[] = [];
  let userRole = 'user';

  return {
    incidents,
    auditLogs,
    timelineEntries,
    setUserRole: (r: string) => {
      userRole = r;
    },
    getUserRole: () => userRole,
  };
});

vi.mock('../../../middleware/auth.middleware', () => ({
  authenticateHook: async (request: any) => {
    request.user = {
      id: 'user-1',
      email: 'user@example.test',
      platformRole: mocks.getUserRole(),
    };
  },
}));

vi.mock('../../../lib/prisma', () => ({
  prisma: {
    user: {
      findUnique: vi.fn(async () => ({ platformRole: mocks.getUserRole() })),
    },
    incident: {
      findMany: vi.fn(async () => mocks.incidents),
      findUnique: vi.fn(async ({ where }: any) =>
        mocks.incidents.find((i) => i.id === where.id) ?? null
      ),
    },
    $transaction: vi.fn(async (fn: any) => {
      const tx = {
        incident: {
          create: async ({ data }: any) => {
            const created = {
              id: `inc-${mocks.incidents.length + 1}`,
              title: data.title,
              description: data.description,
              severity: data.severity,
              slaMinutes: data.slaMinutes,
              status: data.status,
              createdById: data.createdById,
              timeline: [data.timeline.create],
            };
            mocks.incidents.push(created);
            return created;
          },
          update: async ({ where, data }: any) => {
            const inc = mocks.incidents.find((i) => i.id === where.id);
            inc.status = data.status;
            if (data.resolvedAt) inc.resolvedAt = data.resolvedAt;
            inc.timeline.push(data.timeline.create);
            return inc;
          },
        },
        incidentTimelineEntry: {
          create: async ({ data }: any) => {
            mocks.timelineEntries.push(data);
            return { id: `tl-${mocks.timelineEntries.length}`, ...data };
          },
        },
        platformAuditLog: {
          create: async ({ data }: any) => {
            mocks.auditLogs.push(data);
            return data;
          },
        },
      };
      return fn(tx);
    }),
  },
}));

describe('SecOps Incidents API (#1105)', () => {
  beforeEach(() => {
    mocks.incidents.length = 0;
    mocks.auditLogs.length = 0;
    mocks.timelineEntries.length = 0;
    mocks.setUserRole('user');
  });

  async function buildTestApp() {
    const app = Fastify();
    app.setErrorHandler((err, _req, reply) => {
      if (err instanceof AppError) {
        return reply.code(err.statusCode).send({ error: err.code, message: err.message });
      }
      return reply.code(500).send({ error: 'INTERNAL_ERROR' });
    });
    await app.register(secOpsIncidentsRoutes);
    return app;
  }

  it('returns 403 for standard workspace owner (platformRole === "user")', async () => {
    mocks.setUserRole('user');
    const app = await buildTestApp();

    const listRes = await app.inject({ method: 'GET', url: '/secops/incidents' });
    expect(listRes.statusCode).toBe(403);

    const createRes = await app.inject({
      method: 'POST',
      url: '/internal/incidents',
      payload: { title: 'Test', description: 'Blocked' },
    });
    expect(createRes.statusCode).toBe(403);
  });

  it('allows secops role to create, transition, and record PlatformAuditLog', async () => {
    mocks.setUserRole('secops');
    const app = await buildTestApp();

    const createRes = await app.inject({
      method: 'POST',
      url: '/secops/incidents',
      payload: {
        title: 'Soroban RPC latency spike',
        description: 'p99 > 4s',
        severity: 'high',
      },
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json();
    expect(created.status).toBe('open');
    expect(created.slaMinutes).toBe(60);

    const transitionRes = await app.inject({
      method: 'PATCH',
      url: `/secops/incidents/${created.id}/status`,
      payload: { status: 'investigating', note: 'Checking RPC nodes' },
    });
    expect(transitionRes.statusCode).toBe(200);
    expect(transitionRes.json().status).toBe('investigating');
    expect(mocks.auditLogs.map((a) => a.action)).toEqual([
      'secops.incident.created',
      'secops.incident.transitioned',
    ]);
  });
});
