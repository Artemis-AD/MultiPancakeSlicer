package main

import (
	"bufio"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"math/bits"
	"os"
)

const (
	movePackMagic   = "ORCAMP01"
	movePackForm    = "mp1"
	movePackBlock   = 16384
	movePackHistory = 1 << 16
	packNum         = 160
	noClearance     = -1 << 30

	planCurve   = 1
	planScaled  = 2
	planReverse = 4
	planCorner  = 8

	beadCorner = 0.21460183660255172
	feedUnit   = 0.01666666753590107
)

var planModes = []int{planCurve | planScaled, planCurve, planScaled | planReverse, planCorner, planCorner | planCurve}

type moveRow struct {
	line, flags, layer, state uint32
	feed, width, height, mm3  uint32
	x, y, z, de, v            int
	inner, twin               int
	time                      float64
	at                        [2][3]float64
	cruise                    float64
	clear                     [3]int
}

type packPlan struct {
	speed, accel, length, safe float64
	cruise, smooth             float64
	x, y, z, e                 float64
	jerk                       [3]float64
}

type packRecent struct {
	v [63]uint32
	n int
}

func (r *packRecent) take(v uint32) int {
	k := 0
	for k < r.n && r.v[k] != v {
		k++
	}
	code := k
	if k == r.n {
		code = 63
		if r.n < 63 {
			r.n++
		} else {
			k = 62
		}
	}
	copy(r.v[1:k+1], r.v[:k])
	r.v[0] = v
	return code
}

type packPick struct{ cost [9]int }

func (p *packPick) best(n int) (int, int) {
	b := 0
	for k := 1; k < n; k++ {
		if p.cost[k] < p.cost[b] {
			b = k
		}
	}
	return b, min(p.cost[b]>>7, 15)
}

func (p *packPick) learn(k, miss int) {
	p.cost[k] += (bits.Len32(uint32(miss))<<7 - p.cost[k]) >> 2
}

type movePacker struct {
	out   []byte
	low   uint64
	width uint32
	cache byte
	carry int

	probs []uint32
	ctx   struct {
		match, flags, tool, major, minor, z, layer, line               int
		stateSame, stateKey, stateNew, stateRecent, defSame, defRecent int
		defWhole, defNum                                               int
		valueSame, valueRecent, valueWhole, valueNum                   int
		capped, capNum                                                 int
		deMatch, de, wipe, retract, retractNum                         int
		flow, flowSkew, flowKept, flowRecent                           int
		speed, idle, kind, cruise, placed, inner, place, time          int
		clearSame, clearNone, clearNum                                 int
		layerID, layerFirst, layerWhole, layerZ, meta                  int
	}

	mode     int
	defs     [][8]uint32
	stateIDs []int32
	states   int

	rows                     int
	hx, hy, hz, hde          []int32
	hflags, hfeed, hw, hh    []uint32
	hline, hmm3, hv          []uint32
	sequences, corners       []int32
	match, matched, trail    int
	near                     [3]int
	prev, before             moveRow
	d                        [4][3]int
	lastZ                    int
	xyPick                   [16]packPick
	minorPick                [16]packPick
	twinPick                 packPick
	zPick                    [32]packPick
	flagsRecent, stateRecent packRecent
	defRecent                [8]packRecent
	valueRecent              [3]packRecent
	retractRecent            packRecent
	flowRecent               packRecent
	keyed                    [4][]uint32
	caps                     [2]float64
	flow                     [32]float64
	area                     float64
	jx, jz, je, zAccel       float64
	last                     packPlan
	v                        int
	late                     float64
	clear, lastClear         int
	plans                    []packPlan
	limits, energy           []float64
	missed                   int
}

func newMovePacker(mode int, defs [][8]uint32) *movePacker {
	m := &movePacker{mode: mode, defs: defs, stateIDs: make([]int32, len(defs)), match: -1, area: 2.405281875, jx: 9, zAccel: 1e9, clear: noClearance}
	for i := range m.stateIDs {
		m.stateIDs[i] = -1
	}
	n := 0
	at := func(size int) int {
		n += size
		return n - size
	}
	c := &m.ctx
	c.match = at(64)
	c.flags, c.tool = at(256*64), at(16)
	c.major = at(9 * 16 * packNum)
	c.minor = at(5 * 32 * packNum)
	c.z = at(64 * packNum)
	c.layer = at(2 * packNum)
	c.line = at(16 * 64 * packNum)
	c.stateSame, c.stateKey, c.stateNew = at(64), at(2), at(2)
	c.stateRecent = at(64)
	c.defSame, c.defRecent, c.defWhole, c.defNum = at(8), at(8*64), at(8), at(8*packNum)
	c.valueSame, c.valueRecent, c.valueWhole, c.valueNum = at(3*256), at(3*2*64), at(3), at(3*packNum)
	c.capped, c.capNum = at(2), at(packNum)
	c.deMatch, c.de, c.wipe = at(17*packNum), at(16*packNum), at(2*packNum)
	c.retract, c.retractNum = at(256*64), at(16*packNum)
	c.flow, c.flowSkew, c.flowKept, c.flowRecent = at(3), at(packNum), at(16), at(64)
	c.speed, c.idle = at(2048*packNum), at(16*packNum)
	c.kind, c.cruise, c.placed, c.inner, c.place = at(16), at(packNum), at(1), at(packNum), at(packNum)
	c.time = at(16 * packNum)
	c.clearSame, c.clearNone, c.clearNum = at(64), at(1), at(2*packNum)
	c.layerID, c.layerFirst, c.layerWhole, c.layerZ, c.meta = at(packNum), at(packNum), at(1), at(packNum), at(256)
	m.probs = make([]uint32, n)
	for i := range m.probs {
		m.probs[i] = 32768 << 4
	}
	for _, h := range []*[]int32{&m.hx, &m.hy, &m.hz, &m.hde} {
		*h = make([]int32, movePackHistory)
	}
	for _, h := range []*[]uint32{&m.hflags, &m.hfeed, &m.hw, &m.hh, &m.hline, &m.hmm3, &m.hv} {
		*h = make([]uint32, movePackHistory)
	}
	m.sequences, m.corners = make([]int32, 1<<18), make([]int32, 1<<18)
	for i := range m.keyed {
		m.keyed[i] = make([]uint32, 1<<16)
	}
	m.start()
	return m
}

func (m *movePacker) start() {
	m.out, m.low, m.width, m.cache, m.carry = m.out[:0], 0, math.MaxUint32, 0, 1
}

func (m *movePacker) shift() {
	if m.low < 0xff000000 || m.low > math.MaxUint32 {
		over := byte(m.low >> 32)
		for ; m.carry > 0; m.carry-- {
			m.out = append(m.out, m.cache+over)
			m.cache = 0xff
		}
		m.cache = byte(m.low >> 24)
	}
	m.carry++
	m.low = m.low & 0xffffff << 8
}

func (m *movePacker) finish() []byte {
	for i := 0; i < 5; i++ {
		m.shift()
	}
	return m.out[1:]
}

func (m *movePacker) bit(at, b int) {
	s := m.probs[at]
	p, n := s>>4, s&15
	bound := (m.width >> 12) * max(p>>4, 1)
	if n < 4 {
		n++
	}
	if b == 0 {
		m.width = bound
		p += (65535 - p) >> n
	} else {
		m.low += uint64(bound)
		m.width -= bound
		p -= p >> n
	}
	m.probs[at] = p<<4 | n
	for m.width < 1<<24 {
		m.width <<= 8
		m.shift()
	}
}

func (m *movePacker) flag(at int, b bool) bool {
	if b {
		m.bit(at, 1)
	} else {
		m.bit(at, 0)
	}
	return b
}

func (m *movePacker) raw(n int, v uint32) {
	if n > 12 {
		m.raw(n-12, v>>12)
		n = 12
		v &= 4095
	}
	if n == 0 {
		return
	}
	m.width >>= n
	m.low += uint64(m.width) * uint64(v)
	for m.width < 1<<24 {
		m.width <<= 8
		m.shift()
	}
}

func (m *movePacker) tree(at, n, v int) {
	node := 1
	for i := n - 1; i >= 0; i-- {
		b := v >> i & 1
		m.bit(at+node, b)
		node = node<<1 | b
	}
}

func (m *movePacker) num(at, signed int) {
	v := uint32(signed)<<1 ^ uint32(int32(signed)>>31)
	if v == 0 {
		m.bit(at, 0)
		return
	}
	m.bit(at, 1)
	l := bits.Len32(v) - 1
	m.tree(at, 5, l)
	k := min(l, 2)
	m.tree(at+32+l*4, k, int(v>>(l-k))&(1<<k-1))
	m.raw(l-k, v&(1<<(l-k)-1))
}

func round(x float64) int { return int(math.Floor(float64(x) + 0.5)) }

func float(v uint32) float64 { return float64(math.Float32frombits(v)) }

func abs(v int) int {
	if v < 0 {
		return -v
	}
	return v
}

func one(b bool) int {
	if b {
		return 1
	}
	return 0
}

func length(x, y, z float64) float64 {
	return math.Sqrt(float64(x*x) + float64(y*y) + float64(z*z))
}

func packHash(a, b int) uint32 {
	return (uint32(a)*0x9e3779b1 ^ uint32(b)*0x85ebca77) >> 14
}

func (m *movePacker) held(i int) int {
	if i > 0 && i < m.rows && i > m.rows-movePackHistory+2 {
		return i
	}
	return 0
}

func (m *movePacker) geometry(r *moveRow) {
	c, pr := &m.ctx, &m.prev
	const mask = movePackHistory - 1
	d := [3]int{r.x - pr.x, r.y - pr.y, r.z - pr.z}
	t, pt, bt := int(r.flags&15), int(pr.flags&15), int(m.before.flags&15)
	same, q, o := 0, 0, 0
	m.near = [3]int{}
	if m.match >= 0 {
		q, o = m.match&mask, (m.match-1)&mask
		m.near = [3]int{int(m.hx[q] - m.hx[o]), int(m.hy[q] - m.hy[o]), int(m.hz[q] - m.hz[o])}
		same = one(m.near == d && uint16(m.hflags[q]) == uint16(r.flags))
		m.bit(c.match+m.trail*8+min(bits.Len(uint(m.matched)), 7), same)
		m.trail = (m.trail<<1 | same) & 7
		if same == 1 {
			m.matched++
		} else if m.matched = 0; m.trail == 0 {
			m.match = -1
		}
	}
	if same == 0 {
		k := m.flagsRecent.take(r.flags & 0xffff)
		m.tree(c.flags+(pt*16+bt)*64, 6, k)
		if k == 63 {
			m.raw(16, r.flags&0xffff)
		}
	}
	if m.flag(c.tool+t, r.flags>>16 != pr.flags>>16) {
		m.raw(16, r.flags>>16)
	}
	r.twin = -1
	if same == 0 {
		m.shape(d, t)
	} else {
		r.twin = q
	}
	if d[2] != 0 {
		m.lastZ = d[2]
	}
	changed := one(r.flags != pr.flags)
	m.num(c.layer+changed*packNum, int(r.layer)-int(pr.layer))
	key := int(r.flags&15 | r.flags>>8&31<<4 | r.flags>>16&7<<9)
	m.state(r, key, t, changed, same)
	var qv, ov [3]uint32
	if same == 1 {
		qv, ov = [3]uint32{m.hw[q], m.hh[q], m.hfeed[q]}, [3]uint32{m.hw[o], m.hh[o], m.hfeed[o]}
	}
	bead := float64(float(r.height) * (float(r.width) - float64(float(r.height)*beadCorner)))
	now, was := [3]uint32{r.width, r.height, r.feed}, [3]uint32{pr.width, pr.height, pr.feed}
	for k := range now {
		m.value(k, now[k], was[k], qv[k], ov[k], key, (t*2+changed)*8, changed, same, t == 10 && bead > 0, bead)
	}
	diff := one(r.width != pr.width) | one(r.height != pr.height)<<1 | one(r.feed != pr.feed)<<2 | one(r.state != pr.state)<<3
	step := 1
	if same == 1 {
		step = int(m.hline[q]) - int(m.hline[o])
	}
	m.num(c.line+(t*64+diff*4+changed*2+same)*packNum, int(r.line)-int(pr.line)-step)
	l := length(float64(d[0]), float64(d[1]), float64(d[2])) / 1000
	role := int(r.flags >> 8 & 31)
	mm3, kept := float(r.mm3), float(pr.mm3)
	if t == 10 && l > 0 {
		if bead <= 0 {
			bead = 1
		}
		if same == 1 {
			m.num(c.deMatch+16*packNum, r.de-int(m.hde[q]))
			kept = float(m.hmm3[q])
		} else {
			m.num(c.de+(changed*8+min(bits.Len32(uint32(round(l*1000)))/2, 7))*packNum, r.de-m.extrusion(m.flow[role]*bead*l/m.area*1e5))
		}
		by := float64(float32(m.area * float64(r.de) / 1e5 / l))
		off, stay := math.Abs(by-mm3), math.Abs(kept-mm3)
		use := 2
		if off <= 2e-4*mm3 {
			use = 0
		} else if stay <= 2e-4*mm3 {
			use = 1
		} else if off <= 1e-3*mm3 {
			use = 0
		} else if stay <= 1e-3*mm3 {
			use = 1
		}
		if m.flag(c.flow, use != 0) && m.flag(c.flow+1, use != 1) {
			if skew := round((mm3/by - 1) * 1000); m.flag(c.flow+2, by > 0 && abs(skew) < 1000) {
				m.num(c.flowSkew, skew)
				mm3 = float64(float32(by * (1 + float64(skew)/1000)))
			} else {
				m.raw(32, r.mm3)
			}
			if r.de > 100000 || r.de > 2000 && math.Abs(by-mm3) > 0.1*mm3 {
				m.area = mm3 * l / (float64(r.de) / 1e5)
			}
		}
		if use == 0 {
			mm3 = by
		} else if use == 1 {
			mm3 = kept
		}
		m.flow[role] = mm3 / bead
	} else {
		if same == 1 {
			m.num(c.deMatch+t*packNum, r.de-int(m.hde[q]))
		} else if t == 9 && l > 0 {
			guess := 0
			if p := length(float64(m.d[0][0]), float64(m.d[0][1]), 0); p > 0 && pt == 9 {
				guess = m.extrusion(float64(pr.de) * l * 1000 / p)
			}
			m.num(c.wipe+one(pt == 9)*packNum, r.de-guess)
		} else {
			k := m.retractRecent.take(uint32(int32(r.de)))
			m.tree(c.retract+(t*16+pt)*64, 6, k)
			if k == 63 {
				m.num(c.retractNum+t*packNum, r.de)
			}
		}
		if m.flag(c.flowKept+t, math.Abs(kept-mm3) > 2e-4*math.Abs(mm3)) {
			k := m.flowRecent.take(r.mm3)
			m.tree(c.flowRecent, 6, k)
			if k == 63 {
				m.raw(32, r.mm3)
			}
		} else {
			mm3 = kept
		}
	}
	r.mm3 = math.Float32bits(float32(mm3))
	m.remember(r, d)
	m.before, m.prev = m.prev, *r
}

func (m *movePacker) extrusion(v float64) int {
	if !(math.Abs(v) < 1<<29) {
		return 0
	}
	return round(v)
}

func (m *movePacker) shape(d [3]int, t int) {
	c, pr := &m.ctx, &m.prev
	const mask = movePackHistory - 1
	cell := packHash(pr.x>>8, pr.y>>8)
	var guess [9][2]int
	var near [2]int
	d0, d1, d3 := &m.d[0], &m.d[1], &m.d[3]
	guess[1], guess[2], guess[3] = [2]int{d0[0], d0[1]}, [2]int{-d1[0], -d1[1]}, [2]int{d1[0], d1[1]}
	ax, ay, bx, by := float64(d0[0]), float64(d0[1]), float64(d1[0]), float64(d1[1])
	la, lb := length(ax, ay, 0), length(bx, by, 0)
	if la > 0 && lb > 0 {
		rx, ry := (float64(ax*bx)+float64(ay*by))/(la*lb), (float64(ay*bx)-float64(ax*by))/(la*lb)
		guess[4] = [2]int{round(float64(ax*rx) - float64(ay*ry)), round(float64(ax*ry) + float64(ay*rx))}
	}
	if j := m.held(int(m.corners[cell])); j > 0 {
		j, i := j&mask, (j-1)&mask
		guess[5] = [2]int{int(m.hx[j]) - pr.x, int(m.hy[j]) - pr.y}
		near = [2]int{int(m.hx[j] - m.hx[i]), int(m.hy[j] - m.hy[i])}
	}
	guess[6], guess[7], guess[8] = [2]int{-d3[0], -d3[1]}, [2]int{d3[0], d3[1]}, [2]int{m.near[0], m.near[1]}
	pick := &m.xyPick[t]
	sel, level := pick.best(9)
	a, b := 0, 1
	if abs(d1[1]) > abs(d1[0]) {
		a, b = 1, 0
	}
	m.num(c.major+(sel*16+level)*packNum, d[a]-guess[sel][a])
	side := [5]int{guess[sel][b]}
	for k, w := range [4][2]int{{d0[a], d0[b]}, {d1[a], d1[b]}, {d3[a], d3[b]}, {near[a], near[b]}} {
		if w[0] != 0 {
			if v := round(float64(d[a]) * float64(w[1]) / float64(w[0])); abs(v) < 1<<21 {
				side[k+1] = v
			}
		}
	}
	minor := &m.minorPick[t]
	s, level := minor.best(5)
	m.num(c.minor+((s*16+level)*2+one(d[a] == guess[sel][a]))*packNum, d[b]-side[s])
	for k, v := range side {
		minor.learn(k, abs(d[b]-v))
	}
	for k, g := range guess {
		pick.learn(k, abs(d[0]-g[0])+abs(d[1]-g[1]))
	}
	still := one(d[0] == 0 && d[1] == 0)
	lift := [4]int{0, -m.lastZ, m.lastZ, 0}
	if la > 0 {
		if v := round(float64(d0[2]) * length(float64(d[0]), float64(d[1]), 0) / la); abs(v) < 1<<21 {
			lift[3] = v
		}
	}
	zs := &m.zPick[t*2+still]
	s, level = zs.best(4)
	m.num(c.z+(level*4+still*2+one(d0[2] != 0))*packNum, d[2]-lift[s])
	for k, v := range lift {
		zs.learn(k, abs(d[2]-v))
	}
	m.corners[cell] = int32(m.rows)
}

func (m *movePacker) state(r *moveRow, key, t, changed, same int) {
	c := &m.ctx
	if m.stateIDs[r.state] < 0 {
		m.stateIDs[r.state] = int32(m.states)
	}
	id, was := uint32(m.stateIDs[r.state]), uint32(max(m.stateIDs[m.prev.state], 0))
	if m.rows == 0 {
		was = 0
	}
	def := m.defs[r.state]
	key = int(packHash(int(was), key) >> 2)
	defer func() { m.keyed[3][key] = id + 1 }()
	fresh := int(id) == m.states
	if !m.flag(c.stateSame+(changed*2+same)*16+t, fresh || id != was) {
		return
	}
	if k := m.keyed[3][key]; k > 0 && k-1 != was && !m.flag(c.stateKey+changed, k-1 != id) {
		return
	}
	if m.flag(c.stateNew+changed, !fresh) {
		k := m.stateRecent.take(id)
		m.tree(c.stateRecent, 6, k)
		if k == 63 {
			m.raw(32, id)
		}
		return
	}
	m.stateRecent.take(id)
	m.states++
	var old [8]uint32
	if id > 0 {
		old = m.defs[m.prev.state]
	}
	for k, v := range def {
		if !m.flag(c.defSame+k, v != old[k]) {
			continue
		}
		i := m.defRecent[k].take(v)
		m.tree(c.defRecent+k*64, 6, i)
		if i < 63 {
			continue
		}
		n, whole := packWhole(v, 1000, 1)
		if m.flag(c.defWhole+k, k < 6 && whole) {
			was, _ := packWhole(old[k], 1000, 1)
			m.num(c.defNum+k*packNum, n-was)
		} else {
			m.raw(32, v)
		}
	}
}

func packWhole(v uint32, scale, unit float64) (int, bool) {
	x := math.Floor(float64(float(v)/unit*scale) + 0.5)
	if !(math.Abs(x) < 1<<29) {
		return 0, false
	}
	return int(x), math.Float32bits(float32(x/scale*unit)) == v
}

func packNear(v uint32, scale, unit float64) uint32 {
	if n, whole := packWhole(v, scale, unit); !whole && n != 0 {
		return math.Float32bits(float32(float64(n) / scale * unit))
	}
	return v
}

func (m *movePacker) value(k int, v, was, qv, ov uint32, key, at, changed, same int, bounded bool, bead float64) {
	c := &m.ctx
	guess, how := was, 0
	if same == 1 && qv != ov {
		guess, how = qv, 1
	} else if g := m.keyed[k][key]; changed == 1 && g != 0 {
		guess, how = g, 2
	}
	m.keyed[k][key] = v
	if !m.flag(c.valueSame+k*256+at+how*2+same, v != guess) {
		return
	}
	i := m.valueRecent[k].take(v)
	m.tree(c.valueRecent+(k*2+changed)*64, 6, i)
	if i < 63 {
		return
	}
	scale, unit := 1e5, 1.0
	if k == 2 {
		scale, unit = 1000, feedUnit
	}
	n, whole := packWhole(v, scale, unit)
	if !m.flag(c.valueWhole+k, whole) {
		m.raw(32, v)
		return
	}
	if k == 2 && bounded {
		hit := 0
		for hit < 2 && !(math.Abs(float64(n)-m.caps[hit]/bead) < 200) {
			hit++
		}
		if !m.flag(c.capped, hit != 0) || !m.flag(c.capped+1, hit != 1) {
			m.num(c.capNum, n-round(m.caps[hit]/bead))
			if hit == 1 {
				m.caps[0], m.caps[1] = m.caps[1], m.caps[0]
			}
			return
		}
		m.caps[1] = float64(n) * bead
	}
	p, _ := packWhole(was, scale, unit)
	m.num(c.valueNum+k*packNum, n-p)
}

func (m *movePacker) remember(r *moveRow, d [3]int) {
	const mask = movePackHistory - 1
	i := m.rows & mask
	m.hx[i], m.hy[i], m.hz[i], m.hde[i] = int32(r.x), int32(r.y), int32(r.z), int32(r.de)
	m.hflags[i], m.hfeed[i], m.hw[i], m.hh[i] = r.flags, r.feed, r.width, r.height
	m.hline[i], m.hmm3[i] = r.line, r.mm3
	m.d[3], m.d[2], m.d[1], m.d[0] = m.d[2], m.d[1], m.d[0], d
	m.rows++
	if m.match >= 0 {
		m.match++
	}
	if m.rows < 4 {
		return
	}
	h := uint32(0)
	for k := 2; k >= 0; k-- {
		h = (h ^ uint32(m.d[k][0])) * 0x9e3779b1
		h = (h>>15 ^ h ^ uint32(m.d[k][1])) * 0x85ebca77
	}
	h >>= 14
	if m.match < 0 || m.matched == 0 {
		if j := m.held(int(m.sequences[h])); j > 0 && j != m.match {
			m.match, m.matched, m.trail = j, 0, 7
		}
	}
	m.sequences[h] = int32(m.rows)
}

func (m *movePacker) plan(rows []moveRow, from moveRow) {
	if cap(m.plans) < len(rows) {
		m.plans, m.limits, m.energy = make([]packPlan, movePackBlock), make([]float64, movePackBlock), make([]float64, movePackBlock)
	}
	m.plans, m.limits = m.plans[:len(rows)], m.limits[:len(rows)]
	for i := range rows {
		r, p := &rows[i], &m.plans[i]
		dx, dy, dz := float64(r.x-from.x), float64(r.y-from.y), float64(r.z-from.z)
		from = *r
		def := &m.defs[r.state]
		accel, jerk := float(def[3]), float(def[4])
		*p = packPlan{speed: float(r.feed), accel: accel}
		l := length(dx, dy, dz) / 1000
		if l > 0 {
			p.length, p.x, p.y, p.z = l, dx/1000/l, dy/1000/l, dz/1000/l
			p.e = float64(r.de) / 1e5 / l
		} else if r.de != 0 && r.flags&127 != 3 {
			p.length, p.e = math.Abs(float64(r.de))/1e5, 1
			if r.de < 0 {
				p.e = -1
			}
		}
		if !(p.speed > 0 && accel > 0 && jerk >= 0) {
			p.length = 0
		}
		if p.length == 0 {
			continue
		}
		flat, was := length(p.x, p.y, 0), length(m.last.x, m.last.y, 0)
		if m.mode&planCurve != 0 && flat > 0 && was > 0 {
			ex, ey := p.x/flat-m.last.x/was, p.y/flat-m.last.y/was
			if turn := length(ex, ey, 0); turn < 0.5 && turn > 1e-5 {
				p.speed = min(p.speed, math.Sqrt(accel*l*flat/turn))
			}
		}
		if l == 0 {
			m.je = jerk
		} else if dx != 0 || dy != 0 {
			m.jx = jerk
		} else {
			m.jz = jerk
		}
		if dz != 0 {
			p.accel = min(accel, m.zAccel/math.Abs(p.z))
		}
		p.jerk = [3]float64{m.jx, m.jz, m.je}
		p.speed = float64(max(round(p.speed*100), 1)) / 100
		p.safe = 0
		if m.mode&planCorner == 0 {
			p.safe = p.speed
			for k, u := range [4]float64{p.x, p.y, p.z, p.e} {
				limit := p.jerk[max(k-1, 0)]
				if u = math.Abs(u); u*p.speed > limit {
					if m.mode&planScaled != 0 {
						limit /= u
					}
					p.safe = min(p.safe, limit)
				}
			}
		}
		p.cruise, p.smooth = p.speed, min(p.accel, accel/2)
		m.last = *p
	}
	next := -1
	for i := len(rows) - 1; i >= 0; i-- {
		p := &m.plans[i]
		if p.length == 0 {
			continue
		}
		if next < 0 {
			m.limits[i] = p.safe
		} else {
			q := &m.plans[next]
			m.limits[i] = m.junction(p, q)
			next = i
			continue
		}
		next = i
	}
	if m.mode&planCorner != 0 {
		m.smoothCruise()
	}
	next = -1
	for i := len(rows) - 1; i >= 0; i-- {
		if m.plans[i].length == 0 {
			continue
		}
		if next >= 0 {
			q := &m.plans[next]
			m.limits[i] = min(m.limits[i], math.Sqrt(float64(m.limits[next]*m.limits[next])+float64(2*q.accel*q.length)))
		}
		next = i
	}
}

func (m *movePacker) smoothCruise() {
	at, from := m.energy[:len(m.plans)], float64(float64(m.v)/100*float64(m.v)/100)
	was := from
	for i := range m.plans {
		if p := &m.plans[i]; p.length > 0 {
			was = min(float64(m.limits[i]*m.limits[i]), was+float64(2*p.length*p.smooth))
			at[i] = was
		}
	}
	last := 0.0
	for i := len(m.plans) - 1; i >= 0; i-- {
		p := &m.plans[i]
		if p.length == 0 {
			continue
		}
		at[i] = min(at[i], last)
		last = at[i] + float64(2*p.length*p.smooth)
	}
	for i := range m.plans {
		if p := &m.plans[i]; p.length > 0 {
			p.cruise = min(p.cruise, math.Sqrt(float64(0.5*(from+at[i]))+float64(p.length*p.smooth)))
			from = at[i]
		}
	}
}

func (m *movePacker) junction(p, q *packPlan) float64 {
	if m.mode&planCorner != 0 {
		return packCorner(p, q)
	}
	v := min(p.speed, q.speed)
	keep := 1.0
	from, to := [4]float64{p.x, p.y, p.z, p.e}, [4]float64{q.x, q.y, q.z, q.e}
	for k := range from {
		a, b := float64(v*from[k]), float64(q.speed*to[k])
		jump := math.Abs(b - a)
		if m.mode&planReverse != 0 && a*b < 0 {
			jump = max(math.Abs(a), math.Abs(b))
		}
		if limit := q.jerk[max(k-1, 0)]; jump*keep > limit {
			keep *= limit / (jump * keep)
		}
	}
	v *= keep
	if p.safe > v*0.99 && q.safe > v*0.99 {
		v = q.safe
	}
	return v
}

func packCorner(p, q *packPlan) float64 {
	np, nq := 1.0, 1.0
	if p.x != 0 || p.y != 0 || p.z != 0 {
		np = math.Sqrt(1 + float64(p.e*p.e))
	}
	if q.x != 0 || q.y != 0 || q.z != 0 {
		nq = math.Sqrt(1 + float64(q.e*q.e))
	}
	turn := -(float64(p.x*q.x) + float64(p.y*q.y) + float64(p.z*q.z) + float64(p.e*q.e)) / (np * nq)
	if turn > 0.999999 {
		return 0
	}
	turn = max(turn, -0.999999)
	s, c := math.Sqrt(0.5*(1-turn)), math.Sqrt(0.5*(1+turn))
	quarter := 0.25 * s / c
	v := q.jerk[0] * q.jerk[0] * 0.41421356237309515 / q.accel * min(p.accel, q.accel) * s / (1 - s)
	v = min(v, 2*q.length*q.accel*quarter, 2*p.length*p.accel*quarter, q.speed*q.speed, p.speed*p.speed)
	if e := math.Abs(q.e - p.e); e > 0 {
		v = min(v, 1/(e*e))
	}
	return math.Sqrt(v)
}

func packMotion(p *packPlan, v0, v1, top float64, moving bool) (at [2]float64, n int, time float64) {
	up, down := (float64(top*top)-float64(v0*v0))/(2*p.accel), (float64(top*top)-float64(v1*v1))/(2*p.accel)
	time = (top-v0)/p.accel + (top-v1)/p.accel + max(0, p.length-up-down)/top
	if !moving {
		return
	}
	if up > 1e-4 && up < p.length-1e-4 {
		at[n] = up
		n++
	}
	if down > 1e-4 && p.length-down > min(up, p.length)+1e-4 {
		at[n] = p.length - down
		n++
	}
	return
}

func (m *movePacker) motion(rows []moveRow) {
	c, base := &m.ctx, m.rows-len(rows)
	missed := 0
	for i := range rows {
		r, p := &rows[i], &m.plans[i]
		t := int(r.flags & 15)
		took := 0.0
		if p.length > 0 {
			v0 := float64(m.v) / 100
			reach := float64(2 * p.accel * p.length)
			low, high := math.Sqrt(max(0, float64(v0*v0)-reach)), math.Sqrt(float64(v0*v0)+reach)
			guess := round(max(low, min(high, m.limits[i], p.speed)) * 100)
			plan, told, how := guess, 0, 0
			if r.twin >= 0 {
				told, how = int(m.hv[r.twin]), 1
				if abs(told-plan) > 1+plan/2000 {
					how = 2
					if m.twinPick.cost[1] < m.twinPick.cost[0] {
						guess, how = told, 3
					}
				}
			}
			off := r.v - guess
			if abs(off) <= 1+r.v/2000 {
				off = 0
			}
			nt := 0
			if i+1 < len(rows) {
				nt = int(rows[i+1].flags & 15)
			}
			m.num(c.speed+(((t*16+nt)*2+missed)*4+how)*packNum, off)
			missed = one(off != 0)
			m.missed += bits.Len32(uint32(abs(off)))
			r.v = guess + off
			if how > 1 {
				m.twinPick.learn(0, abs(r.v-plan))
				m.twinPick.learn(1, abs(r.v-told))
			}
			v1 := float64(r.v) / 100
			top := max(v0, v1, min(p.cruise, math.Sqrt(float64(p.accel*p.length)+(float64(v0*v0)+float64(v1*v1))/2)))
			if top <= 0 {
				top = 0.01
			}
			at, n, time := packMotion(p, v0, v1, top, t >= 8)
			ok := r.fits(p, at, n) && (n == 0 || math.Abs(r.cruise-top) < 0.02+top*1e-3)
			if m.flag(c.kind+t, !ok) {
				m.missed += 8
				model := round(top * 100)
				if r.inner > 0 {
					top = r.cruise
				}
				top = float64(max(round(top*100), 1)) / 100
				m.num(c.cruise, round(top*100)-model)
				at, n, time = packMotion(p, v0, v1, top, t >= 8)
				if p.x == 0 && p.y == 0 && p.z != 0 && r.inner > 0 && top > v0+1 && top > v1+1 && top < p.speed-1 {
					if a := round((float64(top*top)-(float64(v0*v0)+float64(v1*v1))/2)/p.length/10) * 10; a > 0 {
						m.zAccel = float64(a)
					}
				}
				if m.flag(c.placed, !r.fits(p, at, n)) {
					m.num(c.inner, r.inner)
					for j := 0; j < r.inner; j++ {
						m.num(c.place, round(r.along(p, j)*250))
					}
				}
			}
			took = time
		} else {
			m.num(c.idle+t*packNum, r.v-m.v)
		}
		late := m.late + r.time - took
		ticks := round(late * 1e4)
		if math.Abs(late) < 5e-4 && math.Abs(r.time-took) < 1.5e-4 {
			ticks = 0
		}
		m.late = late - float64(ticks)/1e4
		m.num(c.time+t*packNum, ticks)
		m.v = r.v
		m.hv[(base+i)&(movePackHistory-1)] = uint32(max(r.v, 0))
		for j := 0; j <= r.inner; j++ {
			v := r.clear[j]
			if m.flag(c.clearSame+(one(m.clear == noClearance)*2+one(j < r.inner))*16+t, v != m.clear) {
				if m.clear == noClearance || !m.flag(c.clearNone, v == noClearance) {
					m.num(c.clearNum+one(m.clear == noClearance)*packNum, v-m.lastClear)
					m.lastClear = v
				}
			}
			m.clear = v
		}
	}
}

func (r *moveRow) along(p *packPlan, j int) float64 {
	back := 0.0
	for k, u := range [3]float64{p.x, p.y, p.z} {
		back += float64((float64([3]int{r.x, r.y, r.z}[k])/1000 - r.at[j][k]) * u)
	}
	return p.length - back
}

func (r *moveRow) fits(p *packPlan, at [2]float64, n int) bool {
	if n != r.inner {
		return false
	}
	for j := 0; j < n; j++ {
		off := 0.0
		for k, u := range [3]float64{p.x, p.y, p.z} {
			e := float64([3]int{r.x, r.y, r.z}[k])/1000 - float64((p.length-at[j])*u) - r.at[j][k]
			off += float64(e * e)
		}
		if off > 36e-6 {
			return false
		}
	}
	return true
}

type moveSource struct {
	r        *bufio.Reader
	head     []byte
	moves    int
	layers   int
	meta     int
	defs     [][8]uint32
	stateIDs []uint32
	buf      []byte
	have     int
	left     int
	rows     []moveRow
}

func openMoveSource(src io.Reader) (*moveSource, error) {
	s := &moveSource{r: bufio.NewReaderSize(src, 1<<20), head: make([]byte, movesHeaderMin)}
	if _, err := io.ReadFull(s.r, s.head); err != nil {
		return nil, fmt.Errorf("move stream header: %w", err)
	}
	le := binary.LittleEndian
	if string(s.head[:8]) != "ORCAMV01" || le.Uint32(s.head[8:]) != movesHeaderMin || le.Uint32(s.head[12:]) != extMoveStride ||
		le.Uint32(s.head[16:]) != 32 || le.Uint32(s.head[20:]) != 16 || le.Uint32(s.head[28:]) != 1 || le.Uint64(s.head[32:]) >= 1<<29 {
		return nil, errUnpackable
	}
	s.moves, s.layers, s.meta = int(le.Uint64(s.head[32:])), int(le.Uint32(s.head[44:])), int(le.Uint64(s.head[48:]))
	s.left = s.moves
	table := make([]byte, 32*int(le.Uint32(s.head[40:])))
	if _, err := io.ReadFull(s.r, table); err != nil {
		return nil, fmt.Errorf("move stream states: %w", err)
	}
	ids := map[[8]uint32]uint32{}
	for ; len(table) > 0; table = table[32:] {
		var d [8]uint32
		for k := range d {
			d[k] = le.Uint32(table[k*4:])
		}
		d[1] = math.Float32bits(float32(math.Floor(float(d[1])*100+0.5) / 100))
		id, ok := ids[d]
		if !ok {
			id = uint32(len(s.defs))
			ids[d] = id
			s.defs = append(s.defs, d)
		}
		s.stateIDs = append(s.stateIDs, id)
	}
	if len(s.defs) == 0 {
		return nil, errUnpackable
	}
	s.buf = make([]byte, movePackBlock*extMoveStride)
	return s, nil
}

var errUnpackable = errors.New("move stream has no packed form")

func (s *moveSource) block(size int) ([]moveRow, int, error) {
	n := min(size-s.have, s.left)
	if _, err := io.ReadFull(s.r, s.buf[s.have*extMoveStride:(s.have+n)*extMoveStride]); err != nil {
		return nil, 0, fmt.Errorf("move stream moves: %w", err)
	}
	s.left -= n
	n += s.have
	le := binary.LittleEndian
	word := func(i, k int) uint32 { return le.Uint32(s.buf[i*extMoveStride+k*4:]) }
	val := func(i, k int) float64 { return float(word(i, k)) }
	clear := func(i int) int {
		if v := val(i, 14); v == v {
			return round(v * 500)
		}
		return noClearance
	}
	s.rows = s.rows[:0]
	i := 0
	for i < n {
		k := i
		for k < n && k-i < 3 && word(k, 1)&0x80 != 0 {
			k++
		}
		if k == n && s.left > 0 && i > 0 {
			break
		}
		if k == n || k-i > 2 || word(k, 1)&0x7f < 8 || word(k, 1)&0x7f > 10 || !s.inside(word, val, i, k) {
			k = i
		}
		id := word(k, 12)
		if int(id) >= len(s.stateIDs) {
			id = 0
		}
		r := moveRow{line: word(k, 0), flags: word(k, 1), layer: word(k, 11), state: s.stateIDs[id],
			feed: packNear(word(k, 6), 1000, feedUnit), width: packNear(word(k, 7), 1e5, 1), height: packNear(word(k, 8), 1e5, 1), mm3: word(k, 9),
			x: round(val(k, 2) * 1000), y: round(val(k, 3) * 1000), z: round(val(k, 4) * 1000), de: round(val(k, 5) * 1e5),
			v: round(val(k, 13) * 100), time: val(k, 10), inner: k - i, cruise: val(i, 13)}
		for j := i; j <= k; j++ {
			r.clear[j-i] = clear(j)
			if j < k {
				r.at[j-i] = [3]float64{val(j, 2), val(j, 3), val(j, 4)}
			}
		}
		s.rows = append(s.rows, r)
		i = k + 1
	}
	s.have = copy(s.buf, s.buf[i*extMoveStride:n*extMoveStride]) / extMoveStride
	return s.rows, i, nil
}

func (s *moveSource) inside(word func(i, k int) uint32, val func(i, k int) float64, i, k int) bool {
	id := func(j int) uint32 {
		if v := int(word(j, 12)); v < len(s.stateIDs) {
			return s.stateIDs[v]
		}
		return 0
	}
	if k == i {
		return true
	}
	if !(val(k, 6) > 0) || val(k, 13) < 0 {
		return false
	}
	for j := i; j < k; j++ {
		if word(j, 1) != word(k, 1)|0x80 || word(j, 0) != word(k, 0) || word(j, 6) != word(k, 6) || word(j, 9) != word(k, 9) ||
			word(j, 11) != word(k, 11) || id(j) != id(k) || val(j, 10) != 0 || word(j, 13) != word(i, 13) || !(val(j, 13) > 0) {
			return false
		}
	}
	return true
}

func packMode(f io.ReadSeeker) (int, error) {
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return 0, err
	}
	s, err := openMoveSource(f)
	if err != nil {
		return 0, err
	}
	skip := int64(max(0, s.moves/2-movePackBlock/2))
	at := int64(movesHeaderMin) + int64(len(s.stateIDs))*32 + skip*extMoveStride
	if _, err := f.Seek(at, io.SeekStart); err != nil {
		return 0, err
	}
	s.r.Reset(f)
	s.left -= int(skip)
	rows, _, err := s.block(movePackBlock)
	if err != nil {
		return 0, err
	}
	best, fewest := 0, math.MaxInt
	tried := make([]moveRow, len(rows))
	m := newMovePacker(0, s.defs)
	for _, mode := range planModes {
		copy(tried, rows)
		for i := range tried {
			tried[i].twin = -1
		}
		m.mode, m.v, m.rows, m.missed, m.last = mode, tried[0].v, len(tried), 0, packPlan{}
		m.start()
		m.plan(tried, tried[0])
		m.motion(tried)
		if m.missed < fewest {
			best, fewest = mode, m.missed
		}
	}
	return best, nil
}

func (m *movePacker) encode(rows []moveRow) {
	from := m.prev
	for i := range rows {
		m.geometry(&rows[i])
	}
	m.plan(rows, from)
	m.motion(rows)
}

func packable(path string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	s, err := openMoveSource(f)
	if err != nil {
		return err
	}
	le := binary.LittleEndian
	limits := [15]float64{2: 1e4, 3: 1e4, 4: 1e4, 5: 5e3, 9: 1e6, 10: 5e4, 13: 1e5}
	for n := 0; s.left > 0; s.left -= n {
		n = min(s.left, movePackBlock)
		if _, err := io.ReadFull(s.r, s.buf[:n*extMoveStride]); err != nil {
			return fmt.Errorf("move stream moves: %w", err)
		}
		for b := s.buf[:n*extMoveStride]; len(b) > 0; b = b[extMoveStride:] {
			for _, k := range [...]int{2, 3, 4, 5, 9, 10, 13} {
				if !(math.Abs(float(le.Uint32(b[k*4:]))) < limits[k]) {
					return errUnpackable
				}
			}
			if v := float(le.Uint32(b[56:])); v == v && !(math.Abs(v) < 1e5) || le.Uint32(b) >= 1<<29 || le.Uint32(b[44:]) >= 1<<29 {
				return errUnpackable
			}
		}
	}
	return nil
}

func encodeMovePack(src io.Reader, dst io.Writer, flush func() error) error {
	f, ok := src.(io.ReadSeeker)
	if !ok {
		return errUnpackable
	}
	mode, err := packMode(f)
	if err != nil {
		return err
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return err
	}
	s, err := openMoveSource(f)
	if err != nil {
		return err
	}
	le := binary.LittleEndian
	copy(s.head, movePackMagic)
	le.PutUint32(s.head[40:], uint32(len(s.defs)))
	le.PutUint32(s.head[56:], movePackBlock)
	le.PutUint32(s.head[60:], uint32(mode))
	if err := writeAll(dst, s.head); err != nil {
		return err
	}
	m := newMovePacker(mode, s.defs)
	frame := func(a, b int) error {
		body := m.finish()
		head := le.AppendUint32(le.AppendUint32(le.AppendUint32(nil, uint32(a)), uint32(b)), uint32(len(body)))
		if err := writeAll(dst, append(head, body...)); err != nil {
			return err
		}
		m.start()
		return flush()
	}
	for k, done := 0, 0; done < s.moves; k++ {
		rows, n, err := s.block(int(transferBlockSize(k)))
		if err != nil {
			return err
		}
		m.encode(rows)
		if err := frame(n, len(rows)); err != nil {
			return err
		}
		done += n
	}
	return m.tail(s, frame)
}

func (m *movePacker) tail(s *moveSource, frame func(a, b int) error) error {
	c, le := &m.ctx, binary.LittleEndian
	table := make([]byte, s.layers*16+s.meta)
	if _, err := io.ReadFull(s.r, table); err != nil {
		return fmt.Errorf("move stream layers: %w", err)
	}
	id, first, z := 0, 0, 0
	for i := 0; i < s.layers; i++ {
		l := table[i*16:]
		nid, nfirst := int(le.Uint32(l)), int(le.Uint64(l[4:]))
		m.num(c.layerID, nid-id)
		m.num(c.layerFirst, nfirst-first)
		v := le.Uint32(l[12:])
		n, whole := packWhole(v, 1e6, 1)
		if m.flag(c.layerWhole, whole) {
			m.num(c.layerZ, n-z)
			z = n
		} else {
			m.raw(32, v)
		}
		id, first = nid, nfirst
	}
	for _, b := range table[s.layers*16:] {
		m.tree(c.meta, 8, int(b))
	}
	return frame(s.layers, s.meta)
}
