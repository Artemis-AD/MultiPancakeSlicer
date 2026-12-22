package main

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/crc32"
	"io"
	"math/bits"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/andybalholm/brotli"
	"github.com/andybalholm/brotli/matchfinder"
)

const (
	packSuffix  = ".br"
	packMagic   = "PSGC"
	packWindow  = 23
	packChunk   = 1 << packWindow
	packBlock   = 64 << 10
	packWorkers = 4
	packRow     = 12
	packFixed   = 16
)

var errPacked = errors.New("compressed file is damaged")

type storedInfo interface {
	Size() int64
	ModTime() time.Time
}

type storedFile interface {
	io.ReadSeekCloser
	io.ReaderAt
	storedInfo
}

type plainFile struct {
	*os.File
	storedInfo
}

func openStored(path string) (storedFile, error) {
	f, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		packed, packedErr := openPacked(path + packSuffix)
		if errors.Is(packedErr, os.ErrNotExist) {
			return nil, err
		}
		if packedErr != nil {
			return nil, packedErr
		}
		return packed, nil
	}
	if err != nil {
		return nil, err
	}
	st, err := f.Stat()
	if err != nil {
		f.Close()
		return nil, err
	}
	return plainFile{f, st}, nil
}

func storedSize(path string) (int64, error) {
	f, err := openStored(path)
	if err != nil {
		return 0, err
	}
	defer f.Close()
	return f.Size(), nil
}

func plainPath(path, dir string) (string, func(), error) {
	in, err := openStored(path)
	if err != nil {
		return "", nil, err
	}
	defer in.Close()
	if _, packed := in.(*packedFile); !packed {
		return path, func() {}, nil
	}
	out, err := os.CreateTemp(dir, "*-"+filepath.Base(path))
	if err != nil {
		return "", nil, err
	}
	_, err = io.Copy(out, in)
	if err = errors.Join(err, out.Close()); err != nil {
		os.Remove(out.Name())
		return "", nil, err
	}
	return out.Name(), func() { os.Remove(out.Name()) }, nil
}

type packer struct {
	finder  matchfinder.Bargain1
	encoder brotli.Encoder
	matches []matchfinder.Match
	block   [packBlock]byte
	out     []byte
	sum     uint32
	lines   uint32
	err     error
}

func (p *packer) pack(src io.ReaderAt, at, size int64) (err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("compress: %v", r)
		}
	}()
	p.finder.MaxDistance = packChunk - 16
	p.finder.Reset()
	p.encoder.Reset()
	p.encoder.Encode(nil, nil, nil, true)
	p.out, p.sum, p.lines = p.out[:0], 0, 0
	for end := at + size; at < end; {
		block := p.block[:min(packBlock, end-at)]
		if n, err := src.ReadAt(block, at); n < len(block) {
			return err
		}
		at += int64(len(block))
		p.matches = p.finder.FindMatches(p.matches[:0], block)
		p.out = p.encoder.Encode(p.out, block, p.matches, at == end)
		p.sum = crc32.Update(p.sum, crc32.IEEETable, block)
		p.lines += uint32(bytes.Count(block, []byte{'\n'}))
	}
	p.out = continueStream(p.out)
	return nil
}

func continueStream(b []byte) []byte {
	n := len(b) - 2
	v := uint32(binary.LittleEndian.Uint16(b[n:]))
	at := bits.Len32(v) - 2
	v = v&^(3<<at) | 6<<at
	return binary.LittleEndian.AppendUint32(b[:n], v)[:n+(at+6+7)/8]
}

func packHead(rows int) []byte {
	size := packFixed + packRow*rows
	width := 1
	if size > 256 {
		width = 2
	}
	head := binary.LittleEndian.AppendUint32(nil, uint32(1|(packWindow-17)<<1|3<<5|width<<8|(size-1)<<10))
	return append(head[:2+width], make([]byte, size)...)
}

func packFile(path string) error {
	in, err := os.Open(path)
	if err != nil {
		return err
	}
	defer in.Close()
	st, err := in.Stat()
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), filepath.Base(path)+packSuffix+".*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if err = pack(tmp, in, st.Size()); err == nil {
		err = verifyPacked(tmp)
	}
	if err == nil {
		err = tmp.Sync()
	}
	if err = errors.Join(err, tmp.Close(), in.Close()); err != nil {
		return err
	}
	if err := os.Rename(tmp.Name(), path+packSuffix); err != nil {
		return err
	}
	if err := os.Remove(path); err != nil {
		return errors.Join(err, os.Remove(path+packSuffix))
	}
	return nil
}

func pack(dst io.WriterAt, src io.ReaderAt, size int64) error {
	chunks := int((size + packChunk - 1) / packChunk)
	head := packHead(chunks)
	if chunks == 0 || len(head) > 1<<16 {
		return fmt.Errorf("cannot compress %d bytes", size)
	}
	le := binary.LittleEndian
	index := head[len(head)-packFixed-packRow*chunks:]
	copy(index, packMagic)
	le.PutUint64(index[4:], uint64(size))
	le.PutUint32(index[12:], packChunk)
	at := int64(len(head))
	packers := make([]packer, max(1, min(runtime.GOMAXPROCS(0), packWorkers, chunks)))
	for first := 0; first < chunks; first += len(packers) {
		round := packers[:min(len(packers), chunks-first)]
		var running sync.WaitGroup
		for i := range round {
			running.Add(1)
			go func() {
				defer running.Done()
				from := int64(first+i) * packChunk
				round[i].err = round[i].pack(src, from, min(packChunk, size-from))
			}()
		}
		running.Wait()
		for i := range round {
			p := &round[i]
			if p.err != nil {
				return p.err
			}
			if _, err := dst.WriteAt(p.out, at); err != nil {
				return err
			}
			row := index[packFixed+packRow*(first+i):]
			le.PutUint32(row, uint32(len(p.out)))
			le.PutUint32(row[4:], p.sum)
			le.PutUint32(row[8:], p.lines)
			at += int64(len(p.out))
		}
	}
	if _, err := dst.WriteAt([]byte{3}, at); err != nil {
		return err
	}
	_, err := dst.WriteAt(head, 0)
	return err
}

type packedFile struct {
	f           *os.File
	size, chunk int64
	wire        int64
	start       string
	starts      []int64
	sums        []uint32
	lines       []int
	modified    time.Time
	at          int64

	mu     sync.Mutex
	stream *brotli.Reader
	next   int64
	sum    uint32
}

func openPacked(path string) (*packedFile, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	p, err := readPacked(f)
	if err != nil {
		f.Close()
	}
	return p, err
}

func verifyPacked(f *os.File) error {
	p, err := readPacked(f)
	if err != nil {
		return err
	}
	defer p.release()
	_, err = io.Copy(io.Discard, p)
	return err
}

var packStreams = sync.Pool{New: func() any { return brotli.NewReader(nil) }}

func readPacked(f *os.File) (*packedFile, error) {
	p := &packedFile{f: f}
	if err := p.readIndex(); err != nil {
		return nil, err
	}
	p.stream = packStreams.Get().(*brotli.Reader)
	return p, nil
}

func (p *packedFile) release() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.stream != nil {
		packStreams.Put(p.stream)
		p.stream = nil
	}
}

func (p *packedFile) readIndex() error {
	st, err := p.f.Stat()
	if err != nil {
		return err
	}
	p.wire, p.modified = st.Size(), st.ModTime()
	le := binary.LittleEndian
	head := make([]byte, 4)
	if _, err := p.f.ReadAt(head, 0); err != nil {
		return errPacked
	}
	v := le.Uint32(head)
	width := int(v >> 8 & 3)
	size := int(v>>10&(1<<(8*width)-1)) + 1
	if v&0xf1 != 1|3<<5 || width < 1 || width > 2 || size < packFixed+packRow || (size-packFixed)%packRow != 0 {
		return errPacked
	}
	p.start = string([]byte{head[0], 0})
	index := make([]byte, size)
	if _, err := p.f.ReadAt(index, int64(2+width)); err != nil {
		return errPacked
	}
	rows := (size - packFixed) / packRow
	p.size, p.chunk = int64(le.Uint64(index[4:])), int64(le.Uint32(index[12:]))
	if string(index[:4]) != packMagic || p.chunk < 1 || p.size <= p.chunk*int64(rows-1) || p.size > p.chunk*int64(rows) {
		return errPacked
	}
	at := int64(2 + width + size)
	p.starts, p.lines = append(p.starts, at), append(p.lines, 0)
	for row := index[packFixed:]; len(row) > 0; row = row[packRow:] {
		at += int64(le.Uint32(row))
		p.starts, p.sums = append(p.starts, at), append(p.sums, le.Uint32(row[4:]))
		p.lines = append(p.lines, p.lines[len(p.lines)-1]+int(le.Uint32(row[8:])))
	}
	if at+1 != st.Size() {
		return errPacked
	}
	return nil
}

func (p *packedFile) Size() int64        { return p.size }
func (p *packedFile) ModTime() time.Time { return p.modified }

func (p *packedFile) Close() error {
	p.release()
	return p.f.Close()
}

func (p *packedFile) decode(b []byte) (int, error) {
	k := p.next / p.chunk
	if p.next%p.chunk == 0 {
		p.sum = 0
		p.stream.Reset(io.MultiReader(strings.NewReader(p.start), io.NewSectionReader(p.f, p.starts[k], p.starts[k+1]-p.starts[k])))
	}
	end := min((k+1)*p.chunk, p.size)
	n, err := p.stream.Read(b[:min(int64(len(b)), end-p.next)])
	p.sum = crc32.Update(p.sum, crc32.IEEETable, b[:n])
	p.next += int64(n)
	if p.next == end && p.sum != p.sums[k] || n == 0 && err != nil {
		p.next = k * p.chunk
		return 0, errPacked
	}
	return n, nil
}

func (p *packedFile) ReadAt(b []byte, off int64) (int, error) {
	if off < 0 {
		return 0, os.ErrInvalid
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.stream == nil {
		return 0, os.ErrClosed
	}
	if off >= p.size {
		return 0, io.EOF
	}
	if start := off / p.chunk * p.chunk; off < p.next || start > p.next {
		p.next = start
	}
	if p.next < off {
		skip := make([]byte, 32<<10)
		for p.next < off {
			if _, err := p.decode(skip[:min(int64(len(skip)), off-p.next)]); err != nil {
				return 0, err
			}
		}
	}
	n := 0
	for n < len(b) && p.next < p.size {
		k, err := p.decode(b[n:])
		if n += k; err != nil {
			return n, err
		}
	}
	if n < len(b) {
		return n, io.EOF
	}
	return n, nil
}

func (p *packedFile) Read(b []byte) (int, error) {
	n, err := p.ReadAt(b, p.at)
	p.at += int64(n)
	return n, err
}

func (p *packedFile) Seek(offset int64, whence int) (int64, error) {
	switch whence {
	case io.SeekCurrent:
		offset += p.at
	case io.SeekEnd:
		offset += p.size
	}
	if offset < 0 {
		return 0, os.ErrInvalid
	}
	p.at = offset
	return offset, nil
}

func (p *packedFile) fromLine(line int) (io.Reader, error) {
	k := 0
	for p.lines[k+1] < line {
		k++
	}
	r := bufio.NewReaderSize(io.NewSectionReader(p, int64(k)*p.chunk, p.size-int64(k)*p.chunk), 64<<10)
	for skip := line - p.lines[k]; skip > 0; {
		switch _, err := r.ReadSlice('\n'); err {
		case nil:
			skip--
		case bufio.ErrBufferFull:
		default:
			return nil, err
		}
	}
	return r, nil
}
