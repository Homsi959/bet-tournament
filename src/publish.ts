import { connect } from 'amqplib';
import { loadRabbitConfig } from './config';
import { declareTopology } from './infrastructure/rabbit';
import { decodeBetMessage } from './interfaces/bet-message';

async function main() {
  const [key, json] = process.argv.slice(2);
  if (!key || !json || process.argv.length !== 4) {
    throw new Error('Run npm run publish -- <bet.settled|bet.rollback> \'{...}\'');
  }
  const body = Buffer.from(json);
  decodeBetMessage(key, body);
  const config = loadRabbitConfig();
  const connection = await connect(config.url, { timeout: 5_000 });
  connection.on('error', (error) => console.error('The RabbitMQ connection stopped.', error.message));
  try {
    const channel = await connection.createConfirmChannel();
    channel.on('error', (error) => console.error('The RabbitMQ channel stopped.', error.message));
    const { exchange } = await declareTopology(channel, config.namespace);
    let returned = false;
    channel.on('return', () => { returned = true; });
    channel.publish(exchange, key, body, { persistent: true, mandatory: true, contentType: 'application/json' });
    await channel.waitForConfirms();
    if (returned) throw new Error('RabbitMQ found no queue for the event.');
    console.log(`RabbitMQ got ${key}.`);
  } finally {
    await connection.close().catch(() => undefined);
  }
}

void main().catch((error: unknown) => {
  console.error('Could not send the event.', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
