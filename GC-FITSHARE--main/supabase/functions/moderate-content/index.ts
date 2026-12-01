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
 * Rule-based comment moderation. Kept in the Edge Function so the dictionary
 * and matching logic are not shipped in the frontend bundle.
 */
const COMMENT_BLOCKED_TERMS = [
  // English profanity and common spellings.
  "fuck", "fucking", "fucked", "fucker", "fuckers", "motherfucker", "motherfucking",
  "shit", "shitty", "bullshit", "horseshit", "shithead", "bitch", "bitches", "bitching",
  "asshole", "assholes", "bastard", "bastards", "dick", "dickhead", "dicks", "cock",
  "cocksucker", "cunt", "cunts", "piss", "pissed", "pussy", "pussies", "whore", "whores",
  "slut", "sluts", "twat", "wanker", "wankers", "motherless", "dumbass", "jackass",
  "dipshit", "bullshitting", "fag", "faggot", "fags", "dyke", "tranny", "nigger", "nigga",
  "kike", "chink", "spic", "wetback", "coon", "raghead", "towelhead", "retard", "retarded",
  "idiot", "stupid", "moron", "imbecile", "dumb", "braindead",
  // Filipino, Tagalog, and common Taglish spellings.
  "gago", "gaga", "gaguhan", "putangina", "putanginamo", "putangina mo", "tangina",
  "tanginamo", "tangina mo", "tanginanyo", "tangina nyo", "puta", "putang ina", "pakyu",
  "pak you", "ulol", "tarantado", "tarantada", "leche", "lecheng", "letse", "lintik",
  "bwisit", "buwisit", "punyeta", "pakshet", "pakshit", "kupal", "hinayupak", "hayup",
  "hayop ka", "animal ka", "bobo", "tanga", "engot", "inutil", "ogag", "yawa", "bilat",
  "pekpek", "burat", "titi", "kantot", "iyot", "libog", "malibog", "jakol", "hindot",
  "tite", "puke", "puki", "tae", "shet", "syet", "shuta", "shunga", "gunggong",
  "unggoy", "bwesit", "bwakanangina", "amputa", "ampota", "potaena", "potangina", "ass",
  // Frequently used disguised or abbreviated spellings after normalization.
  "phuck", "phuk", "fuk", "fck", "sht", "shyt", "b1tch", "fucc", "fack", "g4go",
];

const COMMENT_BLOCKED_PHRASES = [
  "kill yourself", "go kill yourself", "go die", "you should die", "i will kill you",
  "i am going to kill you", "papatayin kita", "papatayin ka", "sasaktan kita", "rape you",
  "i will rape you", "send nudes", "send me nudes", "show me your body",
];

const COMMENT_CREDENTIAL_REQUEST_PATTERNS = [
  /\b(?:send|share|give|enter|provide|type|confirm|verify)\b[\s\S]{0,70}\b(?:password|passcode|otp|one[\s-]?time code|verification code|login credentials|bank details|recovery phrase)\b/i,
  /\b(?:password|passcode|otp|one[\s-]?time code|verification code|login credentials|bank details|recovery phrase)\b[\s\S]{0,70}\b(?:send|share|give|enter|provide|type|confirm|verify)\b/i,
];

const COMMENT_CREDENTIAL_SAFETY_WARNING = /\b(?:never|don't|do not|avoid|never ever)\b[\s\S]{0,50}\b(?:send|share|give|enter|provide|type)\b[\s\S]{0,50}\b(?:password|passcode|otp|one[\s-]?time code|verification code|login credentials|bank details|recovery phrase)\b/i;

const COMMENT_SCAM_PATTERNS = [
  /\b(?:guaranteed|easy|instant|fast)\s+(?:money|cash|income|profit)\b/i,
  /\b(?:claim|collect|unlock)\s+(?:your\s+)?(?:free\s+)?(?:prize|reward|cash|giveaway)\b/i,
  /\b(?:dm|message|contact)\s+(?:me|us)\b[\s\S]{0,60}\b(?:telegram|whatsapp|crypto|investment|loan)\b/i,
  /\b(?:verify|secure|restore)\s+your\s+account\b[\s\S]{0,100}(?:https?:\/\/|www\.)/i,
  /(?:https?:\/\/|www\.)[^\s]{1,180}[\s\S]{0,80}\b(?:password|otp|verification code|bank details|recovery phrase)\b/i,
];

const COMMENT_PROMOTION_PATTERNS = [
  /\b(?:buy|order|subscribe)\s+(?:now|today)\b/i,
  /\b(?:dm|message|contact)\s+(?:me|us)\b[\s\S]{0,60}\b(?:buy|order|promo|discount|investment|loan)\b/i,
  /\b(?:earn|make)\s+(?:money|cash|income)\s+(?:fast|daily|guaranteed)\b/i,
];

const COMMENT_HOMOGLYPHS: Record<string, string> = {
  "а": "a", "е": "e", "о": "o", "р": "p", "с": "c", "х": "x", "у": "y",
  "і": "i", "ј": "j", "к": "k", "м": "m", "т": "t", "в": "b", "н": "h",
  "α": "a", "ε": "e", "ι": "i", "ο": "o", "ρ": "p", "τ": "t", "χ": "x",
};

const COMMENT_LEET_EQUIVALENTS: Record<string, string> = {
  a: "a4@", e: "e3", i: "i1!|", o: "o0", s: "s5$", t: "t7+", b: "b8", g: "g9",
};

function normalizeCommentText(value: unknown): string {
  return String(value ?? "")
    .normalize("NFKC")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[аерсхуіјктмнвαειορτχ]/gu, (char) => COMMENT_HOMOGLYPHS[char] || char)
    .replace(/[\u200B-\u200D\uFEFF]/g, "");
}

function commentTermCharacterPattern(char: string): string {
  const equivalents = COMMENT_LEET_EQUIVALENTS[char] || char;
  return `[${equivalents.replace(/[\\\]^\-]/g, "\\$&")}]`;
}

function buildCommentTermPattern(term: string, isPhrase = false): RegExp {
  const fragments = term.split(/\s+/).filter(Boolean).map((word) =>
    [...word].map((char) => `${commentTermCharacterPattern(char)}+`).join("[\\s\\W_]*")
  );
  const body = fragments.join(isPhrase ? "[\\s\\W]+" : "[\\s\\W]*");
  return new RegExp(`(?:^|[^a-z0-9])${body}(?=$|[^a-z0-9])`, "i");
}

const COMMENT_TERM_PATTERNS = COMMENT_BLOCKED_TERMS.map((term) => buildCommentTermPattern(term));
const COMMENT_PHRASE_PATTERNS = COMMENT_BLOCKED_PHRASES.map((term) => buildCommentTermPattern(term, true));

function moderateCommentContent(value: unknown) {
  const text = normalizeCommentText(value);
  if (!text.trim()) return { blocked: true, category: "empty" };
  if (COMMENT_TERM_PATTERNS.some((pattern) => pattern.test(text))) return { blocked: true, category: "prohibited_language" };
  if (COMMENT_PHRASE_PATTERNS.some((pattern) => pattern.test(text))) return { blocked: true, category: "threat_or_harassment" };
  const credentialRequest = COMMENT_CREDENTIAL_REQUEST_PATTERNS.some((pattern) => pattern.test(text));
  if ((credentialRequest && !COMMENT_CREDENTIAL_SAFETY_WARNING.test(text)) ||
      COMMENT_SCAM_PATTERNS.some((pattern) => pattern.test(text))) {
    return { blocked: true, category: "scam_or_phishing" };
  }
  return { blocked: false, category: null };
}

function isPromotionalComment(value: unknown): boolean {
  const text = normalizeCommentText(value);
  return COMMENT_PROMOTION_PATTERNS.some((pattern) => pattern.test(text));
}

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
  const deadline = Date.now() + 20_000;

  for (const model of models) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

    for (let attempt = 1; attempt <= 2; attempt++) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("Gemini moderation deadline exceeded");
      try {
        const res = await fetch(`${endpoint}?key=${apiKey}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: AbortSignal.timeout(Math.min(AI_FETCH_TIMEOUT_MS, remaining)),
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

// A provider outage is not a content violation. Save for human review instead.
async function reviewPostForSubmission(title: string, body: string, hashtags: string[]): Promise<ModerationResult> {
  try {
    return await runAIProviders(moderationPrompt(title, body, hashtags));
  } catch (error) {
    if (!(error as Error & { providerErrors?: string[] })?.providerErrors) throw error;
    return { approved: false, reason: "AI moderation is temporarily unavailable. Waiting for Admin Approval.", flags: ["ai_unavailable"], source: "admin-fallback" };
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

async function hasRepeatedPromotionalComment(userId: string, text: string): Promise<boolean> {
  if (!isPromotionalComment(text)) return false;
  const query = new URLSearchParams({
    select: "body,created_at",
    user_id: `eq.${userId}`,
    created_at: `gte.${new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()}`,
    order: "created_at.desc",
    limit: "40",
  });
  try {
    const response = await serviceRest(`comments?${query.toString()}`);
    if (!response.ok) return false;
    const rows = await response.json();
    return Array.isArray(rows) && rows.some((row) => normalizeCommentText(row?.body) === normalizeCommentText(text));
  } catch {
    // This is a supplemental repeat check. Core language/scam checks still run.
    return false;
  }
}

async function handleCommentSubmission(req: Request, payload: Record<string, unknown>) {
  let auth: { user: Record<string, unknown>; projectUrl: string; anonKey: string; token: string };
  try {
    auth = await authenticateSubmission(req);
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message === "Authentication required" || message === "Invalid session") {
      return jsonResponse({ error: "Please sign in again before commenting." }, 401);
    }
    console.error("Comment authentication service unavailable:", message);
    return jsonResponse({ error: "Comment submission is temporarily unavailable. Please retry shortly." }, 503);
  }

  const userId = String(auth.user.id);
  const postId = payload.postId;
  const parentCommentId = payload.parentCommentId == null || payload.parentCommentId === ""
    ? null
    : payload.parentCommentId;
  const body = typeof payload.body === "string" ? payload.body.trim() : "";
  if (!uuidIsValid(postId) || (parentCommentId != null && !uuidIsValid(parentCommentId)) || !body || body.length > 500) {
    return jsonResponse({ error: "Please check your comment and try again.", code: "COMMENT_INVALID_INPUT" }, 400);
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
        return jsonResponse({ error: "Your account is currently restricted from commenting." }, 403);
      }
    }

    const postQuery = new URLSearchParams({ select: "id", id: `eq.${postId}`, status: "eq.published", limit: "1" });
    const postResponse = await authenticatedRest(auth, `posts?${postQuery.toString()}`);
    if (!postResponse.ok) throw new Error("Could not verify the post");
    const posts = await postResponse.json();
    if (!Array.isArray(posts) || !posts.length) {
      return jsonResponse({ error: "That post is no longer available for comments." }, 404);
    }

    if (parentCommentId) {
      const parentQuery = new URLSearchParams({
        select: "id,post_id,user_id,is_deleted",
        id: `eq.${parentCommentId}`,
        post_id: `eq.${postId}`,
        is_deleted: "eq.false",
        limit: "1",
      });
      const parentResponse = await authenticatedRest(auth, `comments?${parentQuery.toString()}`);
      if (!parentResponse.ok) throw new Error("Could not verify the reply target");
      const parents = await parentResponse.json();
      if (!Array.isArray(parents) || !parents.length) {
        return jsonResponse({ error: "The comment you are replying to is no longer available." }, 400);
      }
    }

    const moderation = moderateCommentContent(body);
    if (moderation.blocked) {
      return jsonResponse({
        error: "Your comment contains inappropriate or prohibited language. Please revise it before submitting.",
        code: "COMMENT_CONTENT_REJECTED",
      }, 422);
    }
    if (await hasRepeatedPromotionalComment(userId, body)) {
      return jsonResponse({
        error: "This promotional comment appears to be repeated spam. Please revise it before submitting.",
        code: "COMMENT_CONTENT_REJECTED",
      }, 422);
    }

    const commentRow: Record<string, unknown> = { post_id: postId, user_id: userId, body };
    if (parentCommentId) commentRow.parent_comment_id = parentCommentId;
    let insertResponse = await serviceRest("comments?select=id,post_id,user_id,body,parent_comment_id,created_at", {
      method: "POST",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify(commentRow),
    });
    if (!insertResponse.ok && parentCommentId) {
      const insertError = await insertResponse.clone().text().catch(() => "");
      if (/parent_comment_id|column/i.test(insertError)) {
        delete commentRow.parent_comment_id;
        insertResponse = await serviceRest("comments?select=id,post_id,user_id,body,created_at", {
          method: "POST",
          headers: { Prefer: "return=representation" },
          body: JSON.stringify(commentRow),
        });
      }
    }
    if (!insertResponse.ok) {
      console.error("Comment insert failed:", (await insertResponse.text()).slice(0, 250));
      return jsonResponse({ error: "Your comment could not be saved. Please try again." }, 500);
    }
    const insertedRows = await insertResponse.json();
    const comment = Array.isArray(insertedRows) ? insertedRows[0] : null;
    if (!comment?.id) return jsonResponse({ error: "Your comment could not be confirmed. Please retry." }, 503);
    return jsonResponse({ comment }, 200);
  } catch (error) {
    console.error("Comment submission failed:", error instanceof Error ? error.message : String(error));
    return jsonResponse({ error: "Your comment could not be submitted. Please try again." }, 500);
  }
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
      : await reviewPostForSubmission(title, body, hashtags.map(String));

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
      // Unexpected moderation failure outside the submission fallback.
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
      : await reviewPostForSubmission(title, body, sourceHashtags);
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
    if (String(payload?.contentType || "").toLowerCase() === "comment_submission") {
      return await handleCommentSubmission(req, payload);
    }
    if (String(payload?.contentType || "").toLowerCase() === "post_submission") {
      return await handlePostSubmission(req, payload);
    }
    if (String(payload?.contentType || "").toLowerCase() === "repost_submission") {
      return await handleRepostSubmission(req, payload);
    }

    const { title = "", body = "", hashtags = [], contentType = "post" } = payload;
    if (String(contentType).toLowerCase() === "comment") {
      return jsonResponse({ error: "Comment submissions must use the rule-based comment endpoint." }, 410);
    }
    const safeHashtags = Array.isArray(hashtags) ? hashtags : [];
    const combinedText = `${title}\n${body}`;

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

    const prompt = moderationPrompt(String(title), String(body), safeHashtags.map(String));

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
