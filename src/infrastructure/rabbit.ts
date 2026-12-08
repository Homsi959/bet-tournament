import { setTimeout as delay } from 'node:timers/promises';
import { Channel, ChannelModel, connect, ConsumeMessage, RecoveringChannelModel } from 'amqplib';
import { BetOwnerConflict, Tournament } from '../application/tournament';
import { InvalidBetEvent } from '../domain/scoring';
import { BET_ROLLBACK, BET_SETTLED, decodeBetMessage } from '../interfaces/bet-message';

export function rabbitNames(namespace: string) {
  return {
    exchange: `${namespace}.bet-events`,
    queue: `${namespace}.bets`,
    deadExchange: `${namespace}.dead-events`,
    deadQueue: `${namespace}.bets.dlq`,
  };
}

export async function declareTopology(channel: Channel, namespace: string) {
  const names = rabbitNames(namespace);
  await channel.assertExchange(names.exchange, 'direct', { durable: true });
  await channel.assertExchange(names.deadExchange, 'fanout', { durable: true });
  await channel.assertQueue(names.deadQueue, { durable: true, arguments: { 'x-queue-type': 'quorum' } });
  await channel.bindQueue(names.deadQueue, names.deadExchange, '');
  await channel.assertQueue(names.queue, {
    durable: true,
    arguments: {
      'x-queue-type': 'quorum',
      'x-delivery-limit': 10,
      'x-dead-letter-exchange': names.deadExchange,
      'x-dead-letter-strategy': 'at-least-once',
      'x-overflow': 'reject-publish',
    },
  });
  await channel.bindQueue(names.queue, names.exchange, BET_SETTLED);
  await channel.bindQueue(names.queue, names.exchange, BET_ROLLBACK);
  return names;
}

type Log = { warn(message: string): void; error(message: string, stack?: string): void };
type RabbitConfig = { url: string; namespace: string; prefetch: number };

export class RabbitConsumer {
  private connection?: RecoveringChannelModel;
  private readonly inFlight = new Set<Promise<void>>();
  private stopping = false;

  constructor(
    private readonly config: RabbitConfig,
    private readonly tournament: Tournament,
    private readonly log: Log,
  ) {}

  async start(): Promise<void> {
    this.connection = await connect(this.config.url, {
      timeout: 5_000,
      recovery: {
        waitForConnect: false,
        initialDelay: 500,
        maxDelay: 15_000,
        initialMaxRetries: 2,
        setup: (model: ChannelModel) => this.subscribe(model),
      },
    });
    this.connection.on('error', (error) => this.log.warn(`Could not connect to RabbitMQ. ${error.message}`));
    this.connection.on('connect-failed', (error) => this.log.warn(`Could not set up RabbitMQ. ${error.message}`));
    this.connection.on('disconnect', (error) => this.log.warn(`Lost the RabbitMQ connection. ${error.message}`));
    await this.connection.waitForConnect();
  }

  async close(): Promise<void> {
    this.stopping = true;
    await this.connection?.close();
    await Promise.all(this.inFlight);
  }

  private async subscribe(model: ChannelModel): Promise<void> {
    const channel = await model.createChannel();
    const closed = new AbortController();
    const reconnect = () => {
      if (!this.stopping) void model.close().catch(() => undefined);
    };
    channel.on('error', (error) => this.log.warn(`The RabbitMQ channel stopped. ${error.message}`));
    channel.once('close', () => {
      closed.abort();
      reconnect();
    });

    const { queue } = await declareTopology(channel, this.config.namespace);
    await channel.prefetch(this.config.prefetch);
    await channel.consume(queue, (message) => {
      if (!message) {
        reconnect();
        return;
      }
      if (this.stopping) return;
      const work = this.handle(channel, message, closed.signal).catch((error: unknown) => {
        if (closed.signal.aborted) return;
        this.log.error('Could not reply to RabbitMQ.', error instanceof Error ? error.stack : undefined);
        reconnect();
      }).finally(() => this.inFlight.delete(work));
      this.inFlight.add(work);
    });
  }

  private async handle(channel: Channel, message: ConsumeMessage, signal: AbortSignal): Promise<void> {
    try {
      await this.tournament.apply(decodeBetMessage(message.fields.routingKey, message.content));
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof InvalidBetEvent || error instanceof BetOwnerConflict) {
        this.log.warn(`Could not use the bet event. ${error.message}`);
        channel.reject(message, false);
        return;
      }
      const retry = Number(message.properties.headers?.['x-delivery-count'] ?? 0);
      this.log.error(`Could not save the bet on try ${retry + 1}.`, error instanceof Error ? error.stack : undefined);
      const backoff = Math.min(20_000, 500 * 2 ** retry);
      await delay(backoff, undefined, { signal }).catch(() => undefined);
      if (!signal.aborted) channel.reject(message, true);
      return;
    }
    if (!signal.aborted) channel.ack(message);
  }
}
