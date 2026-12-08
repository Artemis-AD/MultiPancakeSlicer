; LETTERLOOP AUTO UNLOAD BEGIN
; Insert after filament retraction/unload, before final parking and motor shutdown.
; Check this routine against your installed hardware and travel limits.
; Uses X30-220, Y0-250 and Z200-235 mm; sweep Z is clamped to at least 5 mm.
; Requires a slicer that supports max_layer_z and max() expressions.
M400
G90 ; absolute positioning
M140 S0 ; turn off bed heating before cooldown
;Cooldown Start

M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35
M190 S35

;Cooldown End
;============================  BENDING MOTION  ============================
; Six plate-bending cycles
G1 Z235 F12000          ; bend-up stroke #1
G1 Z200 F12000          ; bend-down stroke #1
G1 Z235 F12000          ; bend-up stroke #2
G1 Z200 F12000          ; bend-down stroke #2
G1 Z235 F12000          ; bend-up stroke #3
G1 Z200 F12000          ; bend-down stroke #3
G1 Z235 F12000          ; bend-up stroke #4
G1 Z200 F12000          ; bend-down stroke #4
G1 Z235 F12000          ; bend-up stroke #5
G1 Z200 F12000          ; bend-down stroke #5
G1 Z235 F12000          ; bend-up stroke #6
G1 Z200 F12000          ; bend-down stroke #6

;============================= PUSH SECTION =============================
; ---------- choose sweep height ----------
; Push mode: nozzle at max_layer_z - 10 mm, clamped to >= 5 mm above bed
G1 Z{max(max_layer_z - 10.0, 5.0)} F10000 ; push height, never below 5mm above bed
M400


; -------- central sweeps (two passes) --------
G1 X125 F3000          ; move to mid-X and start first sweep
G1 Y250 F3000          ; rear edge
G1 Y0   F3000          ; front edge
G1 Y250 F3000          ; rear edge, second sweep
G1 Y0   F3000          ; front edge


; -------- extended right-to-left rake --------
; Start at far right (X220), sweep back to front, then step leftward 30 mm each pass
G1 Y250 F3000
G1 X220 F3000
G1 Y0   F3000

G1 Y250 F3000
G1 X190 F3000
G1 Y0   F3000

G1 Y250 F3000
G1 X160 F3000
G1 Y0   F3000

G1 Y250 F3000
G1 X130 F3000
G1 Y0   F3000

G1 Y250 F3000
G1 X100 F3000
G1 Y0   F3000

G1 Y250 F3000
G1 X70  F3000
G1 Y0   F3000

G1 Y250 F3000
G1 X30  F3000          ; last pass
G1 Y0   F3000          ; finish at front edge on X30

; ---------- choose sweep height ----------

G1 Y250 F3000
M400
G1 X220 F3000
M400

G1 Z{max(max_layer_z - 10.0, 5.0)} F12000 ; lift to push height, never below 5mm above bed

M400 ; wait for Z move to finish

; -------- extended right-to-left rake --------
; Start at far right (X220), sweep back to front, then step leftward 30 mm each pass
G1 Y250 F12000
G1 X220 F12000
G1 Y0   F12000

G1 Y250 F12000
G1 X190 F12000
G1 Y0   F12000

G1 Y250 F12000
G1 X160 F12000
G1 Y0   F12000

G1 Y250 F12000
G1 X130 F12000
G1 Y0   F12000

G1 Y250 F12000
G1 X100 F12000
G1 Y0   F12000

G1 Y250 F12000
G1 X70  F12000
G1 Y0   F12000

G1 Y250 F12000
G1 X30  F12000          ; last pass
G1 Y0   F12000          ; finish at front edge on X30
M400 ; finish unloading before resuming your end code
; LETTERLOOP AUTO UNLOAD END
