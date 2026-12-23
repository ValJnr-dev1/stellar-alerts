import { FastifyRequest, FastifyReply } from 'fastify';
import { AuthorizationError, AuthenticationError } from '../lib/errors';
import { prisma } from '../lib/prisma';

export type PlatformRole = 'user' | 'secops' | 'platform_admin';

/**
 * Fastify preHandler enforcing an internal PlatformRole (e.g. `secops`, `platform_admin`).
 * Standard workspace users (`platformRole === 'user'`) always receive 403 Forbidden.
 */
export function requirePlatformRole(allowedRoles: PlatformRole[]) {
  return async (request: FastifyRequest, _reply: FastifyReply) => {
    const user = request.user as (typeof request.user & { platformRole?: PlatformRole }) | undefined;
    if (!user?.id) {
      throw new AuthenticationError('Authentication required.', 'AUTH_REQUIRED');
    }

    let role = user.platformRole;
    if (!role) {
      const dbUser = await prisma.user.findUnique({
        where: { id: user.id },
        select: { platformRole: true },
      });
      role = (dbUser?.platformRole as PlatformRole | undefined) ?? 'user';
    }

    if (!allowedRoles.includes(role)) {
      throw new AuthorizationError(
        'Internal SecOps role required to access this resource.',
        'PLATFORM_ROLE_REQUIRED'
      );
    }

    user.platformRole = role;
  };
}
