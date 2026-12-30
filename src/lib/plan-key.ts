/** Одна и та же работа может повторяться в плане, поэтому дубль определяется вместе с пробегом. */
export function planKey(title: string, mileage: number | null) {
  return `${title.trim().toLowerCase()}|${mileage ?? ''}`;
}
