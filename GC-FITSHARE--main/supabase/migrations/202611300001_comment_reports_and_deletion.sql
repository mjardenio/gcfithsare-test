-- Preserve the existing flagged_content queue while identifying comment reports.
alter table public.flagged_content
    add column if not exists content_type text not null default 'post',
    add column if not exists comment_id uuid references public.comments(id) on delete set null,
    add column if not exists reported_user_id uuid references public.users(id) on delete set null;
 
create index if not exists flagged_content_comment_id_idx
    on public.flagged_content (comment_id)
    where comment_id is not null;

-- A report must point to the comment's actual author and parent post, and a
-- user cannot submit a report against their own comment through direct REST.
create or replace function public.gcfs_validate_comment_report()
returns trigger
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
    target_comment record;
begin
    if new.content_type is distinct from 'comment' then
        return new;
    end if;
    if new.comment_id is null then
        raise exception 'Comment report requires a comment id' using errcode = '23514';
    end if;

    select c.user_id, c.post_id
      into target_comment
      from public.comments c
     where c.id = new.comment_id and coalesce(c.is_deleted, false) = false;
    if not found then
        raise exception 'Comment not found or no longer available' using errcode = '23503';
    end if;
    if new.flagged_by::text = target_comment.user_id::text then
        raise exception 'You cannot report your own comment' using errcode = '42501';
    end if;

    new.post_id := target_comment.post_id;
    new.reported_user_id := target_comment.user_id;
    return new;
end;
$$;

drop trigger if exists gcfs_validate_comment_report on public.flagged_content;
create trigger gcfs_validate_comment_report
before insert or update of content_type, comment_id, post_id, reported_user_id, flagged_by
on public.flagged_content
for each row execute function public.gcfs_validate_comment_report();
revoke all on function public.gcfs_validate_comment_report() from public, anon, authenticated;

-- Keep comments soft-deleted so existing is_deleted filters hide them and
-- replies/report history remain attached. The function owner bypasses RLS;
-- callers can affect only their own comments unless they are an admin.
create or replace function public.gcfs_delete_comment(target_comment_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
declare
    actor_id uuid := auth.uid();
begin
    if actor_id is null then
        raise exception 'Authentication required' using errcode = '42501';
    end if;

    update public.comments c
       set is_deleted = true
     where c.id = target_comment_id
       and coalesce(c.is_deleted, false) = false
       and (
           c.user_id = actor_id
           or exists (
               select 1 from public.users u
                where u.id = actor_id and coalesce(u.is_admin, false) = true
           )
           or exists (
               select 1 from public.admins a where a.user_id = actor_id
           )
       );

    if not found then
        raise exception 'Comment not found or permission denied' using errcode = '42501';
    end if;
    return true;
end;
$$;

revoke all on function public.gcfs_delete_comment(uuid) from public, anon;
grant execute on function public.gcfs_delete_comment(uuid) to authenticated;

-- Mutations must go through the checked RPC. No existing application code edits
-- or directly deletes comment rows.
revoke update, delete on public.comments from anon, authenticated;
