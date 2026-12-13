#[derive(Clone, Debug)]
pub struct Config {
    pub port: u16,
    pub static_dir: String,
    pub api_key: Option<String>,
    pub symbols: Vec<String>,
    pub feed: FeedKind,
    /// Synthetic 1-minute history generated at boot when there is no API key.
    pub synth_history_bars: usize,
    /// The chat brain. Absent is a supported state, not a broken one: the
    /// deterministic parser answers every common instruction without it.
    pub llm_key: Option<String>,
    /// Any OpenAI-compatible chat-completions endpoint. Groq by default
    /// because it is fast enough that a spoken question feels answered
    /// rather than processed; swap the base and the model for Anthropic,
    /// OpenAI, or anything local, without touching the code.
    pub llm_base: String,
    pub llm_model: String,
    /// Server-side speech to text, same provider.
    pub stt_model: String,

    /// Gemini Live: real speech in, real speech out, over one socket.
    /// Absent is supported -- the browser's own recogniser still works,
    /// it is just markedly worse at accented English in a loud room.
    pub gemini_key: Option<String>,
    /// These live models are NOT in the /v1beta/models listing; asking for
    /// one that is listed, such as gemini-omni-1.2-flash, closes the socket
    /// with 1008 "not found". Probed on 13 Dec: gemini-3.8-live completes
    /// setup in ~0.8s, gemini-4-live in ~1.5s.
    pub gemini_live_model: String,
    /// Prebuilt voice name. Puck reads as a person rather than an airport.
    pub gemini_voice: String,

    /// Outbound email for automations, via Resend's HTTP API. Unset is a
    /// supported state: the rule still fires, the activity feed still
    /// records it, and the delivery line says email was not configured
    /// rather than pretending a message was sent.
    pub resend_key: Option<String>,
    pub email_from: String,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum FeedKind { Auto, Synthetic, TwelveData }

fn env(k: &str) -> Option<String> {
    std::env::var(k).ok().filter(|v| !v.trim().is_empty())
}

impl Config {
    pub fn from_env() -> Self {
        let api_key = env("TD_API_KEY");
        let feed = match env("FEED").as_deref() {
            Some("synthetic") => FeedKind::Synthetic,
            Some("twelvedata") => FeedKind::TwelveData,
            _ => FeedKind::Auto,
        };
        Config {
            port: env("PORT").and_then(|p| p.parse().ok()).unwrap_or(8080),
            static_dir: env("STATIC_DIR").unwrap_or_else(|| "../web/out".into()),
            api_key,
            symbols: env("SYMBOLS")
                .unwrap_or_else(|| "BTC/USD,ETH/USD,SOL/USD,XRP/USD".into())
                .split(',')
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect(),
            feed,
            llm_key: std::env::var("LLM_API_KEY")
                .or_else(|_| std::env::var("GROQ_API_KEY"))
                .ok()
                .filter(|k| !k.trim().is_empty()),
            llm_base: std::env::var("LLM_BASE")
                .unwrap_or_else(|_| "https://api.groq.com/openai/v1".into()),
            // Checked against Groq's /models on 13 Dec: the obvious default,
            // llama-3.3-70b-versatile, is not served on this account and a
            // request for it 404s. Model ids get retired; if chat starts
            // failing, list /models before assuming the code is wrong.
            llm_model: std::env::var("LLM_MODEL")
                .unwrap_or_else(|_| "openai/gpt-oss-120b".into()),
            stt_model: std::env::var("STT_MODEL")
                .unwrap_or_else(|_| "whisper-large-v3-turbo".into()),
            gemini_key: env("GEMINI_API_KEY"),
            gemini_live_model: env("GEMINI_LIVE_MODEL")
                .unwrap_or_else(|| "gemini-3.8-live".into()),
            gemini_voice: env("GEMINI_VOICE").unwrap_or_else(|| "Puck".into()),
            resend_key: env("RESEND_API_KEY"),
            email_from: env("EMAIL_FROM")
                .unwrap_or_else(|| "Horizon <onboarding@resend.dev>".into()),
            synth_history_bars: env("SYNTH_HISTORY")
                .and_then(|v| v.parse().ok())
                .unwrap_or(120_000),
        }
    }

    pub fn resolved_feed(&self) -> FeedKind {
        match self.feed {
            FeedKind::Auto if self.api_key.is_some() => FeedKind::TwelveData,
            FeedKind::Auto => FeedKind::Synthetic,
            other => other,
        }
    }
}

/// External symbol spelling: BTC/USD -> BTC-USD (URL-safe both ways).
pub fn to_slug(sym: &str) -> String { sym.replace('/', "-") }
pub fn from_slug(slug: &str) -> String { slug.replace('-', "/") }
