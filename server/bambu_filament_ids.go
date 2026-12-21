package main

import (
	"cmp"
	"encoding/json"
	"log"
	"os"
	"path/filepath"

	"github.com/OrcaSlicer/OrcaSlicer/server/resolve"
)

func loadBambuFilamentIDs(resources string) map[string]string {
	ids := map[string]string{}
	var doc struct {
		Filaments map[string]struct {
			BambuID string `json:"bambu_id"`
		} `json:"filaments"`
	}
	raw, err := os.ReadFile(filepath.Join(resources, "printers", "bambu_filament_ids.json"))
	if err == nil {
		err = json.Unmarshal(raw, &doc)
	}
	if err != nil {
		log.Printf("bambu filament ids: %v", err)
	}
	for id, row := range doc.Filaments {
		ids[id] = row.BambuID
	}
	return ids
}

func (s *Server) bambuFilamentID(id string) string { return cmp.Or(s.bambuIDs[id], id) }

func (s *Server) matchedFilament(lib *resolve.Library, printerID, trayID string) *string {
	printer := lib.Printers[printerID]
	if trayID == "" || printer == nil || len(printer.Nozzles) == 0 {
		return nil
	}
	var best *resolve.Filament
	for _, f := range lib.Filaments {
		if !f.Live() || f.Product == "" {
			continue
		}
		preset := s.catalog.Resolve("filaments", f.Product, printer.Nozzles[0].Variant)
		if preset == nil || preset.FilamentID == "" || preset.FilamentID != trayID && s.bambuFilamentID(preset.FilamentID) != trayID {
			continue
		}
		if best == nil || cmp.Or(cmp.Compare(f.Name, best.Name), cmp.Compare(f.ID, best.ID)) < 0 {
			best = f
		}
	}
	if best == nil {
		return nil
	}
	return &best.ID
}
