export const turnIdOf = (turn: number | null | undefined) =>
  typeof turn === "number" ? `dsh-turn-${turn}` : null;
export const nativeTurn = (turnId: unknown) => {
  if (typeof turnId !== "string" || !/^dsh-turn-[1-9]\d*$/.test(turnId)) return null;
  const number = Number(turnId.slice("dsh-turn-".length));
  return Number.isSafeInteger(number) ? number : null;
};
