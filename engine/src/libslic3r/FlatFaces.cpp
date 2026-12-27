#include "FlatFaces.hpp"

#include "Layer.hpp"
#include "Model.hpp"
#include "Print.hpp"
#include "PrintConfig.hpp"
#include "TriangleMesh.hpp"
#include "libslic3r.h"

#include <algorithm>
#include <cmath>
#include <limits>
#include <vector>

#include <tbb/parallel_for.h>

namespace Slic3r {

void settle_flat_faces(PrintObject &object)
{
    if (object.print()->config().belt_printer.value)
        return;
    constexpr float Reach = 0.002f, MinArea = 1.f;
    struct Face { float lo, hi, area; bool up; };
    std::vector<Face> faces;
    float top = 0.f;
    for (const ModelVolume *volume : object.model_object()->volumes) {
        if (!volume->is_model_part() && !volume->is_negative_volume())
            continue;
        const Transform3f trafo = (object.trafo_centered() * volume->get_matrix()).cast<float>();
        const indexed_triangle_set &its = volume->mesh().its;
        const size_t count = its.indices.size();
        struct Found { std::vector<Face> faces; float top = 0.f; };
        std::vector<Found> pieces(std::clamp<size_t>(count / 16384, 1, 32));
        tbb::parallel_for(size_t(0), pieces.size(), [&](size_t piece) {
            for (size_t i = count * piece / pieces.size(); i < count * (piece + 1) / pieces.size(); ++i) {
                const stl_triangle_vertex_indices &f = its.indices[i];
                const Vec3f a = trafo * its.vertices[f[0]], b = trafo * its.vertices[f[1]], c = trafo * its.vertices[f[2]];
                const float lo = std::min({ a.z(), b.z(), c.z() }), hi = std::max({ a.z(), b.z(), c.z() });
                pieces[piece].top = std::max(pieces[piece].top, hi);
                if (hi - lo < 2.f * Reach)
                    if (const Vec3f n = (b - a).cross(c - a); std::abs(n.z()) > 0.9999f * n.norm())
                        pieces[piece].faces.push_back({ lo, hi, 0.5f * n.norm(), n.z() > 0.f });
            }
        });
        for (const Found &found : pieces) {
            faces.insert(faces.end(), found.faces.begin(), found.faces.end());
            if (volume->is_model_part())
                top = std::max(top, found.top);
        }
    }
    std::sort(faces.begin(), faces.end(), [](const Face &a, const Face &b) { return a.lo < b.lo; });
    for (Layer *layer : object.layers()) {
        const float z  = float(layer->slice_z);
        float       lo = std::numeric_limits<float>::max(), hi = -lo;
        float       below[2] = { 0.f, 0.f }, above[2] = { 0.f, 0.f };
        for (auto it = std::lower_bound(faces.begin(), faces.end(), z - 3.f * Reach, [](const Face &f, float v) { return f.lo < v; });
             it != faces.end() && it->lo <= z + Reach; ++it)
            if (it->hi >= z - Reach) {
                lo = std::min(lo, it->lo);
                hi = std::max(hi, it->hi);
                (it->lo + it->hi < 2.f * z ? below : above)[it->up] += it->area;
            }
        if (std::min(below[0], above[0]) + std::min(below[1], above[1]) + std::min(below[1], above[0]) < MinArea)
            continue;
        layer->slice_z = hi >= top || below[0] + below[1] > above[0] + above[1] ? hi + Reach : lo - Reach;
    }
}

} // namespace Slic3r
