import { Request, Response } from 'express';
import { IdempotencyConflictError, PortfolioService, TradeRequest } from '../services/portfolio.service';

const portfolioService = new PortfolioService();

const MAX_SHARES = 2 ** 31 - 1; // Postgres integer limit
const MAX_KEY_LENGTH = 255;

const parseTrade = (body: any): TradeRequest | string => {
    const { symbol, shares, action } = body ?? {};

    if (typeof symbol !== 'string' || !symbol) return 'symbol is required';
    if (!Number.isInteger(shares) || shares < 1 || shares > MAX_SHARES) {
        return 'shares must be a positive whole number';
    }
    if (action !== 'BUY' && action !== 'SELL') return 'action must be BUY or SELL';

    return { symbol, shares, action };
};

export class PortfolioController {
    async getPortfolio(req: Request, res: Response) {
        const userId = req.headers['x-user-id'] as string;
        if (!userId) return res.status(401).json({ message: 'User ID missing' });

        const portfolio = await portfolioService.getPortfolio(userId);
        res.json(portfolio);
    }

    async trade(req: Request, res: Response) {
        const userId = req.headers['x-user-id'] as string;
        if (!userId) return res.status(401).json({ message: 'User ID missing' });

        const idempotencyKey = req.header('idempotency-key');
        if (!idempotencyKey || idempotencyKey.length > MAX_KEY_LENGTH) {
            return res.status(400).json({ message: 'Idempotency-Key header is required (255 characters at most)' });
        }

        const request = parseTrade(req.body);
        if (typeof request === 'string') return res.status(400).json({ message: request });

        try {
            const trade = await portfolioService.executeTrade(userId, idempotencyKey, request);
            res.status(201).json(trade);
        } catch (error: any) {
            if (error instanceof IdempotencyConflictError) {
                return res.status(409).json({ message: error.message });
            }
            res.status(400).json({ message: error.message });
        }
    }
}
