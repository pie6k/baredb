import type { AdminPayment } from "@/sync/types";

export function PaymentRow({ payment }: { payment: AdminPayment }) {
  return <p>{payment.amount}</p>;
}
