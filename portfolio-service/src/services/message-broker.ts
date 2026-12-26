import * as amqp from 'amqplib';
import { Publisher } from './outbox';

const EXCHANGE = 'trade-events';
const RECONNECT_DELAY_MS = 5000;

export class MessageBroker implements Publisher {
    private channel?: amqp.ConfirmChannel;

    /** Connects, and keeps reconnecting if RabbitMQ is down or the connection drops. */
    async connect(url: string) {
        const retry = () => setTimeout(() => this.connect(url), RECONNECT_DELAY_MS);

        let connection: amqp.ChannelModel;
        try {
            connection = await amqp.connect(url);
        } catch (err: any) {
            console.error('Failed to connect to RabbitMQ, retrying...', err.message);
            retry();
            return;
        }

        // Without an 'error' listener, a dropped connection would crash the service
        connection.on('error', (err) => console.error('RabbitMQ connection error:', err.message));
        connection.on('close', () => {
            this.channel = undefined;
            retry();
        });

        try {
            const channel = await connection.createConfirmChannel();
            channel.on('error', (err) => console.error('RabbitMQ channel error:', err.message));
            // Closing the connection as well leads to one full reconnect
            channel.on('close', () => connection.close().catch(() => {}));

            await channel.assertExchange(EXCHANGE, 'topic', { durable: false });
            this.channel = channel;
            console.log('Connected to RabbitMQ');
        } catch (err: any) {
            console.error('Failed to set up RabbitMQ:', err.message);
            connection.close().catch(() => {});
        }
    }

    publish(routingKey: string, message: unknown, messageId: string): Promise<void> {
        const channel = this.channel;
        if (!channel) return Promise.reject(new Error('RabbitMQ is not connected'));

        return new Promise((resolve, reject) => {
            channel.publish(
                EXCHANGE,
                routingKey,
                Buffer.from(JSON.stringify(message)),
                { persistent: true, messageId },
                (err) => (err ? reject(err) : resolve()),
            );
        });
    }
}

export const broker = new MessageBroker();
