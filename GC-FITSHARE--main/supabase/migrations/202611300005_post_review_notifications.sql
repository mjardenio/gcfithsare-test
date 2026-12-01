-- Requires 202611300003 and the existing notifications table.
-- Notify exactly once per actual post state transition, inside the same transaction.
-- SECURITY DEFINER permits server-generated notifications even when client RLS
-- does not allow a student to insert notifications for other users.
begin; 
-- Verify the new notification types against the actual live schema before installing
-- the trigger. The test rows are rolled back within a PL/pgSQL subtransaction.
-- A failed check aborts this entire migration (no half-installed trigger).
do $$
declare
    sample_post record;
begin
    select p.id, p.user_id into sample_post
      from public.posts p join public.users u on u.id = p.user_id
     limit 1;
    if found then
        begin
            insert into public.notifications (user_id, actor_id, type, title, message, is_read, post_id)
            values (sample_post.user_id, null, 'post_pending_review', 'Migration check', 'Migration check', false, sample_post.id),
                   (sample_post.user_id, null, 'post_approved', 'Migration check', 'Migration check', false, sample_post.id),
                   (sample_post.user_id, null, 'admin_new_post', 'Migration check', 'Migration check', false, sample_post.id);
            raise exception using errcode = 'Z0001', message = 'Rollback notification compatibility check';
        exception when sqlstate 'Z0001' then
            null;
        end;
    end if;
end;
$$;

create or replace function public.gcfs_notify_post_review()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
set row_security = off
as $$
declare
    author_handle text;
    post_label text := coalesce(nullif(left(new.title, 80), ''), 'Untitled post');
    unavailable boolean := coalesce(new.ai_moderation_flags, '{}'::text[]) @> array['ai_unavailable']::text[];
begin
    if tg_op = 'INSERT' then
        if new.status <> 'pending' then return new; end if;
    elsif old.status is not distinct from new.status then
        return new;
    end if;

    if new.status = 'pending' then
        select coalesce('@' || nullif(ltrim(u.username, '@'), ''), 'A user')
          into author_handle from public.users u where u.id = new.user_id;
        insert into public.notifications (user_id, actor_id, type, title, message, is_read, post_id)
        values (new.user_id, null, 'post_pending_review', 'Waiting for Admin Approval',
            case when unavailable then 'AI moderation is temporarily unavailable. '
                 else 'Your post was flagged for administrator review. ' end ||
            'Your post "' || post_label || '" will appear after approval.', false, new.id);

        insert into public.notifications (user_id, actor_id, type, title, message, is_read, post_id)
        select recipients.user_id, null, 'admin_new_post', 'Post awaiting admin review',
               coalesce(author_handle, 'A user') || ' submitted "' || post_label || '". ' ||
               case when unavailable then 'AI unavailable; manual review required.' else 'Review the post in the Admin Dashboard.' end,
               false, new.id
          from (select a.user_id from public.admins a
                union select u.id from public.users u where u.is_admin is true) recipients
         where recipients.user_id is not null;
    elsif tg_op = 'UPDATE' then
        if old.status = 'pending' and new.status = 'published' then
            insert into public.notifications (user_id, actor_id, type, title, message, is_read, post_id)
            values (new.user_id, null, 'post_approved', 'Your post was approved',
                'Your post "' || post_label || '" has been approved and is now visible in the feed.', false, new.id);
        end if;
    end if;
    return new;
end;
$$;
revoke all on function public.gcfs_notify_post_review() from public, anon, authenticated;
drop trigger if exists gcfs_notify_post_review on public.posts;
create trigger gcfs_notify_post_review
    after insert or update of status on public.posts
    for each row execute function public.gcfs_notify_post_review();

-- Reapply locked profile identity at the database boundary for self-submissions.
-- Existing application rows and admin/service imports are left untouched.
create or replace function public.gcfs_lock_expert_application_profile()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
set row_security = off
as $$
declare
    profile_name text;
    profile_course text;
begin
    if auth.uid() is not null and auth.uid() = new.user_id
       and not public.gcfs_is_admin() then
        select u.full_name, u.course into profile_name, profile_course
          from public.users u where u.id = auth.uid();
        if nullif(btrim(profile_name), '') is null or nullif(btrim(profile_course), '') is null then
            raise exception 'Complete your full name, college and course in your profile before applying.' using errcode = '23514';
        end if;
        new.full_name := profile_name;
        new.course := profile_course;
    end if;
    return new;
end;
$$;
revoke all on function public.gcfs_lock_expert_application_profile() from public, anon, authenticated;
drop trigger if exists gcfs_lock_expert_application_profile on public.expert_applications;
create trigger gcfs_lock_expert_application_profile before insert on public.expert_applications
    for each row execute function public.gcfs_lock_expert_application_profile();
commit;
