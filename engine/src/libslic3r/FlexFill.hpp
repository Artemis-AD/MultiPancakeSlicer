#pragma once

#include "FlexSolver.hpp"
#include "Point.hpp"
#include "Polyline.hpp"

#include <cstdint>
#include <functional>
#include <memory>
#include <string>
#include <vector>

namespace Slic3r {

class BoundingBox;
class DynamicPrintConfig;
class ModelObject;
class PrintObject;
class PrintRegionConfig;

class FlexField
{
public:
    FlexField(const FlexGrid &grid, const Vec3d &corner, std::vector<float> turns, const std::function<void()> &throw_if_canceled);

    Polylines lines(const BoundingBox &box, double z) const;

private:
    std::array<int, 3> m_size;
    double             m_cell;
    Vec3d              m_corner;
    std::vector<Vec3f> m_phase;
};

using FlexFields = std::vector<std::shared_ptr<const FlexField>>;

bool flex_infill(const PrintRegionConfig &config);

FlexFields prepare_flex_fields(const PrintObject &object, std::string &why);

struct FlexPreview
{
    std::array<int, 3>   size;
    double               cell;
    Vec3d                corner;
    std::vector<uint8_t> level;
};

FlexPreview preview_flex_infill(const ModelObject &object, const DynamicPrintConfig &config, std::string &why);

} // namespace Slic3r
