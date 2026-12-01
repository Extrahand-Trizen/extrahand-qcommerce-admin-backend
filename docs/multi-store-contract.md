# Multi-store quick-commerce backend contract

## Implemented catalog API

`GET /api/v1/store/products/nearby` accepts the existing storefront filters plus
required `lat` and `lng` query parameters. Optional parameters are `page`,
`limit`, `search`, `categorySlug`, `subcategorySlug`, `productTypeSlug`,
`brands`, `minPrice`, and `maxPrice`. Pagination is applied independently to
each nearby store (`limit` is 1–100, default 20).

The success payload contains:

```json
{
  "serviceable": true,
  "locationUsed": true,
  "page": 1,
  "limit": 20,
  "totalListings": 27,
  "stores": [
    {
      "sellerId": "seller-id",
      "shopName": "Store name",
      "shopCity": "City",
      "distanceKm": 1.2,
      "acceptingOrders": true,
      "page": 1,
      "limit": 20,
      "total": 27,
      "totalPages": 2
    }
  ],
  "items": [
    {
      "id": "product-slug",
      "listingId": "seller-id::product-slug",
      "sellerId": "seller-id",
      "shopName": "Store name"
    }
  ]
}
```

Each item retains the existing product `id` (the product slug); `listingId` is
the stable seller-specific identity. The endpoint only considers active sellers
with approved onboarding and coordinates within the configured storefront
radius. Existing single-store endpoints and cart/checkout behavior are
unchanged.

## Nearby home shelves

`GET /api/v1/store/home/nearby` accepts required `lat` and `lng` query
parameters. It returns the existing home payload shape, with categories merged
across nearby stores and each `bestsellers`, `freshPicks`, `popular`, and
`recommended` shelf populated from every eligible store's corresponding shelf.
Products carry `listingId`, `sellerId`, and `shopName`; `store` remains the
nearest store for legacy consumers, and `stores` lists all included stores.

## Batch checkout contract — not implemented

Do not use the single-order `/store/orders/checkout` and
`/store/orders/:id/confirm-payment` endpoints to emulate a batch: they verify
and activate one seller order at a time.

The additive contract needed for mobile is:

### `POST /api/v1/store/order-batches/checkout`

Request (prices and fees are always recalculated by the server):

```json
{
  "idempotencyKey": "client-generated-unique-key",
  "items": [
    { "sellerId": "seller-a", "productSlug": "milk-1l", "quantity": 2 },
    { "sellerId": "seller-b", "productSlug": "bread", "quantity": 1 }
  ],
  "address": {
    "line1": "Delivery address",
    "city": "City",
    "pinCode": "000000",
    "latitude": 12.9,
    "longitude": 77.6
  },
  "deliveryInstructions": [],
  "partnerTipPaise": 0,
  "deliveryType": "EXPRESS",
  "scheduledSlotId": null
}
```

Response:

```json
{
  "batchId": "batch-id",
  "status": "PAYMENT_PENDING",
  "totalAmountPaise": 12345,
  "currency": "INR",
  "payment": {
    "provider": "razorpay",
    "razorpayOrderId": "provider-order-id",
    "amountPaise": 12345
  },
  "childOrders": [
    {
      "orderId": "child-order-id",
      "sellerId": "seller-a",
      "shopName": "Store A",
      "itemTotalPaise": 9000,
      "deliveryFeePaise": 2900,
      "handlingFeePaise": 0,
      "couponDiscountPaise": 0,
      "amountPaise": 11900
    }
  ]
}
```

Each child amount includes that store's delivery charge; the parent amount
equals the sum of child amounts plus any batch-level adjustment.

### `POST /api/v1/store/order-batches/:batchId/confirm-payment`

Request:
`{ "razorpayOrderId": "...", "razorpayPaymentId": "...",
"razorpaySignature": "...", "paymentEnvironment": "live" }`.
The backend must verify the provider order against the parent's exact
`totalAmountPaise` once, persist an idempotent payment result, then activate
all children. Child seller orders must reject the existing per-order payment
confirmation path while linked to a batch. Response:
`{ "batchId": "...", "status": "PAID",
"totalAmountPaise": 12345, "paymentStatus": "PAID",
"childOrders": [{ "orderId": "...", "sellerId": "...",
"status": "PAID", "fulfillmentStatus": "PENDING_ACCEPT" }] }`.

### Price-change approval state/API

The batch needs a durable `PRICE_APPROVAL_REQUIRED` state and immutable
`revisionId` quote containing `previousTotalAmountPaise`,
`revisedTotalAmountPaise`, `deltaAmountPaise`, affected child order IDs,
replacement seller/listing snapshots, and `expiresAt`.
`GET /api/v1/store/order-batches/:batchId` returns this state and quote.
`POST /api/v1/store/order-batches/:batchId/price-approval` accepts
`{ "revisionId": "...", "decision": "APPROVE" | "DECLINE",
"idempotencyKey": "..." }`. It must reject stale revisions and duplicate
decisions. `GET` returns `batchId`, `status`, `totalAmountPaise`,
`childOrders[]`, and `priceChange` with
`revisionId`, `status: "PENDING"`, `previousTotalAmountPaise`,
`revisedTotalAmountPaise`, `deltaAmountPaise`, `affectedChildOrderIds`,
`replacementListings[]`, and `expiresAt`. The approval response includes
`batchId`, `status`, `revisionId`, `decision`, and `totalAmountPaise`. For an
approved increase it also returns
`paymentRequired: { "razorpayOrderId": "...", "amountPaise": 100 }`; that
provider order may only be paid after the explicit approval. A decline must
not charge the delta and must report the affected child and its refund or
reconciliation status. Lower totals require a bounded, idempotent refund and
must report `REFUND_PENDING` until reconciled.

These are required contracts, not live endpoints. The current model has no
batch payment/adjustment aggregate; child confirmation independently verifies
and activates orders; and existing refund idempotency is scoped to an order
and reason. A correct implementation also needs payment-service support for
creating/verifying one provider order at an exact aggregate amount, durable
idempotency for concurrent confirms/approvals/refunds, and an atomic (or
recoverable) parent/child state transition. Without those changes, retrying a
failed/timed-out seller with a different fee cannot safely determine what was
collected, refund only the affected amount, or ensure children never become
payable before the aggregate payment is verified. Therefore no batch checkout,
reroute, or price-approval endpoint is exposed by this change.
