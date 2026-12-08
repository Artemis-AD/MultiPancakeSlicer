package main

import (
	"archive/zip"
	"bufio"
	"context"
	"crypto/md5"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"regexp"
	"slices"
	"strings"
)

const (
	maxPrintChainLoops = 99
	maxPrintChainBytes = 256 << 20
)

var printChainMember = regexp.MustCompile(`^Metadata/plate_[0-9]+\.(gcode(\.md5)?|json)$`)
var printChainGcode = regexp.MustCompile(`^Metadata/plate_[0-9]+\.gcode$`)
var printChainIdentityKeys = []string{"filament_type", "filament_colour", "filament_settings_id", "filament_map", "nozzle_diameter", "printer_model"}
var printChainExports = make(chan struct{}, 1)

type printChainSource struct {
	archive *zip.ReadCloser
	member  string
	open    func() (io.ReadCloser, error)
}

func openPrintChainSource(job *Job) (printChainSource, error) {
	path := job.OutputPath(job.Request.Output)
	if job.Request.Output == "gcode" {
		return printChainSource{open: func() (io.ReadCloser, error) { return os.Open(path) }}, nil
	}
	archive, err := zip.OpenReader(path)
	if err != nil {
		return printChainSource{}, err
	}
	var plate *zip.File
	for _, file := range archive.File {
		if printChainGcode.MatchString(file.Name) {
			if plate != nil {
				archive.Close()
				return printChainSource{}, errors.New("expected a single sliced plate in each job")
			}
			plate = file
		}
	}
	if plate == nil {
		archive.Close()
		return printChainSource{}, errors.New("the sliced archive has no plate G-code")
	}
	return printChainSource{archive: archive, member: plate.Name, open: plate.Open}, nil
}

func inspectPrintChain(ctx context.Context, src printChainSource) ([]string, int64, error) {
	file, err := src.open()
	if err != nil {
		return nil, 0, err
	}
	defer file.Close()
	r := &io.LimitedReader{R: file, N: maxPrintChainBytes + 1}
	scan := bufio.NewScanner(r)
	scan.Buffer(make([]byte, 64<<10), 2<<20)
	var began, ended int
	inConfig := false
	identity := make([]string, len(printChainIdentityKeys))
	for scan.Scan() {
		if err := ctx.Err(); err != nil {
			return nil, 0, err
		}
		line := strings.TrimSpace(scan.Text())
		switch line {
		case "; CONFIG_BLOCK_START":
			inConfig = true
		case "; CONFIG_BLOCK_END":
			inConfig = false
		case "; LETTERLOOP AUTO UNLOAD BEGIN":
			if !inConfig {
				began++
			}
		case "; LETTERLOOP AUTO UNLOAD END":
			if !inConfig && began == 1 {
				ended++
			}
		default:
			if inConfig && strings.HasPrefix(line, ";") {
				key, value, ok := strings.Cut(strings.TrimSpace(line[1:]), "=")
				if i := slices.Index(printChainIdentityKeys, strings.TrimSpace(key)); ok && i >= 0 {
					identity[i] = strings.TrimSpace(value)
				}
			}
		}
	}
	if err := scan.Err(); err != nil {
		return nil, 0, err
	}
	if r.N == 0 {
		return nil, 0, errors.New("the plate exceeds the 256 MB PrintChain limit")
	}
	if began != 1 || ended != 1 {
		return nil, 0, errors.New("slice each plate with a complete Auto unload G-code block before exporting a PrintChain")
	}
	return identity, maxPrintChainBytes + 1 - r.N, nil
}

func writePrintChainLoops(ctx context.Context, out io.Writer, sources []printChainSource, repeats int) error {
	total := len(sources) * repeats
	for i := range total {
		if err := ctx.Err(); err != nil {
			return err
		}
		if _, err := fmt.Fprintf(out, "; === LOOP %d OF %d ===\n", i+1, total); err != nil {
			return err
		}
		body, err := sources[i%len(sources)].open()
		if err != nil {
			return err
		}
		err = copyPrintChainBody(ctx, out, body)
		body.Close()
		if err != nil {
			return err
		}
		if i+1 < total {
			if _, err := fmt.Fprintf(out, "; === END OF LOOP %d ===\n; Preparing for next loop...\nG4 S2 ; brief pause between loops\n\n\n", i+1); err != nil {
				return err
			}
		}
	}
	return nil
}

func copyPrintChainBody(ctx context.Context, out io.Writer, body io.Reader) error {
	buf := make([]byte, 64<<10)
	var last byte
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		n, err := body.Read(buf)
		if n > 0 {
			last = buf[n-1]
			if _, werr := out.Write(buf[:n]); werr != nil {
				return werr
			}
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}
	}
	if last != '\n' {
		_, err := io.WriteString(out, "\n")
		return err
	}
	return nil
}

func writePrintChain(ctx context.Context, out io.Writer, sources []printChainSource, repeats int) error {
	first := sources[0]
	if first.archive == nil {
		return writePrintChainLoops(ctx, out, sources, repeats)
	}
	archive := zip.NewWriter(out)
	if err := archive.SetComment(first.archive.Comment); err != nil {
		return err
	}
	plate, err := archive.Create(first.member)
	if err != nil {
		return err
	}
	digest := md5.New()
	if err := writePrintChainLoops(ctx, io.MultiWriter(plate, digest), sources, repeats); err != nil {
		return err
	}
	checksum, err := archive.Create(first.member + ".md5")
	if err != nil {
		return err
	}
	if _, err := fmt.Fprintf(checksum, "%x", digest.Sum(nil)); err != nil {
		return err
	}
	plateJSON := strings.TrimSuffix(first.member, ".gcode") + ".json"
	for _, file := range first.archive.File {
		if err := ctx.Err(); err != nil {
			return err
		}
		if printChainMember.MatchString(file.Name) && file.Name != plateJSON {
			continue
		}
		if err := archive.Copy(file); err != nil {
			return err
		}
	}
	return archive.Close()
}

func (s *Server) exportPrintChain(w http.ResponseWriter, r *http.Request) {
	var request struct {
		Jobs         []string `json:"jobs"`
		Repeats      int      `json:"repeats"`
		TestedUnload bool     `json:"tested_unload"`
	}
	respond := func(status int, message string) {
		writeJSON(w, status, failure{Code: "print_chain_export", Error: message})
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10))
	if dec.Decode(&request) != nil || len(request.Jobs) == 0 || len(request.Jobs) > maxPrintChainLoops || request.Repeats < 1 || request.Repeats > maxPrintChainLoops/len(request.Jobs) || len(request.Jobs)*request.Repeats < 2 {
		respond(400, "A PrintChain needs 2 to 99 total loops.")
		return
	}
	if !request.TestedUnload {
		respond(400, "Confirm that Auto unload has been tested on this printer before chaining prints.")
		return
	}
	select {
	case printChainExports <- struct{}{}:
		defer func() { <-printChainExports }()
	default:
		respond(409, "Another PrintChain is exporting. Try again once it finishes.")
		return
	}
	jobs := make([]*Job, 0, len(request.Jobs))
	for _, id := range request.Jobs {
		job := s.jobs.Get(id)
		if job == nil || !s.ownsJob(r, job) {
			respond(404, "A slice is unavailable. Slice the plates again.")
			return
		}
		if job.State() != StateDone || job.curveRefusal() != "" || !previewableRequest(job.Request) || (job.Request.Output != "gcode.3mf" && job.Request.Output != "gcode") {
			respond(409, "Every plate needs a completed, exportable G-code slice.")
			return
		}
		if len(jobs) > 0 && (job.Request.Output != jobs[0].Request.Output || job.Request.Printer != jobs[0].Request.Printer) {
			respond(400, "Every plate must be sliced for the same printer and output format.")
			return
		}
		jobs = append(jobs, job)
	}
	if len(jobs) > 1 && jobs[0].Request.Output != "gcode.3mf" {
		respond(400, "Multiple plates require Bambu sliced 3MF files.")
		return
	}
	sources := make([]printChainSource, 0, len(jobs))
	var reference []string
	var expanded int64
	for i, job := range jobs {
		source, err := openPrintChainSource(job)
		if err != nil {
			respond(409, fmt.Sprintf("Plate %d: %s.", i+1, err))
			return
		}
		if source.archive != nil {
			defer source.archive.Close()
		}
		identity, size, err := inspectPrintChain(r.Context(), source)
		if err != nil {
			respond(409, fmt.Sprintf("Plate %d: %s.", i+1, err))
			return
		}
		if len(jobs) > 1 && (identity[0] == "" || identity[4] == "" || identity[5] == "" || (i > 0 && !slices.Equal(identity, reference))) {
			respond(409, fmt.Sprintf("Plate %d must match the first plate's filament, slot mapping, nozzle and printer.", i+1))
			return
		}
		reference = identity
		expanded += (size + 160) * int64(request.Repeats)
		if expanded > maxPrintChainBytes {
			respond(413, "The expanded PrintChain exceeds 256 MB. Reduce the loop count.")
			return
		}
		sources = append(sources, source)
	}
	file, err := os.CreateTemp("", "pancake-print-chain-*")
	if err != nil {
		respond(500, "Couldn't create the PrintChain export.")
		return
	}
	defer os.Remove(file.Name())
	defer file.Close()
	if err := writePrintChain(r.Context(), file, sources, request.Repeats); err != nil {
		respond(500, "Couldn't write the PrintChain export. Slice the plates again and retry.")
		return
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		respond(500, "Couldn't open the completed PrintChain export.")
		return
	}
	name := "PC_" + strings.TrimPrefix(jobs[0].DownloadName(), "PC_")
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": name}))
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Cache-Control", "no-store")
	io.Copy(w, file)
}
