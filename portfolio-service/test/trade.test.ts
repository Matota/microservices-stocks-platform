import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { after, before, beforeEach, test } from 'node:test';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();
const USER = 'alice';

// Stands in for the stocks service.
let stocksUp = true;
const stocks = http.createServer((req, res) => {
    res.statusCode = stocksUp ? 200 : 503;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ price: 100 }));
});
let service: http.Server;
let serviceUrl: string;

const listen = (server: http.Server) =>
    new Promise<string>((resolve) => {
        server.listen(0, '127.0.0.1', () => {
            resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
        });
    });

before(async () => {
    process.env.STOCKS_SERVICE_URL = await listen(stocks);

    // Loaded here because the service reads STOCKS_SERVICE_URL at import time.
    const { app } = await import('../src/app');
    service = http.createServer(app);
    serviceUrl = await listen(service);
});

beforeEach(async () => {
    stocksUp = true;
    await prisma.trade.deleteMany();
    await prisma.portfolioItem.deleteMany();
});

after(async () => {
    for (const server of [service, stocks]) {
        server?.close();
        server?.closeAllConnections();
    }
    await prisma.$disconnect();
});

const trade = async (
    body: Record<string, unknown>,
    { user = USER, key = randomUUID() as string | null } = {},
) => {
    const res = await fetch(`${serviceUrl}/portfolio/trade`, {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            'x-user-id': user,
            ...(key === null ? {} : { 'idempotency-key': key }),
        },
        body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
};

const buy = { symbol: 'AAPL', shares: 10, action: 'BUY' };
const sell = { symbol: 'AAPL', shares: 10, action: 'SELL' };

const holding = async (userId = USER) =>
    (await prisma.portfolioItem.findUnique({
        where: { userId_symbol: { userId, symbol: 'AAPL' } },
    }))?.shares ?? 0;

test('buys and sells', async () => {
    assert.equal((await trade(buy)).status, 201);
    assert.equal((await trade({ ...sell, shares: 4 })).status, 201);
    assert.equal(await holding(), 6);
});

test('a retried trade runs once and returns the original result', async () => {
    const first = await trade(buy, { key: 'k1' });
    stocksUp = false; // a retry must not depend on a fresh price
    const second = await trade(buy, { key: 'k1' });

    assert.equal(second.status, 201);
    assert.equal(second.body.id, first.body.id);
    assert.equal(await holding(), 10);
    assert.equal(await prisma.trade.count(), 1);
});

test('simultaneous retries run once', async () => {
    const results = await Promise.all(Array.from({ length: 10 }, () => trade(buy, { key: 'k1' })));

    assert.deepEqual([...new Set(results.map((r) => r.status))], [201]);
    assert.equal(new Set(results.map((r) => r.body.id)).size, 1);
    assert.equal(await holding(), 10);
});

test('rejects a reused key with a different trade', async () => {
    await trade(buy, { key: 'k1' });

    assert.equal((await trade({ ...buy, shares: 11 }, { key: 'k1' })).status, 409);
    assert.equal(await holding(), 10);
});

test('two users can use the same key', async () => {
    await trade(buy, { key: 'k1' });

    assert.equal((await trade(buy, { key: 'k1', user: 'bob' })).status, 201);
    assert.equal(await holding('bob'), 10);
});

test('a failed trade does not use up its key', async () => {
    assert.equal((await trade(sell, { key: 'k1' })).status, 400);
    await trade(buy);

    assert.equal((await trade(sell, { key: 'k1' })).status, 201);
    assert.equal(await holding(), 0);
});

test('requires an idempotency key', async () => {
    assert.equal((await trade(buy, { key: null })).status, 400);
    assert.equal(await prisma.trade.count(), 0);
});

test('simultaneous sells cannot oversell', async () => {
    await trade(buy);
    const results = await Promise.all(Array.from({ length: 10 }, () => trade(sell)));

    assert.equal(results.filter((r) => r.status === 201).length, 1);
    assert.equal(await holding(), 0);
});

test('rejects invalid trades', async () => {
    await trade(buy);
    const invalid = [
        { ...buy, shares: -5 },
        { ...sell, shares: -5 },
        { ...buy, shares: 0 },
        { ...buy, shares: 1.5 },
        { ...buy, shares: '10' },
        { ...buy, shares: 2 ** 31 },
        { ...buy, action: 'HOLD' },
        { ...buy, symbol: '' },
        { shares: 1, action: 'BUY' },
    ];

    for (const body of invalid) {
        assert.equal((await trade(body)).status, 400, JSON.stringify(body));
    }
    assert.equal(await holding(), 10);
});
