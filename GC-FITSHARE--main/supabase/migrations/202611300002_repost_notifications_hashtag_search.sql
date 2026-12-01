-- Aggregate hashtag suggestions in the database while respecting the caller's
-- existing posts RLS policies. Reposts are omitted from counts so the same
-- original content is not counted repeatedly.
create or replace function public.gcfs_search_hashtags(search_term text)
returns table (hashtag text, post_count bigint) 
language sql
stable
security invoker
set search_path = public, pg_temp
as $$
    with query as (
        select lower(trim(both '#' from btrim(coalesce(search_term, '')))) as value
    ), post_tags as (
        select p.id as post_id,
               token.value as display_tag,
               lower(token.value) as canonical_tag
          from public.posts p
          cross join lateral regexp_split_to_table(coalesce(p.hashtags, ''), '[[:space:],]+') as token(value)
         where p.status = 'published'
           and p.repost_of is null
           and token.value ~ '^#[[:alnum:]_-]+$'
    ), matches as (
        select t.canonical_tag,
               min(t.display_tag) as hashtag,
               count(distinct t.post_id)::bigint as post_count
          from post_tags t
          cross join query q
         where q.value <> ''
           and position(q.value in t.canonical_tag) > 0
         group by t.canonical_tag
    )
    select m.hashtag, m.post_count
      from matches m
      cross join query q
     order by case
                  when m.canonical_tag = '#' || q.value then 0
                  when left(m.canonical_tag, length(q.value) + 1) = '#' || q.value then 1
                  else 2
              end,
              m.post_count desc,
              m.canonical_tag
     limit 8;
$$;

revoke all on function public.gcfs_search_hashtags(text) from public, anon;
grant execute on function public.gcfs_search_hashtags(text) to authenticated;

-- One repost can create at most one owner notification, even if the client
-- retries notification insertion or duplicate repost requests race.
create unique index if not exists notifications_post_repost_dedupe_idx
    on public.notifications (user_id, actor_id, post_id)
    where type = 'post_repost'
      and user_id is not null
      and actor_id is not null
      and post_id is not null;
