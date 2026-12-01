-- Persist moderation output for the admin queue and make post submission
-- retries idempotent. NULL request ids remain valid for existing repost flows.
alter table public.posts
    add column if not exists submission_request_id uuid,
    add column if not exists ai_moderation_reason text,
    add column if not exists ai_moderation_flags text[] not null default '{}'; 

create unique index if not exists posts_user_submission_request_uidx
    on public.posts (user_id, submission_request_id);

-- Keep legacy rows visible if this migration supplies the status column on an
-- older deployment; new rows still default to the existing pending workflow.
alter table public.posts add column if not exists status text;
update public.posts set status = 'published' where status is null;
alter table public.posts alter column status set default 'pending';
alter table public.posts alter column status set not null;

create or replace function public.gcfs_is_admin()
returns boolean
language sql
stable
security definer
set search_path = public
set row_security = off
as $$
    select auth.uid() is not null and (
        exists (
            select 1 from public.users u
             where u.id = auth.uid() and coalesce(u.is_admin, false) = true
        )
        or exists (
            select 1 from public.admins a where a.user_id = auth.uid()
        )
    );
$$;

revoke all on function public.gcfs_is_admin() from public;
grant execute on function public.gcfs_is_admin() to anon, authenticated, service_role;

-- Every post read path (feed, profile, bookmarks, REST) must keep unpublished
-- content private to its author and administrators.
alter table public.posts enable row level security;
drop policy if exists gcfs_posts_publication_visibility on public.posts;
create policy gcfs_posts_publication_visibility
    on public.posts as restrictive for select to anon, authenticated
    using (
        status = 'published'
        or user_id = auth.uid()
        or public.gcfs_is_admin()
    );

create or replace function public.gcfs_guard_post_publication()
returns trigger
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
    actor_is_admin boolean := public.gcfs_is_admin();
begin
    -- The moderation Edge Function is the only non-admin publisher. The
    -- service role is never sent to the browser.
    if coalesce(auth.role(), '') = 'service_role' then
        return new;
    end if;

    if tg_op = 'INSERT' then
        -- Only the server may attach AI review metadata to a submitted post.
        new.ai_moderation_reason := null;
        new.ai_moderation_flags := '{}';

        if new.status = 'published' and not actor_is_admin then
            raise exception 'Posts must pass moderation before publishing' using errcode = '42501';
        end if;
        return new;
    end if;

    if not actor_is_admin and (
        new.ai_moderation_reason is distinct from old.ai_moderation_reason
        or new.ai_moderation_flags is distinct from old.ai_moderation_flags
    ) then
        raise exception 'Only moderation services may change AI review details' using errcode = '42501';
    end if;

    if new.status = 'published' and old.status is distinct from 'published' and not actor_is_admin then
        raise exception 'Posts must pass moderation before publishing' using errcode = '42501';
    end if;

    return new;
end;
$$;

revoke all on function public.gcfs_guard_post_publication() from public, anon, authenticated;
drop trigger if exists gcfs_guard_post_publication on public.posts;
create trigger gcfs_guard_post_publication
    before insert or update on public.posts
    for each row execute function public.gcfs_guard_post_publication();
