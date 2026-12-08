import { BetEvent } from '../application/tournament';
import { InvalidBetEvent, isCurrency, isId, parseAmount } from '../domain/scoring';

export const BET_SETTLED = 'bet.settled';
export const BET_ROLLBACK = 'bet.rollback';
const utf8 = new TextDecoder('utf-8', { fatal: true });

function validTimestamp(value: unknown): boolean {
  if (typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) ||
    !Number.isFinite(Date.parse(value))) return false;

  const day = value.slice(0, 10);
  const calendarDate = new Date(`${day}T00:00:00Z`);
  return Number.isFinite(calendarDate.getTime()) && calendarDate.toISOString().slice(0, 10) === day &&
    value.slice(11, 13) !== '24';
}

export function decodeBetMessage(key: string, payload: Buffer): BetEvent {
  if (key !== BET_SETTLED && key !== BET_ROLLBACK) throw new InvalidBetEvent('Check the event key.');
  if (payload.length > 8_192) throw new InvalidBetEvent('This event is too big. Use 8192 bytes or less.');

  let event: unknown;
  try {
    event = JSON.parse(utf8.decode(payload), (name, value: unknown, context?: { source?: string }) => {
      if ((name === 'stake' || name === 'winAmount') && typeof value === 'number') return context?.source;
      return value;
    });
  } catch {
    throw new InvalidBetEvent('Send a JSON object in UTF-8.');
  }
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    throw new InvalidBetEvent('Send the event as a JSON object.');
  }

  const { betId, playerId, currency, stake, winAmount, settledAt } = event as Record<string, unknown>;
  if (!isId(betId) || !isId(playerId)) throw new InvalidBetEvent('Check betId and playerId.');
  if (!isCurrency(currency)) throw new InvalidBetEvent('Use three capital letters for the currency code.');
  const winMicros = parseAmount(winAmount);
  if (parseAmount(stake) === undefined || winMicros === undefined) {
    throw new InvalidBetEvent('Check stake and winAmount.');
  }
  if (!validTimestamp(settledAt)) throw new InvalidBetEvent('Check the date and time in settledAt.');

  const bet = { betId, playerId };
  return key === BET_SETTLED ? { kind: 'settled', ...bet, currency, winMicros } : { kind: 'rollback', ...bet };
}
