#include "ThreadSeams.hpp"

#include "libslic3r/AABBTreeLines.hpp"
#include "libslic3r/ExPolygon.hpp"
#include "libslic3r/Layer.hpp"
#include "libslic3r/Print.hpp"
#include "libslic3r/libslic3r.h"

#include <algorithm>
#include <cmath>
#include <limits>
#include <tuple>
#include <utility>
#include <vector>

#include <tbb/parallel_for.h>

#ifdef PANCAKE_X86_ASM
#include "libslic3r/asm/Dispatch.hpp"
#endif

namespace Slic3r::SeamPlacerImpl {

#if defined(PANCAKE_X86_ASM) && !defined(__FMA__)
namespace {

struct alignas(64) SegmentBlock {
    double ax[8], ay[8], bx[8], by[8];
    double min_x, max_x;
};

static_assert(offsetof(SegmentBlock, min_x) == 256 && offsetof(SegmentBlock, max_x) == 264);
extern "C" double pancake_thread_distance(const SegmentBlock *const *, size_t, double, double);
const bool use_thread_distance = avx512_enabled("PANCAKE_DISABLE_SEAMS_ASM");

class ThreadBands {
    std::vector<SegmentBlock> blocks;
    std::vector<std::vector<const SegmentBlock *>> bands;
    double bottom, scale;

    size_t band(double y) const
    {
        return size_t(std::clamp((y - bottom) * scale, 0., double(bands.size() - 1)));
    }

public:
    void build(const std::vector<Linef> &lines)
    {
        if (!use_thread_distance || lines.empty())
            return;
        bottom = lines.front().a.y();
        double top = bottom;
        for (const Linef &line : lines) {
            bottom = std::min({bottom, line.a.y(), line.b.y()});
            top = std::max({top, line.a.y(), line.b.y()});
        }
        scale = 255. / std::max(255., top - bottom);
        bands.resize(1 + size_t((top - bottom) * scale));
        blocks.resize((lines.size() + 7) / 8);
        size_t entries = 0;
        for (size_t i = 0; i < blocks.size(); ++i) {
            SegmentBlock &b = blocks[i];
            b.min_x = b.max_x = lines[8 * i].a.x();
            double low = lines[8 * i].a.y(), high = low;
            for (size_t k = 0; k < 8; ++k) {
                const size_t j = 8 * i + k;
                const Linef &line = lines[std::min(j, lines.size() - 1)];
                const Vec2d &a = j < lines.size() ? line.a : line.b;
                b.ax[k] = a.x();
                b.ay[k] = a.y();
                b.bx[k] = line.b.x();
                b.by[k] = line.b.y();
                b.min_x = std::min({b.min_x, a.x(), line.b.x()});
                b.max_x = std::max({b.max_x, a.x(), line.b.x()});
                low = std::min({low, a.y(), line.b.y()});
                high = std::max({high, a.y(), line.b.y()});
            }
            const size_t first = band(low - 1.), last = band(high + 1.);
            entries += last - first + 1;
            if (entries > 32 * blocks.size()) {
                bands.clear();
                blocks.clear();
                return;
            }
            for (size_t k = first; k <= last; ++k)
                bands[k].push_back(&b);
        }
    }

    double distance(const Vec2d &point, const AABBTreeLines::LinesDistancer<Linef> &outline, bool hole) const
    {
        if (!bands.empty()) {
            const auto &row = bands[band(point.y())];
            const double d = row.empty() ? 1. : pancake_thread_distance(row.data(), row.size(), point.x(), point.y());
            if (std::abs(d) < 1. || (hole ? d == -1. : d == 1.))
                return d;
            if (std::abs(d) == 1.)
                return std::copysign(outline.distance_from_lines<false>(point), d);
        }
        return outline.distance_from_lines<true>(point);
    }
};

}
#endif

void sink_seams_into_threads(const PrintObject &po, std::vector<PrintObjectSeamData::LayerSeams> &layers)
{
    struct Groove {
        Perimeter *perimeter;
        size_t seam_index;
        Vec3f seam;
        Vec2f center;
        float angle, depth, length;
        int layers_to_crest;
    };
    constexpr double reach = 6.;
    constexpr float shallowest = 0.2f;
    using Outlines = std::vector<AABBTreeLines::LinesDistancer<Linef>>;
    Outlines outsides(layers.size()), holes(layers.size());
#if defined(PANCAKE_X86_ASM) && !defined(__FMA__)
    std::vector<ThreadBands> outside_bands(layers.size()), hole_bands(layers.size());
#endif
    std::vector<std::vector<Groove>> grooves(layers.size());
    struct Ring {
        size_t start;
        Vec2f center;
        bool lobed;
    };
    std::vector<std::vector<Ring>> rings(layers.size());
    tbb::parallel_for(size_t(0), layers.size(), [&](size_t i) {
        const std::vector<SeamCandidate> &points = layers[i].points;
        for (const Perimeter &perimeter : layers[i].perimeters) {
            const size_t start = perimeter.start_index, count = perimeter.end_index - start;
            const Vec2f origin = points[start].position.head<2>();
            Vec2f center = Vec2f::Zero();
            float area = 0.f, length = 0.f;
            for (size_t k = 0; k < count; ++k) {
                const Vec2f a = points[start + k].position.head<2>() - origin, b = points[start + (k + 1) % count].position.head<2>() - origin;
                area += 0.5f * cross2(a, b);
                center += cross2(a, b) * (a + b) / 6.f;
                length += (b - a).norm();
            }
            if (length <= 0.f || 4.f * float(PI) * std::abs(area) < 0.8f * length * length)
                continue;
            center = origin + center / area;
            float least = std::numeric_limits<float>::max(), most = 0.f;
            for (size_t k = start; k < start + count; ++k) {
                const float radius = (points[k].position.head<2>() - center).norm();
                least = std::min(least, radius);
                most  = std::max(most, radius);
            }
            rings[i].push_back({ start, center, most - least > 0.1f });
        }
        std::sort(rings[i].begin(), rings[i].end(), [](const Ring &a, const Ring &b) { return a.center.x() < b.center.x(); });
    });
    std::vector<char> has_round(layers.size(), 0), wanted(layers.size(), 0);
    std::vector<std::vector<size_t>> threaded(layers.size());
    tbb::parallel_for(size_t(0), layers.size(), [&](size_t i) {
        const auto wanders = [&](const Ring &ring) {
            for (size_t j : { i - 1, i + 1 })
                if (j < layers.size())
                    for (auto other = std::lower_bound(rings[j].begin(), rings[j].end(), ring.center.x() - 1.f, [](const Ring &a, float x) { return a.center.x() < x; });
                         other != rings[j].end() && other->center.x() < ring.center.x() + 1.f; ++other)
                        if (const float shift = (other->center - ring.center).norm(); shift > 0.003f && shift < 1.f)
                            return true;
            return false;
        };
        for (const Ring &ring : rings[i])
            if (ring.lobed || wanders(ring))
                threaded[i].push_back(ring.start);
        std::sort(threaded[i].begin(), threaded[i].end());
        has_round[i] = !threaded[i].empty();
    });
    for (size_t i = 0; i < layers.size(); ++i)
        if (has_round[i]) {
            for (size_t j = i + 1; j-- > 0 && po.layers()[i]->print_z - po.layers()[j]->print_z < reach;)
                wanted[j] = 1;
            for (size_t j = i; j < layers.size() && po.layers()[j]->print_z - po.layers()[i]->print_z < reach; ++j)
                wanted[j] = 1;
        }
    if (std::find(has_round.begin(), has_round.end(), 1) == has_round.end())
        return;
    tbb::parallel_for(size_t(0), layers.size(), [&](size_t i) {
        if (!wanted[i])
            return;
        const LoadedLayer loaded(*po.layers()[i], Layer::Slices);
        ExPolygons outside, hole;
        for (const ExPolygon &island : po.layers()[i]->lslices) {
            outside.emplace_back(island.contour);
            for (const Polygon &polygon : island.holes)
                hole.emplace_back(polygon);
        }
        outsides[i] = AABBTreeLines::LinesDistancer<Linef>(to_unscaled_linesf(outside));
        holes[i] = AABBTreeLines::LinesDistancer<Linef>(to_unscaled_linesf(hole));
#if defined(PANCAKE_X86_ASM) && !defined(__FMA__)
        outside_bands[i].build(outsides[i].get_lines());
        hole_bands[i].build(holes[i].get_lines());
#endif
    });
    tbb::parallel_for(size_t(0), layers.size(), [&](size_t i) {
        if (!has_round[i])
            return;
        const std::vector<SeamCandidate> &points = layers[i].points;
        for (const size_t start : threaded[i]) {
            Perimeter &perimeter = points[start].perimeter;
            const size_t count = perimeter.end_index - start;
            auto at = [&](size_t k) -> const SeamCandidate & { return points[start + k % count]; };
            const Vec2f origin = at(0).position.head<2>();
            std::vector<float> walked{ 0.f };
            Vec2f center = Vec2f::Zero();
            float area = 0.f;
            bool painted = false;
            for (size_t k = 0; k < count; ++k) {
                const Vec2f a = at(k).position.head<2>() - origin, b = at(k + 1).position.head<2>() - origin;
                area += 0.5f * cross2(a, b);
                center += cross2(a, b) * (a + b) / 6.f;
                walked.push_back(walked.back() + (b - a).norm());
                painted |= at(k).type != EnforcedBlockedSeamPoint::Neutral;
            }
            const float length = walked.back();
            if (painted || perimeter.precise_seam_point)
                continue;
            center = origin + center / area;

            const Vec2d edge_point = at(0).position.head<2>().cast<double>();
            const bool is_hole = holes[i].distance_from_lines<false>(edge_point) < outsides[i].distance_from_lines<false>(edge_point);
            const Outlines &outlines = is_hole ? holes : outsides;
            auto bump = [&](const Vec2d &point, int step) {
                float peak = 0.f, back = 0.f;
                int layers_to_crest = 0;
                for (int j = int(i) + step; j >= 0 && j < int(layers.size()) && !outlines[j].get_lines().empty() && std::abs(po.layers()[j]->print_z - po.layers()[i]->print_z) < reach; j += step) {
#if defined(PANCAKE_X86_ASM) && !defined(__FMA__)
                    const double distance = (is_hole ? hole_bands : outside_bands)[j].distance(point, outlines[j], is_hole);
#else
                    const double distance = outlines[j].distance_from_lines<true>(point);
#endif
                    const float out = std::max(0.f, (is_hole ? 1.f : -1.f) * float(distance) - 0.5f * perimeter.flow_width);
                    if (out > peak + 0.02f) {
                        peak = out;
                        layers_to_crest = std::abs(j - int(i));
                    }
                    back = std::max(back, peak - out);
                }
                return std::make_pair(back, layers_to_crest);
            };
            const auto depth_at = [&](size_t k) {
                const Vec2d point = at(k).position.head<2>().cast<double>();
                return std::max(bump(point, 1), bump(point, -1));
            };
            const size_t stride = std::max<size_t>(1, count / 24);
            std::vector<float> depth(count, -1.f);
            std::vector<int> layers_to_crest(count);
            const auto measure = [&](size_t k) {
                std::tie(depth[k], layers_to_crest[k]) = depth_at(k);
            };
            bool grooved = false;
            for (size_t k = 0; k < count && !grooved; k += stride) {
                measure(k);
                grooved = depth[k] >= shallowest;
            }
            if (!grooved)
                continue;
            for (size_t k = 0; k < count; ++k)
                if (depth[k] < 0.f)
                    measure(k);
            const auto [crest, root] = std::minmax_element(depth.begin(), depth.end());
            if (*root < shallowest || *crest > 0.25f * *root)
                continue;

            const size_t first = crest - depth.begin();
            const float bottom = 0.9f * *root;
            auto along = [&](size_t k) { return walked[(first + k) % count] + (first + k >= count ? length : 0.f); };
            auto edge = [&](size_t k) {
                const float from = depth[(first + k - 1) % count], to = depth[(first + k) % count];
                return along(k - 1) + (along(k) - along(k - 1)) * (bottom - from) / (to - from);
            };
            for (size_t k = 1; k < count; ++k) {
                if (depth[(first + k) % count] < bottom)
                    continue;
                const float enter = edge(k);
                while (depth[(first + k) % count] >= bottom)
                    ++k;
                const float middle = std::fmod(0.5f * (enter + edge(k)), length);
                const size_t index = std::min(size_t(std::upper_bound(walked.begin(), walked.end(), middle) - walked.begin()), count) - 1;
                const Vec3f a = at(index).position, b = at(index + 1).position;
                const Vec3f seam = a + (b - a) * ((middle - walked[index]) / std::max(walked[index + 1] - walked[index], 1e-6f));
                const Vec2f arm = seam.head<2>() - center;
                grooves[i].push_back({ &perimeter, start + index, seam, center, std::atan2(arm.y(), arm.x()), *root, length, layers_to_crest[index] });
            }
        }
    });
    for (size_t i = 0; i < layers.size(); ++i)
        for (const Groove &lowest : grooves[i]) {
            std::vector<const Groove *> thread{ &lowest };
            float turn = 0.f, turned = 0.f;
            int layers_to_crest = lowest.layers_to_crest;
            for (size_t j = i + 1; j < layers.size(); ++j) {
                const Groove &last = *thread.back();
                const Groove *next = nullptr;
                float off = 0.f;
                for (const Groove &groove : grooves[j])
                    if ((groove.center - last.center).norm() < last.depth && std::abs(groove.length - last.length) < last.depth) {
                        const float miss = std::remainder(groove.angle - last.angle - turn, 2.f * float(PI));
                        if (next == nullptr || std::abs(miss) < std::abs(off)) {
                            next = &groove;
                            off = miss;
                        }
                    }
                const float step = turn + off;
                if (next == nullptr || std::abs(step) < 0.02f || (thread.size() > 1 && std::abs(off) > 0.03f + 0.25f * std::abs(turn)))
                    break;
                turn += off / float(thread.size());
                turned += std::abs(step);
                layers_to_crest = std::min(layers_to_crest, next->layers_to_crest);
                thread.push_back(next);
            }
            if (turned > float(PI) && std::abs(turn) * layers_to_crest < 1.5f * float(PI))
                for (const Groove *groove : thread) {
                    groove->perimeter->seam_index = groove->seam_index;
                    groove->perimeter->final_seam_position = groove->seam;
                    groove->perimeter->finalized = true;
                    groove->perimeter->in_thread = true;
                }
        }
}

} // namespace Slic3r::SeamPlacerImpl
