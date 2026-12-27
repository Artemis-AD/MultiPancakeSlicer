#pragma once

#include "libslic3r/AABBTreeLines.hpp"
#include "libslic3r/Line.hpp"

#include <algorithm>
#include <cmath>
#include <limits>
#include <optional>
#include <utility>
#include <vector>

#if defined(PANCAKE_X86_ASM) && !defined(__FMA__)
#include "libslic3r/asm/Dispatch.hpp"
#endif

namespace Slic3r::SeamPlacerImpl {

class SeamOutline {
    using Tree = AABBTreeIndirect::Tree<2, double>;
    static constexpr size_t batch = 4;

    Linesf lines;
    Tree tree;

public:
    explicit SeamOutline(Linesf &&edges) : lines(std::move(edges))
    {
        struct Block {
            size_t first;
            Tree::BoundingBox bounds;
            size_t idx() const { return first; }
            const Tree::BoundingBox &bbox() const { return bounds; }
            Vec2d centroid() const { return bounds.center(); }
        };
        std::vector<Block> blocks;
        blocks.reserve((lines.size() + batch - 1) / batch);
        for (size_t i = 0; i < lines.size(); i += batch) {
            Block block{i, {}};
            for (size_t j = i; j < std::min(i + batch, lines.size()); ++j)
                block.bounds.extend(lines[j].a).extend(lines[j].b);
            blocks.push_back(block);
        }
        tree.build(std::move(blocks));
    }

private:
    template<bool nearest, class Visit>
    bool scan(const Vec2d &point, double &limit, Visit visit) const
    {
        if (tree.empty())
            return false;
        struct Entry { size_t index; double gap; };
        Entry stack[sizeof(size_t) * 8];
        size_t top = 0;
        stack[top++] = {0, 0.};
        while (top) {
            const auto [index, gap] = stack[--top];
            if (gap >= limit)
                continue;
            const auto &node = tree.node(index);
            if (!node.is_leaf()) {
                Entry a{Tree::left_child_idx(index), tree.left_child(index).bbox.squaredExteriorDistance(point)};
                Entry b{Tree::right_child_idx(index), tree.right_child(index).bbox.squaredExteriorDistance(point)};
                if (nearest && a.gap < b.gap)
                    std::swap(a, b);
                if (a.gap < limit)
                    stack[top++] = a;
                if (b.gap < limit)
                    stack[top++] = b;
                continue;
            }
            for (size_t i = node.idx; i < std::min(node.idx + batch, lines.size()); ++i) {
                const Linef &line = lines[i];
                const double d = line_alg::distance_to_squared(line, point);
                if (d < limit) {
                    if constexpr (nearest)
                        limit = d;
                    else if (visit(line, d))
                        return true;
                }
            }
        }
        return false;
    }

public:
    template<class Visit>
    bool any_nearby(const Vec2d &point, double radius, Visit visit) const
    {
        double limit = radius * radius;
        return scan<false>(point, limit, visit);
    }

    double nearest(const Vec2d &point) const
    {
        double best = std::numeric_limits<double>::infinity();
        scan<true>(point, best, nullptr);
        return std::sqrt(best);
    }

    int outside(const Vec2d &point) const
    {
        return AABBTreeLines::point_outside_closed_contours(lines, AABBTreeLines::build_aabb_tree_over_indexed_lines(lines), point);
    }
};

#if defined(PANCAKE_X86_ASM) && !defined(__FMA__)
struct alignas(64) SegmentBlock {
    double ax[8], ay[8], bx[8], by[8];
    double min_x, max_x, first_y, last_y, low, high;
};

static_assert(offsetof(SegmentBlock, min_x) == 256 && offsetof(SegmentBlock, max_x) == 264);
static_assert(offsetof(SegmentBlock, first_y) == 272 && offsetof(SegmentBlock, last_y) == 280);
extern "C" double pancake_thread_distance(const SegmentBlock *const *, size_t, double, double);
inline const bool use_seam_bands = avx512_enabled("PANCAKE_DISABLE_SEAMS_ASM");

class SeamBands {
    std::vector<SegmentBlock> blocks;
    std::vector<std::vector<const SegmentBlock *>> bands;
    double bottom = 0., scale = 0.;

    size_t band(double y) const
    {
        return size_t(std::clamp((y - bottom) * scale, 0., double(bands.size() - 1)));
    }

public:
    void build(const std::vector<Linef> &lines)
    {
        if (!use_seam_bands || lines.empty())
            return;
        bottom = lines.front().a.y();
        double top = bottom;
        for (const Linef &line : lines) {
            bottom = std::min({bottom, line.a.y(), line.b.y()});
            top = std::max({top, line.a.y(), line.b.y()});
        }
        scale = 255. / std::max(255., top - bottom);
        bands.resize(1 + size_t((top - bottom) * scale));
        blocks.reserve((lines.size() + 7) / 8);
        for (size_t first = 0; first < lines.size();) {
            size_t end = first + 1;
            while (end < lines.size() && end < first + 8 && lines[end - 1].b == lines[end].a)
                ++end;
            SegmentBlock &b = blocks.emplace_back();
            b.min_x = b.max_x = lines[first].a.x();
            b.low = b.high = b.first_y = lines[first].a.y();
            b.last_y = lines[end - 1].b.y();
            Vec2d a = lines[first].a;
            for (size_t k = 0; k < 8; ++k) {
                const Vec2d &next = lines[std::min(first + k, end - 1)].b;
                b.ax[k] = a.x();
                b.ay[k] = a.y();
                b.bx[k] = next.x();
                b.by[k] = next.y();
                b.min_x = std::min(b.min_x, next.x());
                b.max_x = std::max(b.max_x, next.x());
                b.low = std::min(b.low, next.y());
                b.high = std::max(b.high, next.y());
                a = next;
            }
            first = end;
        }
        size_t entries = 0;
        for (const SegmentBlock &b : blocks) {
            const size_t first = band(b.low - 1.), last = band(b.high + 1.);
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

    bool empty() const { return bands.empty(); }

    double distance(const Vec2d &point) const
    {
        const auto &row = bands[band(point.y())];
        return row.empty() ? 1. : pancake_thread_distance(row.data(), row.size(), point.x(), point.y());
    }
};
#else
inline constexpr bool use_seam_bands = false;
#endif

class SeamDistancer {
    AABBTreeLines::LinesDistancer<Linef> fallback;
#if defined(PANCAKE_X86_ASM) && !defined(__FMA__)
    SeamBands bands;
    std::optional<SeamOutline> outline;
#endif

public:
    SeamDistancer() = default;
    SeamDistancer(SeamDistancer &&) = default;
    SeamDistancer &operator=(SeamDistancer &&) = default;

    explicit SeamDistancer(Linesf &&lines)
    {
#if defined(PANCAKE_X86_ASM) && !defined(__FMA__)
        bands.build(lines);
        if (!bands.empty()) {
            outline.emplace(std::move(lines));
            return;
        }
#endif
        fallback = AABBTreeLines::LinesDistancer<Linef>(std::move(lines));
    }

    bool empty() const
    {
#if defined(PANCAKE_X86_ASM) && !defined(__FMA__)
        if (outline)
            return false;
#endif
        return fallback.get_lines().empty();
    }

    double nearest(const Vec2d &point) const
    {
#if defined(PANCAKE_X86_ASM) && !defined(__FMA__)
        if (outline)
            return outline->nearest(point);
#endif
        return fallback.distance_from_lines<false>(point);
    }

    double distance(const Vec2d &point, int side = 0) const
    {
#if defined(PANCAKE_X86_ASM) && !defined(__FMA__)
        if (outline) {
            const double d = bands.distance(point);
            if (std::abs(d) < 1. || d == -side)
                return d;
            if (std::abs(d) == 1.)
                return std::copysign(outline->nearest(point), d);
            return outline->outside(point) * outline->nearest(point);
        }
#endif
        return fallback.distance_from_lines<true>(point);
    }
};

}
