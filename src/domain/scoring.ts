export const POINT_SCALE = 1_000_000n;
const RATE_SCALE = 1_000_000_000_000n;

export class InvalidBetEvent extends Error {}

export function isId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value);
}

export function isCurrency(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Z]{3}$/.test(value);
}

function fixedDecimal(value: unknown, wholeDigits: number, scale: number): bigint | undefined {
  if (typeof value !== 'string') return undefined;
  const match = /^(\d+)(?:\.(\d+))?$/.exec(value);
  if (!match) return undefined;
  const [, whole, fraction = ''] = match;
  if (whole.length > wholeDigits || fraction.length > scale) return undefined;
  return BigInt(whole + fraction.padEnd(scale, '0'));
}

export function parseAmount(value: unknown): bigint | undefined {
  return fixedDecimal(value, 12, 6);
}

export function parseRate(value: unknown): bigint | undefined {
  const rate = fixedDecimal(value, 6, 12);
  return rate && rate > 0n ? rate : undefined;
}

export class Scoring {
  private readonly rates: ReadonlyMap<string, bigint>;

  constructor(rates: ReadonlyMap<string, bigint>) {
    this.rates = new Map([...rates, ['USD', RATE_SCALE]]);
  }

  pointsFor(currency: string, winMicros: bigint): bigint {
    const rate = this.rates.get(currency);
    if (rate === undefined) throw new InvalidBetEvent(`No rate for ${currency}.`);
    return (winMicros * rate + RATE_SCALE / 2n) / RATE_SCALE;
  }
}

export function formatPoints(micros: bigint): string {
  return `${micros / POINT_SCALE}.${(micros % POINT_SCALE).toString().padStart(6, '0')}`;
}
