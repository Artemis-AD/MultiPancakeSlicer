#ifndef slic3r_WallContinuity_hpp_
#define slic3r_WallContinuity_hpp_

#include "../Point.hpp"
#if defined(PANCAKE_X86_ASM) && !defined(__FMA__)
#include "../PackedOutline.hpp"
#endif

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <limits>
#include <vector>

namespace Slic3r {

#if defined(PANCAKE_X86_ASM) && !defined(__FMA__)
struct WallGrid {
    const Vec2f *points;
    void *entries;
    const int32_t *heads;
    int32_t *below;
    uint32_t mask;
};

extern "C" void pancake_seam_touch(const Vec2f *, const Vec2f *, int32_t *, int32_t, const WallGrid *);
#endif

struct LayerWalls
{
    static constexpr float unlimited = std::numeric_limits<float>::infinity();

    std::vector<size_t>  starts;
    std::vector<float>   limits;
    std::vector<Vec2f>   points;
    std::vector<int32_t> below;
    std::vector<int32_t> above;

    int add_wall()
    {
        starts.emplace_back(points.size());
        limits.emplace_back(unlimited);
        return int(starts.size()) - 1;
    }

    void add_line(const Vec2f &from, const Vec2f &to, float length)
    {
        const int steps = std::max(1, int(std::ceil(length)));
        for (int i = 0; i < steps; ++i)
            points.emplace_back(from + (to - from) * ((i + 0.5f) / steps));
    }

    void add_arc(const Vec2f &from, const Vec2f &center, float length, bool ccw)
    {
        const Vec2f arm   = from - center;
        const float angle = (ccw ? 1.f : -1.f) * length / std::max(arm.norm(), 1e-4f);
        const int   steps = std::max(1, int(std::ceil(length)));
        for (int i = 0; i < steps; ++i)
            points.emplace_back(center + Eigen::Rotation2Df(angle * (i + 0.5f) / steps) * arm);
    }

    static void stack(LayerWalls &lower, LayerWalls &upper)
    {
        lower.connect(upper);
        lower.points.clear();
        lower.points.shrink_to_fit();
    }

    bool follow(const std::vector<int32_t> &touching, const LayerWalls &other, float ratio)
    {
        bool               changed = false;
        std::vector<float> near_limits;
        for (size_t wall = 0; wall < starts.size(); ++wall) {
            const size_t begin = starts[wall];
            const size_t end   = wall + 1 < starts.size() ? starts[wall + 1] : touching.size();
            if (begin >= end)
                continue;
            near_limits.clear();
            for (size_t i = begin; i < end; ++i)
                near_limits.emplace_back(touching[i] < 0 ? unlimited : other.limits[touching[i]]);
            const auto middle = near_limits.begin() + (near_limits.size() - 1) / 2;
            std::nth_element(near_limits.begin(), middle, near_limits.end());
            if (*middle * ratio < limits[wall]) {
                limits[wall] = *middle * ratio;
                changed      = true;
            }
        }
        return changed;
    }

private:
    void connect(LayerWalls &upper)
    {
        static constexpr float reach = 0.6f;
        above.assign(points.size(), -1);
        upper.below.assign(upper.points.size(), -1);
        if (points.empty() || upper.points.empty())
            return;

        size_t size = 16;
        while (size < 4 * upper.points.size())
            size *= 2;
        const auto cell = [](float v) { return int(std::floor(v / reach)); };
        const auto slot = [size](int x, int y) { return (size_t(x) * 0x9e3779b9u + size_t(y)) & (size - 1); };
        struct Entry {
            int x, y;
            int32_t wall, next;
            float nearest = reach * reach;
            int order = 0;
        };
        std::vector<int32_t> heads(size, -1);
        std::vector<Entry> entries;
        entries.reserve(upper.points.size());
        for (size_t p = 0, wall = 0; p < upper.points.size(); ++p) {
            while (wall + 1 < upper.starts.size() && upper.starts[wall + 1] <= p)
                ++wall;
            const int x = cell(upper.points[p].x()), y = cell(upper.points[p].y());
            int32_t &head = heads[slot(x, y)];
            entries.push_back({x, y, int32_t(wall), head});
            head = int32_t(p);
        }

#if defined(PANCAKE_X86_ASM) && !defined(__FMA__)
        static_assert(sizeof(Vec2f) == 8 && sizeof(Entry) == 24 && offsetof(Entry, nearest) == 16 && offsetof(WallGrid, mask) == 32);
        if (AABBTreeLines::PackedOutline::enabled() && size <= size_t(INT32_MAX)) {
            const WallGrid grid{upper.points.data(), entries.data(), heads.data(), upper.below.data(), uint32_t(size - 1)};
            for (size_t wall = 0; wall < starts.size(); ++wall) {
                const size_t begin = starts[wall], end = wall + 1 < starts.size() ? starts[wall + 1] : points.size();
                if (begin < end)
                    pancake_seam_touch(points.data() + begin, points.data() + end, above.data() + begin, int32_t(wall), &grid);
            }
            return;
        }
#endif
        for (size_t p = 0, wall = 0; p < points.size(); ++p) {
            while (wall + 1 < starts.size() && starts[wall + 1] <= p)
                ++wall;
            const Vec2f &point   = points[p];
            const int    x       = cell(point.x()), y = cell(point.y());
            float        nearest = reach * reach;
            for (int dx = -1; dx <= 1; ++dx)
                for (int dy = -1; dy <= 1; ++dy)
                    for (int32_t q = heads[slot(x + dx, y + dy)]; q >= 0; q = entries[q].next) {
                        Entry &entry = entries[q];
                        if (entry.x != x + dx || entry.y != y + dy)
                            continue;
                        const float d = (upper.points[q] - point).squaredNorm();
                        if (d >= reach * reach)
                            continue;
                        if (d < nearest) {
                            nearest = d;
                            above[p] = entry.wall;
                        }
                        const int reverse_order = -3 * dx - dy;
                        if (d < entry.nearest || (d == entry.nearest && reverse_order <= entry.order)) {
                            entry.nearest = d;
                            entry.order = reverse_order;
                            upper.below[q] = int32_t(wall);
                        }
                    }
        }
    }
};

}

#endif
