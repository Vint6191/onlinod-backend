-- Older delivery reducers reused the 200-media per-send limit for cumulative
-- provider message history. The receipt and offered-price transaction still
-- committed, leaving later message identities absent from CustomOrder.
-- Restore only exact durable receipts. Never recompute money or lifecycle.
WITH repair AS MATERIALIZED (
  SELECT o."id", o."agencyId", o."creatorId", o."dialogId", o."deliveryMessageIds"
  FROM "CustomOrder" o
  WHERE EXISTS (
    SELECT 1 FROM "CustomDeliveryReceipt" r
    WHERE r."customOrderId" = o."id"
      AND r."agencyId" = o."agencyId"
      AND r."creatorId" = o."creatorId"
      AND r."dialogId" = o."dialogId"
      AND r."messageId" <> ''
      AND NOT (r."messageId" = ANY(o."deliveryMessageIds"))
  )
  ORDER BY o."id"
  FOR UPDATE
)
UPDATE "CustomOrder" o
SET "deliveryMessageIds" = repair."deliveryMessageIds" || ARRAY(
      SELECT r."messageId" FROM "CustomDeliveryReceipt" r
      WHERE r."customOrderId" = repair."id"
        AND r."agencyId" = repair."agencyId"
        AND r."creatorId" = repair."creatorId"
        AND r."dialogId" = repair."dialogId"
        AND r."messageId" <> ''
        AND NOT (r."messageId" = ANY(repair."deliveryMessageIds"))
      ORDER BY r."occurredAt", r."id"
    ),
    "updatedAt" = GREATEST(o."updatedAt", clock_timestamp() AT TIME ZONE 'UTC') + INTERVAL '1 millisecond'
FROM repair
WHERE o."id" = repair."id";
