/// <reference path="./deno.d.ts" />
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";

type ModerationResult = {
  approved: boolean;
  reason: string;
  flags: string[];
  source: string;
};

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

/** Per-request timeout for AI provider calls — prevents the function hanging forever. */
const AI_FETCH_TIMEOUT_MS = 10_000;

const moderationPrompt = (title: string, body: string, hashtags: string[]) => `
You are a content moderator for GC FitShare, a wellness platform for Gordon College students.

Analyze this post and respond ONLY with valid JSON. Approve only if it is clearly safe. Set approved=false and add a concise reason/flags if it may violate a rule or if you are uncertain; those posts are held for admin review:
{
  "approved": true or false,
  "reason": "short reason if rejected, empty string if approved",
  "flags": ["list", "of", "issues"] or []
}

Reject if the post contains:
- Spam or advertising
- Hate speech, slurs, or harassment
- Harmful or dangerous health misinformation
- Phishing links or scam content
- Content unrelated to wellness (diet, exercise, time management)
- Explicit or inappropriate content

Post to analyze:
Title: ${title}
Body: ${body || "(no body)"}
Hashtags: ${hashtags.length ? hashtags.join(" ") : "(none)"}
`;

/**
 * Comments: ONLY vulgar / profanity / explicit sexual language / insulting epithets.
 * Do not apply post-level rules (spam, wellness fit, harassment tone without slurs, links, etc.).
 */
const commentModerationPrompt = (body: string) => `
You filter COMMENT text for GC FitShare. Respond ONLY with valid JSON:
{
  "approved": true or false,
  "reason": "short reason if rejected, empty string if approved",
  "flags": ["list", "of", "issues"] or []
}

Reject (approved=false) if the comment contains ANY of:
- Profanity / vulgar / obscene words in English OR Filipino/Tagalog (examples: fuck, shit, bitch, asshole, gago, putangina, tangina, ulol, tarantado, lecheng, punyeta)
- Insults used as name-calling (examples: idiot, stupid, moron, dumbass, bobo, tanga)
- Sexually explicit / graphic sexual wording
- Common abusive slurs or epithets

Always approve clean disagreement, criticism, emoji, typos, and non-obscene slang.

Comment text:
${body || "(empty)"}
`;

/** Fast local blocklist so obvious insults still get blocked when AI is down. */
const PROFANITY_PATTERNS: RegExp[] = [
  /\b(fuck(?:ing|er|ed)?|shit(?:ty)?|bitch(?:es)?|asshole|bastard|dickhead|motherfucker|cunt)\b/i,
  /\b(idiot|stupid|moron|dumbass|retard(?:ed)?)\b/i,
  /\b(gago|gaga|putangina|tangina|puta|ulol|tarantado|leche(?:ng)?|punyeta|bobo|tanga|inutil)\b/i,
];

function findProfanityHit(text: string): string | null {
  const normalized = String(text || "").normalize("NFKC");
  for (const pattern of PROFANITY_PATTERNS) {
    const match = normalized.match(pattern);
    if (match?.[1] || match?.[0]) return (match[1] || match[0]).toLowerCase();
  }
  return null;
}

function jsonResponse(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function parseAIResponse(rawText: string, source: string): ModerationResult {
  const cleaned = rawText.replace(/```json|```/g, "").trim();
  if (!cleaned) throw new Error(`${source} returned empty response`);
  const parsed = JSON.parse(cleaned);
  if (typeof parsed?.approved !== "boolean" || typeof parsed.reason !== "string") {
    throw new Error(`${source} returned an invalid moderation decision`);
  }
  if (!Array.isArray(parsed.flags) || parsed.flags.some((flag: unknown) => typeof flag !== "string")) {
    throw new Error(`${source} returned invalid moderation flags`);
  }
  return {
    approved: parsed.approved,
    reason: parsed.reason,
    flags: parsed.flags,
    source,
  };
}

async function tryGemini(prompt: string): Promise<ModerationResult> {
  const apiKey = Deno.env.get("GEMINI_API_KEY");
  if (!apiKey) throw new Error("GEMINI_API_KEY missing");

  // Prefer current Flash models; GEMINI_MODEL secret overrides the first choice.
  const preferred = Deno.env.get("GEMINI_MODEL") || "gemini-3.5-flash-lite";
  const models = Array.from(new Set([preferred, "gemini-3.5-flash-lite", "gemini-3.6-flash", "gemini-3.5-flash"]));
  const errors: string[] = [];

  for (const model of models) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const res = await fetch(`${endpoint}?key=${apiKey}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: AbortSignal.timeout(AI_FETCH_TIMEOUT_MS),
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: {
              temperature: 0.1,
              maxOutputTokens: 200,
              responseMimeType: "application/json",
            },
          }),
        });

        if (res.status === 503 || res.status === 429) {
          const errBody = await res.text().catch(() => "");
          errors.push(`${model} HTTP ${res.status}${errBody ? `: ${errBody.slice(0, 100)}` : ""}`);
          await new Promise((r) => setTimeout(r, 400 * attempt));
          continue;
        }

        if (!res.ok) {
          const errBody = await res.text().catch(() => "");
          errors.push(`${model} HTTP ${res.status}${errBody ? `: ${errBody.slice(0, 120)}` : ""}`);
          break; // try next model
        }

        const data = await res.json();
        const text = data?.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
        return parseAIResponse(text, "Gemini");
      } catch (err) {
        errors.push(`${model}: ${err instanceof Error ? err.message : String(err)}`);
        await new Promise((r) => setTimeout(r, 300 * attempt));
      }
    }
  }

  throw new Error(errors.join(" | ") || "Gemini unavailable");
}

async function tryMistral(prompt: string): Promise<ModerationResult> {
  const apiKey = Deno.env.get("MISTRAL_API_KEY");
  if (!apiKey) throw new Error("MISTRAL_API_KEY missing");

  const res = await fetch("https://api.mistral.ai/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    signal: AbortSignal.timeout(AI_FETCH_TIMEOUT_MS),
    body: JSON.stringify({
      model: Deno.env.get("MISTRAL_MODEL") || "mistral-small-latest",
      messages: [{ role: "user", content: prompt }],
      temperature: 0.1,
      max_tokens: 200,
    }),
  });

  if (!res.ok) throw new Error(`Mistral HTTP ${res.status}`);
  const data = await res.json();
  const text = data?.choices?.[0]?.message?.content ?? "";
  return parseAIResponse(text, "Mistral");
}

async function tryGroq(prompt: string): Promise<ModerationResult> {
  const apiKey = Deno.env.get("GROQ_API_KEY");
  if (!apiKey) throw new Error("GROQ_API_KEY missing");

  // Groq exposes an OpenAI-compatible chat completions endpoint.
  const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    signal: AbortSignal.timeout(AI_FETCH_TIMEOUT_MS),
    body: JSON.stringify({
      model: Deno.env.get("GROQ_MODEL") || "llama-3.3-70b-versatile",
      messages: [{ role: "user", content: prompt }],
      temperature: 0.1,
      max_tokens: 200,
    }),
  });

  if (!res.ok) throw new Error(`Groq HTTP ${res.status}`);
  const data = await res.json();
  const text = data?.choices?.[0]?.message?.content ?? "";
  return parseAIResponse(text, "Groq");
}

/**
 * Pollinations.ai — free text API, no key required (optional
 * POLLINATIONS_TOKEN secret enables higher limits).
 * Last-resort provider: plain-text response parsed as JSON.
 */
async function tryPollinations(prompt: string): Promise<ModerationResult> {
  const token = Deno.env.get("POLLINATIONS_TOKEN") || "";

  const res = await fetch("https://text.pollinations.ai/", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    signal: AbortSignal.timeout(AI_FETCH_TIMEOUT_MS),
    body: JSON.stringify({
      messages: [{ role: "user", content: prompt }],
      model: "openai",
    }),
  });

  if (!res.ok) throw new Error(`Pollinations HTTP ${res.status}`);
  const text = await res.text();
  return parseAIResponse(text, "Pollinations");
}

async function tryOpenAI(prompt: string): Promise<ModerationResult> {
  // Support both OPENAI_API_KEY and OPEN_AI_API_KEY secret names.
  const apiKey = Deno.env.get("OPENAI_API_KEY") || Deno.env.get("OPEN_AI_API_KEY");
  if (!apiKey) throw new Error("OPENAI_API_KEY missing");

  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    signal: AbortSignal.timeout(AI_FETCH_TIMEOUT_MS),
    body: JSON.stringify({
      model: Deno.env.get("OPENAI_MODEL") || "gpt-4o-mini",
      messages: [{ role: "user", content: prompt }],
      temperature: 0.1,
      max_tokens: 200,
    }),
  });

  if (!res.ok) throw new Error(`OpenAI HTTP ${res.status}`);
  const data = await res.json();
  const text = data?.choices?.[0]?.message?.content ?? "";
  return parseAIResponse(text, "OpenAI");
}

async function runAIProviders(prompt: string): Promise<ModerationResult> {
  const attempts: Array<{ name: string; run: () => Promise<ModerationResult> }> = [
    { name: "Gemini", run: () => tryGemini(prompt) },
    { name: "Groq", run: () => tryGroq(prompt) },
    { name: "OpenAI", run: () => tryOpenAI(prompt) },
    { name: "Mistral", run: () => tryMistral(prompt) },
    { name: "Pollinations", run: () => tryPollinations(prompt) },
  ];
  const providerErrors: string[] = [];
  const runners = attempts.map((attempt) => attempt.run().catch((error) => {
    const detail = error instanceof Error ? error.message : String(error || "unknown");
    providerErrors.push(`${attempt.name}: ${detail}`);
    console.error(`moderate-content ${attempt.name} failed:`, detail);
    throw error;
  }));

  try {
    return await Promise.any(runners);
  } catch {
    const unavailable = new Error("AI moderation unavailable");
    (unavailable as Error & { providerErrors?: string[] }).providerErrors = providerErrors;
    throw unavailable;
  }
}

function getServiceConfiguration() {
  const projectUrl = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!projectUrl || !anonKey || !serviceRoleKey) {
    throw new Error("Post submission service is not configured");
  }
  return { projectUrl: projectUrl.replace(/\/$/, ""), anonKey, serviceRoleKey };
}

async function authenticateSubmission(req: Request) {
  const token = req.headers.get("Authorization")?.replace(/^Bearer\s+/i, "").trim();
  if (!token) throw new Error("Authentication required");

  const { projectUrl, anonKey } = getServiceConfiguration();
  const response = await fetch(`${projectUrl}/auth/v1/user`, {
    headers: { apikey: anonKey, Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) throw new Error("Invalid session");
  const user = await response.json();
  if (!user?.id) throw new Error("Invalid session");
  return { user, projectUrl, anonKey, token };
}

async function serviceRest(path: string, init: RequestInit = {}) {
  const { projectUrl, serviceRoleKey } = getServiceConfiguration();
  return await fetch(`${projectUrl}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
      "Content-Type": "application/json",
      ...(init.headers || {}),
    },
    signal: AbortSignal.timeout(10_000),
  });
}

async function authenticatedRest(auth: { projectUrl: string; anonKey: string; token: string }, path: string) {
  return await fetch(`${auth.projectUrl}/rest/v1/${path}`, {
    headers: { apikey: auth.anonKey, Authorization: `Bearer ${auth.token}` },
    signal: AbortSignal.timeout(8_000),
  });
}

function uuidIsValid(value: unknown) {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

async function readSubmission(userId: string, requestId: string) {
  const query = new URLSearchParams({
    select: "id,status,ai_moderation_reason,ai_moderation_flags",
    user_id: `eq.${userId}`,
    submission_request_id: `eq.${requestId}`,
    limit: "1",
  });
  const response = await serviceRest(`posts?${query.toString()}`);
  if (!response.ok) throw new Error("Could not read post submission");
  const rows = await response.json();
  return Array.isArray(rows) ? rows[0] || null : null;
}

function submissionResponse(post: Record<string, unknown>, source = "retry") {
  return {
    postId: post.id,
    status: post.status,
    reason: typeof post.ai_moderation_reason === "string" ? post.ai_moderation_reason : "",
    flags: Array.isArray(post.ai_moderation_flags) ? post.ai_moderation_flags : [],
    source,
  };
}

async function handlePostSubmission(req: Request, payload: Record<string, unknown>) {
  let auth: { user: Record<string, unknown>; projectUrl: string; anonKey: string; token: string };
  try {
    auth = await authenticateSubmission(req);
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message === "Authentication required" || message === "Invalid session") {
      return jsonResponse({ error: "Please sign in again before posting." }, 401);
    }
    console.error("Post submission authentication service unavailable:", message);
    return jsonResponse({ error: "Post moderation is temporarily unavailable. Please retry shortly." }, 503);
  }

  const userId = String(auth.user.id);
  const requestId = payload.requestId;
  const title = typeof payload.title === "string" ? payload.title.trim() : "";
  const body = typeof payload.body === "string" ? payload.body.trim() : "";
  const category = typeof payload.category === "string" ? payload.category : "";
  const hashtags = Array.isArray(payload.hashtags) ? payload.hashtags : [];
  const imageUrl = payload.imageUrl == null ? null : String(payload.imageUrl);
  const categories = new Set(["nutrition", "fitness", "mental_wellness", "productivity"]);

  if (!uuidIsValid(requestId) || !title || title.length > 300 || body.length > 5000 ||
      !categories.has(category) || !hashtags.length || hashtags.length > 30 ||
      hashtags.some((tag) => typeof tag !== "string" || tag.length > 80 || !/^#[\p{L}\p{N}_-]+$/u.test(tag))) {
    return jsonResponse({ error: "Please check the post title, category, and hashtags." }, 400);
  }
  if (imageUrl) {
    try {
      const parsedImageUrl = new URL(imageUrl);
      if (!["https:", "http:"].includes(parsedImageUrl.protocol) || !parsedImageUrl.hostname) throw new Error("Invalid image URL");
    } catch {
      return jsonResponse({ error: "The uploaded image URL is invalid." }, 400);
    }
  }

  try {
    const profileQuery = new URLSearchParams({
      select: "is_suspended,suspended_until",
      id: `eq.${userId}`,
      limit: "1",
    });
    let profileResponse = await serviceRest(`users?${profileQuery.toString()}`);
    if (!profileResponse.ok) {
      const legacyProfileQuery = new URLSearchParams({
        select: "is_suspended",
        id: `eq.${userId}`,
        limit: "1",
      });
      profileResponse = await serviceRest(`users?${legacyProfileQuery.toString()}`);
    }
    if (!profileResponse.ok) throw new Error("Could not verify posting permissions");
    const profileRows = await profileResponse.json();
    const profile = Array.isArray(profileRows) ? profileRows[0] : null;
    if (!profile) return jsonResponse({ error: "Your profile could not be verified. Please refresh and try again." }, 403);
    if (profile.is_suspended) {
      const expiry = profile.suspended_until ? Date.parse(String(profile.suspended_until)) : NaN;
      if (!Number.isFinite(expiry) || expiry > Date.now()) {
        return jsonResponse({ error: "Your account is currently restricted from posting." }, 403);
      }
    }

    const existing = await readSubmission(userId, String(requestId));
    if (existing) return jsonResponse(submissionResponse(existing), 200);

    const hit = findProfanityHit(`${title}\n${body}`);
    const result = hit
      ? { approved: false, reason: "Please keep language respectful — remove insults or vulgar words.", flags: ["profanity", "local_blocklist"], source: "local-blocklist" }
      : await runAIProviders(moderationPrompt(title, body, hashtags.map(String)));

    const approved = result.approved === true && result.flags.length === 0 && !result.reason.trim();
    const status = approved ? "published" : "pending";
    const reason = approved ? null : String(result.reason || "AI moderation requested an administrator review.").slice(0, 2000);
    const flags = result.flags.slice(0, 20).map((flag) => flag.slice(0, 80));
    const post = {
      user_id: userId,
      title,
      body: body || null,
      image_url: imageUrl,
      hashtags: hashtags.join(" "),
      category,
      status,
      submission_request_id: requestId,
      ai_moderation_reason: reason,
      ai_moderation_flags: flags,
    };
    const insertQuery = new URLSearchParams({ on_conflict: "user_id,submission_request_id" });
    const insertResponse = await serviceRest(`posts?${insertQuery.toString()}`, {
      method: "POST",
      headers: { Prefer: "resolution=ignore-duplicates,return=representation" },
      body: JSON.stringify(post),
    });
    if (!insertResponse.ok) {
      console.error("Post submission insert failed:", (await insertResponse.text()).slice(0, 300));
      return jsonResponse({ error: "The post could not be saved. Please try again." }, 500);
    }
    const insertedRows = await insertResponse.json();
    const saved = Array.isArray(insertedRows) ? insertedRows[0] : null;
    const finalPost = saved || await readSubmission(userId, String(requestId));
    if (!finalPost) return jsonResponse({ error: "The post could not be confirmed. Please retry." }, 503);
    return jsonResponse(submissionResponse(finalPost, result.source), 200);
  } catch (error) {
    if ((error as Error & { providerErrors?: string[] })?.providerErrors) {
      // Fail closed. No database row is created when all AI providers fail.
      return jsonResponse({ error: "AI moderation is unavailable. Please retry in a few minutes.", retry: true }, 503);
    }
    console.error("Post submission failed:", error instanceof Error ? error.message : String(error));
    return jsonResponse({ error: "The post could not be submitted. Please try again." }, 500);
  }
}

async function handleRepostSubmission(req: Request, payload: Record<string, unknown>) {
  let auth: { user: Record<string, unknown>; projectUrl: string; anonKey: string; token: string };
  try {
    auth = await authenticateSubmission(req);
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message === "Authentication required" || message === "Invalid session") {
      return jsonResponse({ error: "Please sign in again before reposting." }, 401);
    }
    console.error("Repost authentication service unavailable:", message);
    return jsonResponse({ error: "Post moderation is temporarily unavailable. Please retry shortly." }, 503);
  }

  const userId = String(auth.user.id);
  const requestId = payload.requestId;
  const sourcePostId = payload.sourcePostId;
  const caption = typeof payload.caption === "string" ? payload.caption.trim() : "";
  const visibility = payload.visibility;
  if (!uuidIsValid(requestId) || !uuidIsValid(sourcePostId) || caption.length > 500 ||
      !["public", "followers"].includes(String(visibility))) {
    return jsonResponse({ error: "The repost details are invalid." }, 400);
  }

  try {
    const profileQuery = new URLSearchParams({ select: "is_suspended,suspended_until", id: `eq.${userId}`, limit: "1" });
    let profileResponse = await serviceRest(`users?${profileQuery.toString()}`);
    if (!profileResponse.ok) {
      const legacyQuery = new URLSearchParams({ select: "is_suspended", id: `eq.${userId}`, limit: "1" });
      profileResponse = await serviceRest(`users?${legacyQuery.toString()}`);
    }
    if (!profileResponse.ok) throw new Error("Could not verify posting permissions");
    const profiles = await profileResponse.json();
    const profile = Array.isArray(profiles) ? profiles[0] : null;
    if (!profile) return jsonResponse({ error: "Your profile could not be verified. Please refresh and try again." }, 403);
    if (profile.is_suspended) {
      const expiry = profile.suspended_until ? Date.parse(String(profile.suspended_until)) : NaN;
      if (!Number.isFinite(expiry) || expiry > Date.now()) {
        return jsonResponse({ error: "Your account is currently restricted from posting." }, 403);
      }
    }

    const existing = await readSubmission(userId, String(requestId));
    if (existing) return jsonResponse(submissionResponse(existing), 200);

    // Fetch as the caller, not with the service role, so the existing RLS and
    // follower visibility rules decide whether this source may be reposted.
    const sourceQuery = new URLSearchParams({
      select: "id,user_id,title,body,image_url,hashtags,category,repost_of,status",
      id: `eq.${sourcePostId}`,
      status: "eq.published",
      limit: "1",
    });
    const sourceResponse = await authenticatedRest(auth, `posts?${sourceQuery.toString()}`);
    if (!sourceResponse.ok) throw new Error("Could not verify the source post");
    const sourceRows = await sourceResponse.json();
    const source = Array.isArray(sourceRows) ? sourceRows[0] : null;
    if (!source) return jsonResponse({ error: "That post is no longer available to repost." }, 404);

    const sourceHashtags = String(source.hashtags || "").split(/[\s,]+/).filter((tag: string) => /^#[\p{L}\p{N}_-]+$/u.test(tag));
    const title = String(source.title || "Repost");
    const body = `${String(source.body || "")}\n${caption ? `Repost caption: ${caption}` : ""}`.trim();
    const localHit = findProfanityHit(`${title}\n${body}`);
    const result = localHit
      ? { approved: false, reason: "Please keep language respectful — remove insults or vulgar words.", flags: ["profanity", "local_blocklist"], source: "local-blocklist" }
      : await runAIProviders(moderationPrompt(title, body, sourceHashtags));
    const approved = result.approved === true && result.flags.length === 0 && !result.reason.trim();
    const post = {
      user_id: userId,
      title,
      body: source.body || null,
      image_url: source.image_url || null,
      hashtags: source.hashtags || null,
      category: source.category || null,
      status: approved ? "published" : "pending",
      repost_of: source.id,
      repost_caption: caption || null,
      visibility: String(visibility),
      submission_request_id: requestId,
      ai_moderation_reason: approved ? null : String(result.reason || "AI moderation requested an administrator review.").slice(0, 2000),
      ai_moderation_flags: result.flags.slice(0, 20).map((flag) => flag.slice(0, 80)),
    };
    const insertQuery = new URLSearchParams({ on_conflict: "user_id,submission_request_id" });
    const insertResponse = await serviceRest(`posts?${insertQuery.toString()}`, {
      method: "POST",
      headers: { Prefer: "resolution=ignore-duplicates,return=representation" },
      body: JSON.stringify(post),
    });
    if (!insertResponse.ok) {
      console.error("Repost submission insert failed:", (await insertResponse.text()).slice(0, 300));
      return jsonResponse({ error: "The repost could not be saved. Please retry." }, 500);
    }
    const insertedRows = await insertResponse.json();
    const saved = Array.isArray(insertedRows) ? insertedRows[0] : null;
    const finalPost = saved || await readSubmission(userId, String(requestId));
    if (!finalPost) return jsonResponse({ error: "The repost could not be confirmed. Please retry." }, 503);
    return jsonResponse(submissionResponse(finalPost, result.source), 200);
  } catch (error) {
    if ((error as Error & { providerErrors?: string[] })?.providerErrors) {
      return jsonResponse({ error: "AI moderation is unavailable. Please retry in a few minutes.", retry: true }, 503);
    }
    console.error("Repost submission failed:", error instanceof Error ? error.message : String(error));
    return jsonResponse({ error: "The repost could not be submitted. Please try again." }, 500);
  }
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  try {
    const payload = await req.json();
    if (String(payload?.contentType || "").toLowerCase() === "post_submission") {
      return await handlePostSubmission(req, payload);
    }
    if (String(payload?.contentType || "").toLowerCase() === "repost_submission") {
      return await handleRepostSubmission(req, payload);
    }

    const { title = "", body = "", hashtags = [], contentType = "post" } = payload;
    const safeHashtags = Array.isArray(hashtags) ? hashtags : [];
    const isComment = String(contentType).toLowerCase() === "comment";
    const combinedText = isComment ? String(body) : `${title}\n${body}`;

    const hit = findProfanityHit(combinedText);
    if (hit) {
      return jsonResponse(
        {
          approved: false,
          reason: "Please keep language respectful — remove insults or vulgar words.",
          flags: ["profanity", "local_blocklist"],
          source: "local-blocklist",
        },
        200,
      );
    }

    const prompt = isComment
      ? commentModerationPrompt(String(body))
      : moderationPrompt(String(title), String(body), safeHashtags.map(String));

    try {
      const result = await runAIProviders(prompt);
      return jsonResponse(result, 200);
    } catch {
      // No soft-fail: if every AI provider fails, block until moderation is available again.
      return jsonResponse(
        {
          approved: false,
          reason: "AI moderation is currently unavailable. Please try again later.",
          flags: ["ai_unavailable"],
          source: "fallback",
        },
        200,
      );
    }
  } catch (err) {
    return jsonResponse(
      {
        approved: false,
        reason: "Moderation request failed.",
        flags: ["moderation_request_error"],
        source: "edge-function-error",
        error: err instanceof Error ? err.message : "Unknown error",
      },
      400,
    );
  }
});
