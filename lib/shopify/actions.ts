"use server";

import { revalidatePath } from "next/cache";
import {
  CartUserError,
  createCart,
  addToCart,
  updateCartLine,
  removeFromCart,
  getCart,
  isCartLineId,
  isProductVariantId,
} from "./cart";
import { getCartId, setCartId } from "./cart-cookie";
import type { Cart, CartActionResult, CartSnapshot, Money } from "./types";

const messages = {
  add: {
    invalid: "Choose a valid option and quantity before adding to your cart.",
    rejected: "Shopify couldn't add this item. Choose another option or try again.",
    rejectedUnverified: "Shopify couldn't add this item. Reload your cart before adding again.",
    missing: "Your cart expired. Add the item again to start a new cart.",
    unavailable: "We couldn't verify the addition. Review your cart before adding again.",
  },
  update: {
    invalid: "Enter a valid quantity for this cart item.",
    rejected: "Shopify couldn't change the quantity. Try again from the confirmed quantity.",
    rejectedUnverified: "Shopify couldn't change the quantity. Reload your cart before changing it again.",
    missing: "Your cart is no longer available. Add an item to start a new cart.",
    unavailable: "We couldn't verify the quantity change. Review your cart before trying again.",
  },
  remove: {
    invalid: "Choose a valid cart item to remove.",
    rejected: "Shopify couldn't remove the item. Review your cart and try removing it again.",
    rejectedUnverified: "Shopify couldn't remove the item. Reload your cart before trying to remove it again.",
    missing: "Your cart is no longer available. Add an item to start a new cart.",
    unavailable: "We couldn't verify the removal. Review your cart before trying again.",
  },
};

type Operation = keyof typeof messages;
type Failure = Extract<CartActionResult, { ok: false }>;

function selectMoney({ amount, currencyCode }: Money): Money {
  return { amount, currencyCode };
}

function toSnapshot({ checkoutUrl, totalQuantity, cost, lines }: Cart): CartSnapshot {
  return {
    checkoutUrl,
    totalQuantity,
    cost: {
      subtotalAmount: selectMoney(cost.subtotalAmount),
      totalTaxAmount: cost.totalTaxAmount && selectMoney(cost.totalTaxAmount),
      totalAmount: selectMoney(cost.totalAmount),
    },
    lines: {
      edges: lines.edges.map(({ cursor, node: { id, quantity, cost, merchandise } }) => ({
        cursor,
        node: {
          id,
          quantity,
          cost: {
            amountPerQuantity: selectMoney(cost.amountPerQuantity),
            totalAmount: selectMoney(cost.totalAmount),
          },
          merchandise: {
            id: merchandise.id,
            title: merchandise.title,
            selectedOptions: merchandise.selectedOptions.map(({ name, value }) => ({ name, value })),
            image: merchandise.image && {
              url: merchandise.image.url,
              altText: merchandise.image.altText,
              width: merchandise.image.width,
              height: merchandise.image.height,
            },
            product: {
              title: merchandise.product.title,
              handle: merchandise.product.handle,
            },
          },
        },
      })),
    },
  };
}

function confirmed(cart: Cart | null): Extract<Failure["state"], { kind: "confirmed" }> {
  return { kind: "confirmed", cart: cart === null ? null : toSnapshot(cart) };
}

function failed(
  code: Failure["code"],
  message: string,
  state: Failure["state"] = { kind: "unverified" },
): Failure {
  return { ok: false, code, message, state };
}

function succeeded(cart: Cart): CartActionResult {
  const snapshot = toSnapshot(cart);
  revalidatePath("/", "layout");
  return { ok: true, cart: snapshot };
}

// D22: Add and update accept whole quantities from 1 through Shopify's GraphQL Int maximum.
const GRAPHQL_INT_MAX = 2_147_483_647;

function isQuantity(quantity: number): boolean {
  return Number.isSafeInteger(quantity) && quantity > 0 && quantity <= GRAPHQL_INT_MAX;
}

async function runCartAction(
  operation: Operation,
  valid: boolean,
  mutate: (cartId: string) => Promise<Cart>,
  create?: () => Promise<Cart>,
): Promise<CartActionResult> {
  const copy = messages[operation];
  let cartId: string | undefined;
  let before: Cart | null;
  try {
    cartId = await getCartId();
    before = cartId ? await getCart(cartId) : null;
  } catch {
    return valid ? failed("unavailable", copy.unavailable) : failed("rejected", copy.invalid);
  }

  if (!valid) return failed("rejected", copy.invalid, confirmed(before));

  if (!cartId || before === null) {
    if (!create) {
      if (cartId) revalidatePath("/", "layout");
      return failed("cart_missing", copy.missing, confirmed(null));
    }

    let cart: Cart;
    try {
      cart = await create();
      await setCartId(cart.id);
    } catch (error) {
      if (cartId) revalidatePath("/", "layout");
      return error instanceof CartUserError
        ? failed("rejected", copy.rejected, confirmed(null))
        : failed("unavailable", copy.unavailable);
    }
    return succeeded(cart);
  }

  let cart: Cart;
  try {
    cart = await mutate(cartId);
    if (cart.id !== before.id) {
      throw new Error("Shopify returned a different cart after mutation.");
    }
  } catch (error) {
    const rejected = error instanceof CartUserError;
    const code = rejected ? "rejected" : "unavailable";
    const message = rejected ? copy.rejected : copy.unavailable;

    let after: Cart | null;
    try {
      after = await getCart(cartId);
      if (after !== null && after.id !== before.id) {
        throw new Error("Shopify returned a different cart during reconciliation.");
      }
    } catch {
      return failed(code, rejected ? copy.rejectedUnverified : copy.unavailable);
    }

    const state = confirmed(after);
    if (after === null) {
      revalidatePath("/", "layout");
      return failed("cart_missing", copy.missing, state);
    }
    if (JSON.stringify(state.cart) !== JSON.stringify(toSnapshot(before))) {
      revalidatePath("/", "layout");
    }
    return failed(code, message, state);
  }

  return succeeded(cart);
}

export async function addToCartAction(
  variantId: string,
  quantity: number = 1,
): Promise<CartActionResult> {
  return runCartAction(
    "add",
    isProductVariantId(variantId) && isQuantity(quantity),
    (cartId) => addToCart(cartId, variantId, quantity),
    () => createCart(variantId, quantity),
  );
}

export async function updateCartLineAction(
  lineId: string,
  quantity: number,
): Promise<CartActionResult> {
  return runCartAction("update", isCartLineId(lineId) && isQuantity(quantity),
    (cartId) => updateCartLine(cartId, lineId, quantity));
}

export async function removeFromCartAction(lineIds: string[]): Promise<CartActionResult> {
  return runCartAction("remove",
    Array.isArray(lineIds) && lineIds.length > 0 && Array.from(lineIds).every(isCartLineId),
    (cartId) => removeFromCart(cartId, lineIds));
}
