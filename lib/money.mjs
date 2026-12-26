/** XMR amounts as whole piconero. Never floating point where money is compared. */
export const PICO = 12;

export function toPico(xmr) {
  const s = typeof xmr === "number" ? xmr.toFixed(PICO) : String(xmr).trim();
  const m = /^(\d{1,6})(?:\.(\d{1,12}))?$/.exec(s);
  if (!m) throw new Error(`Not an XMR amount: ${s.slice(0, 30)}`);
  return BigInt(m[1]) * 10n ** 12n + BigInt((m[2] ?? "").padEnd(12, "0"));
}

export function toXmr(pico) {
  const p = BigInt(pico);
  return `${p / 10n ** 12n}.${(p % 10n ** 12n).toString().padStart(12, "0")}`.replace(/\.?0+$/, "");
}
