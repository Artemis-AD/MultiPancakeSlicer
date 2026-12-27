#ifndef CLIPPER_WIDE_H
#define CLIPPER_WIDE_H

#if defined(PANCAKE_X86_ASM) && !defined(USINGZ)
#define CLIPPER2_LANES
#include <cstdlib>
#include <immintrin.h>

#define LANE_TARGET __attribute__((target("avx512f,avx512dq,avx512vl,bmi,bmi2,lzcnt,popcnt")))

static const bool use_lanes = __builtin_cpu_supports("avx512f") && __builtin_cpu_supports("avx512dq") &&
  __builtin_cpu_supports("avx512vl") && __builtin_cpu_supports("bmi2") && !std::getenv("PANCAKE_DISABLE_CLIPPER_ASM");
#endif

#endif
