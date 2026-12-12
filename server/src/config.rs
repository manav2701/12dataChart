#[derive(Clone, Debug)]
pub struct Config {
    pub port: u16,
    pub static_dir: String,
    pub api_key: Option<String>,
    pub symbols: Vec<String>,
    pub feed: FeedKind,
    /// Synthetic 1-minute history generated at boot when there is no API key.
    pub synth_history_bars: usize,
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
