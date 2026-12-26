import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { after, before, beforeEach, test } from 'node:test';
import { PrismaClient } from '@prisma/client';
import { publishPending } from '../src/services/outbox';
import type { PortfolioService as Service } from '../src/services/portfolio.service';

const prisma = new PrismaClient();
const buy = { symbol: 'AAPL', shares: 10, action: 'BUY' as const };
const stocks = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ price: 100 }));
});
let service: Service;

// Stands in for RabbitMQ and records what it accepts.
class FakeBroker {
    up = true;
    sent: { key: string; message: any; id: string }[] = [];

    async publish(key: string, message: unknown, id: string) {
        if (!this.up) throw new Error('RabbitMQ is down');
        this.sent.push({ key, message, id });
    }
}

before(async () => {
    await new Promise<void>((resolve) => stocks.listen(0, '127.0.0.1', resolve));
    process.env.STOCKS_SERVICE_URL = `http://127.0.0.1:${(stocks.address() as AddressInfo).port}`;
    const { PortfolioService } = await import('../src/services/portfolio.service');
    service = new PortfolioService();
});

beforeEach(async () => {
    await prisma.outboxEvent.deleteMany();
    await prisma.trade.deleteMany();
    await prisma.portfolioItem.deleteMany();
});

after(async () => {
    stocks.close();
    stocks.closeAllConnections();
    await prisma.$disconnect();
});

test('an event survives a RabbitMQ outage and is sent once it is back', async () => {
    const broker = new FakeBroker();
    broker.up = false;
    const trade = await service.executeTrade('alice', randomUUID(), buy);
    await assert.rejects(publishPending(broker));

    broker.up = true;
    assert.equal(await publishPending(broker), 1);
    assert.equal(broker.sent[0].key, 'trade.executed');
    assert.equal(broker.sent[0].message.data.id, trade.id);
    assert.equal(await publishPending(broker), 0);
});

test('a rejected trade leaves no event', async () => {
    await assert.rejects(service.executeTrade('alice', randomUUID(), { ...buy, action: 'SELL' }));

    assert.equal(await publishPending(new FakeBroker()), 0);
});

test('a retried trade creates one event', async () => {
    await service.executeTrade('alice', 'k1', buy);
    await service.executeTrade('alice', 'k1', buy);

    assert.equal(await publishPending(new FakeBroker()), 1);
});

test('two service instances do not send the same event', async () => {
    for (let i = 0; i < 5; i++) await service.executeTrade('alice', randomUUID(), buy);
    const broker = new FakeBroker();
    const counts = await Promise.all([publishPending(broker), publishPending(broker)]);

    assert.equal(counts[0] + counts[1], 5);
    assert.equal(new Set(broker.sent.map((e) => e.id)).size, 5);
});
