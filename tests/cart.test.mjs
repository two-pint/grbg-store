import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { compileFunction } from "node:vm";
import { parse } from "graphql";
import ts from "typescript";

const legacyCartId = "gid://shopify/Cart/legacy-token?key=private-key";
const variantId = "gid://shopify/ProductVariant/123";
const lineId = "gid://shopify/CartLine/line-1?cart=opaque";

function money(amount) {
  return { amount, currencyCode: "USD", __typename: "MoneyV2" };
}

function edge(index, quantity = 1) {
  return {
    cursor: `cursor-${index}`,
    extra: "omit",
    node: {
      id: index === 1 ? lineId : `gid://shopify/CartLine/line-${index}`,
      quantity,
      cost: { amountPerQuantity: money("2.00"), totalAmount: money("4.00") },
      merchandise: {
        id: variantId,
        title: "Natural",
        selectedOptions: [{ name: "Color", value: "Natural", extra: "omit" }],
        image: index === 1 ? {
          url: "https://example.org/image",
          altText: null,
          width: 50,
          height: 50,
          extra: "omit",
        } : null,
        product: { title: "Granola", handle: "granola", extra: "omit" },
      },
    },
  };
}

function cart(edges = [edge(1)], hasNextPage = false, totalQuantity = edges.length) {
  return {
    id: legacyCartId,
    updatedAt: "2026-12-13T12:00:00Z",
    checkoutUrl: "https://example.org/checkout",
    totalQuantity,
    cost: { subtotalAmount: money("4.00"), totalAmount: money("4.20"), totalTaxAmount: money("0.20") },
    lines: { edges, pageInfo: { hasNextPage, endCursor: edges.at(-1)?.cursor ?? null } },
  };
}

function mutation(key, result, userErrors = []) {
  return { [key]: { cart: result, userErrors } };
}

function setup(responses, currentCartId = legacyCartId) {
  const requests = [];
  const effects = [];
  const stubs = {
    "next/cache": { revalidatePath: (...args) => effects.push(["revalidate", ...args]) },
    "next/headers": {
      cookies: async () => ({
        get: (name) => name === "cartId" && { value: currentCartId },
        set: (...args) => effects.push(["cookie", ...args]),
      }),
    },
    "./client": {
      gql: (strings, ...values) => strings.reduce((query, part, index) =>
        query + part + (values[index] ?? ""), ""),
      shopifyFetch: async (query, variables, options) => {
        const operation = parse(query).definitions[0].name.value;
        requests.push({ operation, variables, options });
        const reply = responses.shift();
        if (!reply) throw new Error(`Unexpected request: ${operation}`);
        if (typeof reply === "function") return reply();
        if (reply instanceof Error) throw reply;
        return reply;
      },
    },
  };
  const loaded = new Map();

  function load(name) {
    if (Object.hasOwn(stubs, name)) return stubs[name];
    if (loaded.has(name)) return loaded.get(name);
    const path = new URL(`../lib/shopify/${name}.ts`, import.meta.url);
    const { outputText } = ts.transpileModule(readFileSync(path, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    });
    const exports = {};
    loaded.set(name, exports);
    compileFunction(outputText, ["require", "exports"], { filename: path.pathname })(load, exports);
    return exports;
  }

  return { actions: load("./actions"), adapter: load("./cart"), requests, effects };
}

test("cart reads and successful mutations paginate in Shopify order using the legacy cookie", async () => {
  const first = cart(Array.from({ length: 100 }, (_, index) => edge(index + 1)), true, 102);
  const last = cart([edge(102), edge(101)], false, 102);
  const { adapter, actions, requests, effects } = setup([
    { cart: first }, { cart: last },
    { cart: first }, { cart: last },
    mutation("cartLinesAdd", first), { cart: last },
  ]);
  assert.equal((await adapter.getCart(legacyCartId)).lines.edges.length, 102);
  const result = await actions.addToCartAction(variantId);
  assert.equal(result.ok, true);
  assert.deepEqual(result.cart.lines.edges.map(({ cursor }) => cursor),
    [...first.lines.edges, ...last.lines.edges].map(({ cursor }) => cursor));
  assert.deepEqual(Object.keys(result.cart), ["checkoutUrl", "totalQuantity", "cost", "lines"]);
  assert.deepEqual(Object.keys(result.cart.lines), ["edges"]);
  assert.equal(result.cart.checkoutUrl, first.checkoutUrl);
  assert.equal(result.cart.totalQuantity, 102);
  assert.deepEqual(result.cart.cost, {
    subtotalAmount: { amount: "4.00", currencyCode: "USD" },
    totalTaxAmount: { amount: "0.20", currencyCode: "USD" },
    totalAmount: { amount: "4.20", currencyCode: "USD" },
  });
  assert.deepEqual(result.cart.lines.edges[0], {
    cursor: "cursor-1",
    node: {
      id: lineId,
      quantity: 1,
      cost: {
        amountPerQuantity: { amount: "2.00", currencyCode: "USD" },
        totalAmount: { amount: "4.00", currencyCode: "USD" },
      },
      merchandise: {
        id: variantId,
        title: "Natural",
        selectedOptions: [{ name: "Color", value: "Natural" }],
        image: { url: "https://example.org/image", altText: null, width: 50, height: 50 },
        product: { title: "Granola", handle: "granola" },
      },
    },
  });
  assert.deepEqual(requests.map(({ operation, variables }) => [operation, variables.cartId, variables.after]), [
    ["GetCart", legacyCartId, undefined], ["GetCart", legacyCartId, "cursor-100"],
    ["GetCart", legacyCartId, undefined], ["GetCart", legacyCartId, "cursor-100"],
    ["AddToCart", legacyCartId, undefined], ["GetCart", legacyCartId, "cursor-100"],
  ]);
  assert.deepEqual(requests[4].variables.lines, [{ merchandiseId: variantId, quantity: 1 }]);
  assert.deepEqual(effects, [["revalidate", "/", "layout"]]);
});

test("invalid quantities and removal IDs are rejected without a mutation", async () => {
  const badQuantities = [0, -1, 1.5, 2_147_483_648, Number.MAX_SAFE_INTEGER + 1, Infinity, "2"];
  const badRemovals = [[], [""], ["gid://shopify/ProductVariant/1"], Array(1), [null], null];
  const replies = Array.from({ length: badQuantities.length * 2 + badRemovals.length },
    () => ({ cart: cart() }));
  const { actions, requests, effects } = setup(replies);
  const results = [];
  for (const quantity of badQuantities) {
    results.push(await actions.addToCartAction(variantId, quantity));
    results.push(await actions.updateCartLineAction(lineId, quantity));
  }
  for (const ids of badRemovals) results.push(await actions.removeFromCartAction(ids));
  assert.ok(results.every((result) =>
    !result.ok && result.code === "rejected" && result.state.kind === "confirmed"
  ));
  assert.equal(requests.length, results.length);
  assert.ok(requests.every(({ operation }) => operation === "GetCart"));
  assert.deepEqual(effects, []);
});

test("the GraphQL Int maximum can be sent through add, update, and seeded creation", async () => {
  const max = 2_147_483_647;
  const updated = cart([edge(1, max)], false, max);
  const existing = setup([
    { cart: cart() }, mutation("cartLinesAdd", updated),
    { cart: cart() }, mutation("cartLinesUpdate", updated),
  ]);
  assert.equal((await existing.actions.addToCartAction(variantId, max)).ok, true);
  assert.equal((await existing.actions.updateCartLineAction(lineId, max)).ok, true);
  assert.deepEqual(existing.requests[1].variables.lines, [{ merchandiseId: variantId, quantity: max }]);
  assert.deepEqual(existing.requests[3].variables.lines, [{ id: lineId, quantity: max }]);

  const absent = setup([mutation("cartCreate", updated)], "");
  const rejected = await absent.actions.addToCartAction(variantId, max + 1);
  assert.equal(rejected.code, "rejected");
  assert.deepEqual(absent.requests, []);
  assert.equal((await absent.actions.addToCartAction(variantId, max)).ok, true);
  assert.equal(absent.requests[0].operation, "CreateCart");
  assert.deepEqual(absent.requests[0].variables.input.lines, [{ merchandiseId: variantId, quantity: max }]);
});

test("an expired cart is replaced by a seeded creation before the HttpOnly cookie is set", async () => {
  const created = { ...cart([edge(1, 2)], false, 2), id: "gid://shopify/Cart/new?key=new" };
  let resolveCreation;
  let startCreation;
  const creationStarted = new Promise((resolve) => { startCreation = resolve; });
  const { actions, requests, effects } = setup([
    { cart: null },
    () => new Promise((resolve) => {
      resolveCreation = resolve;
      startCreation();
    }),
  ]);
  const pending = actions.addToCartAction(variantId, 2);
  await creationStarted;
  assert.deepEqual(effects, []);
  assert.deepEqual(requests.map(({ operation }) => operation), ["GetCart", "CreateCart"]);
  assert.deepEqual(requests[1].variables, { input: { lines: [{ merchandiseId: variantId, quantity: 2 }] } });
  resolveCreation(mutation("cartCreate", created));
  assert.equal((await pending).ok, true);
  assert.equal(effects[0][0], "cookie");
  assert.equal(effects[0][1], "cartId");
  assert.equal(effects[0][2], created.id);
  assert.equal(effects[0][3].httpOnly, true);
  assert.deepEqual(effects.slice(1), [["revalidate", "/", "layout"]]);
});

test("an unconfirmed creation sets no cookie and never replays the mutation", async () => {
  const { actions, requests, effects } = setup([mutation("cartCreate", cart([]))], "");
  const result = await actions.addToCartAction(variantId);
  assert.equal(result.code, "unavailable");
  assert.deepEqual(result.state, { kind: "unverified" });
  assert.deepEqual(requests.map(({ operation }) => operation), ["CreateCart"]);
  assert.deepEqual(effects, []);
});

test("creation rejects unusable cart IDs before setting the cookie", async () => {
  for (const id of ["invalid", "gid://shopify/Cart/new", "gid://shopify/Cart/new?key="]) {
    const { actions, requests, effects } = setup([mutation("cartCreate", { ...cart(), id })], "");
    const result = await actions.addToCartAction(variantId);
    assert.equal(result.code, "unavailable");
    assert.deepEqual(result.state, { kind: "unverified" });
    assert.deepEqual(requests.map(({ operation }) => operation), ["CreateCart"]);
    assert.deepEqual(effects, []);
  }
});

test("the new cart ID check does not rewrite or reject legacy cookie values", async () => {
  const opaqueCookie = "legacy:opaque-cart-value";
  const existing = { ...cart(), id: "gid://shopify/Cart/legacy-token" };
  const { actions, requests } = setup([
    { cart: existing }, mutation("cartLinesAdd", existing),
  ], opaqueCookie);
  assert.equal((await actions.addToCartAction(variantId)).ok, true);
  assert.deepEqual(requests.map(({ variables }) => variables.cartId), [opaqueCookie, opaqueCookie]);
});

test("shared cart validation rejects malformed and wrong-resource IDs", async () => {
  const invalidCart = { ...cart(), id: "invalid" };
  const wrongResource = { ...cart(), id: variantId };
  const { adapter, actions, requests, effects } = setup([
    { cart: invalidCart }, { cart: wrongResource },
    { cart: cart() },
    mutation("cartLinesUpdate", invalidCart),
    { cart: wrongResource },
  ]);
  await assert.rejects(adapter.getCart(legacyCartId), /malformed cart/);
  await assert.rejects(adapter.getCart(legacyCartId), /malformed cart/);
  const result = await actions.updateCartLineAction(lineId, 2);
  assert.equal(result.code, "unavailable");
  assert.deepEqual(result.state, { kind: "unverified" });
  assert.deepEqual(requests.map(({ operation }) => operation), [
    "GetCart", "GetCart", "GetCart", "UpdateCartLines", "GetCart",
  ]);
  assert.deepEqual(effects, []);
});

test("a mutation returning a different cart reconciles against the preflight cart", async () => {
  const opaqueCookie = "legacy:opaque-cart-value";
  const before = cart();
  const other = { ...cart(), id: "gid://shopify/Cart/other?key=other", checkoutUrl: "https://example.org/other" };
  const reconciled = cart([edge(1, 2)], false, 2);
  const { actions, requests, effects } = setup([
    { cart: before }, mutation("cartLinesUpdate", other), { cart: reconciled },
  ], opaqueCookie);
  const result = await actions.updateCartLineAction(lineId, 2);
  assert.equal(result.ok, false);
  assert.equal(result.code, "unavailable");
  assert.equal(result.state.kind, "confirmed");
  assert.equal(result.state.cart.checkoutUrl, reconciled.checkoutUrl);
  assert.equal(result.state.cart.totalQuantity, 2);
  assert.deepEqual(requests.map(({ operation, variables }) => [operation, variables.cartId]), [
    ["GetCart", opaqueCookie], ["UpdateCartLines", opaqueCookie], ["GetCart", opaqueCookie],
  ]);
  assert.deepEqual(effects, [["revalidate", "/", "layout"]]);
});

test("a reconciliation returning a different cart leaves the state unverified", async () => {
  const other = { ...cart(), id: "gid://shopify/Cart/other?key=other" };
  const { actions, requests, effects } = setup([
    { cart: cart() }, mutation("cartLinesRemove", null, [{ message: "Rejected" }]), { cart: other },
  ]);
  const result = await actions.removeFromCartAction([lineId]);
  assert.equal(result.ok, false);
  assert.equal(result.code, "rejected");
  assert.deepEqual(result.state, { kind: "unverified" });
  assert.match(result.message, /Reload your cart/);
  assert.deepEqual(requests.map(({ operation }) => operation), [
    "GetCart", "RemoveCartLines", "GetCart",
  ]);
  assert.deepEqual(effects, []);
});

test("a user error returns changed reconciled state without leaking raw errors", async () => {
  const { actions, requests, effects } = setup([
    { cart: cart() },
    mutation("cartLinesUpdate", null, [{ message: "Private Shopify error", field: null }]),
    { cart: cart([edge(1, 2)], false, 2) },
  ]);
  const result = await actions.updateCartLineAction(lineId, 3);
  assert.equal(result.ok, false);
  assert.equal(result.code, "rejected");
  assert.equal(result.state.kind, "confirmed");
  assert.equal(result.state.cart.lines.edges[0].node.quantity, 2);
  assert.doesNotMatch(JSON.stringify(result), /Private Shopify error|private-key/);
  assert.deepEqual(requests.map(({ operation }) => operation), ["GetCart", "UpdateCartLines", "GetCart"]);
  assert.deepEqual(effects, [["revalidate", "/", "layout"]]);
});

test("user errors without the selected cart field trigger unavailable reconciliation", async () => {
  const { actions, requests, effects } = setup([
    { cart: cart() },
    { cartLinesUpdate: { userErrors: [{ message: "Shopify user error" }] } },
    { cart: cart() },
  ]);
  const result = await actions.updateCartLineAction(lineId, 2);
  assert.equal(result.ok, false);
  assert.equal(result.code, "unavailable");
  assert.equal(result.state.kind, "confirmed");
  assert.equal(result.state.cart.totalQuantity, 1);
  assert.deepEqual(requests.map(({ operation }) => operation), [
    "GetCart", "UpdateCartLines", "GetCart",
  ]);
  assert.deepEqual(effects, []);
});

test("expiration during a mutation returns confirmed null and never creates or replays", async () => {
  const { actions, requests, effects } = setup([
    { cart: cart() }, mutation("cartLinesAdd", null), { cart: null },
  ]);
  const result = await actions.addToCartAction(variantId);
  assert.equal(result.code, "cart_missing");
  assert.deepEqual(result.state, { kind: "confirmed", cart: null });
  assert.deepEqual(requests.map(({ operation }) => operation), ["GetCart", "AddToCart", "GetCart"]);
  assert.deepEqual(effects, [["revalidate", "/", "layout"]]);
});

test("ambiguous transport failure with a failed reconciliation leaves the state unverified", async () => {
  const { actions, requests, effects } = setup([
    { cart: cart() }, new Error("Mutation timeout"), new Error("Read timeout"),
  ]);
  const result = await actions.removeFromCartAction([lineId]);
  assert.equal(result.code, "unavailable");
  assert.deepEqual(result.state, { kind: "unverified" });
  assert.match(result.message, /Review your cart/);
  assert.deepEqual(requests.map(({ operation }) => operation), ["GetCart", "RemoveCartLines", "GetCart"]);
  assert.equal(requests[2].options?.queryDeduplication, false);
  assert.deepEqual(effects, []);
});

test("malformed lookup is unavailable and cannot trigger cart creation", async () => {
  const { actions, requests, effects } = setup([{}]);
  const result = await actions.addToCartAction(variantId);
  assert.equal(result.code, "unavailable");
  assert.deepEqual(result.state, { kind: "unverified" });
  assert.deepEqual(requests.map(({ operation }) => operation), ["GetCart"]);
  assert.deepEqual(effects, []);
});

test("a successful removal can confirm an existing cart with zero lines", async () => {
  const { actions, requests, effects } = setup([
    { cart: cart() }, mutation("cartLinesRemove", cart([])),
  ]);
  const result = await actions.removeFromCartAction([lineId]);
  assert.equal(result.ok, true);
  assert.deepEqual(result.cart.lines, { edges: [] });
  assert.equal(result.cart.totalQuantity, 0);
  assert.deepEqual(requests.map(({ operation }) => operation), ["GetCart", "RemoveCartLines"]);
  assert.deepEqual(effects, [["revalidate", "/", "layout"]]);
});

test("a rejection with unchanged reconciled state leaves the layout cache alone", async () => {
  const { actions, requests, effects } = setup([
    { cart: cart() }, mutation("cartLinesRemove", null, [{ message: "Rejected" }]), { cart: cart() },
  ]);
  const result = await actions.removeFromCartAction([lineId]);
  assert.equal(result.code, "rejected");
  assert.equal(result.state.kind, "confirmed");
  assert.deepEqual(requests.map(({ operation }) => operation), ["GetCart", "RemoveCartLines", "GetCart"]);
  assert.deepEqual(effects, []);
});

test("cart reads discard pages when the cart summary changes", async () => {
  const first = cart([edge(1)], true, 2);
  const last = cart([edge(2)], false, 2);
  const changedPages = [
    { ...last, checkoutUrl: "https://example.org/another-checkout" },
    { ...last, totalQuantity: 3 },
    { ...last, cost: { ...last.cost, subtotalAmount: money("6.00") } },
    { ...last, cost: { ...last.cost, totalAmount: money("6.20") } },
    { ...last, cost: { ...last.cost, totalTaxAmount: null } },
  ];
  for (const page of changedPages) {
    const { adapter } = setup([{ cart: first }, { cart: page }]);
    await assert.rejects(adapter.getCart(legacyCartId), /changed during pagination/);
  }
});

test("a mixed mutation snapshot triggers a fresh read without replaying the mutation", async () => {
  const first = cart([edge(1)], true, 2);
  const laterLine = edge(2, 2);
  const freshFirst = cart([edge(1)], true, 3);
  const freshLast = cart([laterLine], false, 3);
  const { actions, requests, effects } = setup([
    { cart: cart() },
    mutation("cartLinesAdd", first), { cart: freshLast },
    { cart: freshFirst }, { cart: freshLast },
  ]);
  const result = await actions.addToCartAction(variantId);
  assert.equal(result.ok, false);
  assert.equal(result.code, "unavailable");
  assert.equal(result.state.kind, "confirmed");
  assert.equal(result.state.cart.totalQuantity, 3);
  assert.equal(result.state.cart.lines.edges[1].node.quantity, 2);
  assert.deepEqual(requests.map(({ operation, variables }) => [operation, variables.after]), [
    ["GetCart", undefined], ["AddToCart", undefined], ["GetCart", "cursor-1"],
    ["GetCart", undefined], ["GetCart", "cursor-1"],
  ]);
  assert.deepEqual(effects, [["revalidate", "/", "layout"]]);
});

test("cart reads reject overlapping pages even when the cart summary matches", async () => {
  const first = cart([edge(1)], true, 3);
  const overlappingEdges = [
    { ...edge(1), cursor: "different-cursor" },
    { ...edge(2), cursor: first.lines.edges[0].cursor },
  ];
  for (const overlap of overlappingEdges) {
    const last = cart([overlap, edge(3)], false, 3);
    const { adapter, requests } = setup([{ cart: first }, { cart: last }]);
    await assert.rejects(adapter.getCart(legacyCartId), /overlapping cart lines/);
    assert.deepEqual(requests.map(({ variables }) => variables.after), [undefined, "cursor-1"]);
  }
});

test("cart reads reject invalid continuation cursors without following them", async () => {
  for (const edges of [[edge(1)], []]) {
    const first = cart(edges, true, 2);
    first.lines.pageInfo.endCursor = "cursor-2";
    const { adapter, requests } = setup([{ cart: first }]);
    await assert.rejects(adapter.getCart(legacyCartId), /invalid cart page end cursor/);
    assert.equal(requests.length, 1);
  }
});

test("cart reads reject mismatched end cursors on terminal pages", async () => {
  const first = cart([edge(1)], true, 2);
  for (const edges of [[edge(2)], []]) {
    const last = cart(edges, false, 2);
    last.lines.pageInfo.endCursor = "wrong-cursor";
    const { adapter } = setup([{ cart: first }, { cart: last }]);
    await assert.rejects(adapter.getCart(legacyCartId), /invalid cart page end cursor/);
  }
});

test("a malformed terminal mutation page reconciles without returning partial success", async () => {
  const first = cart([edge(1)], true, 2);
  const malformed = cart([], false, 2);
  malformed.lines.pageInfo.endCursor = "cursor-2";
  const fresh = cart([edge(1), edge(2)]);
  const { actions, requests, effects } = setup([
    { cart: cart() }, mutation("cartLinesAdd", first), { cart: malformed }, { cart: fresh },
  ]);
  const result = await actions.addToCartAction(variantId);
  assert.equal(result.ok, false);
  assert.equal(result.code, "unavailable");
  assert.equal(result.state.kind, "confirmed");
  assert.deepEqual(result.state.cart.lines.edges.map(({ cursor }) => cursor), ["cursor-1", "cursor-2"]);
  assert.deepEqual(requests.map(({ operation, variables }) => [operation, variables.after]), [
    ["GetCart", undefined], ["AddToCart", undefined], ["GetCart", "cursor-1"], ["GetCart", undefined],
  ]);
  assert.deepEqual(effects, [["revalidate", "/", "layout"]]);
});

test("a truncated terminal page cannot confirm a cart even with valid cursor metadata", async () => {
  const first = cart(Array.from({ length: 100 }, (_, index) => edge(index + 1)), true, 102);
  const truncated = cart([], false, 102);
  const { adapter } = setup([{ cart: first }, { cart: truncated }]);
  await assert.rejects(adapter.getCart(legacyCartId), /do not match the cart total quantity/);
});

test("malformed money triggers reconciliation and cannot become confirmed state", async () => {
  const invalidMoney = [
    { amount: "", currencyCode: "USD" },
    { amount: "12.00junk", currencyCode: "USD" },
    { amount: "0x10", currencyCode: "USD" },
    { amount: "12.00", currencyCode: "" },
    { amount: "12.00", currencyCode: "U$D" },
  ];
  for (const value of invalidMoney) {
    const malformedMutation = cart();
    malformedMutation.cost.subtotalAmount = value;
    const malformedRead = cart();
    malformedRead.lines.edges[0].node.cost.totalAmount = value;
    const { actions, requests, effects } = setup([
      { cart: cart() },
      mutation("cartLinesUpdate", malformedMutation),
      { cart: malformedRead },
    ]);
    const result = await actions.updateCartLineAction(lineId, 2);
    assert.equal(result.ok, false);
    assert.equal(result.code, "unavailable");
    assert.deepEqual(result.state, { kind: "unverified" });
    assert.deepEqual(requests.map(({ operation }) => operation), [
      "GetCart", "UpdateCartLines", "GetCart",
    ]);
    assert.deepEqual(effects, []);
  }
});

test("cart reads reject malformed checkout links and preserve valid HTTPS links verbatim", async () => {
  for (const checkoutUrl of ["checkout", "//example.org/cart", "http://example.org/cart", "https:///cart"]) {
    const { adapter } = setup([{ cart: { ...cart(), checkoutUrl } }]);
    await assert.rejects(adapter.getCart(legacyCartId), /malformed cart/);
  }

  const checkoutUrl = "https://Example.org:443/cart?key=opaque%2Fvalue";
  const { adapter, actions, requests } = setup([
    { cart: { ...cart(), checkoutUrl } },
    { cart: cart() },
    mutation("cartLinesAdd", { ...cart(), checkoutUrl: "checkout" }),
    { cart: { ...cart(), checkoutUrl } },
  ]);
  assert.equal((await adapter.getCart(legacyCartId)).checkoutUrl, checkoutUrl);
  const result = await actions.addToCartAction(variantId);
  assert.equal(result.ok, false);
  assert.equal(result.code, "unavailable");
  assert.equal(result.state.kind, "confirmed");
  assert.equal(result.state.cart.checkoutUrl, checkoutUrl);
  assert.deepEqual(requests.map(({ operation }) => operation), [
    "GetCart", "GetCart", "AddToCart", "GetCart",
  ]);
});

test("malformed Shopify line IDs cannot confirm a mutation or reconciliation read", async () => {
  const malformedMutation = edge(1);
  malformedMutation.node.id = "";
  const malformedRead = edge(1);
  malformedRead.node.id = variantId;
  const { actions, requests } = setup([
    { cart: cart() },
    mutation("cartLinesUpdate", cart([malformedMutation])),
    { cart: cart([malformedRead]) },
  ]);
  const result = await actions.updateCartLineAction(lineId, 2);
  assert.equal(result.ok, false);
  assert.equal(result.code, "unavailable");
  assert.deepEqual(result.state, { kind: "unverified" });
  assert.deepEqual(requests.map(({ operation }) => operation), [
    "GetCart", "UpdateCartLines", "GetCart",
  ]);
});

test("malformed merchandise triggers reconciliation and cannot become confirmed state", async () => {
  for (const malformedFields of [{ id: "" }, { image: { ...edge(1).node.merchandise.image, url: "https://[" } }]) {
    const malformed = cart();
    Object.assign(malformed.lines.edges[0].node.merchandise, malformedFields);
    const { actions, requests, effects } = setup([
      { cart: cart() }, mutation("cartLinesUpdate", malformed), { cart: malformed },
    ]);
    const result = await actions.updateCartLineAction(lineId, 2);
    assert.equal(result.code, "unavailable");
    assert.deepEqual(result.state, { kind: "unverified" });
    assert.deepEqual(requests.map(({ operation }) => operation), ["GetCart", "UpdateCartLines", "GetCart"]);
    assert.deepEqual(effects, []);
  }
});

test("cart reads reject different Shopify revisions even when totals match", async () => {
  const first = cart([edge(1, 1)], true, 3);
  const last = { ...cart([edge(2, 1)], false, 3), updatedAt: "2026-12-13T12:00:01Z" };
  const { adapter } = setup([{ cart: first }, { cart: last }]);
  await assert.rejects(adapter.getCart(legacyCartId), /changed during pagination/);
});

test("Shopify images with missing dimensions retain their URLs in reads and action snapshots", async () => {
  const withoutDimensions = edge(1);
  withoutDimensions.node.merchandise.image.width = null;
  withoutDimensions.node.merchandise.image.height = null;
  const withHeightOnly = edge(1, 2);
  withHeightOnly.node.merchandise.image.width = null;
  const { adapter, actions, requests } = setup([
    { cart: cart([withoutDimensions]) },
    { cart: cart([withoutDimensions]) },
    mutation("cartLinesUpdate", cart([withHeightOnly], false, 2)),
  ]);
  const read = await adapter.getCart(legacyCartId);
  const readImage = read.lines.edges[0].node.merchandise.image;
  assert.equal(readImage.url, "https://example.org/image");
  assert.equal(readImage.width, 1);
  assert.equal(readImage.height, 1);
  const result = await actions.updateCartLineAction(lineId, 2);
  assert.equal(result.ok, true);
  assert.deepEqual(result.cart.lines.edges[0].node.merchandise.image, {
    url: "https://example.org/image",
    altText: null,
    width: 50,
    height: 50,
  });
  assert.deepEqual(requests.map(({ operation }) => operation), ["GetCart", "GetCart", "UpdateCartLines"]);
});

test("unverified Shopify rejections tell shoppers to reload before retrying", async () => {
  const cases = [
    ["cartLinesAdd", (actions) => actions.addToCartAction(variantId), /before adding again/],
    ["cartLinesUpdate", (actions) => actions.updateCartLineAction(lineId, 2), /before changing it again/],
    ["cartLinesRemove", (actions) => actions.removeFromCartAction([lineId]), /before trying to remove it again/],
  ];
  for (const [key, act, guidance] of cases) {
    const { actions, requests, effects } = setup([
      { cart: cart() }, mutation(key, null, [{ message: "Rejected" }]), new Error("Read failed"),
    ]);
    const result = await act(actions);
    assert.equal(result.code, "rejected");
    assert.deepEqual(result.state, { kind: "unverified" });
    assert.match(result.message, /Reload your cart/);
    assert.match(result.message, guidance);
    assert.equal(requests.length, 3);
    assert.deepEqual(effects, []);
  }
});
