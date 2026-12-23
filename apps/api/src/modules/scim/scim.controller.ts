import { FastifyReply, FastifyRequest } from 'fastify';
import {
  SCIM_CONTENT_TYPE,
  ScimError,
  ScimGroupPayload,
  ScimPatchOpPayload,
  scimService,
  ScimUserPayload,
} from './scim.service';

function sendScim(reply: FastifyReply, statusCode: number, body?: unknown) {
  reply.header('Content-Type', SCIM_CONTENT_TYPE);
  if (statusCode === 204 || body === undefined) {
    return reply.code(statusCode).send();
  }
  return reply.code(statusCode).send(body);
}

function handleScimError(reply: FastifyReply, err: unknown) {
  if (err instanceof ScimError) {
    return sendScim(reply, err.status, err.toResponse());
  }
  const message = err instanceof Error ? err.message : 'Internal SCIM error';
  const fallback = new ScimError(500, message);
  return sendScim(reply, 500, fallback.toResponse());
}

function getWorkspaceId(request: FastifyRequest): string {
  const wsId = (request as FastifyRequest & { scimWorkspaceId?: string }).scimWorkspaceId;
  if (!wsId) {
    throw new ScimError(401, 'SCIM workspace context missing.');
  }
  return wsId;
}

export class ScimProvisioningController {
  async getServiceProviderConfig(_request: FastifyRequest, reply: FastifyReply) {
    return sendScim(reply, 200, scimService.getServiceProviderConfig());
  }

  async getSchemas(_request: FastifyRequest, reply: FastifyReply) {
    return sendScim(reply, 200, scimService.getSchemas());
  }

  async getResourceTypes(_request: FastifyRequest, reply: FastifyReply) {
    return sendScim(reply, 200, scimService.getResourceTypes());
  }

  // ── Users ──────────────────────────────────────────────────────────────────

  async listUsers(request: FastifyRequest, reply: FastifyReply) {
    try {
      const workspaceId = getWorkspaceId(request);
      const query = (request.query ?? {}) as {
        filter?: string;
        startIndex?: string;
        count?: string;
      };
      const result = await scimService.listUsers(workspaceId, {
        filter: query.filter,
        startIndex: query.startIndex ? Number(query.startIndex) : undefined,
        count: query.count ? Number(query.count) : undefined,
      });
      return sendScim(reply, 200, result);
    } catch (err) {
      return handleScimError(reply, err);
    }
  }

  async getUser(request: FastifyRequest, reply: FastifyReply) {
    try {
      const workspaceId = getWorkspaceId(request);
      const { id } = request.params as { id: string };
      const user = await scimService.getUser(workspaceId, id);
      return sendScim(reply, 200, user);
    } catch (err) {
      return handleScimError(reply, err);
    }
  }

  async createUser(request: FastifyRequest, reply: FastifyReply) {
    try {
      const workspaceId = getWorkspaceId(request);
      const user = await scimService.createUser(
        workspaceId,
        request.body as ScimUserPayload,
        request.ip,
      );
      return sendScim(reply, 201, user);
    } catch (err) {
      return handleScimError(reply, err);
    }
  }

  async replaceUser(request: FastifyRequest, reply: FastifyReply) {
    try {
      const workspaceId = getWorkspaceId(request);
      const { id } = request.params as { id: string };
      const user = await scimService.replaceUser(
        workspaceId,
        id,
        request.body as ScimUserPayload,
        request.ip,
      );
      return sendScim(reply, 200, user);
    } catch (err) {
      return handleScimError(reply, err);
    }
  }

  async patchUser(request: FastifyRequest, reply: FastifyReply) {
    try {
      const workspaceId = getWorkspaceId(request);
      const { id } = request.params as { id: string };
      const user = await scimService.patchUser(
        workspaceId,
        id,
        request.body as ScimPatchOpPayload,
        request.ip,
      );
      return sendScim(reply, 200, user);
    } catch (err) {
      return handleScimError(reply, err);
    }
  }

  async deleteUser(request: FastifyRequest, reply: FastifyReply) {
    try {
      const workspaceId = getWorkspaceId(request);
      const { id } = request.params as { id: string };
      await scimService.deleteUser(workspaceId, id, request.ip);
      return sendScim(reply, 204);
    } catch (err) {
      return handleScimError(reply, err);
    }
  }

  // ── Groups ─────────────────────────────────────────────────────────────────

  async listGroups(request: FastifyRequest, reply: FastifyReply) {
    try {
      const workspaceId = getWorkspaceId(request);
      const query = (request.query ?? {}) as {
        filter?: string;
        startIndex?: string;
        count?: string;
      };
      const result = await scimService.listGroups(workspaceId, {
        filter: query.filter,
        startIndex: query.startIndex ? Number(query.startIndex) : undefined,
        count: query.count ? Number(query.count) : undefined,
      });
      return sendScim(reply, 200, result);
    } catch (err) {
      return handleScimError(reply, err);
    }
  }

  async getGroup(request: FastifyRequest, reply: FastifyReply) {
    try {
      const workspaceId = getWorkspaceId(request);
      const { id } = request.params as { id: string };
      const group = await scimService.getGroup(workspaceId, id);
      return sendScim(reply, 200, group);
    } catch (err) {
      return handleScimError(reply, err);
    }
  }

  async createGroup(request: FastifyRequest, reply: FastifyReply) {
    try {
      const workspaceId = getWorkspaceId(request);
      const group = await scimService.createGroup(
        workspaceId,
        request.body as ScimGroupPayload,
        request.ip,
      );
      return sendScim(reply, 201, group);
    } catch (err) {
      return handleScimError(reply, err);
    }
  }

  async replaceGroup(request: FastifyRequest, reply: FastifyReply) {
    try {
      const workspaceId = getWorkspaceId(request);
      const { id } = request.params as { id: string };
      const group = await scimService.replaceGroup(
        workspaceId,
        id,
        request.body as ScimGroupPayload,
        request.ip,
      );
      return sendScim(reply, 200, group);
    } catch (err) {
      return handleScimError(reply, err);
    }
  }

  async patchGroup(request: FastifyRequest, reply: FastifyReply) {
    try {
      const workspaceId = getWorkspaceId(request);
      const { id } = request.params as { id: string };
      const group = await scimService.patchGroup(
        workspaceId,
        id,
        request.body as ScimPatchOpPayload,
        request.ip,
      );
      return sendScim(reply, 200, group);
    } catch (err) {
      return handleScimError(reply, err);
    }
  }

  async deleteGroup(request: FastifyRequest, reply: FastifyReply) {
    try {
      const workspaceId = getWorkspaceId(request);
      const { id } = request.params as { id: string };
      await scimService.deleteGroup(workspaceId, id, request.ip);
      return sendScim(reply, 204);
    } catch (err) {
      return handleScimError(reply, err);
    }
  }
}

export const scimProvisioningController = new ScimProvisioningController();
