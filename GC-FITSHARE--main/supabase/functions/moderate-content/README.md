## Deploy `moderate-content` edge function

1. Login and link your project:

```bash
supabase login 
supabase link --project-ref sjhpalnvneposzilyfux
```

2. Set secrets (never store these in frontend code):

```bash
supabase secrets set GEMINI_API_KEY=your_key_here
supabase secrets set MISTRAL_API_KEY=your_key_here
supabase secrets set OPENAI_API_KEY=your_key_here
supabase secrets set GEMINI_MODEL=gemini-3.8-flash
supabase secrets set MISTRAL_MODEL=mistral-small-latest
supabase secrets set OPENAI_MODEL=gpt-4o-mini
```

Note: Gemini model IDs change over time. If moderation returns HTTP 404, update `GEMINI_MODEL` (and the default in `index.ts`) to the model name Google recommends in the error message.

3. Apply the post moderation migration `202611300003_ai_post_auto_approval.sql` and comment moderation migration `202611300004_rule_based_comment_moderation.sql` from `supabase/migrations/` in the Supabase SQL Editor before deploying. The post migration adds retry tracking and publication safeguards. The comment migration routes browser comment inserts through this Edge Function.

4. Deploy function:

```bash
supabase functions deploy moderate-content
```

5. Test from app by creating a post or reposting from Main Feed and by submitting a comment/reply from Main Feed or a profile. Posts and reposts use the existing AI providers; comments use the private rule-based filter and do not call AI. AI-passed posts are published by the server, flagged or uncertain posts enter the admin queue, and AI provider failures do not publish posts.

The function uses Supabase's project URL, anon key, and service-role secret from its Edge Function environment. Never place the service-role secret in frontend code.
