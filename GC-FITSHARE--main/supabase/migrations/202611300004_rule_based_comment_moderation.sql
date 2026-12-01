-- Browser clients must submit comments through moderate-content so all
-- top-level comments and replies receive the same server-side rule checks.
-- The Edge Function uses the service role only after authentication,
-- authorization, and moderation succeed.
revoke insert on table public.comments from public, anon, authenticated;
grant insert on table public.comments to service_role;  
