import { Prisma, PrismaClient } from '@prisma/client';
import { DomainEvent } from 'stock-common';

const prisma = new PrismaClient();
const BATCH_SIZE = 50;
const POLL_INTERVAL_MS = 1000;

export interface Publisher {
    /** Resolves only after the broker has accepted the message. */
    publish(routingKey: string, message: unknown, messageId: string): Promise<void>;
}

/** Saves an event inside the caller's transaction, so both commit or neither does. */
export const saveEvent = (tx: Prisma.TransactionClient, routingKey: string, event: DomainEvent) =>
    tx.outboxEvent.create({
        data: { routingKey, payload: JSON.parse(JSON.stringify(event)) },
    });

/**
 * Sends saved events, oldest first, and returns how many were sent.
 * Delivery is at least once: a crash after sending but before saving publishedAt
 * sends the event again, so consumers should skip a message ID they have already seen.
 */
export const publishPending = (publisher: Publisher): Promise<number> =>
    prisma.$transaction(
        async (tx) => {
            // SKIP LOCKED lets several service instances share the work
            const events = await tx.$queryRaw<{ id: string; routingKey: string; payload: unknown }[]>`
                SELECT "id", "routingKey", "payload" FROM "OutboxEvent"
                WHERE "publishedAt" IS NULL
                ORDER BY "sequence"
                LIMIT ${BATCH_SIZE}
                FOR UPDATE SKIP LOCKED`;

            await Promise.all(events.map((e) => publisher.publish(e.routingKey, e.payload, e.id)));
            await tx.outboxEvent.updateMany({
                where: { id: { in: events.map((e) => e.id) } },
                data: { publishedAt: new Date() },
            });
            return events.length;
        },
        { timeout: 15000 },
    );

export const startOutbox = (publisher: Publisher) => {
    let failing = false;

    const run = async () => {
        try {
            const sent = await publishPending(publisher);
            if (sent > 0) console.log(`Published ${sent} event(s)`);
            failing = false;
        } catch (err: any) {
            // Events stay saved, so log the first failure only and keep trying
            if (!failing) console.error('Could not publish events, will keep retrying:', err.message);
            failing = true;
        }
        setTimeout(run, POLL_INTERVAL_MS);
    };
    run();
};
