import { bulkImportService, parseCsvWallets, BulkImportItem } from './bulk-import.service';
import { FastifyRequest, FastifyReply } from 'fastify';
import type { WalletDTO } from '@stellar-alerts/shared';
import {
  createWalletSchema,
  deleteWalletSchema,
  listWalletsQuerySchema,
  updateWalletMetadataSchema,
  updateWalletTagsSchema,
} from './wallets.schema';
import { walletsService } from './wallets.service';
import { requireWorkspacePermission, resolveWorkspaceContext } from '../../middleware/workspace-auth.middleware';
import { CursorError } from '../../utils/pagination';
import { AuthenticationError, ConflictError, NotFoundError, ValidationError, zodValidationError } from '../../lib/errors';

export class WalletsController {
  async addWallet(request: FastifyRequest, reply: FastifyReply) {
    const parsed = createWalletSchema.safeParse(request.body);
    if (!parsed.success) {
      throw zodValidationError(parsed, 'Invalid payload');
    }

    const userId = request.user!.id;
    let workspaceId: string | undefined;
    if (request.headers['x-workspace-id']) {
      if (request.authMethod !== 'jwt') throw new AuthenticationError('A user session is required.');
      if (parsed.data.zkProof) throw new ValidationError('Anonymous wallets cannot be added to a workspace.');
      await resolveWorkspaceContext(request);
      await requireWorkspacePermission('wallets:manage')(request);
      workspaceId = request.workspaceContext!.workspaceId;
    }
    try {
      const wallet = await walletsService.addWallet(
        userId,
        parsed.data.publicKey,
        parsed.data.label,
        parsed.data.tags,
        parsed.data.zkProof,
        parsed.data.publicSignals,
        workspaceId
      );
      return reply.status(201).send({ success: true, wallet });
    } catch (error: any) {
      if (error.message === 'Invalid ZK proof') {
        throw new ValidationError('Invalid ZK proof');
      }
      if (error.message === 'Wallet already exists' || error.code === 'P2002') {
        throw new ConflictError('Wallet address is already registered');
      }
      throw error;
    }
  }

  async getWallets(request: FastifyRequest, reply: FastifyReply) {
    const parsed = listWalletsQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw zodValidationError(parsed, 'Invalid query');
    }

    const userId = (request as any).user.id;
    try {
      const result = await walletsService.getWallets(
        userId,
        parsed.data.limit,
        parsed.data.cursor,
        parsed.data.tag
      );
      const wallets: WalletDTO[] = result.items;
      return reply.send({ success: true, wallets, pagination: result.pagination });
    } catch (err) {
      if (err instanceof CursorError) {
        return reply.status(400).send({ error: 'Invalid cursor', message: (err as Error).message });
      }
      throw err;
    }
  }

  async updateWalletTags(request: FastifyRequest, reply: FastifyReply) {
    const params = deleteWalletSchema.safeParse(request.params);
    if (!params.success) {
      throw zodValidationError(params, 'Invalid parameters');
    }

    const body = updateWalletTagsSchema.safeParse(request.body);
    if (!body.success) {
      throw zodValidationError(body, 'Invalid payload');
    }

    const userId = (request as any).user.id;
    try {
      const wallet = await walletsService.updateWalletTags(userId, params.data.id, body.data.tags);
      return reply.send({ success: true, wallet });
    } catch (error: any) {
      if (error.message === 'Wallet not found') {
        throw new NotFoundError(error.message);
      }
      throw error;
    }
  }

  async updateWalletMetadata(request: FastifyRequest, reply: FastifyReply) {
    const params = deleteWalletSchema.safeParse(request.params);
    if (!params.success) {
      throw zodValidationError(params, 'Invalid parameters');
    }

    const body = updateWalletMetadataSchema.safeParse(request.body);
    if (!body.success) {
      throw zodValidationError(body, 'Invalid payload');
    }

    const userId = (request as any).user.id;
    try {
      const wallet = await walletsService.updateWalletMetadata(userId, params.data.id, body.data);
      return reply.send({ success: true, wallet });
    } catch (error: any) {
      if (error.message === 'Wallet not found') {
        throw new NotFoundError(error.message);
      }
      throw error;
    }
  }

  async getIngestionStatus(request: FastifyRequest, reply: FastifyReply) {
    const parsed = deleteWalletSchema.safeParse(request.params);
    if (!parsed.success) {
      throw zodValidationError(parsed, 'Invalid parameters');
    }

    const userId = (request as any).user.id;
    try {
      const ingestion = await walletsService.getIngestionStatus(userId, parsed.data.id);
      return reply.send({ success: true, ingestion });
    } catch (error: any) {
      if (error.message === 'Wallet not found') {
        throw new NotFoundError(error.message);
      }
      throw error;
    }
  }

  async deleteWallet(request: FastifyRequest, reply: FastifyReply) {
    const parsed = deleteWalletSchema.safeParse(request.params);
    if (!parsed.success) {
      throw zodValidationError(parsed, 'Invalid parameters');
    }

    const userId = (request as any).user.id;
    try {
      await walletsService.removeWallet(userId, parsed.data.id);
      return reply.send({ success: true });
    } catch (error: any) {
      if (error.message === 'Wallet not found') {
        throw new NotFoundError(error.message);
      }
      throw error;
    }
  }

  async bulkImport(request: FastifyRequest, reply: FastifyReply) {
    const userId = request.user?.id;
    if (!userId) {
      throw new AuthenticationError('User not authenticated');
    }
    const body = request.body as any;
    let items: BulkImportItem[] = [];

    if (body?.csvContent) {
      items = parseCsvWallets(body.csvContent);
    } else if (Array.isArray(body?.wallets)) {
      items = body.wallets;
    } else if (Array.isArray(body)) {
      items = body;
    } else {
      throw new ValidationError('Invalid request body. Expected wallets array or csvContent string');
    }

    if (items.length === 0) {
      throw new ValidationError('No wallets provided for import');
    }
    if (items.length > 100) {
      throw new ValidationError('Maximum batch size is 100 wallets per request');
    }

    const result = await bulkImportService.importWallets(userId, items);
    return reply.status(200).send({ success: true, ...result });
  }
}

export const walletsController = new WalletsController();
