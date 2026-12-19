import { enqueuePaymentAlertStrict, type AlertJobData } from '../lib/queue';
import { prisma } from '../lib/prisma';
import { redis } from '../lib/redis';
import { createLogger } from '../lib/logger';

const log = createLogger({ module: 'OutboxRelay' });
const PAYMENT_CHANNEL = 'stellar-alerts:payments';
const RELAY_INTERVAL_MS = 1000;
const BATCH_SIZE = 50;
const LOCK_TIMEOUT_MS = 60_000;

type OutboxPayload = AlertJobData & { eventId?: string };

function nextAttempt(attempts: number): Date {
  return new Date(Date.now() + Math.min(60_000, 1000 * 2 ** Math.min(attempts, 6)));
}

type ClaimedOutboxRow = {
    id: string;
    eventType: string;
    payload: unknown;
    attempts: number;
};

/**
 * Claim due rows in one statement. `FOR UPDATE SKIP LOCKED` lets several relay
 * replicas run at once: a row another replica has locked is skipped, so no
 * row is claimed twice, and no replica blocks waiting for another.
 */
async function claimBatch(): Promise<ClaimedOutboxRow[]> {
  const staleBefore = new Date(Date.now() - LOCK_TIMEOUT_MS);
  await prisma.outboxEvent.updateMany({
    where: { status: 'processing', lockedAt: { lt: staleBefore } },
    data: { status: 'pending', lockedAt: null },
  });

  return prisma.$queryRaw<ClaimedOutboxRow[]>`
    UPDATE "OutboxEvent"
       SET status = 'processing',
           "lockedAt" = now(),
           attempts = attempts + 1,
           "updatedAt" = now()
     WHERE id IN (
       SELECT id FROM "OutboxEvent"
        WHERE status = 'pending' AND "availableAt" <= now()
        ORDER BY "createdAt" ASC
        LIMIT ${BATCH_SIZE}
        FOR UPDATE SKIP LOCKED
     )
    RETURNING id, "eventType", payload, attempts`;
}

async function relayEvent(event: { id: string; eventType: string; payload: unknown }) {
  const payload = { ...(event.payload as OutboxPayload), eventId: event.id };

  if (event.eventType === 'payment.alert') {
    await enqueuePaymentAlertStrict(payload);
  } else if (event.eventType === 'settlement.realtime') {
    const alert = event.payload as OutboxPayload;
    const settlement = alert.settlement;
    if (!settlement) throw new Error('Settlement event is missing settlement details');
    await enqueuePaymentAlertStrict({ ...alert, settlementEventId: event.id });
    const members = await prisma.workspaceMember.findMany({
      where: {
        workspaceId: settlement.workspaceId, status: 'active', workspace: { status: 'active' },
        experiences: { some: { experience: settlement.type === 'invoice.paid' ? 'freelancer' : 'merchant' } },
      },
      select: { userId: true },
    });
    await Promise.all(members.map(({ userId }) => redis.publish(PAYMENT_CHANNEL, JSON.stringify({
      userId, type: 'payment',
      payload: { ...alert, ...settlement, eventId: event.id },
      timestamp: new Date().toISOString(),
    }))));
  } else if (event.eventType === 'payment.realtime') {
    await redis.publish(PAYMENT_CHANNEL, JSON.stringify({
      type: 'payment',
      payload,
      timestamp: new Date().toISOString(),
      eventId: event.id,
    }));
  } else {
    throw new Error(`Unknown outbox event type: ${event.eventType}`);
  }
}

export async function relayOutboxBatch(): Promise<number> {
  const events = await claimBatch();
  for (const event of events) {
    try {
      await relayEvent(event);
      await prisma.outboxEvent.update({
        where: { id: event.id },
        data: { status: 'processed', processedAt: new Date(), lockedAt: null },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await prisma.outboxEvent.update({
        where: { id: event.id },
        data: {
          status: 'pending',
          availableAt: nextAttempt(event.attempts),
          lockedAt: null,
          lastError: message,
        },
      });
      log.warn({ eventId: event.id, eventType: event.eventType, err: message }, 'Outbox relay failed; scheduled retry');
    }
  }
  return events.length;
}

export function runOutboxRelay(): () => void {
  let running = false;
  const poll = async () => {
    if (running) return;
    running = true;
    try {
      await relayOutboxBatch();
    } catch (error) {
      log.error({ err: error }, 'Outbox relay poll failed');
    } finally {
      running = false;
    }
  };
  void poll();
  const timer = setInterval(() => void poll(), RELAY_INTERVAL_MS);
  log.info({ intervalMs: RELAY_INTERVAL_MS }, 'Durable outbox relay started');
  return () => clearInterval(timer);
}
