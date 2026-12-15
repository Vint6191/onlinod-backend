BEGIN;
SET LOCAL lock_timeout = '3s';
-- A5. HiddenOnlineUser is the scoped override, never a global fan decision.
-- Keep legacy mirrors intact for rollback. New readers ignore only flags
-- explicitly attributed to the retired projector, without mutating delivery state.
DROP TRIGGER IF EXISTS trg_phase3_hidden_status_projection ON public."HiddenOnlineUser";
DROP FUNCTION IF EXISTS public.phase3_project_hidden_status_to_bump();
COMMIT;
