#pragma once
#include "HeadEnvelope.hpp"
#include "LayerFieldOpt.hpp"
#include "libslic3r/PrintConfig.hpp"

#include <admesh/stl.h>

namespace Slic3r::Nonplanar {

struct GrainParams
{
    NonplanarGrain      kind      = NonplanarGrain::Off;
    double              size      = 8.;
    double              strength  = 1.;
    int                 seed      = 1;
    double              base      = 0.;
    double              offset    = 0.;
    double              max_ratio = 1.5;
    double              slope_cap = 0.;
    double              inflation = 0.;
    const HeadEnvelope *head      = nullptr;
};

struct GrainReport
{
    int    knots     = 0;
    double size      = 0.;
    double applied   = 0.;
    double max_shift = 0.;
    double max_slope = 0.;
    double min_ratio = 1.;
    double max_ratio = 1.;
};

GrainReport bend_to_grain(StackLayerField &field, const indexed_triangle_set &mesh, const GrainParams &params);

}
