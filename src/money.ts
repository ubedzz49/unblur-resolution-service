// Rupee amounts for notification copy, matching the app: whole rupees without decimals (₹49),
// paise only when there are some (₹49.50).
export function formatRupees(amountCents: number): string {
  const rupees = amountCents / 100;
  return Number.isInteger(rupees) ? `₹${rupees}` : `₹${rupees.toFixed(2)}`;
}

// an offer's price in its own unit: rupees, or credits for a teach-to-learn session
export function formatPrice(amount: number, paymentMethod: "money" | "credits"): string {
  if (paymentMethod === "credits") return `${amount} credit${amount === 1 ? "" : "s"}`;
  return formatRupees(amount);
}
