package main

import (
	"bufio"
	"bytes"
	"io"
	"net/http"
	"strconv"
	"sync"
)

const gcodeBlockLines = 1024

type gcodeIndex struct {
	size   int64
	starts []int64
	total  int
}

var gcodeIndexes = struct {
	sync.Mutex
	m map[string]*gcodeIndex
}{m: map[string]*gcodeIndex{}}

func indexGcode(path string, f io.Reader, size int64) (*gcodeIndex, error) {
	gcodeIndexes.Lock()
	ix := gcodeIndexes.m[path]
	gcodeIndexes.Unlock()
	if ix != nil && ix.size == size {
		return ix, nil
	}
	ix = &gcodeIndex{size: size, starts: []int64{0}, total: 1}
	buf := make([]byte, 256<<10)
	var base int64
	for {
		n, err := f.Read(buf)
		for off := 0; ; {
			i := bytes.IndexByte(buf[off:n], '\n')
			if i < 0 {
				break
			}
			off += i + 1
			if ix.total%gcodeBlockLines == 0 {
				ix.starts = append(ix.starts, base+int64(off))
			}
			ix.total++
		}
		base += int64(n)
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, err
		}
	}
	gcodeIndexes.Lock()
	if len(gcodeIndexes.m) >= 64 {
		clear(gcodeIndexes.m)
	}
	gcodeIndexes.m[path] = ix
	gcodeIndexes.Unlock()
	return ix, nil
}

func (s *Server) gcodeLines(w http.ResponseWriter, r *http.Request) {
	j := s.job(w, r)
	if j == nil {
		return
	}
	if (j.Request.Output != "gcode" && j.Request.Output != "gcode.3mf") || j.AwaitFinished(r.Context()) != StateDone {
		fail(w, 409, "no_finished_g_code")
		return
	}
	path := j.OutputPath("gcode")
	f, err := openStored(path)
	if err != nil {
		fail(w, 410, "sliced_file_has_expired")
		return
	}
	defer f.Close()
	packed, _ := f.(*packedFile)
	var ix *gcodeIndex
	total := 0
	if packed != nil {
		total = packed.lines[len(packed.lines)-1] + 1
	} else if ix, err = indexGcode(path, f, f.Size()); err != nil {
		fail(w, 500, "gcode_lines_internal", err.Error())
		return
	} else {
		total = ix.total
	}
	k, err := strconv.Atoi(r.URL.Query().Get("block"))
	if err != nil || k < 0 || k > (total-1)/gcodeBlockLines {
		fail(w, 404, "couldnt_find_g_code")
		return
	}
	text := io.Reader(f)
	if packed != nil {
		text, err = packed.fromLine(k * gcodeBlockLines)
	} else {
		_, err = f.Seek(ix.starts[k], io.SeekStart)
	}
	if err != nil {
		fail(w, 500, "gcode_lines_internal", err.Error())
		return
	}
	lines := make([]string, 0, min(gcodeBlockLines, total-k*gcodeBlockLines))
	sc := bufio.NewScanner(text)
	sc.Buffer(make([]byte, 64<<10), 16<<20)
	for len(lines) < cap(lines) && sc.Scan() {
		lines = append(lines, sc.Text())
	}
	for len(lines) < cap(lines) {
		lines = append(lines, "")
	}
	w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	writeJSON(w, 200, map[string]any{"total": total, "lines": lines})
}
