#if defined(__linux__) && defined(__x86_64__) && defined(__GNUC__)
.intel_syntax noprefix
.section .rodata
.Lone:
    .double 1.0
.Lsign:
    .quad 0x8000000000000000
.text
.globl pancake_thread_distance
.hidden pancake_thread_distance
.type pancake_thread_distance,@function
.p2align 5
pancake_thread_distance:
    vbroadcastsd zmm0,xmm0
    vbroadcastsd zmm1,xmm1
    vbroadcastsd zmm2,[rip+.Lone]
    vsubsd xmm3,xmm0,xmm2
    vaddsd xmm4,xmm0,xmm2
    vxorpd xmm5,xmm5,xmm5
    kxorw k6,k6,k6
    kxorw k7,k7,k7
    lea rsi,[rdi+rsi*8]
.p2align 5
.Lblock:
    mov rax,[rdi]
    add rdi,8
    vcmpltsd k1,xmm1,[rax+272]
    vcmpltsd k2,xmm1,[rax+280]
    kxorw k1,k1,k2
    kxorw k6,k6,k1
    vucomisd xmm3,[rax+264]
    ja .Lnext
    vucomisd xmm4,[rax+256]
    jb .Lright

    vmovapd zmm6,[rax+64]
    vmovapd zmm7,[rax+192]
    vcmpltpd k1,zmm1,zmm6
    vcmpltpd k2,zmm1,zmm7
    kxorw k1,k1,k2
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
    vmaxpd zmm16,zmm16,zmm5
    vcmpgepd k2,zmm16,[rip+.Lone]{1to8}
    vmulpd zmm10,zmm10,zmm16
    vmulpd zmm11,zmm11,zmm16
    vsubpd zmm12,zmm12,zmm10
    vsubpd zmm13,zmm13,zmm11
    vsubpd zmm12{k2},zmm0,zmm9
    vsubpd zmm13{k2},zmm1,zmm7
    vmulpd zmm12,zmm12,zmm12
    vmulpd zmm13,zmm13,zmm13
    vaddpd zmm12,zmm12,zmm13
    vminpd zmm2,zmm2,zmm12
.Lnext:
    cmp rdi,rsi
    jb .Lblock
    kmovw eax,k6
    test al,al
    jnp .Lmiss
    vextractf64x4 ymm3,zmm2,1
    vminpd ymm2,ymm2,ymm3
    vextractf128 xmm3,ymm2,1
    vminpd xmm2,xmm2,xmm3
    vunpckhpd xmm3,xmm2,xmm2
    vminsd xmm2,xmm2,xmm3
    vsqrtsd xmm0,xmm2,xmm2
    kmovw eax,k7
    test al,al
    jp .Lreturn
    vmovq xmm3,[rip+.Lsign]
    vxorpd xmm0,xmm0,xmm3
.Lreturn:
    vzeroupper
    ret
.Lright:
    kxorw k7,k7,k1
    jmp .Lnext
.Lmiss:
    vmovsd xmm0,[rip+.Lone]
    vaddsd xmm0,xmm0,xmm0
    jmp .Lreturn
.Lboundary:
    vxorpd xmm0,xmm0,xmm0
    jmp .Lreturn
.size pancake_thread_distance,.-pancake_thread_distance
.section .note.GNU-stack,"",@progbits
#endif
