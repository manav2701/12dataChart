// The hot path in Go: the same algorithm, the same input.
// Build: go build -o hotpath_go.exe hotpath.go
package main

import (
	"encoding/binary"
	"fmt"
	"math"
	"os"
	"strconv"
	"time"
)

var TFS = [7]int64{1_000, 5_000, 60_000, 300_000, 900_000, 3_600_000, 86_400_000}

const CAP = 4096

type Bar struct{ t int64; o, h, l, c, v float64 }

type Ring struct {
	buf  [CAP]Bar
	head int
	len  int
}

func (r *Ring) lastIdx() int { return (r.head + CAP - 1) % CAP }

func (r *Ring) push(b Bar) {
	r.buf[r.head] = b
	r.head = (r.head + 1) % CAP
	if r.len < CAP {
		r.len++
	}
}

func (r *Ring) find(t int64) *Bar {
	for k := 1; k <= r.len; k++ {
		i := (r.head + CAP - k) % CAP
		if r.buf[i].t == t {
			return &r.buf[i]
		}
		if r.buf[i].t < t {
			return nil
		}
	}
	return nil
}

type Agg struct {
	rings         [7]Ring
	late, dropped uint64
}

func (a *Agg) onTick(ts int64, price, vol float64) {
	for i := 0; i < 7; i++ {
		tf := TFS[i]
		slot := ts - ((ts%tf)+tf)%tf
		r := &a.rings[i]
		if r.len == 0 {
			r.push(Bar{slot, price, price, price, price, vol})
			continue
		}
		b := &r.buf[r.lastIdx()]
		if slot == b.t {
			if price > b.h {
				b.h = price
			}
			if price < b.l {
				b.l = price
			}
			b.c = price
			b.v += vol
		} else if slot < b.t {
			if old := r.find(slot); old != nil {
				if price > old.h {
					old.h = price
				}
				if price < old.l {
					old.l = price
				}
				old.v += vol
				a.late++
			} else {
				a.dropped++
			}
		} else {
			r.push(Bar{slot, price, price, price, price, vol})
		}
	}
}

func encodeBinary(b *Bar, out []byte) []byte {
	out = out[:0]
	out = append(out, 2, 2)
	out = binary.LittleEndian.AppendUint16(out, 0)
	out = binary.LittleEndian.AppendUint32(out, 0)
	out = binary.LittleEndian.AppendUint64(out, uint64(b.t))
	for _, x := range [5]float64{b.o, b.h, b.l, b.c, b.v} {
		out = binary.LittleEndian.AppendUint64(out, math.Float64bits(x))
	}
	return out
}

// Protobuf wire format, hand-rolled -- no prost, no .proto, no codegen.
// message Bar { int64 t = 1; double o = 2; ... double v = 6; }
// Tag byte plus varint for the timestamp; tag byte plus fixed64 per price.
func encodeProto(b *Bar, out []byte) []byte {
	out = out[:0]
	out = append(out, 0x08)
	v := uint64(b.t)
	for {
		x := byte(v & 0x7f)
		v >>= 7
		if v == 0 {
			out = append(out, x)
			break
		}
		out = append(out, x|0x80)
	}
	for i, f := range [5]float64{b.o, b.h, b.l, b.c, b.v} {
		out = append(out, byte((i+2)<<3)|1)
		out = binary.LittleEndian.AppendUint64(out, math.Float64bits(f))
	}
	return out
}

func encodeJSON(b *Bar, out []byte) []byte {
	out = out[:0]
	out = append(out, `{"t":`...)
	out = strconv.AppendInt(out, b.t, 10)
	for _, f := range [5]struct {
		k string
		v float64
	}{{`,"o":`, b.o}, {`,"h":`, b.h}, {`,"l":`, b.l}, {`,"c":`, b.c}, {`,"v":`, b.v}} {
		out = append(out, f.k...)
		out = strconv.AppendFloat(out, f.v, 'g', -1, 64)
	}
	return append(out, '}')
}

func main() {
	n := 2_000_000
	if len(os.Args) > 1 {
		if v, err := strconv.Atoi(os.Args[1]); err == nil {
			n = v
		}
	}
	var x uint64 = 0x2545F4914F6CDD1D
	rng := func() uint64 {
		x ^= x << 13
		x ^= x >> 7
		x ^= x << 17
		return x
	}

	type tick struct{ t int64; p, v float64 }
	ticks := make([]tick, 0, n)
	ts := int64(1_700_000_000_000)
	price := 101_000.0
	for i := 0; i < n; i++ {
		ts += int64(rng() % 400)
		price += (float64(rng()%2000) - 1000.0) * 0.01
		t := ts
		if rng()%500 == 0 {
			t = ts - 90_000
		}
		ticks = append(ticks, tick{t, price, float64(rng()%100) * 0.001})
	}

	warm := &Agg{}
	for i := 0; i < 50_000 && i < n; i++ {
		warm.onTick(ticks[i].t, ticks[i].p, ticks[i].v)
	}

	agg := &Agg{}
	t0 := time.Now()
	for _, tk := range ticks {
		agg.onTick(tk.t, tk.p, tk.v)
	}
	aggNs := float64(time.Since(t0).Nanoseconds()) / float64(n)

	bar := agg.rings[2].buf[agg.rings[2].lastIdx()]
	buf := make([]byte, 0, 64)
	t0 = time.Now()
	for i := 0; i < n; i++ {
		buf = encodeBinary(&bar, buf)
	}
	binNs := float64(time.Since(t0).Nanoseconds()) / float64(n)
	binBytes := len(buf)

	jb := make([]byte, 0, 256)
	t0 = time.Now()
	for i := 0; i < n; i++ {
		jb = encodeJSON(&bar, jb)
	}
	jsonNs := float64(time.Since(t0).Nanoseconds()) / float64(n)

	pb := make([]byte, 0, 64)
	t0 = time.Now()
	for i := 0; i < n; i++ {
		pb = encodeProto(&bar, pb)
	}
	protoNs := float64(time.Since(t0).Nanoseconds()) / float64(n)

	fmt.Printf("{\"lang\":\"go\",\"ticks\":%d,\"agg_ns\":%.1f,\"binary_ns\":%.1f,\"json_ns\":%.1f,\"proto_ns\":%.1f,\"binary_bytes\":%d,\"json_bytes\":%d,\"proto_bytes\":%d,\"late\":%d,\"dropped\":%d}\n",
		n, aggNs, binNs, jsonNs, protoNs, binBytes, len(jb), len(pb), agg.late, agg.dropped)
}
