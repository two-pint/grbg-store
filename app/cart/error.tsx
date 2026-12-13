"use client";

import ErrorState from "@/components/ErrorState";

export default function CartError() {
  return (
    <ErrorState
      message="We couldn't load your cart. Please try again."
      reset={() => window.location.reload()}
    />
  );
}
