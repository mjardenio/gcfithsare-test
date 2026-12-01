-- GCFitShare: shared, append-only moderation audit for authenticated admins. 
-- Requires migration 003 (gcfs_is_admin). No existing policy or data is replaced.
begin;
create table if not exists public.gcfs_admin_activity (
    id bigint generated always as identity primary key,
    actor_id uuid not null,
    actor_name text not null,
    target_id uuid,
    target_name text,
    label text not null,
    detail text,
    created_at timestamptz not null default now()
);
alter table public.gcfs_admin_activity enable row level security;
revoke all on table public.gcfs_admin_activity from public, anon, authenticated;
grant select on table public.gcfs_admin_activity to authenticated;
drop policy if exists gcfs_admin_activity_read on public.gcfs_admin_activity;
create policy gcfs_admin_activity_read on public.gcfs_admin_activity
    for select to authenticated using (public.gcfs_is_admin());

-- The database derives the actor from the authenticated request, not a client payload.
-- Snapshot names so the history stays meaningful even after a profile changes.
create or replace function public.gcfs_capture_admin_activity()
returns trigger language plpgsql security definer
set search_path = pg_catalog, public
set row_security = off
as $$
declare
    actor uuid := auth.uid();
    subject uuid;
    actor_label text;
    subject_label text;
    action_label text;
    context_label text;
    before_row jsonb := to_jsonb(old);
    after_row jsonb;
    item jsonb;
begin
    if actor is null or not public.gcfs_is_admin() then
        if tg_op = 'DELETE' then return old; end if;
        return new;
    end if;
    if tg_op = 'UPDATE' then after_row := to_jsonb(new); end if;
    item := coalesce(after_row, before_row);
    if tg_table_name = 'posts' then
        subject := (item->>'user_id')::uuid;
        context_label := coalesce(nullif(item->>'title',''),'Untitled post');
        if tg_op = 'DELETE' then action_label := 'Post deleted';
        elsif before_row->>'status' is distinct from after_row->>'status' then
            if before_row->>'status' = 'pending' and after_row->>'status' = 'published' then action_label := 'Post approved';
            elsif after_row->>'status' = 'rejected' then action_label := 'Post rejected';
            else action_label := 'Post status changed to ' || coalesce(after_row->>'status','unknown'); end if;
        end if;
    elsif tg_table_name = 'expert_applications' then
        subject := (item->>'user_id')::uuid;
        context_label := 'Expert application';
        if before_row->>'status' is distinct from after_row->>'status' then
            action_label := case when after_row->>'status' in ('approved','accepted') then 'Expert application approved'
                when after_row->>'status' = 'rejected' then 'Expert application rejected'
                else 'Expert application status changed to ' || coalesce(after_row->>'status','unknown') end;
        end if;
    elsif tg_table_name = 'users' then
        subject := (item->>'id')::uuid;
        context_label := 'User account';
        if before_row->>'is_suspended' is distinct from after_row->>'is_suspended'
            or before_row->>'suspended_until' is distinct from after_row->>'suspended_until' then
            action_label := case when after_row->>'is_suspended' is distinct from 'true' then 'Posting restriction lifted'
                when after_row->>'suspended_until' is null then 'Posting ban applied' else 'Posting suspended' end;
        end if;
        -- Grant is recorded by the application decision; removal is a separate action.
        if before_row->>'is_expert' = 'true' and after_row->>'is_expert' is distinct from 'true' then
            action_label := concat_ws(' / ', action_label, 'Expert status removed');
        end if;
    elsif tg_table_name = 'flagged_content' then
        if before_row->>'status' is distinct from after_row->>'status' then
            action_label := 'Content report marked ' || coalesce(after_row->>'status','unknown');
            subject := nullif(item->>'reported_user_id','')::uuid;
            if item->>'content_type' = 'comment' and item->>'comment_id' is not null then
                select coalesce(subject,c.user_id) into subject from public.comments c where c.id::text = item->>'comment_id';
                subject := coalesce(subject,nullif(item->>'reported_user_id','')::uuid);
                context_label := 'Reported comment';
            elsif item->>'post_id' is not null then
                select coalesce(subject,p.user_id),p.title into subject,context_label from public.posts p where p.id::text = item->>'post_id';
                subject := coalesce(subject,nullif(item->>'reported_user_id','')::uuid);
            end if;
            context_label := coalesce(context_label,'Reported content');
        end if;
    elsif tg_table_name = 'reported_accounts' then
        subject := nullif(item->>'reported_user_id','')::uuid;
        context_label := 'Account report';
        if tg_op = 'DELETE' then
            -- Do not attribute the existing 30-day automatic retention purge to an admin decision.
            if (item->>'created_at')::timestamptz >= now() - interval '30 days' then action_label := 'Account report removed'; end if;
        elsif before_row->>'status' is distinct from after_row->>'status' then
            action_label := 'Account report marked ' || coalesce(after_row->>'status','unknown');
        end if;
    end if;
    if action_label is not null then
        select coalesce(nullif(btrim(u.full_name),''),nullif('@'||btrim(u.username),'@')) into actor_label from public.users u where u.id=actor;
        select coalesce(nullif(btrim(u.full_name),''),nullif('@'||btrim(u.username),'@')) into subject_label from public.users u where u.id=subject;
        insert into public.gcfs_admin_activity(actor_id,actor_name,target_id,target_name,label,detail)
        values(actor,coalesce(actor_label,'Admin unavailable'),subject,coalesce(subject_label,nullif(item->>'full_name','')),action_label,left(context_label,500));
    end if;
    if tg_op = 'DELETE' then return old; end if;
    return new;
end;
$$;
revoke all on function public.gcfs_capture_admin_activity() from public, anon, authenticated;
drop trigger if exists gcfs_audit_posts on public.posts;
create trigger gcfs_audit_posts after update of status or delete on public.posts for each row execute function public.gcfs_capture_admin_activity();
drop trigger if exists gcfs_audit_expert_applications on public.expert_applications;
create trigger gcfs_audit_expert_applications after update of status on public.expert_applications for each row execute function public.gcfs_capture_admin_activity();
drop trigger if exists gcfs_audit_users on public.users;
create trigger gcfs_audit_users after update of is_suspended,suspended_until,is_expert on public.users for each row execute function public.gcfs_capture_admin_activity();
drop trigger if exists gcfs_audit_flagged_content on public.flagged_content;
create trigger gcfs_audit_flagged_content after update of status on public.flagged_content for each row execute function public.gcfs_capture_admin_activity();
drop trigger if exists gcfs_audit_reported_accounts on public.reported_accounts;
create trigger gcfs_audit_reported_accounts after update of status or delete on public.reported_accounts for each row execute function public.gcfs_capture_admin_activity();
commit;
