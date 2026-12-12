-- Isolated empty PostgreSQL only. Never run in production.
create role anon; create role authenticated; create role service_role;
create table qr_labels(qr_id text,display_number bigint,assigned_at timestamptz,revoked_at timestamptz,agency text,tracking_code text,status text,version int);
create table qr_audit_events(qr_id text,occurred_at timestamptz,old_agency text,old_tracking_code text,new_agency text,new_tracking_code text,action text,old_status text,new_status text,version_before int,version_after int);
insert into qr_labels values ('q',42,now(),null,'FIH','TEST','ASSIGNED',2);
insert into qr_audit_events values ('q',now()-interval '1 second',null,null,'FIH','TEST','INITIAL_ASSIGNMENT','UNASSIGNED','ASSIGNED',1,2);
