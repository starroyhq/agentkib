// History projections in this process keep the page's original proof without serializing it.
const historyChecks = new WeakMap<object, () => void>();

function checkFor(value: unknown) {
  return value && typeof value === "object" ? historyChecks.get(value) : undefined;
}

export function bindHistoryDelivery<T extends object>(value: T, verify: () => void): T {
  historyChecks.set(value, verify);
  return value;
}

export function carryHistoryDelivery<T extends object>(source: unknown, value: T): T {
  const verify = checkFor(source);
  return verify ? bindHistoryDelivery(value, verify) : value;
}

export function requireHistoryDelivery<T>(value: T): T {
  checkFor(value)?.();
  return value;
}

export function historyDeliveryCurrent(value: unknown): boolean {
  try {
    requireHistoryDelivery(value);
    return true;
  } catch {
    return false;
  }
}
