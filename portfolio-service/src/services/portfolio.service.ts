import { Prisma, PrismaClient, PortfolioItem, Trade } from '@prisma/client';
import axios from 'axios';
import { broker } from './message-broker';
import { EventType, TradeExecutedEvent } from 'stock-common';

const prisma = new PrismaClient();
const STOCKS_SERVICE_URL = process.env.STOCKS_SERVICE_URL || 'http://stocks-service:3000';

export interface TradeRequest {
    symbol: string;
    shares: number;
    action: 'BUY' | 'SELL';
}

export class IdempotencyConflictError extends Error {}

export class PortfolioService {
    async getPortfolio(userId: string): Promise<PortfolioItem[]> {
        return prisma.portfolioItem.findMany({ where: { userId } });
    }

    async executeTrade(userId: string, idempotencyKey: string, request: TradeRequest): Promise<Trade> {
        // 1. A retry returns the original trade, even if prices are unavailable now
        const previous = await this.findPreviousTrade(userId, idempotencyKey, request);
        if (previous) return previous;

        // 2. Get Stock Price
        let price = 0;
        try {
            const response = await axios.get(
                `${STOCKS_SERVICE_URL}/stocks/${encodeURIComponent(request.symbol)}/quote`,
            );
            price = response.data.price;
        } catch (error) {
            throw new Error('Failed to fetch stock price');
        }

        // 3. Transaction: Record Trade & Update Portfolio
        let result: Trade;
        try {
            result = await this.recordTrade(userId, idempotencyKey, request, price);
        } catch (error) {
            // A simultaneous retry with the same key committed first
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
                const winner = await this.findPreviousTrade(userId, idempotencyKey, request);
                if (winner) return winner;
            }
            throw error;
        }

        // 4. Publish Event
        const event: TradeExecutedEvent = {
            type: EventType.TradeExecuted,
            data: {
                id: result.id,
                userId: result.userId,
                symbol: result.symbol,
                shares: result.shares,
                price: result.price,
                timestamp: result.timestamp // Type mismatch fix might be needed if Date objects, but common uses Date.
            }
        };
        await broker.publish('trade.executed', event);

        return result;
    }

    private async recordTrade(
        userId: string,
        idempotencyKey: string,
        { symbol, shares, action }: TradeRequest,
        price: number,
    ): Promise<Trade> {
        const shareChange = action === 'BUY' ? shares : -shares;

        return prisma.$transaction(async (tx) => {
            // Goes first: the unique key makes a simultaneous retry wait here, then fail
            const trade = await tx.trade.create({
                data: { userId, idempotencyKey, symbol, shares: shareChange, price },
            });

            if (action === 'SELL') {
                // Check and update in one statement, so two sells cannot both pass the check
                const { count } = await tx.portfolioItem.updateMany({
                    where: { userId, symbol, shares: { gte: shares } },
                    data: { shares: { decrement: shares } },
                });
                if (count === 0) throw new Error('Insufficient shares');
            } else {
                await tx.portfolioItem.upsert({
                    where: { userId_symbol: { userId, symbol } },
                    update: { shares: { increment: shares } },
                    create: { userId, symbol, shares },
                });
            }

            return trade;
        });
    }

    private async findPreviousTrade(
        userId: string,
        idempotencyKey: string,
        { symbol, shares, action }: TradeRequest,
    ): Promise<Trade | null> {
        const trade = await prisma.trade.findUnique({
            where: { userId_idempotencyKey: { userId, idempotencyKey } },
        });
        if (!trade) return null;

        const shareChange = action === 'BUY' ? shares : -shares;
        if (trade.symbol !== symbol || trade.shares !== shareChange) {
            throw new IdempotencyConflictError('Idempotency-Key was already used for a different trade');
        }
        return trade;
    }
}
