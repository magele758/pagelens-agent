export function cnyCents(value) {
  if ((typeof value !== 'number' && typeof value !== 'string') || !/^\d+(?:\.\d{1,2})?$/u.test(String(value))) return null;
  const cents = Math.round(Number(value) * 100);
  return Number.isSafeInteger(cents) && cents > 0 ? cents : null;
}

export const validMinimumCny = value => typeof value === 'number' && value <= 1_000_000 && cnyCents(value) !== null;
