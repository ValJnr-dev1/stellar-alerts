import { ApolloServer } from '@apollo/server';
import { fastifyApolloDrainPlugin, fastifyApolloHandler } from '@as-integrations/fastify';
import { FastifyInstance, FastifyRequest } from 'fastify';
import { redis } from '../../lib/redis';
import { prisma } from '../../lib/prisma';
import { typeDefs } from './graphql.schema';
import { createResolvers } from './graphql.resolvers';
import {
  createWalletPaymentsLoader,
  GraphqlContext,
  resolveGraphqlWorkspaceContext,
  validateQueryLimits,
} from './workspace-graphql-context';

export const graphqlRoutes = async (app: FastifyInstance) => {
  const resolvers = createResolvers(redis);

  const server = new ApolloServer<GraphqlContext>({
    typeDefs,
    resolvers,
    plugins: [
      fastifyApolloDrainPlugin(app),
      {
        async requestDidStart() {
          return {
            async didResolveOperation(requestContext) {
              validateQueryLimits(requestContext.document, {
                maxDepth: 6,
                maxComplexity: 250,
              });
            },
          };
        },
      },
    ],
  });

  await server.start();

  const handler = fastifyApolloHandler(server, {
    context: async (request: FastifyRequest): Promise<GraphqlContext> => {
      const workspaceId = request.headers['x-workspace-id'] as string | undefined;
      const userId = request.headers['x-user-id'] as string | undefined;
      const role = request.headers['x-workspace-role'] as string | undefined;
      const experience = request.headers['x-workspace-experience'] as string | undefined;

      const workspaceContext = resolveGraphqlWorkspaceContext({
        workspaceId,
        userId,
        role,
        experience,
      });

      if (!workspaceContext) {
        return {};
      }

      return {
        workspaceContext,
        loaders: {
          paymentsByWalletId: createWalletPaymentsLoader(async (walletIds) => {
            return prisma.payment.findMany({
              where: {
                walletId: { in: [...walletIds] },
                wallet: { userId: workspaceContext.userId },
              },
            });
          }, workspaceContext.workspaceId),
        },
      };
    },
  });

  app.route({
    url: '/graphql',
    method: ['GET', 'POST'],
    handler,
  });
};
