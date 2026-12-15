BEGIN;
SET LOCAL lock_timeout='3s';

-- F10-03. Missing input is an explicit empty assignment for old writers.
-- A table-wide NOT NULL / CHECK NOT VALID would block unrelated edits of
-- historical members. Keep their original values until a manual assignment.
ALTER TABLE public."AgencyMember" ALTER COLUMN "assignedCreators" SET DEFAULT '[]'::jsonb;

CREATE FUNCTION public.onlinod_fence_member_creator_scope()
RETURNS trigger LANGUAGE plpgsql AS $function$
BEGIN
  IF NEW."assignedCreators" IS NULL OR NEW."assignedCreators" = 'null'::jsonb THEN
    IF TG_OP = 'UPDATE' AND OLD."assignedCreators" IS NOT DISTINCT FROM NEW."assignedCreators" THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='AGENCY_MEMBER_EXPLICIT_CREATOR_SCOPE_REQUIRED';
  END IF;
  RETURN NEW;
END;
$function$;

CREATE TRIGGER "AgencyMember_explicit_creator_scope"
BEFORE INSERT OR UPDATE OF "assignedCreators" ON public."AgencyMember"
FOR EACH ROW EXECUTE FUNCTION public.onlinod_fence_member_creator_scope();

CREATE OR REPLACE FUNCTION public.phase2_scope_allows_creator(p_scope jsonb, p_creator_id text)
 RETURNS boolean
 LANGUAGE plpgsql
 IMMUTABLE
AS $function$
DECLARE v_mode text;
BEGIN
  IF NULLIF(BTRIM(COALESCE(p_creator_id,'')),'') IS NULL THEN RETURN FALSE; END IF;
  IF p_scope IS NULL OR jsonb_typeof(p_scope)='null' THEN RETURN FALSE; END IF;
  IF p_scope = '"all"'::jsonb THEN RETURN TRUE; END IF;
  IF jsonb_typeof(p_scope)='object' THEN
    IF COALESCE((p_scope->>'all')::boolean,FALSE) THEN RETURN TRUE; END IF;
    v_mode := LOWER(COALESCE(p_scope->>'mode',''));
    IF v_mode='all' THEN RETURN TRUE; END IF;
  END IF;
  RETURN BTRIM(p_creator_id) = ANY("phase2_scope_creator_ids"(p_scope));
EXCEPTION WHEN invalid_text_representation THEN
  RETURN BTRIM(p_creator_id) = ANY("phase2_scope_creator_ids"(p_scope));
END;
$function$;

CREATE OR REPLACE FUNCTION public.phase3_member_has_broad_creator_access(p_role text, p_role_key text, p_scope jsonb)
 RETURNS boolean
 LANGUAGE plpgsql
 IMMUTABLE PARALLEL SAFE
AS $function$
BEGIN
  IF UPPER(COALESCE(p_role,''))='OWNER' OR LOWER(COALESCE(p_role_key,''))='owner' THEN
    RETURN TRUE;
  END IF;
  IF p_scope='"all"'::jsonb THEN
    RETURN TRUE;
  END IF;
  IF jsonb_typeof(p_scope)='object' THEN
    IF LOWER(COALESCE(p_scope->>'mode',''))='all' THEN RETURN TRUE; END IF;
    BEGIN
      IF COALESCE((p_scope->>'all')::BOOLEAN,FALSE) THEN RETURN TRUE; END IF;
    EXCEPTION WHEN invalid_text_representation THEN
      RETURN FALSE;
    END;
  END IF;
  RETURN FALSE;
END;
$function$;

-- Historically broad grants have no projected rows. If a previous repair left
-- any rows for these members, refresh only the derived projection and shards.
DO $scope$
DECLARE member_id text;
BEGIN
  FOR member_id IN
    SELECT m.id FROM public."AgencyMember" m
     WHERE (m."assignedCreators" IS NULL OR m."assignedCreators"='null'::jsonb)
       AND NOT public.phase3_member_has_broad_creator_access(m.role::text,m."roleKey",m."assignedCreators")
       AND (EXISTS (SELECT FROM public."AgencyMemberCreatorAccessCurrent" x WHERE x."memberId"=m.id)
         OR EXISTS (SELECT FROM public."DomainWorkMemberScopeShardState" s WHERE s."memberId"=m.id))
  LOOP
    PERFORM public.phase3_refresh_member_creator_scope(member_id);
  END LOOP;
END;
$scope$;

-- Pass ownership separately now that a NULL assignment never grants a model.
CREATE OR REPLACE VIEW public."TeamOperationalPendingCurrent" AS  SELECT p.id,
    p."agencyId",
    p."creatorId",
    p."dialogId",
    p."fanId",
    p.status,
    p."episodeKey",
    p."firstIncomingEventId",
    p."lastIncomingEventId",
    p."firstIncomingMessageId",
    p."lastIncomingMessageId",
    p."firstIncomingAt",
    p."lastIncomingAt",
    p."incomingCount",
    p."firstSeenAt",
    p."firstSeenMemberId",
    p."lastSeenAt",
    p."lastSeenMemberId",
    p."ownerMemberId",
    p."ownerAssignedAt",
    p."ownerReason",
    p."replyAt",
    p."replyMessageId",
    p."repliedByMemberId",
    p."derivationVersion",
    p."createdAt",
    p."updatedAt",
    p."projectionRevision",
    p."projectionState",
    p."lastProjectionSourceId",
    p."lastAppliedEventAt",
    p."lastAppliedEventId",
        CASE
            WHEN ((m.id IS NOT NULL) AND (u.id IS NOT NULL) AND
                  (phase3_member_has_broad_creator_access(m."role"::text, m."roleKey", m."assignedCreators")
                    OR phase2_scope_allows_creator(m."assignedCreators", p."creatorId"))) THEN p."ownerMemberId"
            ELSE NULL::text
        END AS "operationalOwnerMemberId"
   FROM ((("TeamPendingDialogStateCurrent" p
     JOIN "CreatorAccount" c ON (((c.id = p."creatorId") AND (c."agencyId" = p."agencyId") AND (c."deletedAt" IS NULL))))
     LEFT JOIN "AgencyMember" m ON (((m.id = p."ownerMemberId") AND (m."agencyId" = p."agencyId") AND (m."deletedAt" IS NULL) AND (m."deactivatedAt" IS NULL))))
     LEFT JOIN "User" u ON (((u.id = m."userId") AND (u."disabledAt" IS NULL))));

COMMIT;
