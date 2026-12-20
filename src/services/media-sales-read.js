"use strict";
const { exactMediaCount } = require("./media-read-page");
const { mediaRevenueFields } = require("./media-coverage-service");

// VS-03 / MU-06. Read within the caller's repeatable-read transaction. The
// three branches consume the same projection: aggregates, a ranked page and
// the explicitly requested IDs. Neither a page nor its filter defines a sale.
async function readSales(db, { agencyId, creatorId, ids = [], limit = 0, offset = 0,
  mediaType = null, moneyAllowed = true, summary = true, analyticsOnly = false }) {
  const order = (moneyAllowed ? '"revenueCents" DESC, ' : "") +
    '"soldCount" DESC, "lastSoldAt" DESC NULLS LAST, "mediaId" ASC';
  const [row] = await db.$queryRawUnsafe(`/* media_sales_v2 */
    WITH mappings AS (
      SELECT "sourceKey",coverage#>>'{expected,planKey}' AS plan,
        CASE WHEN coverage#>>'{expected,generation}' ~ '^[0-9]{1,20}$'
          THEN (coverage#>>'{expected,generation}')::numeric END AS generation
      FROM "CreatorMediaUsageSourceState" WHERE "agencyId"=$1 AND "creatorId"=$2
        AND coverage#>>'{expected,planKey}' IS NOT NULL
    ), current_plan AS (
      SELECT DISTINCT ON (plan) plan,"sourceKey" FROM mappings
      ORDER BY plan,generation DESC NULLS LAST,("sourceKey"<>plan) DESC,"sourceKey"
    ), retired AS (
      SELECT plan AS key FROM current_plan WHERE plan<>"sourceKey"
      UNION SELECT m."sourceKey" FROM mappings m JOIN current_plan p USING(plan)
        WHERE m."sourceKey"<>p."sourceKey"
    ), contributions AS MATERIALIZED (
      SELECT u."sourceKey",u."assetId",u."mediaId",u."sentCount",u."soldCount",u."uniqueBuyers",
        u."revenueCents",u."revenueUnknownCount",u."notOpenedCount",u."freeCount",
        u."factBaseline"->>'legacyPending'='true' AS held, r.key IS NOT NULL AS obsolete
      FROM "CreatorMediaUsageContribution" u
      JOIN "CreatorMediaAsset" a ON a.id=u."assetId" AND a."mediaId"=u."mediaId"
        AND a."agencyId"=$1 AND a."creatorId"=$2 AND a."catalogActive"
      LEFT JOIN retired r ON r.key=u."sourceKey"
      WHERE u."agencyId"=$1 AND u."creatorId"=$2 AND (u."soldCount">0 OR r.key IS NOT NULL)
        ${analyticsOnly ? 'AND u."mediaId"=ANY($3::text[])' : ""}
    ), deductions AS (
      -- Retired plan keys are still present in old rollups. Deduct each old
      -- contribution once, before any join to individual messages.
      SELECT "assetId",sum("sentCount") sent,sum("soldCount") sold,sum("uniqueBuyers") buyers,sum("revenueCents") net,
        sum("revenueUnknownCount") unknowns,sum("notOpenedCount") unopened,sum("freeCount") free
      FROM contributions WHERE obsolete GROUP BY "assetId"
    ), assets AS MATERIALIZED (
      SELECT a.id,a."creatorId",a."mediaId",a."mediaType",a."catalogActive",a."catalogGeneration",
        a."thumbUrl",a."previewUrl",a."fullUrl",
        -- Removing a duplicate is safe. Removing the only positive would
        -- change the R2 Never Used predicate without a fresh coverage proof.
        CASE WHEN a."sentCount">d.sent THEN a."sentCount"-d.sent ELSE a."sentCount" END AS "sentCount",
        a."soldCount"-coalesce(d.sold,0) AS "soldCount",
        a."uniqueBuyers"-coalesce(d.buyers,0) AS "uniqueBuyers",
        a."revenueCents"-coalesce(d.net,0) AS "revenueCents",
        a."revenueUnknownCount"-coalesce(d.unknowns,0) AS "revenueUnknownCount",
        a."notOpenedCount"-coalesce(d.unopened,0) AS "notOpenedCount",
        a."freeCount"-coalesce(d.free,0) AS "freeCount",
        CASE WHEN d."assetId" IS NULL THEN a."averagePriceCents"
          ELSE round((a."revenueCents"-d.net)::numeric/nullif(a."soldCount"-d.sold,0)) END AS "averagePriceCents"
      FROM "CreatorMediaAsset" a LEFT JOIN deductions d ON a.id=d."assetId"
      WHERE a."agencyId"=$1 AND a."creatorId"=$2 AND a."catalogActive"
        ${analyticsOnly ? 'AND a."mediaId"=ANY($3::text[])' : ""}
    ), facts AS MATERIALIZED (
      SELECT u."assetId",u."sourceKey",f."sourceMessageId",u."mediaId",
        CASE WHEN s."proofActive" AND s."purchasedAt">timestamp '1970-01-01'
          THEN s."purchasedAt" AT TIME ZONE 'UTC' END AS at,
        CASE WHEN e.version=1 AND e."creatorMediaIds" ? u."mediaId"
          THEN jsonb_array_length(e."creatorMediaIds") END AS size,
        e."messageId" IS NULL AS fallback
      FROM contributions u
      JOIN "CreatorMediaUsageFact" f ON f."agencyId"=$1 AND f."creatorId"=$2
        AND f."sourceKey"=u."sourceKey" AND f."mediaId"=u."mediaId" AND f.purchased
      LEFT JOIN "CreatorMediaMessageFinancialState" s ON s."agencyId"=$1 AND s."creatorId"=$2
        AND s."sourceKey"=u."sourceKey" AND s."messageId"=f."sourceMessageId"
      LEFT JOIN "CreatorMediaMessageEvidence" e ON e."agencyId"=$1 AND e."creatorId"=$2
        AND e."sourceKey"=u."sourceKey" AND e."messageId"=f."sourceMessageId"
      WHERE NOT u.obsolete AND u.held IS NOT TRUE AND f."sourceMessageId"<>''
        AND (s."proofActive" IS NOT FALSE OR f.payload->>'purchaseEvidence'='PROVIDER'
          OR f.payload->'providerOpened'='true'::jsonb)
        AND (e."messageId" IS NULL OR NOT (e."excludedMediaIds" ? u."mediaId"))
    ), allocation AS MATERIALIZED (
      -- Older messages can lack manifests. Verify every index (including
      -- attachments outside this page), without guessing the missing ones.
      SELECT k."sourceKey",k."sourceMessageId",
      CASE WHEN count(*)=count(DISTINCT f.payload->>'allocationIndex')
        AND bool_and(coalesce(jsonb_typeof(f.payload->'allocationIndex')='number'
          AND jsonb_typeof(f.payload->'allocationCount')='number'
          AND (f.payload->>'allocationIndex') ~ '^(0|[1-9][0-9]{0,8})$'
          AND (f.payload->>'allocationCount') ~ '^[1-9][0-9]{0,8}$',false))
        AND min(f.payload->>'allocationCount')=count(*)::text
        AND max(f.payload->>'allocationCount')=count(*)::text
        AND max(CASE WHEN f.payload->>'allocationIndex' ~ '^[0-9]{1,9}$'
          THEN (f.payload->>'allocationIndex')::int END)=count(*)-1
        THEN count(*) END AS size
      FROM (SELECT DISTINCT "sourceKey","sourceMessageId" FROM facts WHERE fallback) k
      LEFT JOIN "CreatorMediaUsageFact" f ON f."sourceKey"=k."sourceKey"
        AND f."sourceMessageId"=k."sourceMessageId"
        AND f."agencyId"=$1 AND f."creatorId"=$2 AND f.purchased
      GROUP BY k."sourceKey",k."sourceMessageId"
    ), resolved AS (
      -- Propagate one size per candidate key without a second join on
      -- estimated CTE cardinalities. A skewed multi-creator table can
      -- otherwise turn this step into a quadratic nested loop.
      SELECT "assetId",at,max(size) OVER (PARTITION BY "sourceKey","sourceMessageId") AS size
      FROM (
        SELECT "assetId","sourceKey","sourceMessageId",at,size FROM facts
        UNION ALL
        SELECT NULL,"sourceKey","sourceMessageId",NULL,size FROM allocation
      ) tagged
    ), by_asset AS (
      SELECT "assetId",count(*) AS confirmed,max(at) AS latest,count(at) AS dated,
        CASE WHEN count(size)=count(*) THEN count(*) FILTER (WHERE size>1) END AS bundles
      FROM resolved WHERE "assetId" IS NOT NULL GROUP BY "assetId"
    ), enriched AS (
      SELECT a.*,b.latest AS "lastSoldAt",coalesce(b.confirmed,0)=a."soldCount" AS reconciled,
        coalesce(b.dated,0)=a."soldCount" AND coalesce(b.confirmed,0)=a."soldCount" AS "saleTimeComplete",
        CASE WHEN a."soldCount"=0 THEN 0 WHEN b.confirmed=a."soldCount" THEN b.bundles END AS "bundleSaleCount"
      FROM assets a LEFT JOIN by_asset b ON b."assetId"=a.id
    ), totals AS (
      SELECT count(*) FILTER(WHERE "soldCount">0 AND ($4::text IS NULL OR "mediaType"=$4)) AS "soldAssets"
      ${summary ? `,count(*) AS catalog,count(*) FILTER(WHERE "sentCount">0) AS used,
        coalesce(sum("revenueCents"),0) AS "revenueCents",
        coalesce(sum("revenueUnknownCount"),0) AS "revenueUnknownCount",
        coalesce(sum("notOpenedCount"),0) AS "notOpened",coalesce(sum("freeCount"),0) AS free,
        bool_or(NOT reconciled) AS mismatch` : ""}
      FROM enriched
    )
    SELECT totals.*,
      ${summary ? `sales.*,
        (SELECT count(DISTINCT "sourceKey") FROM contributions WHERE NOT obsolete) AS "uniqueBuyers",
        EXISTS (SELECT 1 FROM contributions WHERE NOT obsolete AND held) AS held,` : ""}
      (SELECT jsonb_agg(p ORDER BY ${order}) FROM (
        SELECT * FROM enriched WHERE "soldCount">0 AND ($4::text IS NULL OR "mediaType"=$4)
        ORDER BY ${order} LIMIT $5::int OFFSET $6::bigint
      ) p) AS page,
      CASE WHEN cardinality($3::text[])>0 THEN
        (SELECT jsonb_agg(r) FROM enriched r WHERE r."mediaId"=ANY($3::text[])) END AS requested
    FROM totals
    ${summary ? `CROSS JOIN (SELECT count(DISTINCT ("sourceKey","sourceMessageId")) AS "totalSales",
        count(*) AS confirmed,count(at) AS dated,max(at) AS "lastSaleAt" FROM facts) sales` : ""}
  `, agencyId, creatorId, ids, mediaType, limit, offset);
  const moneyState = await require("./media-financial-projection-service").financialProjectionState(db, creatorId);
  return { totals: row, page: row.page || [], requested: row.requested || [], moneyState };
}

function saleSummary(totals, moneyState) {
  const sales = exactMediaCount(totals.totalSales);
  const reason = moneyState.pending ? "MEDIA_PROJECTION_PENDING"
    : totals.held || totals.mismatch
      ? "MEDIA_SALE_IDENTITIES_INCOMPLETE" : null;
  return {
    salesVersion: 2,
    saleCountsComplete: !reason,
    saleCountsReason: reason,
    soldAssets: exactMediaCount(totals.soldAssets),
    totalSales: sales,
    opened: sales,
    uniqueBuyers: exactMediaCount(totals.uniqueBuyers),
    ...mediaRevenueFields(totals, moneyState),
    lastSaleAt: totals.lastSaleAt?.toISOString() || null,
    saleTimeComplete: !reason && exactMediaCount(totals.dated) === exactMediaCount(totals.confirmed),
  };
}

function saleDetails(row, moneyState) {
  return {
    salesVersion: 2,
    bundleSaleCount: row.bundleSaleCount == null ? null : exactMediaCount(row.bundleSaleCount),
    saleTimeComplete: row.saleTimeComplete === true && !moneyState.pending,
    lastSoldAt: row.lastSoldAt ? new Date(row.lastSoldAt).toISOString() : null,
  };
}

module.exports = { readSales, saleSummary, saleDetails };
