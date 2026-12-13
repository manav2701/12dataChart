use crate::model::Bar;
use bytes::{BufMut, BytesMut};

pub const MSG_TICK: u8 = 1;
pub const MSG_BAR_UPD: u8 = 2;
pub const MSG_BAR_CLOSE: u8 = 3;
pub const MSG_SNAPSHOT: u8 = 4;
/// "You missed some. A snapshot follows." Sent when the broadcast channel
/// overran a slow client, so the client can count the event and show it
/// rather than quietly rendering a chart with holes in it.
pub const MSG_RESYNC: u8 = 5;

/// Header: [u8 type][u8 tf][u16 sym][u32 seq] = 8 bytes, little-endian.
#[inline]
fn header(b: &mut BytesMut, kind: u8, tf: u8, sym: u16, seq: u32) {
    b.put_u8(kind);
    b.put_u8(tf);
    b.put_u16_le(sym);
    b.put_u32_le(seq);
}

#[inline]
fn put_bar(b: &mut BytesMut, bar: &Bar) {
    b.put_i64_le(bar.t);
    b.put_f64_le(bar.o);
    b.put_f64_le(bar.h);
    b.put_f64_le(bar.l);
    b.put_f64_le(bar.c);
    b.put_f64_le(bar.v);
}

pub fn tick(sym: u16, seq: u32, ts: i64, price: f64) -> BytesMut {
    let mut b = BytesMut::with_capacity(24);
    header(&mut b, MSG_TICK, 0, sym, seq);
    b.put_i64_le(ts);
    b.put_f64_le(price);
    b
}

pub fn bar(kind: u8, sym: u16, tf: u8, seq: u32, bar_: &Bar) -> BytesMut {
    let mut b = BytesMut::with_capacity(56);
    header(&mut b, kind, tf, sym, seq);
    put_bar(&mut b, bar_);
    b
}

/// [header][u32 skipped]. The seq is the one the client should expect
/// after the snapshot that follows this frame.
pub fn resync(sym: u16, tf: u8, seq: u32, skipped: u64) -> BytesMut {
    let mut b = BytesMut::with_capacity(12);
    header(&mut b, MSG_RESYNC, tf, sym, seq);
    b.put_u32_le(skipped.min(u32::MAX as u64) as u32);
    b
}

/// [header][u32 count][count * 48 bytes]
pub fn snapshot(sym: u16, tf: u8, seq: u32, bars: &[Bar]) -> BytesMut {
    let mut b = BytesMut::with_capacity(12 + bars.len() * 48);
    header(&mut b, MSG_SNAPSHOT, tf, sym, seq);
    b.put_u32_le(bars.len() as u32);
    for bar_ in bars {
        put_bar(&mut b, bar_);
    }
    b
}
