// ─── AI API Keys ─────────────────────────────────────────────────────────────
// ⚠️  NOTHING reads this file anymore — all AI calls run inside the
//     Supabase Edge Function `moderate-content`.
//
//     Real keys belong in: Dashboard → Edge Functions → Secrets
//       GEMINI_API_KEY, GROQ_API_KEY, OPENAI_API_KEY, MISTRAL_API_KEY
//
//     Pasting a real key here does TWO bad things:
//       1. It ships to every visitor's browser = public leak.
//       2. It changes nothing — no code reads these values.
//
//     Placeholders below are for reference only.
const AI_CONFIG = {
    gemini: {
        key:      'AQ.Ab8RN6IkJmEZxdVu8rAvEpxuBZAyo-L2w63ymkULhXUeqhrGxQ',
        model:    'gemini-3.5-flash-lite',
        endpoint: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent'
    },
    groq: {
        key:      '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',
        model:    'llama-3.3-70b-versatile',
        endpoint: 'https://api.groq.com/openai/v1/chat/completions'
    },
    mistral: {
        key:      'mstrl_JEZaPi68knAWRaup5fixslpbQUSI5Df0_2m48Iv',
        model:    'codestral-latest',
        endpoint: 'https://api.mistral.ai/v1/chat/completions'
    },
    openai: {
        key:      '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',
        model:    'gpt-4o-mini',
        endpoint: 'https://api.openai.com/v1/chat/completions'
    },
    pollinations: {
        key:      'sk_ABhobmVWkhuYADKLMRXygiJWcO39SK8H', 
        model:    'openai',
        endpoint: 'https://text.pollinations.ai/'
    }
};
