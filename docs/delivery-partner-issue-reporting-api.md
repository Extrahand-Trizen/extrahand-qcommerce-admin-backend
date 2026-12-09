# Delivery Partner Issue Reporting API

## Active issue taxonomy

`GET /api/v1/issue-categories?includeSubcategories=true`

Requires an authenticated seller or admin session. The response is the active category list with each category's active subcategories, priority, evidence requirement, and routing team. Seller clients should use this response rather than embedding taxonomy values.

## Seller order reportability

Seller order list and detail responses include `reportableDeliveryPartner`:

```json
{ "reportableDeliveryPartner": { "name": "Assigned partner" } }
```

The value is `null` when the assignment resolver used by ticket creation finds no current or active/accepted delivery partner assignment. It is included only in seller order DTOs. This is a UI eligibility hint; ticket creation independently validates seller ownership and assignment.

## Create a ticket

`POST /api/v1/seller/delivery-partner-issues`

Requires an authenticated seller session with the `orders:view` permission. Send `multipart/form-data` fields:

| Field | Requirement |
| --- | --- |
| `orderId` | Required QC order ID; seller ownership is derived from the session |
| `categoryId` | Required active category ID |
| `subcategoryId` | Required active subcategory ID belonging to the category |
| `description` | Required, 1–2000 characters |
| `evidence` | Zero or more repeated file fields; mandatory for subcategories marked `Mandatory` |

Include an `Idempotency-Key` header matching `^[A-Za-z0-9._:-]{1,128}$`. Replays with the same key and payload return the original ticket; reuse with a different payload returns HTTP 409.

Supported evidence is JPEG, PNG, WebP, MP4, MOV, MP3, M4A, AAC, and WAV. The backend validates MIME type, filename extension, content signature, and size: at most 5 files; photos and voice notes at most 10 MB each; videos at most 25 MB each; combined evidence at most 50 MB. Evidence is stored through the backend's private storage path.

Successful responses contain the persisted ticket in `data`, including `ticketId`, `status`, order reference, selected category/subcategory, evidence count, and submission time. Clients must display the returned ticket identifier and status, not fabricate them.

## Track seller tickets

`GET /api/v1/seller/delivery-partner-issues?page=1&limit=20`

Returns the authenticated seller's tickets, newest first. `page` must be a positive integer; `limit` must be between 1 and 50. The response includes `items` and pagination metadata (`page`, `limit`, `total`, and `hasMore`). Each list item includes the persisted status and submission timestamps, plus the latest stored activity when present.

`GET /api/v1/seller/delivery-partner-issues/:ticketId`

Returns one ticket only when it belongs to the authenticated seller; tickets belonging to another seller are indistinguishable from missing tickets and return `404`. The response includes the submitted description, evidence metadata, and the complete stored activity history in addition to the list fields.

Both tracking endpoints require an authenticated seller session with `orders:view`. Evidence responses contain filename, MIME type, size, type, and upload time only. They never expose private storage keys, bucket names, or public storage URLs. Activity and status details are shown only when they have been recorded; creating a ticket currently records `TICKET_CREATED`, and support or resolution activity will appear only after a trusted backend workflow records it.

## Admin ticket visibility

The read-only Admin Commerce Console uses the following endpoints:

| Method and path | Purpose |
| --- | --- |
| `GET /api/v1/admin/delivery-partner-issues/dashboard` | Ticket totals, current status and priority counts, tickets created today (UTC), and tickets created in an optional date range |
| `GET /api/v1/admin/delivery-partner-issues` | Filtered, sorted, paginated ticket listing |
| `GET /api/v1/admin/delivery-partner-issues/:ticketId` | Ticket, related order/seller/partner snapshots, submitted evidence metadata, and recorded activity |
| `GET /api/v1/admin/delivery-partner-issues/:ticketId/evidence/:evidenceIndex` | Authenticated evidence stream; activity evidence may include `?activityIndex=n` |

These endpoints require an active QC admin session with the `SUPER_ADMIN` or `SELLER_OPERATIONS_ADMIN` role. Seller Operations Admin results are restricted to sellers assigned to that admin; Super Admin can inspect all seller tickets. Admins outside these roles and unauthenticated callers are denied.

Listing supports `page` (default 1), `limit` (default 20, maximum 100), `search` (ticket ID, order ID/reference, seller name/ID, or store), `status`, `categoryId`, `subcategoryId`, `priority`, `dateFrom`, `dateTo`, `sortBy`, and `sortOrder`. Dates use `YYYY-MM-DD` in UTC and both endpoints of the selected date range are included. Filters combine on the server. Sorting is limited to `createdAt`, `updatedAt`, `status`, `priority`, or `ticketId`.

Dashboard status and priority breakdowns use the backend's existing ticket status and priority values. The selected created-date range affects only `createdInRange`; total/current status/priority counts are for all tickets visible to the authenticated admin. `createdToday` uses the UTC calendar day.

Evidence is streamed through the authenticated endpoint, including byte-range support for media playback. The response never includes public MinIO URLs, storage keys, or credentials. Admin visibility endpoints do not change ticket status, add activity, or mutate the order or delivery-partner assignment.
