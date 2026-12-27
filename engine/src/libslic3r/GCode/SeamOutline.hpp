#pragma once

#include "libslic3r/AABBTreeIndirect.hpp"
#include "libslic3r/Line.hpp"

#include <algorithm>
#include <utility>
#include <vector>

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

    template<class Visit>
    void nearby(const Vec2d &point, double radius, Visit visit) const
    {
        if (tree.empty())
            return;
        const double limit = radius * radius;
        size_t stack[sizeof(size_t) * 8];
        size_t top = 0;
        stack[top++] = 0;
        while (top) {
            const size_t index = stack[--top];
            const auto &node = tree.node(index);
            if (node.bbox.squaredExteriorDistance(point) >= limit)
                continue;
            if (!node.is_leaf()) {
                stack[top++] = Tree::right_child_idx(index);
                stack[top++] = Tree::left_child_idx(index);
                continue;
            }
            for (size_t i = node.idx; i < std::min(node.idx + batch, lines.size()); ++i) {
                const Linef &line = lines[i];
                const double d = line_alg::distance_to_squared(line, point);
                if (d < limit && visit(line, d))
                    return;
            }
        }
    }
};

}
