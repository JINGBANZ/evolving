export function stringOr(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}
