BEGIN;
SET LOCAL lock_timeout='3s';

-- The installer builds the four indexes CONCURRENTLY in its online phase.
-- Identity at event time wins. The scoped relation is a fallback only for
-- older facts which did not retain that identity. Four index probes, one fan.
CREATE FUNCTION public.onlinod_traffic_revenue_at_v4(a text,c text,f text)
RETURNS timestamp LANGUAGE sql STABLE AS $fn$
  WITH identity AS MATERIALIZED (
    SELECT id FROM "CreatorFan" WHERE "creatorId"=c AND "agencyId"=a AND "onlyFansUserId"=f
  )
  -- Matching linked identities can appear in both probes. GREATEST is
  -- idempotent, and the reverse index scan can stop on the latest such row.
  SELECT GREATEST(
    (SELECT "tippedAt" FROM "CreatorTip" WHERE "creatorId"=c AND "agencyId"=a
      AND "fanOnlyFansUserIdAtEvent"=f ORDER BY "tippedAt" DESC LIMIT 1),
    (SELECT "purchasedAt" FROM "CreatorSale" WHERE "creatorId"=c AND "agencyId"=a
      AND "fanOnlyFansUserIdAtEvent"=f ORDER BY "purchasedAt" DESC LIMIT 1),
    (SELECT "tippedAt" FROM "CreatorTip" WHERE "creatorId"=c AND "agencyId"=a
      AND "fanId"=(SELECT id FROM identity) AND COALESCE(NULLIF("fanOnlyFansUserIdAtEvent",''),f)=f
      ORDER BY "tippedAt" DESC LIMIT 1),
    (SELECT "purchasedAt" FROM "CreatorSale" WHERE "creatorId"=c AND "agencyId"=a
      AND "fanId"=(SELECT id FROM identity) AND COALESCE(NULLIF("fanOnlyFansUserIdAtEvent",''),f)=f
      ORDER BY "purchasedAt" DESC LIMIT 1)
  );
$fn$;

-- A change to diagnostics alone can open or clear a conflict. Only publish
-- when the set of disqualified money fields changes. No global rescan.
CREATE FUNCTION public.onlinod_traffic_field_capture_v4()
RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE f "CreatorFan"%ROWTYPE; k text; before_state jsonb; after_state jsonb;
BEGIN
  IF TG_OP<>'INSERT' THEN before_state:=OLD.state; END IF;
  IF TG_OP<>'DELETE' THEN after_state:=NEW.state; END IF;
  FOREACH k IN ARRAY ARRAY['platformReportedTotalSpendCents','messagesSpentCents','subscriptionsSpentCents',
                           'tipsSpentCents','postsSpentCents','streamsSpentCents'] LOOP
    IF COALESCE(before_state->k @> '{"active":true,"code":"CONFLICT"}',false)
       <> COALESCE(after_state->k @> '{"active":true,"code":"CONFLICT"}',false) THEN
      SELECT * INTO f FROM "CreatorFan" WHERE id=CASE WHEN TG_OP='DELETE' THEN OLD."fanId" ELSE NEW."fanId" END;
      IF FOUND AND EXISTS(SELECT 1 FROM "TrafficSourceMember" WHERE "creatorId"=f."creatorId" AND "fanId"=f."onlyFansUserId") THEN
        PERFORM "onlinod_traffic_dirty_fan_v2"(f."agencyId",f."creatorId",f."onlyFansUserId");
      END IF;
      EXIT;
    END IF;
  END LOOP;
  RETURN NULL;
END $fn$;

CREATE TRIGGER traffic_field_capture_v4 AFTER INSERT OR UPDATE OR DELETE ON "FanFieldDiagnostics"
  FOR EACH ROW EXECUTE FUNCTION public.onlinod_traffic_field_capture_v4();

-- A signal identifies work, never the definitive maximum. Capture both ends
-- of a move (including a change in the same day), atomically with the fact.
CREATE FUNCTION public.onlinod_traffic_revenue_capture_v4()
RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE old_f text; new_f text; item record;
BEGIN
  IF TG_TABLE_NAME='CreatorSubscriptionLedger' THEN
    IF TG_OP='UPDATE' AND (OLD."agencyId",OLD."creatorId",OLD."fanId",OLD."sourceId",OLD."amountCents",OLD.currency,OLD."occurredAt")
      IS NOT DISTINCT FROM (NEW."agencyId",NEW."creatorId",NEW."fanId",NEW."sourceId",NEW."amountCents",NEW.currency,NEW."occurredAt")
      THEN RETURN NULL; END IF;
    IF TG_OP<>'INSERT' AND OLD."sourceId" IS NOT NULL AND OLD."amountCents">0 AND OLD.currency='USD' THEN old_f:=OLD."fanId"; END IF;
    IF TG_OP<>'DELETE' AND NEW."sourceId" IS NOT NULL AND NEW."amountCents">0 AND NEW.currency='USD' THEN new_f:=NEW."fanId"; END IF;
  ELSE
    IF TG_OP='UPDATE' AND (OLD."agencyId",OLD."creatorId",OLD."fanId",OLD."fanOnlyFansUserIdAtEvent",to_jsonb(OLD)->TG_ARGV[0])
      IS NOT DISTINCT FROM (NEW."agencyId",NEW."creatorId",NEW."fanId",NEW."fanOnlyFansUserIdAtEvent",to_jsonb(NEW)->TG_ARGV[0])
      THEN RETURN NULL; END IF;
    IF TG_OP<>'INSERT' THEN
      old_f:=COALESCE(NULLIF(OLD."fanOnlyFansUserIdAtEvent",''),(SELECT "onlyFansUserId" FROM "CreatorFan"
        WHERE "agencyId"=OLD."agencyId" AND "creatorId"=OLD."creatorId" AND id=OLD."fanId"));
    END IF;
    IF TG_OP<>'DELETE' THEN
      new_f:=COALESCE(NULLIF(NEW."fanOnlyFansUserIdAtEvent",''),(SELECT "onlyFansUserId" FROM "CreatorFan"
        WHERE "agencyId"=NEW."agencyId" AND "creatorId"=NEW."creatorId" AND id=NEW."fanId"));
    END IF;
  END IF;
  FOR item IN SELECT DISTINCT a,c,f FROM (VALUES (OLD."agencyId",OLD."creatorId",old_f),
              (NEW."agencyId",NEW."creatorId",new_f)) AS u(a,c,f) WHERE f IS NOT NULL ORDER BY 1,2,3 LOOP
    PERFORM "onlinod_traffic_dirty_fan_v2"(item.a,item.c,item.f);
  END LOOP;
  RETURN NULL;
END $fn$;

CREATE TRIGGER traffic_tip_capture_v4 AFTER INSERT OR UPDATE OF "agencyId","creatorId","fanId","fanOnlyFansUserIdAtEvent","tippedAt" OR DELETE
  ON "CreatorTip" FOR EACH ROW EXECUTE FUNCTION public.onlinod_traffic_revenue_capture_v4('tippedAt');
CREATE TRIGGER traffic_sale_capture_v4 AFTER INSERT OR UPDATE OF "agencyId","creatorId","fanId","fanOnlyFansUserIdAtEvent","purchasedAt" OR DELETE
  ON "CreatorSale" FOR EACH ROW EXECUTE FUNCTION public.onlinod_traffic_revenue_capture_v4('purchasedAt');
CREATE TRIGGER traffic_ledger_fan_capture_v4 AFTER INSERT OR UPDATE OF "agencyId","creatorId","fanId","sourceId","amountCents",currency,"occurredAt" OR DELETE
  ON "CreatorSubscriptionLedger" FOR EACH ROW EXECUTE FUNCTION public.onlinod_traffic_revenue_capture_v4();

-- The worker supplies a scoped, per-field snapshot from valueFieldState.
-- This is the same decision as the HTTP read, including clock skew, conflicts
-- and version checks. No unverified values enter the additive money deltas.
CREATE FUNCTION public.onlinod_traffic_member_metrics_v4(member_id text, verified jsonb, observed_at timestamp, revenue_at timestamp)
RETURNS jsonb LANGUAGE plpgsql AS $fn$
DECLARE m "TrafficSourceMember"%ROWTYPE; desired jsonb; d jsonb; t text; available boolean; later boolean;
        subscription_at timestamp; component text; amount bigint; total bigint;
BEGIN
  PERFORM "onlinod_traffic_projection_assert_v3"(current_setting('onlinod.traffic_projection_creator_v3',true));
  SELECT * INTO m FROM "TrafficSourceMember" WHERE id=member_id;
  IF NOT FOUND THEN RETURN '{}'; END IF;
  PERFORM "onlinod_traffic_projection_assert_v3"(m."creatorId");
  IF (verified->>'creatorId',verified->>'agencyId',verified->>'fanId')
      IS DISTINCT FROM (m."creatorId",m."agencyId",m."fanId") THEN RAISE EXCEPTION 'TRAFFIC_VALUE_SCOPE'; END IF;
  SELECT r."occurredAt" INTO subscription_at FROM "CreatorSubscriptionLedger" r
    WHERE r."agencyId"=m."agencyId" AND r."creatorId"=m."creatorId" AND r."fanId"=m."fanId"
      AND r."sourceId"=m."sourceId" AND r."amountCents">0 AND r.currency='USD' ORDER BY r."occurredAt" DESC LIMIT 1;
  total:=(verified->>'Total')::bigint;
  available:=total IS NOT NULL AND observed_at IS NOT NULL;
  later:=available AND COALESCE(GREATEST(revenue_at,subscription_at)>observed_at,false);
  desired:=jsonb_build_object('sourceMembers',1,'valueSnapshotMembers',available::int,
    'valuePendingMembers',(NOT available OR later)::int,'valueLaterRevenueMembers',later::int,
    'valuePayingFans',CASE WHEN available AND total>0 THEN 1 ELSE 0 END,
    'fanValueCents',CASE WHEN available THEN total ELSE 0 END,
    'valueComponentsMembers',1,'valueVerifiedMembers',1);
  FOREACH component IN ARRAY ARRAY['Messages','Tips','Subscribes','Posts','Streams'] LOOP
    amount:=(verified->>component)::bigint;
    desired:=desired||jsonb_build_object('value'||component||'Cents',COALESCE(amount,0),
      'value'||component||'KnownMembers',(amount IS NOT NULL)::int,
      'value'||component||'UnknownMembers',(amount IS NULL)::int);
  END LOOP;
  d:="onlinod_traffic_delta_v2"(m."projectionMetrics",desired);
  SELECT "sourceType" INTO t FROM "TrafficSource" WHERE id=m."sourceId";
  PERFORM "onlinod_traffic_add_v2"(m."agencyId",m."creatorId",'source',m."sourceId",'*',d);
  PERFORM "onlinod_traffic_add_v2"(m."agencyId",m."creatorId",'type',t,'*',d);
  PERFORM "onlinod_traffic_add_v2"(m."agencyId",m."creatorId",'total','','*',jsonb_build_object('sourceMembers',d->'sourceMembers'));
  UPDATE "TrafficSourceMember" SET "projectionMetrics"=desired,"lastRevenueAt"=subscription_at
    WHERE id=m.id AND ("projectionMetrics","lastRevenueAt") IS DISTINCT FROM (desired,subscription_at);
  RETURN desired-'sourceMembers';
END $fn$;

INSERT INTO "TrafficProjectionSeed"("id","cursor","complete") VALUES('traffic-fields-v4','',false);

COMMIT;
