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

3. Apply the post moderation migration from `supabase/migrations/202611300003_ai_post_auto_approval.sql` in the Supabase SQL Editor before deploying. It adds the retry key and admin-visible AI review details, prevents ordinary clients from publishing unreviewed posts, and keeps unpublished posts visible only to their author and administrators.

4. Deploy function:

```bash
supabase functions deploy moderate-content
```

5. Test from app by creating a post or reposting from Main Feed. Both submit through this function; AI-passed content is published by the server, while flagged or uncertain results enter the existing pending admin queue. If all configured AI providers fail, no post is created.

The function uses Supabase's project URL, anon key, and service-role secret from its Edge Function environment. Never place the service-role secret in frontend code.
