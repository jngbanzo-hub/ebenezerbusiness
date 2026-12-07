-- Draft only. Run once only after a validated registry export, approval, and
-- binding eeb.reviewed_admin_id to the verified Admin in the deployment session.
-- The RPC must be the audited multi-year version; do not substitute raw INSERT.
BEGIN;
DO $$
DECLARE
  actor uuid := nullif(current_setting('eeb.reviewed_admin_id', true),'')::uuid;
  prefixes text[] := ARRAY['JA','FE','MR','AV','MA','JN','JL','AT','SE','OT','NV','DC'];
  labels text[] := ARRAY['Janvier','Février','Mars','Avril','Mai','Juin','Juillet','Août','Septembre','Octobre','Novembre','Décembre'];
  y integer; m integer; existing public.bilan_origin_months%rowtype;
BEGIN
  IF actor IS NULL THEN RAISE EXCEPTION 'Auteur Admin vérifié requis'; END IF;
  LOCK TABLE public.bilan_origin_months IN SHARE ROW EXCLUSIVE MODE;
  FOR y IN 2027..2030 LOOP
    FOR m IN 1..12 LOOP
      SELECT * INTO existing FROM public.bilan_origin_months b WHERE b.year=y AND b.month=m;
      IF FOUND THEN
        IF NOT existing.active OR existing.prefix<>prefixes[m] THEN
          RAISE EXCEPTION 'Identité existante à examiner : %/%',m,y;
        END IF;
      ELSE
        IF EXISTS(SELECT FROM public.bilan_origin_months b WHERE b.year=y AND
          (b.prefix LIKE prefixes[m]||'%' OR prefixes[m] LIKE b.prefix||'%')) THEN
          RAISE EXCEPTION 'Conflit de préfixe : %/%',m,y;
        END IF;
        PERFORM public.bilan_origin_month_create(prefixes[m],y,m,labels[m]||' '||y,actor);
      END IF;
    END LOOP;
  END LOOP;
END $$;
COMMIT;
