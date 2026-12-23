import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { SCIM_CONTENT_TYPE, ScimError, scimService } from './scim.service';
import { scimProvisioningController } from './scim.controller';

declare module 'fastify' {
  interface FastifyRequest {
    scimWorkspaceId?: string;
    scimTokenId?: string;
  }
}

async function scimAuthHook(request: FastifyRequest, reply: FastifyReply) {
  const authHeader = request.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    const err = new ScimError(401, 'Missing or invalid SCIM Bearer token.');
    return reply
      .header('Content-Type', SCIM_CONTENT_TYPE)
      .code(401)
      .send(err.toResponse());
  }

  const rawToken = authHeader.slice('Bearer '.length).trim();
  try {
    const { workspaceId, tokenId } = await scimService.authenticateToken(rawToken);
    request.scimWorkspaceId = workspaceId;
    request.scimTokenId = tokenId;
  } catch (error) {
    const scimErr =
      error instanceof ScimError
        ? error
        : new ScimError(401, 'SCIM bearer authentication failed.');
    return reply
      .header('Content-Type', SCIM_CONTENT_TYPE)
      .code(scimErr.status)
      .send(scimErr.toResponse());
  }
}

export async function scimRoutes(app: FastifyInstance) {
  app.register(async (scim) => {
    // Support RFC 7644 application/scim+json request payloads
    scim.addContentTypeParser(
      'application/scim+json',
      { parseAs: 'string' },
      (_req, body, done) => {
        try {
          const text = typeof body === 'string' ? body : body.toString('utf8');
          done(null, text ? JSON.parse(text) : {});
        } catch (err) {
          done(err as Error, undefined);
        }
      },
    );

    scim.addHook('preHandler', scimAuthHook);

    // Discovery endpoints
    scim.get(
      '/scim/v2/ServiceProviderConfig',
      scimProvisioningController.getServiceProviderConfig.bind(scimProvisioningController),
    );
    scim.get(
      '/scim/v2/Schemas',
      scimProvisioningController.getSchemas.bind(scimProvisioningController),
    );
    scim.get(
      '/scim/v2/ResourceTypes',
      scimProvisioningController.getResourceTypes.bind(scimProvisioningController),
    );

    // Users CRUD + PATCH
    scim.get(
      '/scim/v2/Users',
      scimProvisioningController.listUsers.bind(scimProvisioningController),
    );
    scim.post(
      '/scim/v2/Users',
      scimProvisioningController.createUser.bind(scimProvisioningController),
    );
    scim.get(
      '/scim/v2/Users/:id',
      scimProvisioningController.getUser.bind(scimProvisioningController),
    );
    scim.put(
      '/scim/v2/Users/:id',
      scimProvisioningController.replaceUser.bind(scimProvisioningController),
    );
    scim.patch(
      '/scim/v2/Users/:id',
      scimProvisioningController.patchUser.bind(scimProvisioningController),
    );
    scim.delete(
      '/scim/v2/Users/:id',
      scimProvisioningController.deleteUser.bind(scimProvisioningController),
    );

    // Groups CRUD + PATCH
    scim.get(
      '/scim/v2/Groups',
      scimProvisioningController.listGroups.bind(scimProvisioningController),
    );
    scim.post(
      '/scim/v2/Groups',
      scimProvisioningController.createGroup.bind(scimProvisioningController),
    );
    scim.get(
      '/scim/v2/Groups/:id',
      scimProvisioningController.getGroup.bind(scimProvisioningController),
    );
    scim.put(
      '/scim/v2/Groups/:id',
      scimProvisioningController.replaceGroup.bind(scimProvisioningController),
    );
    scim.patch(
      '/scim/v2/Groups/:id',
      scimProvisioningController.patchGroup.bind(scimProvisioningController),
    );
    scim.delete(
      '/scim/v2/Groups/:id',
      scimProvisioningController.deleteGroup.bind(scimProvisioningController),
    );
  });
}
