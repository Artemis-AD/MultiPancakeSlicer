.intel_syntax noprefix
.section .rodata
.p2align 3
.Lone:
    .double 1.0
.Lsign:
    .quad 0x8000000000000000
.Linfinity:
    .quad 0x7ff0000000000000
.Lambiguous:
    .quad 0x7ff8000000000000
.Lopposing:
    .double -0.85

.text
.macro function name
.globl \name
.hidden \name
.type \name,@function
.p2align 5
\name:
.endm

.macro reduce_min
    vextractf64x4 ymm19,zmm18,1
    vminpd ymm18,ymm18,ymm19
    vextractf64x2 xmm19,ymm18,1
    vminpd xmm18,xmm18,xmm19
    vunpckhpd xmm19,xmm18,xmm18
    vminsd xmm18,xmm18,xmm19
.endm

.macro project
    vmovapd zmm6,[rax+64]
    vmovapd zmm7,[rax+192]
    vmovapd zmm8,[rax]
    vmovapd zmm9,[rax+128]
    vsubpd zmm10,zmm9,zmm8
    vsubpd zmm11,zmm7,zmm6
    vsubpd zmm12,zmm0,zmm8
    vsubpd zmm13,zmm1,zmm6
    vmulpd zmm14,zmm10,zmm10
    vmulpd zmm15,zmm11,zmm11
    vaddpd zmm14,zmm14,zmm15
    vmulpd zmm16,zmm10,zmm12
    vmulpd zmm17,zmm11,zmm13
    vaddpd zmm16,zmm16,zmm17
    vcmpneqpd k2,zmm14,zmm5
    vdivpd zmm16{k2}{z},zmm16,zmm14
.endm

.macro squared
    vmaxpd zmm16,zmm16,zmm5
    vcmpgepd k2,zmm16,[rip+.Lone]{1to8}
    vmulpd zmm15,zmm10,zmm16
    vmulpd zmm17,zmm11,zmm16
    vsubpd zmm15,zmm12,zmm15
    vsubpd zmm17,zmm13,zmm17
    vsubpd zmm15{k2},zmm0,zmm9
    vsubpd zmm17{k2},zmm1,zmm7
    vmulpd zmm15,zmm15,zmm15
    vmulpd zmm17,zmm17,zmm17
    vaddpd zmm18,zmm15,zmm17
.endm

function pancake_seam_distance
    vbroadcastsd zmm0,xmm0
    vbroadcastsd zmm1,xmm1
    vbroadcastsd zmm2,[rip+.Lone]
    vsubpd zmm3,zmm0,zmm2
    vaddpd zmm4,zmm0,zmm2
    vxorpd xmm5,xmm5,xmm5
    kxorw k6,k6,k6
    kxorw k7,k7,k7
.p2align 5
.Lslab:
    vcmpltpd k1,zmm1,[rsi+128]
    vcmpltpd k2,zmm1,[rsi+192]
    vcmpltpd k3,zmm4,[rsi]
    vcmplepd k4,zmm3,[rsi+64]
    kxorw k1,k1,k2
    kandnw k5,k3,k4
    kandw k2,k1,k3
    kxorw k6,k6,k1
    kxorw k7,k7,k2
    kmovw ecx,k5
    test ecx,ecx
    jz .Lnext_slab
.Lchain:
    bsf eax,ecx
    mov eax,[rsi+rax*4+256]
    shl rax,8
    add rax,rdi
    project
    vcmpltpd k1,zmm1,zmm6
    vcmpltpd k2,zmm1,zmm7
    kxorw k1,k1,k2
    kortestw k1,k1
    jz .Lproject
    vminpd zmm18,zmm8,zmm9
    vmaxpd zmm19,zmm8,zmm9
    vcmpltpd k3{k1},zmm0,zmm18
    vcmplepd k4{k1},zmm0,zmm19
    kandnw k4,k3,k4
    kortestw k4,k4
    jz .Lcrossings
    vdivpd zmm20{k4}{z},zmm13,zmm11
    vmulpd zmm20,zmm20,zmm10
    vaddpd zmm20,zmm20,zmm8
    vcmpeqpd k2{k4},zmm0,zmm20
    kortestw k2,k2
    jnz .Lboundary
    vcmpltpd k2{k4},zmm0,zmm20
    korw k3,k3,k2
.Lcrossings:
    kxorw k7,k7,k3
.Lproject:
    squared
    vminpd zmm2,zmm2,zmm18
    lea eax,[rcx-1]
    and ecx,eax
    jnz .Lchain
.Lnext_slab:
    add rsi,320
    cmp rsi,rdx
    jb .Lslab
    kmovw eax,k6
    test al,al
    jnp .Lmiss
    vmovapd zmm18,zmm2
    reduce_min
    vsqrtsd xmm0,xmm18,xmm18
    kmovw eax,k7
    test al,al
    jp .Lreturn
    vmovq xmm3,[rip+.Lsign]
    vxorpd xmm0,xmm0,xmm3
.Lreturn:
    vzeroupper
    ret
.Lmiss:
    vmovsd xmm0,[rip+.Lambiguous]
    jmp .Lreturn
.Lboundary:
    vxorpd xmm0,xmm0,xmm0
    jmp .Lreturn
.size pancake_seam_distance,.-pancake_seam_distance

.macro traverse nearest
    vbroadcastsd zmm0,xmm0
    vbroadcastsd zmm1,xmm1
    vxorpd xmm5,xmm5,xmm5
    xor r8d,r8d
    xor eax,eax
.p2align 4
.Lvisit\@:
    test eax,eax
    js .Lleaf\@
    lea rax,[rax+rax*4]
    shl rax,6
    add rax,rsi
    vmovapd zmm6,[rax]
    vmovapd zmm7,[rax+128]
    vsubpd zmm8,zmm0,[rax+64]
    vsubpd zmm9,zmm1,[rax+192]
    vsubpd zmm6,zmm6,zmm0
    vsubpd zmm7,zmm7,zmm1
    vmaxpd zmm6,zmm6,zmm8
    vmaxpd zmm7,zmm7,zmm9
    vmaxpd zmm6,zmm6,zmm5
    vmaxpd zmm7,zmm7,zmm5
    vmulpd zmm6,zmm6,zmm6
    vmulpd zmm7,zmm7,zmm7
    vaddpd zmm17,zmm6,zmm7
    vcmpltpd k1,zmm17,zmm2
    kmovw edx,k1
    test edx,edx
    jz .Lpop\@
    bsf ecx,edx
    lea r9d,[rdx-1]
    test edx,r9d
    jz .Lsingle\@
.if \nearest
    vmovapd zmm18,zmm17
    reduce_min
    vbroadcastsd zmm18,xmm18
    vcmpeqpd k2,zmm18,zmm17
    kmovw ecx,k2
    bsf ecx,ecx
.endif
    btr edx,ecx
    kmovw k1,edx
    vmovdqu32 ymm6,[rax+256]
    vpcompressd [rsp+r8*4]{k1},ymm6
.if \nearest
    vcompresspd [rsp+r8*8+384]{k1},zmm17
.endif
    popcnt edx,edx
    add r8d,edx
.Lsingle\@:
    mov eax,[rax+rcx*4+256]
    jmp .Lvisit\@
.Lleaf\@:
    not eax
    shl rax,8
    add rax,rdi
    project
    squared
.if \nearest
    reduce_min
    vminsd xmm2,xmm2,xmm18
    vbroadcastsd zmm2,xmm2
.else
    vcmpltpd k1,zmm18,zmm2
    vcmpneqpd k2{k1},zmm14,zmm5
    kortestw k2,k2
    jz .Lpop\@
    vsqrtpd zmm14,zmm14
    vdivpd zmm10{k2}{z},zmm10,zmm14
    vdivpd zmm11{k2}{z},zmm11,zmm14
    vmulpd zmm12,zmm12,zmm11
    vmulpd zmm13,zmm13,zmm10
    vsubpd zmm12,zmm12,zmm13
    vcmplepd k3{k2},zmm12,zmm5
    vcmpgtpd k4{k2},zmm12,zmm4
    vsqrtpd zmm18,zmm18
    vcmplepd k3{k3},zmm18,zmm3
    kandnw k4,k3,k4
    kmovw ecx,k3
    kmovw edx,k4
    popcnt ecx,ecx
    popcnt edx,edx
    lea eax,[r10+rcx]
    cmp eax,16
    ja .Lspill
    lea eax,[r11+rdx]
    cmp eax,16
    ja .Lspill
    vcompresspd [rsp+r10*8+384]{k3},zmm10
    vcompresspd [rsp+r10*8+512]{k3},zmm11
    vcompresspd [rsp+r11*8+640]{k4},zmm10
    vcompresspd [rsp+r11*8+768]{k4},zmm11
    add r10d,ecx
    add r11d,edx
.endif
.Lpop\@:
    test r8d,r8d
    jz .Ldone\@
    dec r8d
.if \nearest
    vucomisd xmm2,[rsp+r8*8+384]
    jbe .Lpop\@
.endif
    mov eax,[rsp+r8*4]
    jmp .Lvisit\@
.Ldone\@:
.endm

function pancake_seam_nearest
    sub rsp,1152
    vbroadcastsd zmm2,[rip+.Linfinity]
    traverse 1
    vsqrtsd xmm0,xmm2,xmm2
    add rsp,1152
    vzeroupper
    ret
.size pancake_seam_nearest,.-pancake_seam_nearest

function pancake_seam_within
    sub rsp,896
    vbroadcastsd zmm2,xmm2
    vbroadcastsd zmm3,xmm3
    vbroadcastsd zmm4,xmm4
    xor r10d,r10d
    xor r11d,r11d
    traverse 0
    xor eax,eax
    test r11d,r11d
    jz .Lgap_done
    test r10d,r10d
    jz .Lgap_done
    mov ecx,-1
    bzhi ecx,ecx,r10d
    kmovw k1,ecx
    shr ecx,8
    kmovw k2,ecx
    vmovupd zmm6{k1}{z},[rsp+384]
    vmovupd zmm7{k1}{z},[rsp+512]
    vmovupd zmm8{k2}{z},[rsp+448]
    vmovupd zmm9{k2}{z},[rsp+576]
    vbroadcastsd zmm4,[rip+.Lopposing]
.Lcompare:
    dec r11d
    vbroadcastsd zmm10,[rsp+r11*8+640]
    vbroadcastsd zmm11,[rsp+r11*8+768]
    vmulpd zmm12,zmm6,zmm10
    vmulpd zmm13,zmm7,zmm11
    vmulpd zmm14,zmm8,zmm10
    vmulpd zmm15,zmm9,zmm11
    vaddpd zmm12,zmm12,zmm13
    vaddpd zmm14,zmm14,zmm15
    vminpd zmm12,zmm12,zmm14
    vcmpltpd k1,zmm12,zmm4
    kortestw k1,k1
    jnz .Lfound
    test r11d,r11d
    jnz .Lcompare
.Lgap_done:
    add rsp,896
    vzeroupper
    ret
.Lfound:
    mov eax,1
    jmp .Lgap_done
.Lspill:
    mov eax,-1
    jmp .Lgap_done
.size pancake_seam_within,.-pancake_seam_within

.section .note.GNU-stack,"",@progbits
