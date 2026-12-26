import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { after, before, beforeEach, test } from 'node:test';
import jwt from 'jsonwebtoken';

const SECRET = 'test-secret';

// Stands in for the portfolio service and records the headers it receives.
let received: http.IncomingHttpHeaders[] = [];
const upstream = http.createServer((req, res) => {
    received.push(req.headers);
    res.end('ok');
});
let gateway: http.Server;

const listen = (server: http.Server) =>
    new Promise<string>((resolve) => {
        server.listen(0, '127.0.0.1', () => {
            resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
        });
    });

let gatewayUrl: string;

before(async () => {
    process.env.JWT_SECRET = SECRET;
    const upstreamUrl = await listen(upstream);
    process.env.PORTFOLIO_SERVICE_URL = upstreamUrl;
    process.env.STOCKS_SERVICE_URL = upstreamUrl;

    // Loaded here because the gateway reads the service URLs at import time.
    const { app } = await import('../src/app');
    gateway = http.createServer(app);
    gatewayUrl = await listen(gateway);
});

beforeEach(() => {
    received = [];
});

after(() => {
    for (const server of [gateway, upstream]) {
        server?.close();
        server?.closeAllConnections();
    }
});

const get = (path: string, headers: Record<string, string>) =>
    fetch(`${gatewayUrl}${path}`, { headers });

test('rejects a forged x-user-id sent without a token', async () => {
    const res = await get('/portfolio', { 'x-user-id': 'victim' });

    assert.equal(res.status, 401);
    assert.equal(received.length, 0);
});

test('rejects a forged x-user-id sent with an invalid token', async () => {
    const token = jwt.sign({ id: 'attacker', email: 'a@test.com' }, 'wrong-secret');
    const res = await get('/portfolio', {
        authorization: `Bearer ${token}`,
        'x-user-id': 'victim',
    });

    assert.equal(res.status, 401);
    assert.equal(received.length, 0);
});

test('forwards the identity from the token, not from the caller', async () => {
    const token = jwt.sign({ id: 'alice', email: 'alice@test.com' }, SECRET);
    const res = await get('/portfolio', {
        authorization: `Bearer ${token}`,
        'x-user-id': 'victim',
        'x-user-email': 'victim@test.com',
    });

    assert.equal(res.status, 200);
    assert.equal(received[0]['x-user-id'], 'alice');
    assert.equal(received[0]['x-user-email'], 'alice@test.com');
});

test('strips forged identity headers on public routes', async () => {
    const res = await get('/stocks', {
        'x-user-id': 'victim',
        'x-user-email': 'victim@test.com',
    });

    assert.equal(res.status, 200);
    assert.equal(received[0]['x-user-id'], undefined);
    assert.equal(received[0]['x-user-email'], undefined);
});

const post = (path: string, headers: Record<string, string> = {}) =>
    fetch(`${gatewayUrl}${path}`, { method: 'POST', headers });

for (const path of ['/stocks', '/stocks/AAPL/quote']) {
    test(`POST ${path} needs a login`, async () => {
        assert.equal((await post(path)).status, 401);
        assert.equal(received.length, 0);

        const token = jwt.sign({ id: 'alice', email: 'alice@test.com' }, SECRET);
        assert.equal((await post(path, { authorization: `Bearer ${token}` })).status, 200);
    });

    test(`GET ${path} stays public`, async () => {
        assert.equal((await get(path, {})).status, 200);
    });
}
