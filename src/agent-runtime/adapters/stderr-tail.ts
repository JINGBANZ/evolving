export function formatStderrTail(stderrBuf: string): string {
  const tail = stderrBuf.trim().split("\n").slice(-3).join(" | ");
  return tail.length > 0 ? ` (stderr: ${tail})` : "";
}
