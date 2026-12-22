import { prisma } from '../../lib/prisma';
import { NotFoundError, ValidationError } from '../../lib/errors';

export type IncidentStatus = 'open' | 'investigating' | 'mitigated' | 'resolved';
export type IncidentSeverity = 'low' | 'medium' | 'high' | 'critical';

const ALLOWED_TRANSITIONS: Record<IncidentStatus, IncidentStatus[]> = {
  open: ['investigating', 'mitigated', 'resolved'],
  investigating: ['mitigated', 'resolved'],
  mitigated: ['investigating', 'resolved'],
  resolved: [],
};

const SEVERITY_SLA_MINUTES: Record<IncidentSeverity, number> = {
  critical: 15,
  high: 60,
  medium: 240,
  low: 1440,
};

export interface CreateIncidentInput {
  title: string;
  description: string;
  severity?: IncidentSeverity;
  assigneeId?: string;
}

export class SecOpsIncidentsService {
  async listIncidents(status?: IncidentStatus) {
    return prisma.incident.findMany({
      where: status ? { status } : undefined,
      include: { timeline: { orderBy: { createdAt: 'asc' } } },
      orderBy: { createdAt: 'desc' },
    });
  }

  async createIncident(
    actor: { id: string; role: string },
    input: CreateIncidentInput
  ) {
    const severity = input.severity ?? 'medium';
    const slaMinutes = SEVERITY_SLA_MINUTES[severity];

    return prisma.$transaction(async (tx) => {
      const incident = await tx.incident.create({
        data: {
          title: input.title,
          description: input.description,
          severity,
          slaMinutes,
          assigneeId: input.assigneeId,
          createdById: actor.id,
          status: 'open',
          timeline: {
            create: {
              authorId: actor.id,
              action: 'incident.created',
              note: `Incident opened with severity ${severity}`,
              toStatus: 'open',
            },
          },
        },
        include: { timeline: true },
      });

      await tx.platformAuditLog.create({
        data: {
          actorId: actor.id,
          actorRole: actor.role,
          action: 'secops.incident.created',
          targetId: incident.id,
          metadata: { severity, slaMinutes },
        },
      });

      return incident;
    });
  }

  async transitionStatus(
    actor: { id: string; role: string },
    incidentId: string,
    toStatus: IncidentStatus,
    note?: string
  ) {
    const existing = await prisma.incident.findUnique({ where: { id: incidentId } });
    if (!existing) {
      throw new NotFoundError('Incident not found.', 'INCIDENT_NOT_FOUND');
    }

    const fromStatus = existing.status as IncidentStatus;
    if (!ALLOWED_TRANSITIONS[fromStatus].includes(toStatus)) {
      throw new ValidationError(
        `Invalid incident transition from ${fromStatus} to ${toStatus}.`,
        { fromStatus, toStatus },
        'INVALID_INCIDENT_TRANSITION'
      );
    }

    return prisma.$transaction(async (tx) => {
      const updated = await tx.incident.update({
        where: { id: incidentId },
        data: {
          status: toStatus,
          ...(toStatus === 'resolved' ? { resolvedAt: new Date() } : {}),
          timeline: {
            create: {
              authorId: actor.id,
              action: 'incident.status_changed',
              note: note?.trim() || `Transitioned from ${fromStatus} to ${toStatus}`,
              fromStatus,
              toStatus,
            },
          },
        },
        include: { timeline: { orderBy: { createdAt: 'asc' } } },
      });

      await tx.platformAuditLog.create({
        data: {
          actorId: actor.id,
          actorRole: actor.role,
          action: 'secops.incident.transitioned',
          targetId: incidentId,
          metadata: { fromStatus, toStatus },
        },
      });

      return updated;
    });
  }

  async addTimelineNote(
    actor: { id: string; role: string },
    incidentId: string,
    note: string
  ) {
    const existing = await prisma.incident.findUnique({ where: { id: incidentId } });
    if (!existing) {
      throw new NotFoundError('Incident not found.', 'INCIDENT_NOT_FOUND');
    }

    return prisma.$transaction(async (tx) => {
      const entry = await tx.incidentTimelineEntry.create({
        data: {
          incidentId,
          authorId: actor.id,
          action: 'incident.note',
          note,
        },
      });

      await tx.platformAuditLog.create({
        data: {
          actorId: actor.id,
          actorRole: actor.role,
          action: 'secops.incident.note_added',
          targetId: incidentId,
        },
      });

      return entry;
    });
  }
}

export const secOpsIncidentsService = new SecOpsIncidentsService();
