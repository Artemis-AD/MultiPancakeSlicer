package resolve

import (
	"encoding/json"
	"fmt"
	"strings"
)

func machineGcodeSetsProblem(p *Printer, allowed map[string]bool) *Problem {
	sets := p.MachineGcodeSets
	if sets == nil {
		return nil
	}
	invalid := func(message string, args ...any) *Problem {
		return problem("machine_gcode_sets", "%s: %s", p.Name, fmt.Sprintf(message, args...))
	}
	if err := ValidProfileName(sets.Active); err != nil {
		return invalid("Invalid active G-code set name. %s", err)
	}
	names := []string{sets.Active}
	for _, set := range sets.Inactive {
		if err := ValidProfileName(set.Name); err != nil {
			return invalid("Invalid G-code set name. %s", err)
		}
		for _, name := range names {
			if strings.EqualFold(name, set.Name) {
				return invalid("G-code set names must be unique.")
			}
		}
		names = append(names, set.Name)
		for key, value := range set.Values {
			if !strings.HasSuffix(key, "_gcode") || key == "emit_machine_limits_to_gcode" || !allowed[key] {
				return invalid("%s is not a machine G-code setting for this printer.", key)
			}
			var decoded any
			if json.Unmarshal(value, &decoded) != nil || !gcodeText(decoded) {
				return invalid("%s in %q must be G-code text.", key, set.Name)
			}
		}
	}
	for _, name := range names {
		if name == "Default" {
			return nil
		}
	}
	return invalid("The Default G-code set is missing.")
}

func gcodeText(raw any) bool {
	switch value := raw.(type) {
	case string:
		return true
	case []any:
		for _, item := range value {
			if _, ok := item.(string); !ok {
				return false
			}
		}
		return true
	default:
		return false
	}
}
