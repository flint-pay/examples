"use client";
import { openCheckout, useResumeCheckout } from "@flintpay/js/react";
import { useState } from "react";

export function BuyButton() {
  const [message, setMessage] = useState("");
  const onComplete = ({ orderId }: { orderId: string }) => setMessage(`Thanks! Order ${orderId} is confirmed.`);
  useResumeCheckout({ endpoint: "/api/checkout", onComplete });

  function buy() {
    const checkout = openCheckout({ endpoint: "/api/checkout" });
    checkout.on("complete", onComplete);
    checkout.on("error", (error) => setMessage(error.message));
  }

  return (
    <>
      <button onClick={buy}>Buy now</button>
      <p role="status">{message}</p>
    </>
  );
}
