import { isCurrency, parseRate } from './domain/scoring';

export type AppConfig = ReturnType<typeof loadConfig>;

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`Please set ${name}.`);
  return value;
}

function integer(env: NodeJS.ProcessEnv, name: string, fallback: number, max: number): number {
  const value = env[name] ?? String(fallback);
  if (!/^\d+$/.test(value) || +value < 1 || +value > max) {
    throw new Error(`Set ${name} to a whole number from 1 to ${max}.`);
  }
  return Number(value);
}

function loadRates(text: string): ReadonlyMap<string, bigint> {
  let value: unknown;
  try {
    value = JSON.parse(text, (_name, entry: unknown, context?: { source?: string }) =>
      typeof entry === 'number' ? context?.source : entry);
  } catch {
    throw new Error('Use a JSON object for USD_RATES.');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Use a JSON object for USD_RATES.');
  }
  const rates = new Map<string, bigint>();
  for (const [currency, entry] of Object.entries(value)) {
    const rate = parseRate(entry);
    if (!isCurrency(currency) || rate === undefined || (currency === 'USD' && rate !== parseRate('1'))) {
      throw new Error('Check USD_RATES. Use three capital letters for each code, rates above 0, and 1 for USD.');
    }
    rates.set(currency, rate);
  }
  return rates;
}

export function loadDatabaseUrl(env = process.env): string {
  return required(env, 'DATABASE_URL');
}

export function loadRabbitConfig(env = process.env) {
  const namespace = env.AMQP_NAMESPACE ?? 'tournament';
  if (!/^[a-z][a-z0-9.-]{0,62}$/.test(namespace)) throw new Error('Check AMQP_NAMESPACE. Start with a small letter and use up to 63 characters.');
  return { url: required(env, 'AMQP_URL'), namespace };
}

export function loadConfig(env = process.env) {
  return {
    databaseUrl: loadDatabaseUrl(env),
    poolMax: integer(env, 'PG_POOL_MAX', 20, 200),
    port: integer(env, 'PORT', 3000, 65_535),
    rabbit: { ...loadRabbitConfig(env), prefetch: integer(env, 'AMQP_PREFETCH', 16, 200) },
    rates: loadRates(env.USD_RATES ?? '{}'),
  };
}
