import { shopifyFetch, gql } from "./client";
import type { Cart, CartLine, Connection, Image, Money } from "./types";

/* ------------------------------------------------------------------ */
/*  Shared cart fragment                                              */
/* ------------------------------------------------------------------ */

const CART_FRAGMENT = gql`
  fragment CartFields on Cart {
    id
    updatedAt
    checkoutUrl
    totalQuantity
    cost {
      subtotalAmount {
        amount
        currencyCode
      }
      totalAmount {
        amount
        currencyCode
      }
      totalTaxAmount {
        amount
        currencyCode
      }
    }
    lines(first: 100, after: $after) {
      pageInfo {
        hasNextPage
        endCursor
      }
      edges {
        node {
          id
          quantity
          cost {
            amountPerQuantity {
              amount
              currencyCode
            }
            totalAmount {
              amount
              currencyCode
            }
          }
          merchandise {
            ... on ProductVariant {
              id
              title
              selectedOptions {
                name
                value
              }
              image {
                url
                altText
                width
                height
              }
              product {
                title
                handle
              }
            }
          }
        }
        cursor
      }
    }
  }
`;

/* ------------------------------------------------------------------ */
/*  Mutations & queries                                               */
/* ------------------------------------------------------------------ */

const CREATE_CART = gql`
  mutation CreateCart($input: CartInput!, $after: String) {
    cartCreate(input: $input) {
      cart {
        ...CartFields
      }
      userErrors {
        field
        message
      }
    }
  }
  ${CART_FRAGMENT}
`;

const ADD_TO_CART = gql`
  mutation AddToCart($cartId: ID!, $lines: [CartLineInput!]!, $after: String) {
    cartLinesAdd(cartId: $cartId, lines: $lines) {
      cart {
        ...CartFields
      }
      userErrors {
        field
        message
      }
    }
  }
  ${CART_FRAGMENT}
`;

const UPDATE_CART_LINES = gql`
  mutation UpdateCartLines($cartId: ID!, $lines: [CartLineUpdateInput!]!, $after: String) {
    cartLinesUpdate(cartId: $cartId, lines: $lines) {
      cart {
        ...CartFields
      }
      userErrors {
        field
        message
      }
    }
  }
  ${CART_FRAGMENT}
`;

const REMOVE_CART_LINES = gql`
  mutation RemoveCartLines($cartId: ID!, $lineIds: [ID!]!, $after: String) {
    cartLinesRemove(cartId: $cartId, lineIds: $lineIds) {
      cart {
        ...CartFields
      }
      userErrors {
        field
        message
      }
    }
  }
  ${CART_FRAGMENT}
`;

const GET_CART = gql`
  query GetCart($cartId: ID!, $after: String) {
    cart(id: $cartId) {
      ...CartFields
    }
  }
  ${CART_FRAGMENT}
`;

const GET_CART_COUNT = gql`
  query GetCartCount($cartId: ID!) {
    cart(id: $cartId) {
      totalQuantity
    }
  }
`;

type ShopifyCartLine = Omit<CartLine, "merchandise"> & {
  merchandise: Omit<CartLine["merchandise"], "image"> & {
    image: (Omit<Image, "width" | "height"> & {
      width: number | null;
      height: number | null;
    }) | null;
  };
};

interface CartPage extends Omit<Cart, "lines"> {
  updatedAt: string;
  lines: Connection<ShopifyCartLine> & {
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
  };
}

interface MutationPayload {
  cart: CartPage | null;
  userErrors: { message: string }[];
}

export class CartUserError extends Error {}

export function isCartLineId(id: unknown): boolean {
  return typeof id === "string" &&
    /^gid:\/\/shopify\/(?:CartLine|ComponentizableCartLine)\/[^/?#\s]+(?:\?[^#\s]+)?$/.test(id);
}

export function isProductVariantId(id: unknown): boolean {
  return typeof id === "string" &&
    /^gid:\/\/shopify\/ProductVariant\/[^/?#\s]+$/.test(id);
}

function isHttpsUrl(value: unknown): value is string {
  return typeof value === "string" &&
    /^https:\/\/[^/?#]/i.test(value) &&
    !/[\s\\]/.test(value) &&
    URL.canParse(value);
}

function isMoney(money: Money | null | undefined): boolean {
  return typeof money?.amount === "string" &&
    /^-?\d+(?:\.\d+)?$/.test(money.amount) &&
    Number.isFinite(Number(money.amount)) &&
    typeof money.currencyCode === "string" &&
    /^[A-Z]{3}$/.test(money.currencyCode);
}

function isCartLine(line: ShopifyCartLine | undefined): boolean {
  const merchandise = line?.merchandise;
  const image = merchandise?.image;

  return line != null && isCartLineId(line.id) &&
    Number.isSafeInteger(line.quantity) && line.quantity > 0 &&
    isMoney(line.cost?.amountPerQuantity) && isMoney(line.cost?.totalAmount) &&
    merchandise != null && isProductVariantId(merchandise.id) &&
    typeof merchandise.title === "string" &&
    Array.isArray(merchandise.selectedOptions) &&
    merchandise.selectedOptions.every((option) =>
      typeof option?.name === "string" && typeof option.value === "string"
    ) &&
    (image === null || (
      image != null && isHttpsUrl(image.url) &&
      (image.altText === null || typeof image.altText === "string") &&
      (image.width === null || Number.isInteger(image.width)) &&
      (image.height === null || Number.isInteger(image.height))
    )) &&
    typeof merchandise.product?.title === "string" &&
    typeof merchandise.product.handle === "string";
}

function validateCartPage(cart: CartPage | null | undefined): CartPage {
  if (
    typeof cart?.id !== "string" ||
    !/^gid:\/\/shopify\/Cart\/[^/?#\s]+(?:\?key=[^&#\s]+)?$/.test(cart.id) ||
    typeof cart.updatedAt !== "string" || !Number.isFinite(Date.parse(cart.updatedAt)) ||
    !isHttpsUrl(cart.checkoutUrl) ||
    !Number.isSafeInteger(cart.totalQuantity) || cart.totalQuantity < 0 ||
    !isMoney(cart.cost?.subtotalAmount) || !isMoney(cart.cost?.totalAmount) ||
    (cart.cost.totalTaxAmount !== null && !isMoney(cart.cost.totalTaxAmount)) ||
    !Array.isArray(cart.lines?.edges) ||
    !cart.lines.edges.every((edge) =>
      typeof edge?.cursor === "string" && isCartLine(edge.node)
    ) ||
    typeof cart.lines.pageInfo?.hasNextPage !== "boolean" ||
    (cart.lines.pageInfo.endCursor !== null &&
      typeof cart.lines.pageInfo.endCursor !== "string")
  ) {
    throw new Error("Shopify returned a malformed cart.");
  }

  return cart;
}

async function readCartPage(cartId: string, after?: string) {
  const { cart } = await shopifyFetch<{ cart: CartPage | null }>(
    GET_CART,
    { cartId, after },
    // A reconciliation must not join a read started before the mutation.
    { queryDeduplication: false },
  );
  return cart === null ? null : validateCartPage(cart);
}

function sameMoney(first: Money | null, next: Money | null): boolean {
  if (first === null || next === null) return first === next;
  return first.amount === next.amount && first.currencyCode === next.currencyCode;
}

function sameCartSummary(first: CartPage, next: CartPage): boolean {
  return first.id === next.id &&
    first.updatedAt === next.updatedAt &&
    first.checkoutUrl === next.checkoutUrl &&
    first.totalQuantity === next.totalQuantity &&
    sameMoney(first.cost.subtotalAmount, next.cost.subtotalAmount) &&
    sameMoney(first.cost.totalAmount, next.cost.totalAmount) &&
    sameMoney(first.cost.totalTaxAmount, next.cost.totalTaxAmount);
}

function normalizeCartLine(line: ShopifyCartLine): CartLine {
  const { image, ...merchandise } = line.merchandise;
  return {
    ...line,
    merchandise: {
      ...merchandise,
      image: image && {
        ...image,
        width: image.width ?? image.height ?? 1,
        height: image.height ?? image.width ?? 1,
      },
    },
  };
}

async function completeCart(first: CartPage, cartId: string): Promise<Cart | null> {
  const edges: Connection<CartLine>["edges"] = [];
  const lineIds = new Set<string>();
  const edgeCursors = new Set<string>();
  let totalLineQuantity = 0;
  let page = first;

  while (true) {
    for (const { cursor, node } of page.lines.edges) {
      if (lineIds.has(node.id) || edgeCursors.has(cursor)) {
        throw new Error("Shopify returned overlapping cart lines.");
      }
      lineIds.add(node.id);
      edgeCursors.add(cursor);
      edges.push({ cursor, node: normalizeCartLine(node) });
      totalLineQuantity += node.quantity;
    }

    const { hasNextPage, endCursor } = page.lines.pageInfo;
    if (endCursor !== (page.lines.edges.at(-1)?.cursor ?? null)) {
      throw new Error("Shopify returned an invalid cart page end cursor.");
    }
    if (!hasNextPage) break;
    if (!endCursor) {
      throw new Error("Shopify returned an invalid cart continuation cursor.");
    }

    const next = await readCartPage(cartId, endCursor);
    if (next === null) return null;
    if (!sameCartSummary(first, next)) {
      throw new Error("Shopify cart changed during pagination.");
    }
    page = next;
  }

  if (totalLineQuantity !== first.totalQuantity) {
    throw new Error("Shopify cart line quantities do not match the cart total quantity.");
  }

  return {
    id: first.id,
    checkoutUrl: first.checkoutUrl,
    totalQuantity: first.totalQuantity,
    cost: first.cost,
    lines: { edges },
  };
}

async function extractCart(result: MutationPayload, cartId?: string): Promise<Cart> {
  if (!result || !Object.hasOwn(result, "cart") ||
    !Array.isArray(result.userErrors) ||
    !result.userErrors.every((error) => typeof error?.message === "string")) {
    throw new Error("Shopify returned a malformed cart mutation response.");
  }

  const page = result.cart === null ? null : validateCartPage(result.cart);
  if (result.userErrors.length > 0) {
    throw new CartUserError(result.userErrors.map((error) => error.message).join("\n"));
  }

  if (page === null) throw new Error("Shopify did not return a cart after mutation.");
  const cart = await completeCart(page, cartId ?? page.id);
  if (cart === null) throw new Error("Shopify cart disappeared during pagination.");
  return cart;
}

export async function createCart(variantId: string, quantity: number): Promise<Cart> {
  const data = await shopifyFetch<{ cartCreate: MutationPayload }>(CREATE_CART, {
    input: { lines: [{ merchandiseId: variantId, quantity }] },
  });
  const cart = await extractCart(data.cartCreate);
  if (!cart.id.includes("?key=")) {
    throw new Error("Shopify did not return a usable new cart ID.");
  }
  if (!cart.lines.edges.some(({ node }) =>
    node.merchandise.id === variantId && node.quantity === quantity
  )) {
    throw new Error("Shopify did not confirm the new cart line.");
  }
  return cart;
}

export async function addToCart(
  cartId: string,
  variantId: string,
  quantity: number,
): Promise<Cart> {
  const data = await shopifyFetch<{ cartLinesAdd: MutationPayload }>(ADD_TO_CART, {
    cartId,
    lines: [{ merchandiseId: variantId, quantity }],
  });
  return extractCart(data.cartLinesAdd, cartId);
}

export async function updateCartLine(
  cartId: string,
  lineId: string,
  quantity: number,
): Promise<Cart> {
  const data = await shopifyFetch<{ cartLinesUpdate: MutationPayload }>(UPDATE_CART_LINES, {
    cartId,
    lines: [{ id: lineId, quantity }],
  });
  return extractCart(data.cartLinesUpdate, cartId);
}

export async function removeFromCart(cartId: string, lineIds: string[]): Promise<Cart> {
  const data = await shopifyFetch<{ cartLinesRemove: MutationPayload }>(REMOVE_CART_LINES, {
    cartId,
    lineIds,
  });
  return extractCart(data.cartLinesRemove, cartId);
}

export async function getCart(cartId: string): Promise<Cart | null> {
  const cart = await readCartPage(cartId);
  return cart === null ? null : completeCart(cart, cartId);
}

export async function getCartCount(cartId: string): Promise<number> {
  const { cart } = await shopifyFetch<{ cart: { totalQuantity: number } | null }>(
    GET_CART_COUNT,
    { cartId },
  );
  if (cart === null) return 0;
  if (!cart || !Number.isSafeInteger(cart.totalQuantity) || cart.totalQuantity < 0) {
    throw new Error("Shopify returned a malformed cart count.");
  }
  return cart.totalQuantity;
}
