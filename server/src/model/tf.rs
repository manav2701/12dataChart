use serde::Serialize;

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug, Serialize)]
pub enum Tf { S1, S5, M1, M5, M15, H1, D1 }

impl Tf {
    pub const ALL: [Tf; 7] = [Tf::S1, Tf::S5, Tf::M1, Tf::M5, Tf::M15, Tf::H1, Tf::D1];

    #[inline]
    pub fn ms(self) -> i64 {
        match self {
            Tf::S1 => 1_000,
            Tf::S5 => 5_000,
            Tf::M1 => 60_000,
            Tf::M5 => 300_000,
            Tf::M15 => 900_000,
            Tf::H1 => 3_600_000,
            Tf::D1 => 86_400_000,
        }
    }

    #[inline]
    pub fn idx(self) -> usize {
        match self {
            Tf::S1 => 0, Tf::S5 => 1, Tf::M1 => 2, Tf::M5 => 3,
            Tf::M15 => 4, Tf::H1 => 5, Tf::D1 => 6,
        }
    }

    /// Wire code, also the index.
    #[inline]
    pub fn code(self) -> u8 { self.idx() as u8 }

    pub fn label(self) -> &'static str {
        match self {
            Tf::S1 => "1s", Tf::S5 => "5s", Tf::M1 => "1min", Tf::M5 => "5min",
            Tf::M15 => "15min", Tf::H1 => "1h", Tf::D1 => "1day",
        }
    }

    pub fn parse(s: &str) -> Option<Tf> {
        Some(match s {
            "1s" => Tf::S1,
            "5s" => Tf::S5,
            "1m" | "1min" => Tf::M1,
            "5m" | "5min" => Tf::M5,
            "15m" | "15min" => Tf::M15,
            "1h" | "60min" => Tf::H1,
            "1d" | "1day" => Tf::D1,
            _ => return None,
        })
    }

    /// How many bars we keep in memory per timeframe.
    pub fn capacity(self) -> usize {
        match self {
            Tf::S1 => 7_200,
            Tf::S5 => 7_200,
            Tf::M1 => 150_000,
            Tf::M5 => 60_000,
            Tf::M15 => 30_000,
            Tf::H1 => 20_000,
            Tf::D1 => 10_000,
        }
    }
}
