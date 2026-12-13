//! The hot path in Rust: what the server actually runs.
//! Build: rustc -O hotpath.rs -o hotpath

const TFS: [i64; 7] = [1_000, 5_000, 60_000, 300_000, 900_000, 3_600_000, 86_400_000];
const CAP: usize = 4096;

#[derive(Clone, Copy, Default)]
struct Bar { t: i64, o: f64, h: f64, l: f64, c: f64, v: f64 }

struct Ring { buf: Vec<Bar>, head: usize, len: usize }

impl Ring {
    fn new() -> Self { Ring { buf: vec![Bar::default(); CAP], head: 0, len: 0 } }
    #[inline]
    fn last(&self) -> Option<&Bar> {
        if self.len == 0 { None } else { Some(&self.buf[(self.head + CAP - 1) % CAP]) }
    }
    #[inline]
    fn push(&mut self, b: Bar) {
        self.buf[self.head] = b;
        self.head = (self.head + 1) % CAP;
        if self.len < CAP { self.len += 1; }
    }
    #[inline]
    fn last_mut(&mut self) -> &mut Bar { let i = (self.head + CAP - 1) % CAP; &mut self.buf[i] }
    /// Walk back for the bar holding `t`. Late ticks are near the end.
    #[inline]
    fn find_mut(&mut self, t: i64) -> Option<&mut Bar> {
        for k in 1..=self.len {
            let i = (self.head + CAP - k) % CAP;
            if self.buf[i].t == t { return Some(&mut self.buf[i]); }
            if self.buf[i].t < t { return None; }
        }
        None
    }
}

struct Agg { rings: Vec<Ring>, late: u64, dropped: u64 }

impl Agg {
    fn new() -> Self { Agg { rings: (0..7).map(|_| Ring::new()).collect(), late: 0, dropped: 0 } }
    #[inline]
    fn on_tick(&mut self, ts: i64, price: f64, vol: f64) {
        for (i, tf) in TFS.iter().enumerate() {
            let slot = ts - ts.rem_euclid(*tf);
            let r = &mut self.rings[i];
            match r.last().map(|b| b.t) {
                Some(lt) if slot == lt => {
                    let b = r.last_mut();
                    if price > b.h { b.h = price }
                    if price < b.l { b.l = price }
                    b.c = price; b.v += vol;
                }
                Some(lt) if slot < lt => {
                    // Late: extend the range, add volume, never move the close.
                    match r.find_mut(slot) {
                        Some(b) => {
                            if price > b.h { b.h = price }
                            if price < b.l { b.l = price }
                            b.v += vol;
                            self.late += 1;
                        }
                        None => self.dropped += 1,
                    }
                }
                _ => r.push(Bar { t: slot, o: price, h: price, l: price, c: price, v: vol }),
            }
        }
    }
}

#[inline]
fn encode_binary(b: &Bar, out: &mut Vec<u8>) {
    out.clear();
    out.extend_from_slice(&[2u8, 2u8]);
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&b.t.to_le_bytes());
    for x in [b.o, b.h, b.l, b.c, b.v] { out.extend_from_slice(&x.to_le_bytes()); }
}

#[inline]
fn encode_json(b: &Bar, out: &mut String) {
    use std::fmt::Write;
    out.clear();
    let _ = write!(out, "{{\"t\":{},\"o\":{},\"h\":{},\"l\":{},\"c\":{},\"v\":{}}}",
        b.t, b.o, b.h, b.l, b.c, b.v);
}

/// Protobuf wire format, hand-rolled.
///
/// No `prost`, no `.proto`, no codegen step: the encoding is small enough
/// to write out, and adding a build-time dependency to measure the cost of
/// a dependency we chose not to take would be its own kind of answer.
///
/// `message Bar { int64 t = 1; double o = 2; double h = 3; double l = 4;
///                double c = 5; double v = 6; }`
///
/// The timestamp is a tag byte plus a varint; each price is a tag byte plus
/// a fixed64. This is exactly what prost emits for that message.
#[inline]
fn encode_proto(b: &Bar, out: &mut Vec<u8>) {
    out.clear();
    // field 1, wire type 0 (varint)
    out.push(0x08);
    let mut v = b.t as u64;
    loop {
        let byte = (v & 0x7f) as u8;
        v >>= 7;
        if v == 0 { out.push(byte); break; }
        out.push(byte | 0x80);
    }
    // fields 2..6, wire type 1 (fixed64)
    for (i, x) in [b.o, b.h, b.l, b.c, b.v].iter().enumerate() {
        out.push(((i as u8 + 2) << 3) | 1);
        out.extend_from_slice(&x.to_le_bytes());
    }
}

fn main() {
    let n: usize = std::env::args().nth(1).and_then(|s| s.parse().ok()).unwrap_or(2_000_000);
    let mut x: u64 = 0x2545_F491_4F6C_DD1D;
    let mut rng = move || { x ^= x << 13; x ^= x >> 7; x ^= x << 17; x };

    // Build the whole stream first: generation is not part of the measurement.
    let mut ticks = Vec::with_capacity(n);
    let mut ts: i64 = 1_700_000_000_000;
    let mut price: f64 = 101_000.0;
    for _ in 0..n {
        ts += (rng() % 400) as i64;
        price += ((rng() % 2000) as f64 - 1000.0) * 0.01;
        // One tick in 500 arrives late, which is what the correction path is for.
        let t = if rng() % 500 == 0 { ts - 90_000 } else { ts };
        ticks.push((t, price, (rng() % 100) as f64 * 0.001));
    }

    let mut agg = Agg::new();
    for &(t, p, v) in ticks.iter().take(50_000) { agg.on_tick(t, p, v); }

    let mut agg = Agg::new();
    let t0 = std::time::Instant::now();
    for &(t, p, v) in &ticks { agg.on_tick(t, p, v); }
    let agg_ns = t0.elapsed().as_nanos() as f64 / n as f64;

    let bar = *agg.rings[2].last().unwrap();
    let mut buf = Vec::with_capacity(64);
    let t0 = std::time::Instant::now();
    for _ in 0..n { encode_binary(&bar, &mut buf); }
    let bin_ns = t0.elapsed().as_nanos() as f64 / n as f64;
    let bin_bytes = buf.len();

    let mut s = String::with_capacity(256);
    let t0 = std::time::Instant::now();
    for _ in 0..n { encode_json(&bar, &mut s); }
    let json_ns = t0.elapsed().as_nanos() as f64 / n as f64;
    let json_bytes = s.len();

    let mut pb = Vec::with_capacity(64);
    let t0 = std::time::Instant::now();
    for _ in 0..n { encode_proto(&bar, &mut pb); }
    let proto_ns = t0.elapsed().as_nanos() as f64 / n as f64;
    let proto_bytes = pb.len();

    println!("{{\"lang\":\"rust\",\"ticks\":{},\"agg_ns\":{:.1},\"binary_ns\":{:.1},\"json_ns\":{:.1},\"proto_ns\":{:.1},\"binary_bytes\":{},\"json_bytes\":{},\"proto_bytes\":{},\"late\":{},\"dropped\":{}}}",
        n, agg_ns, bin_ns, json_ns, proto_ns, bin_bytes, json_bytes, proto_bytes, agg.late, agg.dropped);
}
