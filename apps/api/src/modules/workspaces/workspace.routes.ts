import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../../lib/prisma';
import { authenticateHook } from '../../middleware/auth.middleware';
import {
  requireWorkspacePermission,
  resolveWorkspaceContext,
} from '../../middleware/workspace-auth.middleware';
import { syncMemberExperiences } from './experience-grants.service';
import { workspaceService } from './workspace.service';

const createWorkspaceSchema = z.object({
  name: z.string().trim().min(1).max(100),
  type: z.enum(['personal', 'business', 'project']).default('personal'),
  initialExperience: z.enum(['freelancer', 'merchant', 'developer', 'soroban']).optional(),
});

const updateWorkspaceSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
});

const updateProfileSchema = z.object({
  displayName: z.string().trim().min(1).max(100).nullable().optional(),
  defaultWorkspaceId: z.string().trim().min(1).optional(),
  completeOnboarding: z.boolean().optional(),
});

const grantExperienceSchema = z.object({
  experience: z.enum(['freelancer', 'merchant', 'developer', 'soroban']),
});

export async function workspaceRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authenticateHook);

  // List active workspaces & granted experiences for the authenticated user
  app.get('/workspaces', async (request, reply) => {
    const userId = request.user!.id;
    await workspaceService.ensureDefaultWorkspaceForUser(userId, 'personal');
    const workspaces = await workspaceService.listUserWorkspaces(userId);
    return reply.send({ success: true, workspaces });
  });

  // Create a new workspace (creator becomes Owner)
  app.post('/workspaces', async (request, reply) => {
    const parsed = createWorkspaceSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        success: false,
        error: 'VALIDATION_ERROR',
        details: parsed.error.flatten(),
      });
    }

    const workspace = await workspaceService.createWorkspace(request.user!.id, parsed.data);
    return reply.status(201).send({ success: true, workspace });
  });

  // Update workspace settings (requires workspace:manage)
  app.patch<{ Params: { workspaceId: string } }>(
    '/workspaces/:workspaceId',
    { preHandler: [resolveWorkspaceContext, requireWorkspacePermission('workspace:manage')] },
    async (request, reply) => {
      const parsed = updateWorkspaceSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({
          success: false,
          error: 'VALIDATION_ERROR',
          details: parsed.error.flatten(),
        });
      }

      const workspace = await workspaceService.updateWorkspace(
        request.params.workspaceId,
        request.user!.id,
        parsed.data,
      );
      return reply.send({ success: true, workspace });
    },
  );

  // Owner-only: grant an additional experience to a workspace member
  app.post<{ Params: { workspaceId: string; memberId: string } }>(
    '/workspaces/:workspaceId/members/:memberId/experiences',
    { preHandler: [resolveWorkspaceContext, requireWorkspacePermission('experiences:grant')] },
    async (request, reply) => {
      const parsed = grantExperienceSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({
          success: false,
          error: 'VALIDATION_ERROR',
          details: parsed.error.flatten(),
        });
      }

      const grant = await workspaceService.grantMemberExperience(
        request.params.workspaceId,
        request.params.memberId,
        parsed.data.experience,
        request.user!.id,
      );
      return reply.status(201).send({ success: true, grant });
    },
  );

  app.get<{ Params: { workspaceId: string } }>(
    '/workspaces/:workspaceId/experience-grants',
    { preHandler: [resolveWorkspaceContext] },
    async (request, reply) => {
      const { workspaceId } = request.params;
      const members = await prisma.workspaceMember.findMany({
        where: {
          workspaceId,
          status: 'active',
          ...(request.workspaceContext!.permissions.includes('experiences:grant') ? {} : { userId: request.user!.id }),
        },
        select: {
          id: true,
          membershipRole: true,
          user: { select: { displayName: true, email: true } },
          experiences: { select: { experience: true } },
        },
        orderBy: { createdAt: 'asc' },
      });
      return reply.send({ members });
    },
  );

  app.put<{ Params: { workspaceId: string; memberId: string } }>(
    '/workspaces/:workspaceId/members/:memberId/experiences',
    { preHandler: [resolveWorkspaceContext, requireWorkspacePermission('experiences:grant')] },
    async (request, reply) => {
      const parsed = z.object({ experiences: z.array(grantExperienceSchema.shape.experience).max(4) })
        .safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ success: false, error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
      }
      const { workspaceId, memberId } = request.params;
      const grants = await syncMemberExperiences(workspaceId, memberId, request.user!.id, parsed.data.experiences);
      return reply.send({ success: true, ...grants });
    },
  );

  // Update authenticated user's profile & onboarding completion state
  app.patch('/users/me/profile', async (request, reply) => {
    const parsed = updateProfileSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        success: false,
        error: 'VALIDATION_ERROR',
        details: parsed.error.flatten(),
      });
    }

    const userId = request.user!.id;

    // Validate membership if setting a new defaultWorkspaceId
    if (parsed.data.defaultWorkspaceId) {
      await workspaceService.resolveActiveWorkspaceContext(userId, parsed.data.defaultWorkspaceId);
    }

    const updated = await prisma.user.update({
      where: { id: userId },
      data: {
        ...(parsed.data.displayName !== undefined ? { displayName: parsed.data.displayName } : {}),
        ...(parsed.data.defaultWorkspaceId ? { defaultWorkspaceId: parsed.data.defaultWorkspaceId } : {}),
        ...(parsed.data.completeOnboarding ? { onboardingCompletedAt: new Date() } : {}),
      },
      select: {
        id: true,
        email: true,
        displayName: true,
        platformRole: true,
        defaultWorkspaceId: true,
        onboardingCompletedAt: true,
      },
    });

    return reply.send({ success: true, user: updated });
  });
}
